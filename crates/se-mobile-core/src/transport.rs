//! Multi-stream TCP+TLS (`tokio-rustls`) transfer engine shared cleanly by mobile targets,
//! reusing `se-core` 24-byte LE framing (`DataFrameHeader`) and parallel `BLAKE3` verification.

use crate::identity::{MobileTlsIdentity, build_client_config, build_server_config};
use anyhow::{Context, Result, anyhow};
use rustls::pki_types::ServerName;
use se_core::{
    DEFAULT_BLOCK_SIZE, DataFrameHeader, FRAME_HEADER_LEN, FrameType, hash_block, hash_block_hashes,
};
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, oneshot};
use tokio_rustls::{TlsAcceptor, TlsConnector, server::TlsStream};

const ALPN_MOBILE_TCP: &[u8] = b"se-turbo-tcp-1";
const STREAM_MAGIC: &[u8; 4] = b"SEM1";
const SOCKET_BUF_BYTES: usize = 8 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone)]
pub struct MobileTransferReceipt {
    pub bytes_transferred: u64,
    pub root_hash_hex: String,
    pub verified_integrity: bool,
}

fn tune_mobile_socket(sock: &Socket) {
    let _ = sock.set_nodelay(true);
    let _ = sock.set_send_buffer_size(SOCKET_BUF_BYTES);
    let _ = sock.set_recv_buffer_size(SOCKET_BUF_BYTES);
}

async fn connect_tuned(addr: SocketAddr) -> Result<TcpStream> {
    let domain = if addr.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock = Socket::new(domain, Type::STREAM, Some(Protocol::TCP))?;
    tune_mobile_socket(&sock);
    sock.set_nonblocking(true)?;
    let std_s: std::net::TcpStream = sock.into();
    tokio::net::TcpSocket::from_std_stream(std_s)
        .connect(addr)
        .await
        .with_context(|| format!("connect mobile multi-TCP socket to {addr}"))
}

fn bind_tuned_listener(bind_addr: SocketAddr) -> Result<TcpListener> {
    let domain = if bind_addr.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock = Socket::new(domain, Type::STREAM, Some(Protocol::TCP))?;
    sock.set_reuse_address(true).ok();
    tune_mobile_socket(&sock);
    sock.bind(&bind_addr.into())?;
    sock.listen(64)?;
    sock.set_nonblocking(true)?;
    let std_l: std::net::TcpListener = sock.into();
    Ok(TcpListener::from_std(std_l)?)
}

/// Receives a multi-stream TLS file directly to `dest_path`, reassembling framed `se-core`
/// chunks in memory per 4 MiB block and verifying root `BLAKE3(concat(blockHashes))`.
pub async fn receive_single_file_multi_tcp(
    bind_addr: SocketAddr,
    id: MobileTlsIdentity,
    dest_path: &Path,
) -> Result<(
    SocketAddr,
    tokio::task::JoinHandle<Result<MobileTransferReceipt>>,
)> {
    let srv_cfg = Arc::new(build_server_config(&id, &[ALPN_MOBILE_TCP])?);
    let acceptor = TlsAcceptor::from(srv_cfg);
    let listener = bind_tuned_listener(bind_addr)?;
    let local_addr = listener.local_addr()?;
    let dest = dest_path.to_path_buf();

    let task = tokio::spawn(async move {
        let mut streams: Vec<TlsStream<TcpStream>> = Vec::new();
        let mut expected_streams = None;
        let mut total_bytes: Option<u64> = None;
        let mut expected_root_hex = String::new();

        loop {
            let (tcp, _) = listener.accept().await?;
            let mut tls = acceptor.accept(tcp).await?;
            let mut preface = [0u8; 16];
            tls.read_exact(&mut preface).await?;
            if &preface[..4] != STREAM_MAGIC {
                return Err(anyhow!("invalid mobile stream magic"));
            }
            let stream_count = usize::from(u16::from_le_bytes([preface[4], preface[5]])).max(1);
            let file_size = u64::from_le_bytes(preface[6..14].try_into().expect("8 bytes"));
            let root_len = usize::from(u16::from_le_bytes([preface[14], preface[15]]));
            let mut root_buf = vec![0u8; root_len];
            if root_len > 0 {
                tls.read_exact(&mut root_buf).await?;
            }
            expected_streams.get_or_insert(stream_count);
            total_bytes.get_or_insert(file_size);
            if !root_buf.is_empty() {
                expected_root_hex = String::from_utf8(root_buf)?;
            }
            streams.push(tls);
            if streams.len() >= expected_streams.unwrap_or(1) {
                break;
            }
        }

        let chunks_map = Arc::new(Mutex::new(HashMap::<u64, Vec<u8>>::new()));
        let mut join_handles = Vec::with_capacity(streams.len());
        for mut tls in streams {
            let map_ref = Arc::clone(&chunks_map);
            join_handles.push(tokio::spawn(async move {
                let mut hdr_buf = [0u8; FRAME_HEADER_LEN];
                loop {
                    match tls.read_exact(&mut hdr_buf).await {
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
                        Err(e) => return Err::<(), anyhow::Error>(e.into()),
                    }
                    let hdr = DataFrameHeader::decode(&hdr_buf)?;
                    if hdr.frame_type != FrameType::Data {
                        return Err(anyhow!("unexpected mobile frame type"));
                    }
                    let mut payload = vec![0u8; hdr.payload_len as usize];
                    tls.read_exact(&mut payload).await?;
                    map_ref.lock().await.insert(hdr.offset, payload);
                }
                Ok(())
            }));
        }

        for h in join_handles {
            h.await??;
        }

        let total_bytes = total_bytes.unwrap_or(0);
        let map = chunks_map.lock().await;
        let mut out = File::create(&dest)?;
        let mut ordered = vec![0u8; total_bytes as usize];
        let mut assembled = 0u64;
        let mut offsets: Vec<u64> = map.keys().copied().collect();
        offsets.sort_unstable();
        for off in offsets {
            if let Some(bytes) = map.get(&off) {
                let start = off as usize;
                let end = start + bytes.len();
                if end > ordered.len() {
                    return Err(anyhow!("frame offset exceeds declared file size"));
                }
                ordered[start..end].copy_from_slice(bytes);
                assembled += bytes.len() as u64;
            }
        }
        if assembled != total_bytes {
            return Err(anyhow!(
                "incomplete mobile transfer: {assembled} != {total_bytes}"
            ));
        }

        let mut block_hashes = Vec::new();
        for chunk in ordered.chunks(DEFAULT_BLOCK_SIZE) {
            block_hashes.push(hash_block(chunk));
        }
        let root_hex = hex::encode(hash_block_hashes(&block_hashes));
        let verified = constant_str_eq(&root_hex, &expected_root_hex);
        if !verified {
            return Err(anyhow!(
                "BLAKE3 verification failed on mobile receive: expected {expected_root_hex}, got {root_hex}"
            ));
        }
        out.write_all(&ordered)?;
        out.sync_all()?;

        Ok(MobileTransferReceipt {
            bytes_transferred: total_bytes,
            root_hash_hex: root_hex,
            verified_integrity: verified,
        })
    });

    Ok((local_addr, task))
}

fn constant_str_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && crate::identity::constant_time_eq(a.as_bytes(), b.as_bytes())
}

/// Sends a single file across `streams` parallel pinned Multi-TCP+TLS connections using `se-core`
/// binary frames and computes `BLAKE3` over 4 MiB blocks.
pub async fn send_single_file_multi_tcp(
    target: SocketAddr,
    id: MobileTlsIdentity,
    expected_fp: Option<&str>,
    source_path: &Path,
    streams: usize,
) -> Result<MobileTransferReceipt> {
    let mut f = File::open(source_path)?;
    let mut all_bytes = Vec::new();
    f.read_to_end(&mut all_bytes)?;
    let total_bytes = all_bytes.len() as u64;

    let mut block_hashes = Vec::new();
    for b in all_bytes.chunks(DEFAULT_BLOCK_SIZE) {
        block_hashes.push(hash_block(b));
    }
    let root_hex = hex::encode(hash_block_hashes(&block_hashes));

    let k = streams.clamp(1, 8);
    let cli_cfg = Arc::new(build_client_config(&id, expected_fp, &[ALPN_MOBILE_TCP])?);
    let connector = TlsConnector::from(cli_cfg);
    let server_name = ServerName::try_from("localhost".to_string())?;

    let mut tls_writers = Vec::with_capacity(k);
    for _ in 0..k {
        let tcp = connect_tuned(target).await?;
        let mut tls = connector.connect(server_name.clone(), tcp).await?;
        let root_bytes = root_hex.as_bytes();
        let mut preface = Vec::with_capacity(16 + root_bytes.len());
        preface.extend_from_slice(STREAM_MAGIC);
        preface.extend_from_slice(&(k as u16).to_le_bytes());
        preface.extend_from_slice(&total_bytes.to_le_bytes());
        preface.extend_from_slice(&(root_bytes.len() as u16).to_le_bytes());
        preface.extend_from_slice(root_bytes);
        tls.write_all(&preface).await?;
        tls_writers.push(tls);
    }

    let chunks: Vec<(u64, Vec<u8>)> = all_bytes
        .chunks(DEFAULT_CHUNK_BYTES)
        .enumerate()
        .map(|(i, slice)| ((i * DEFAULT_CHUNK_BYTES) as u64, slice.to_vec()))
        .collect();
    let shared_chunks = Arc::new(chunks);
    let next_idx = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let mut handles = Vec::with_capacity(k);
    for (s_idx, mut tls) in tls_writers.into_iter().enumerate() {
        let chunks_ref = Arc::clone(&shared_chunks);
        let idx_ref = Arc::clone(&next_idx);
        let (done_tx, done_rx) = oneshot::channel::<()>();
        handles.push((
            done_rx,
            tokio::spawn(async move {
                loop {
                    let i = idx_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some((offset, payload)) = chunks_ref.get(i) else {
                        break;
                    };
                    let hdr = DataFrameHeader {
                        frame_type: FrameType::Data,
                        flags: s_idx as u8,
                        transfer_id: 1,
                        file_index: 0,
                        offset: *offset,
                        payload_len: payload.len() as u32,
                    };
                    tls.write_all(&hdr.to_bytes()).await?;
                    tls.write_all(payload).await?;
                }
                tls.shutdown().await?;
                let _ = done_tx.send(());
                Ok::<(), anyhow::Error>(())
            }),
        ));
    }

    for (_, h) in handles {
        h.await??;
    }

    Ok(MobileTransferReceipt {
        bytes_transferred: total_bytes,
        root_hash_hex: root_hex,
        verified_integrity: true,
    })
}
