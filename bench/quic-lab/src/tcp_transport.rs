use crate::protocol::{
    BenchSpec, CongestionKind, ControlAck, LabCert, build_rustls_client_config,
    build_rustls_server_config,
};
use crate::quic_transport::{receive_stream_data, send_stream_data, split_work};
use anyhow::{Context, Result};
use rustls::pki_types::ServerName;
use socket2::{Domain, Protocol, Socket, Type};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{TlsAcceptor, TlsConnector};

const TCP_ALPN: &[u8] = b"se-tcp-bench";

#[cfg(target_os = "linux")]
fn try_set_linux_cc(sock: &Socket, cc: CongestionKind) -> String {
    use std::os::fd::AsRawFd;
    let algo = match cc {
        CongestionKind::Bbr => b"bbr\0".as_slice(),
        CongestionKind::Cubic => b"cubic\0".as_slice(),
    };
    let rc = unsafe {
        libc::setsockopt(
            sock.as_raw_fd(),
            libc::IPPROTO_TCP,
            libc::TCP_CONGESTION,
            algo.as_ptr().cast(),
            (algo.len() - 1) as libc::socklen_t,
        )
    };
    if rc == 0 {
        format!("linux_tcp_cc={cc}")
    } else {
        format!(
            "linux_tcp_cc_fallback(os_error={})",
            std::io::Error::last_os_error()
        )
    }
}

#[cfg(not(target_os = "linux"))]
fn try_set_linux_cc(_sock: &Socket, cc: CongestionKind) -> String {
    format!(
        "os_default_tcp_cc(requested={cc}_unsupported_per_socket_on_{})",
        std::env::consts::OS
    )
}

fn configure_tcp_socket(
    sock: &Socket,
    buf_bytes: usize,
    cc: CongestionKind,
) -> (usize, usize, String) {
    let _ = sock.set_nodelay(true);
    if buf_bytes > 0 {
        let _ = sock.set_send_buffer_size(buf_bytes);
        let _ = sock.set_recv_buffer_size(buf_bytes);
    }
    let cc_note = try_set_linux_cc(sock, cc);
    let actual_send = sock.send_buffer_size().unwrap_or(0);
    let actual_recv = sock.recv_buffer_size().unwrap_or(0);
    (actual_send, actual_recv, cc_note)
}

pub async fn start_tcp_tls_server(
    bind_addr: SocketAddr,
    spec: BenchSpec,
    cert: LabCert,
) -> Result<(SocketAddr, tokio::task::JoinHandle<Result<ControlAck>>)> {
    let rustls_cfg = build_rustls_server_config(&cert, &[TCP_ALPN])?;
    let acceptor = TlsAcceptor::from(Arc::new(rustls_cfg));

    let domain = if bind_addr.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock = Socket::new(domain, Type::STREAM, Some(Protocol::TCP))
        .context("failed to create TCP listener socket")?;
    sock.set_reuse_address(true).ok();
    let (_actual_send, actual_recv, _cc_note) =
        configure_tcp_socket(&sock, spec.sock_buf_bytes, spec.cc);
    sock.bind(&bind_addr.into())
        .with_context(|| format!("failed to bind TCP listener on {bind_addr}"))?;
    sock.listen(128).context("TCP listen failed")?;
    sock.set_nonblocking(true).context("TCP set_nonblocking")?;

    let std_listener: std::net::TcpListener = sock.into();
    let listener = TcpListener::from_std(std_listener).context("TcpListener::from_std")?;
    let local_addr = listener.local_addr().context("TCP local_addr")?;

    let handle = tokio::spawn(async move {
        let mut join_set = tokio::task::JoinSet::new();
        let mut start: Option<Instant> = None;

        for _ in 0..spec.streams {
            let (tcp_stream, _peer) = listener.accept().await.context("TCP accept failed")?;
            if start.is_none() {
                start = Some(Instant::now());
            }
            let acceptor = acceptor.clone();
            let chunk_size = spec.chunk_size;
            let block_size = spec.block_size;
            let pipeline_hash = spec.pipeline_hash;
            join_set.spawn(async move {
                let mut tls = acceptor
                    .accept(tcp_stream)
                    .await
                    .context("TLS server handshake failed")?;
                let res =
                    receive_stream_data(&mut tls, chunk_size, block_size, pipeline_hash).await?;
                let _ = tls.shutdown().await;
                Ok::<_, anyhow::Error>(res)
            });
        }

        let mut total_bytes = 0u64;
        let mut verified = 0u64;
        let mut mismatches = 0u64;
        while let Some(res) = join_set.join_next().await {
            let (b, v, m) = res.context("TCP receiver task panicked")??;
            total_bytes += b;
            verified += v;
            mismatches += m;
        }

        let elapsed_ms = start.map_or(0.0, |s| s.elapsed().as_secs_f64() * 1000.0);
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

pub async fn run_tcp_tls_client(
    target_addr: SocketAddr,
    spec: &BenchSpec,
) -> Result<(f64, usize, usize, String)> {
    let rustls_cfg = build_rustls_client_config(&[TCP_ALPN])?;
    let connector = TlsConnector::from(Arc::new(rustls_cfg));
    let server_name = ServerName::try_from("localhost")
        .map_err(|e| anyhow::anyhow!("invalid server name: {e}"))?
        .to_owned();

    let per_stream_bytes = split_work(spec.total_bytes, spec.streams);
    let mut sockets = Vec::with_capacity(spec.streams);
    let mut actual_send = 0usize;
    let mut actual_recv = 0usize;
    let mut cc_note = String::new();

    for _ in 0..spec.streams {
        let domain = if target_addr.is_ipv4() {
            Domain::IPV4
        } else {
            Domain::IPV6
        };
        let sock = Socket::new(domain, Type::STREAM, Some(Protocol::TCP))
            .context("failed to create client TCP socket")?;
        let (s_buf, r_buf, note) = configure_tcp_socket(&sock, spec.sock_buf_bytes, spec.cc);
        actual_send = s_buf;
        actual_recv = r_buf;
        cc_note = note;

        sock.connect(&target_addr.into())
            .with_context(|| format!("TCP connect to {target_addr} failed"))?;
        sock.set_nonblocking(true).context("TCP set_nonblocking")?;
        let std_stream: std::net::TcpStream = sock.into();
        let tokio_stream = TcpStream::from_std(std_stream).context("TcpStream::from_std")?;
        sockets.push(tokio_stream);
    }

    let start = Instant::now();
    let mut join_set = tokio::task::JoinSet::new();
    for (idx, (tcp_stream, stream_bytes)) in sockets.into_iter().zip(per_stream_bytes).enumerate() {
        let connector = connector.clone();
        let server_name = server_name.clone();
        let chunk_size = spec.chunk_size;
        let block_size = spec.block_size;
        let pipeline_hash = spec.pipeline_hash;

        join_set.spawn(async move {
            let mut tls = connector
                .connect(server_name, tcp_stream)
                .await
                .context("TLS client handshake failed")?;
            send_stream_data(
                &mut tls,
                idx as u32,
                stream_bytes,
                chunk_size,
                block_size,
                pipeline_hash,
            )
            .await?;
            tls.shutdown().await.context("TLS shutdown failed")?;
            // Drain server TLS close_notify / NewSessionTicket bytes so Windows never emits TCP RST on drop.
            let mut drain = [0u8; 256];
            while let Ok(n) = tls.read(&mut drain).await {
                if n == 0 {
                    break;
                }
            }
            Ok::<(), anyhow::Error>(())
        });
    }

    while let Some(res) = join_set.join_next().await {
        res.context("TCP sender task panicked")??;
    }

    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    Ok((elapsed_ms, actual_send, actual_recv, cc_note))
}
