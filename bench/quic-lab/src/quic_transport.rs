use crate::protocol::{
    BenchSpec, CongestionKind, ControlAck, LabCert, build_rustls_client_config,
    build_rustls_server_config,
};
use anyhow::{Context, Result, anyhow};
use quinn::congestion::{BbrConfig, CubicConfig};
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{
    ClientConfig, Endpoint, EndpointConfig, ServerConfig, TokioRuntime, TransportConfig, VarInt,
};
use se_core::{DataFrameHeader, FRAME_HEADER_LEN, FrameType, hash_block};
use socket2::{Domain, Protocol, Socket, Type};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const QUIC_ALPN: &[u8] = b"se-quic-bench";

fn bind_tuned_udp(addr: SocketAddr, buf_bytes: usize) -> Result<(UdpSocket, usize, usize)> {
    let domain = if addr.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock = Socket::new(domain, Type::DGRAM, Some(Protocol::UDP))
        .context("failed to create UDP socket")?;
    sock.set_reuse_address(true).ok();
    if buf_bytes > 0 {
        let _ = sock.set_send_buffer_size(buf_bytes);
        let _ = sock.set_recv_buffer_size(buf_bytes);
    }
    sock.bind(&addr.into())
        .with_context(|| format!("failed to bind UDP socket on {addr}"))?;
    let actual_send = sock.send_buffer_size().unwrap_or(0);
    let actual_recv = sock.recv_buffer_size().unwrap_or(0);
    Ok((sock.into(), actual_send, actual_recv))
}

fn make_transport_config(
    cc: CongestionKind,
    streams: usize,
    sock_buf_bytes: usize,
) -> TransportConfig {
    let mut cfg = TransportConfig::default();
    let max_streams = VarInt::from_u32((streams as u32).max(16));
    cfg.max_concurrent_uni_streams(max_streams);
    cfg.max_concurrent_bidi_streams(VarInt::from_u32(4));

    let stream_win: u32 = if sock_buf_bytes >= 8 * 1024 * 1024 {
        16 * 1024 * 1024
    } else {
        8 * 1024 * 1024
    };
    let conn_win: u32 =
        (stream_win.saturating_mul((streams as u32).clamp(1, 8))).min(64 * 1024 * 1024);
    cfg.stream_receive_window(VarInt::from_u32(stream_win));
    cfg.receive_window(VarInt::from_u32(conn_win));
    cfg.send_window(u64::from(conn_win));

    match cc {
        CongestionKind::Bbr => {
            cfg.congestion_controller_factory(Arc::new(BbrConfig::default()));
        }
        CongestionKind::Cubic => {
            cfg.congestion_controller_factory(Arc::new(CubicConfig::default()));
        }
    }
    cfg
}

pub async fn start_quic_server(
    bind_addr: SocketAddr,
    spec: BenchSpec,
    cert: LabCert,
) -> Result<(SocketAddr, tokio::task::JoinHandle<Result<ControlAck>>)> {
    let rustls_cfg = build_rustls_server_config(&cert, &[QUIC_ALPN])?;
    let quic_crypto = QuicServerConfig::try_from(rustls_cfg)
        .map_err(|e| anyhow!("invalid QUIC server TLS config: {e}"))?;
    let mut server_cfg = ServerConfig::with_crypto(Arc::new(quic_crypto));
    server_cfg.transport_config(Arc::new(make_transport_config(
        spec.cc,
        spec.streams,
        spec.sock_buf_bytes,
    )));

    let (udp_sock, _actual_send, actual_recv) = bind_tuned_udp(bind_addr, spec.sock_buf_bytes)?;
    let local_addr = udp_sock.local_addr().context("UDP local_addr")?;
    let endpoint = Endpoint::new(
        EndpointConfig::default(),
        Some(server_cfg),
        udp_sock,
        Arc::new(TokioRuntime),
    )
    .context("failed to create QUIC server endpoint")?;

    let handle = tokio::spawn(async move {
        let incoming = endpoint
            .accept()
            .await
            .ok_or_else(|| anyhow!("QUIC server endpoint closed before accept"))?;
        let conn = incoming.await.context("QUIC server handshake failed")?;

        let start = Instant::now();
        let mut join_set = tokio::task::JoinSet::new();

        for _ in 0..spec.streams {
            let mut recv = conn
                .accept_uni()
                .await
                .context("failed to accept QUIC uni stream")?;
            let chunk_size = spec.chunk_size;
            let block_size = spec.block_size;
            let pipeline_hash = spec.pipeline_hash;
            join_set.spawn(async move {
                receive_stream_data(&mut recv, chunk_size, block_size, pipeline_hash).await
            });
        }

        let mut total_bytes = 0u64;
        let mut verified = 0u64;
        let mut mismatches = 0u64;
        while let Some(res) = join_set.join_next().await {
            let (b, v, m) = res.context("QUIC receiver stream task panicked")??;
            total_bytes += b;
            verified += v;
            mismatches += m;
        }

        // Wait cleanly for peer idle/close signal or finish immediately once all streams hit EOF.
        let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
        endpoint.close(VarInt::from_u32(0), b"done");
        endpoint.wait_idle().await;

        Ok(ControlAck {
            bytes_received: total_bytes,
            server_elapsed_ms: elapsed_ms,
            blocks_verified: verified,
            hash_mismatches: mismatches,
            sock_buf_actual_recv_bytes: actual_recv,
        })
    });

    Ok((local_addr, handle))
}

pub async fn run_quic_client(
    target_addr: SocketAddr,
    spec: &BenchSpec,
) -> Result<(f64, usize, usize)> {
    let rustls_cfg = build_rustls_client_config(&[QUIC_ALPN])?;
    let quic_crypto = QuicClientConfig::try_from(rustls_cfg)
        .map_err(|e| anyhow!("invalid QUIC client TLS config: {e}"))?;
    let mut client_cfg = ClientConfig::new(Arc::new(quic_crypto));
    client_cfg.transport_config(Arc::new(make_transport_config(
        spec.cc,
        spec.streams,
        spec.sock_buf_bytes,
    )));

    let bind_ip = if target_addr.is_ipv4() {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    } else {
        IpAddr::V6(std::net::Ipv6Addr::UNSPECIFIED)
    };
    let (udp_sock, actual_send, actual_recv) =
        bind_tuned_udp(SocketAddr::new(bind_ip, 0), spec.sock_buf_bytes)?;
    let mut endpoint = Endpoint::new(
        EndpointConfig::default(),
        None,
        udp_sock,
        Arc::new(TokioRuntime),
    )
    .context("failed to create QUIC client endpoint")?;
    endpoint.set_default_client_config(client_cfg);

    let conn = endpoint
        .connect(target_addr, "localhost")
        .context("QUIC connect failed")?
        .await
        .context("QUIC client handshake failed")?;

    let start = Instant::now();
    let per_stream_bytes = split_work(spec.total_bytes, spec.streams);
    let mut join_set = tokio::task::JoinSet::new();

    for (stream_idx, stream_bytes) in per_stream_bytes.into_iter().enumerate() {
        let conn = conn.clone();
        let chunk_size = spec.chunk_size;
        let block_size = spec.block_size;
        let pipeline_hash = spec.pipeline_hash;
        join_set.spawn(async move {
            let mut send = conn
                .open_uni()
                .await
                .context("failed to open QUIC uni stream")?;
            send_stream_data(
                &mut send,
                stream_idx as u32,
                stream_bytes,
                chunk_size,
                block_size,
                pipeline_hash,
            )
            .await?;
            send.finish().context("QUIC stream finish failed")?;
            let _ = send.stopped().await;
            Ok::<(), anyhow::Error>(())
        });
    }

    while let Some(res) = join_set.join_next().await {
        res.context("QUIC sender stream task panicked")??;
    }

    conn.close(VarInt::from_u32(0), b"done");
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    endpoint.wait_idle().await;
    Ok((elapsed_ms, actual_send, actual_recv))
}

pub(crate) fn split_work(total: u64, streams: usize) -> Vec<u64> {
    let base = total / streams as u64;
    let rem = total % streams as u64;
    (0..streams)
        .map(|i| base + u64::from((i as u64) < rem))
        .collect()
}

pub(crate) async fn send_stream_data<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    stream_idx: u32,
    total_bytes: u64,
    chunk_size: usize,
    block_size: usize,
    pipeline_hash: bool,
) -> Result<()> {
    if !pipeline_hash {
        let buf = vec![0xA5u8; chunk_size];
        let mut remaining = total_bytes;
        while remaining > 0 {
            let n = remaining.min(chunk_size as u64) as usize;
            writer.write_all(&buf[..n]).await?;
            remaining -= n as u64;
        }
        return Ok(());
    }

    // Pooled block buffer: filled once with non-zero pattern, hashed & framed per block.
    let mut block_buf = vec![0u8; block_size];
    for (idx, b) in block_buf.iter_mut().enumerate() {
        *b = ((idx as u32).wrapping_mul(31).wrapping_add(stream_idx)) as u8;
    }

    let mut remaining = total_bytes;
    let mut file_offset = 0u64;
    let mut hdr_buf = [0u8; FRAME_HEADER_LEN];

    while remaining > 0 {
        let block_len = remaining.min(block_size as u64) as usize;
        let digest = hash_block(&block_buf[..block_len]);

        let mut sent_in_block = 0usize;
        while sent_in_block < block_len {
            let payload_len = (block_len - sent_in_block).min(chunk_size);
            let is_last_in_block = sent_in_block + payload_len == block_len;
            let hdr = DataFrameHeader {
                frame_type: FrameType::Data,
                flags: u8::from(is_last_in_block),
                transfer_id: 1,
                file_index: stream_idx,
                offset: file_offset + sent_in_block as u64,
                payload_len: payload_len as u32,
            };
            hdr.encode_into(&mut hdr_buf)?;
            writer.write_all(&hdr_buf).await?;
            writer
                .write_all(&block_buf[sent_in_block..sent_in_block + payload_len])
                .await?;
            sent_in_block += payload_len;
        }

        // Write 32-byte block BLAKE3 digest trailer immediately after block completes.
        writer.write_all(&digest).await?;
        file_offset += block_len as u64;
        remaining -= block_len as u64;
    }
    Ok(())
}

pub(crate) async fn receive_stream_data<R: AsyncReadExt + Unpin>(
    reader: &mut R,
    chunk_size: usize,
    block_size: usize,
    pipeline_hash: bool,
) -> Result<(u64, u64, u64)> {
    if !pipeline_hash {
        let mut buf = vec![0u8; chunk_size];
        let mut total = 0u64;
        loop {
            let n = reader.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            total += n as u64;
        }
        return Ok((total, 0, 0));
    }

    let mut hdr_buf = [0u8; FRAME_HEADER_LEN];
    let mut block_buf = vec![0u8; block_size];
    let mut block_pos = 0usize;
    let mut expected_digest = [0u8; 32];
    let mut total_payload = 0u64;
    let mut blocks_verified = 0u64;
    let mut hash_mismatches = 0u64;

    loop {
        match reader.read_exact(&mut hdr_buf).await {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(e.into()),
        }
        let hdr = DataFrameHeader::decode(&hdr_buf)?;
        let payload_len = hdr.payload_len as usize;
        if block_pos + payload_len > block_buf.len() {
            return Err(anyhow!(
                "received chunk overflows pooled block buffer ({} + {} > {})",
                block_pos,
                payload_len,
                block_buf.len()
            ));
        }
        reader
            .read_exact(&mut block_buf[block_pos..block_pos + payload_len])
            .await?;
        block_pos += payload_len;
        total_payload += payload_len as u64;

        if (hdr.flags & 0x01) != 0 {
            reader.read_exact(&mut expected_digest).await?;
            let actual_digest = hash_block(&block_buf[..block_pos]);
            if actual_digest == expected_digest {
                blocks_verified += 1;
            } else {
                hash_mismatches += 1;
            }
            block_pos = 0;
        }
    }

    Ok((total_payload, blocks_verified, hash_mismatches))
}
