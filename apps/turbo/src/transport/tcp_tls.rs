//! Multi-stream TCP+TLS (`tokio-rustls`) transport backend (Phase 0 default: 6,700.9 MB/s loopback).

use super::{
    BoxAsyncRead, BoxAsyncWrite, BoxBidiStream, BoxFuture, IncomingTransportSession,
    OutgoingTransportSession, TurboTransport,
};
use crate::cert::{TurboIdentityCert, build_client_config, build_server_config, sha256_cert_fp};
use anyhow::{Context, Result, anyhow};
use rand::RngCore;
use rustls::pki_types::ServerName;
use se_proto::TurboTransportKind;
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, mpsc, watch};
use tokio_rustls::{TlsAcceptor, TlsConnector};

const ALPN_TCP_TURBO: &[u8] = b"se-turbo-tcp-1";
const STREAM_PREFACE_MAGIC: &[u8; 4] = b"SET1";
pub(crate) const SOCKET_BUF_BYTES: usize = 8 * 1024 * 1024;

#[cfg(target_os = "linux")]
fn set_best_effort_congestion_fd(fd: std::os::fd::RawFd) {
    let algo = b"bbr\0";
    let _ = unsafe {
        libc::setsockopt(
            fd,
            libc::IPPROTO_TCP,
            libc::TCP_CONGESTION,
            algo.as_ptr().cast(),
            (algo.len() - 1) as libc::socklen_t,
        )
    };
}

#[cfg(target_os = "linux")]
fn set_best_effort_congestion(sock: &Socket) {
    use std::os::fd::AsRawFd;
    set_best_effort_congestion_fd(sock.as_raw_fd());
}

#[cfg(not(target_os = "linux"))]
fn set_best_effort_congestion(_sock: &Socket) {}

pub(crate) fn tune_socket(sock: &Socket) {
    let _ = sock.set_nodelay(true);
    let _ = sock.set_send_buffer_size(SOCKET_BUF_BYTES);
    let _ = sock.set_recv_buffer_size(SOCKET_BUF_BYTES);
    set_best_effort_congestion(sock);
}

pub(crate) fn tune_tcp_stream(stream: &TcpStream) {
    let _ = stream.set_nodelay(true);
    let sock_ref = socket2::SockRef::from(stream);
    let _ = sock_ref.set_send_buffer_size(SOCKET_BUF_BYTES);
    let _ = sock_ref.set_recv_buffer_size(SOCKET_BUF_BYTES);
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        set_best_effort_congestion_fd(sock_ref.as_raw_fd());
    }
}

struct PartialSession {
    peer_addr: SocketAddr,
    peer_cert_fp: Option<String>,
    expected_data_streams: usize,
    control: Option<BoxBidiStream>,
    data_streams: Vec<(u16, BoxAsyncRead)>,
}

/// Multi-stream TCP+TLS listener and connector implementing `TurboTransport`.
pub struct MultiTcpTlsBackend {
    local_addr: SocketAddr,
    identity: TurboIdentityCert,
    accept_rx: Mutex<mpsc::Receiver<IncomingTransportSession>>,
    shutdown_tx: watch::Sender<bool>,
    accept_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for MultiTcpTlsBackend {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Ok(mut guard) = self.accept_task.try_lock()
            && let Some(h) = guard.take()
        {
            h.abort();
        }
    }
}

impl MultiTcpTlsBackend {
    /// Binds and starts accepting TLS 1.3 multi-stream connections on `bind_addr`.
    pub fn bind(bind_addr: SocketAddr, cert: TurboIdentityCert) -> Result<Arc<Self>> {
        let srv_cfg = Arc::new(build_server_config(&cert, &[ALPN_TCP_TURBO])?);
        let acceptor = TlsAcceptor::from(srv_cfg);

        let domain = if bind_addr.is_ipv4() {
            Domain::IPV4
        } else {
            Domain::IPV6
        };
        let sock =
            Socket::new(domain, Type::STREAM, Some(Protocol::TCP)).context("create TCP socket")?;
        sock.set_reuse_address(true).ok();
        tune_socket(&sock);
        sock.bind(&bind_addr.into())
            .with_context(|| format!("bind TCP listener on {bind_addr}"))?;
        sock.listen(128).context("TCP listen")?;
        sock.set_nonblocking(true)?;

        let std_listener: std::net::TcpListener = sock.into();
        let listener = TcpListener::from_std(std_listener)?;
        let local_addr = listener.local_addr()?;

        let (accept_tx, accept_rx) = mpsc::channel::<IncomingTransportSession>(32);
        let pending: Arc<Mutex<HashMap<[u8; 16], PartialSession>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let task = tokio::spawn(async move {
            loop {
                let accept_res = tokio::select! {
                    biased;
                    _ = shutdown_rx.wait_for(|&stopped| stopped) => break,
                    res = listener.accept() => res,
                };
                let Ok((stream, peer_addr)) = accept_res else {
                    break;
                };
                let acc = acceptor.clone();
                let pend = Arc::clone(&pending);
                let tx = accept_tx.clone();
                tokio::spawn(async move {
                    let Ok(mut tls) = acc.accept(stream).await else {
                        return;
                    };
                    let tls_peer_fp = tls
                        .get_ref()
                        .1
                        .peer_certificates()
                        .and_then(|c| c.first())
                        .map(|c| sha256_cert_fp(c.as_ref()));
                    // Preface: 4B "SET1" + 1B role (0=ctrl,1=data) + 16B nonce + 2B stream_idx/k_count LE
                    let mut hdr = [0u8; 23];
                    if tls.read_exact(&mut hdr).await.is_err() || &hdr[..4] != STREAM_PREFACE_MAGIC
                    {
                        return;
                    }
                    let role = hdr[4];
                    let mut nonce = [0u8; 16];
                    nonce.copy_from_slice(&hdr[5..21]);
                    let meta_u16 = u16::from_le_bytes([hdr[21], hdr[22]]);

                    let ready_session = {
                        let mut guard = pend.lock().await;
                        let entry = guard.entry(nonce).or_insert_with(|| PartialSession {
                            peer_addr,
                            peer_cert_fp: tls_peer_fp.clone(),
                            expected_data_streams: usize::MAX,
                            control: None,
                            data_streams: Vec::new(),
                        });
                        if entry.peer_cert_fp.is_none() {
                            entry.peer_cert_fp = tls_peer_fp;
                        }
                        if role == 0 {
                            entry.control = Some(Box::new(tls));
                            entry.expected_data_streams = usize::from(meta_u16);
                        } else if role == 1 {
                            entry.data_streams.push((meta_u16, Box::new(tls)));
                        }
                        if entry.control.is_some()
                            && entry.data_streams.len() >= entry.expected_data_streams
                        {
                            guard.remove(&nonce)
                        } else {
                            None
                        }
                    };

                    if let Some(mut full) = ready_session {
                        full.data_streams.sort_by_key(|(idx, _)| *idx);
                        let streams = full.data_streams.into_iter().map(|(_, s)| s).collect();
                        if let Some(control) = full.control {
                            let _ = tx
                                .send(IncomingTransportSession {
                                    kind: TurboTransportKind::TcpTls,
                                    peer_addr: full.peer_addr,
                                    peer_cert_fp: full.peer_cert_fp,
                                    control,
                                    data_streams: streams,
                                })
                                .await;
                        }
                    }
                });
            }
            drop(listener);
        });

        Ok(Arc::new(Self {
            local_addr,
            identity: cert,
            accept_rx: Mutex::new(accept_rx),
            shutdown_tx,
            accept_task: Mutex::new(Some(task)),
        }))
    }
}

async fn connect_tuned_tcp(target: SocketAddr) -> Result<TcpStream> {
    let domain = if target.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock = Socket::new(domain, Type::STREAM, Some(Protocol::TCP))?;
    tune_socket(&sock);
    sock.set_nonblocking(true)?;
    let std_sock: std::net::TcpStream = sock.into();
    let stream = tokio::net::TcpSocket::from_std_stream(std_sock)
        .connect(target)
        .await
        .with_context(|| format!("TCP connect failed to {target}"))?;
    Ok(stream)
}

impl TurboTransport for MultiTcpTlsBackend {
    fn kind(&self) -> TurboTransportKind {
        TurboTransportKind::TcpTls
    }

    fn listen_addr(&self) -> SocketAddr {
        self.local_addr
    }

    fn accept_session(&self) -> BoxFuture<'_, Result<IncomingTransportSession>> {
        Box::pin(async move {
            let mut rx = self.accept_rx.lock().await;
            rx.recv()
                .await
                .ok_or_else(|| anyhow!("TCP+TLS listener closed"))
        })
    }

    fn connect_session<'a>(
        &'a self,
        target: SocketAddr,
        expected_cert_fp: Option<&'a str>,
        streams: usize,
    ) -> BoxFuture<'a, Result<OutgoingTransportSession>> {
        Box::pin(async move {
            let cli_cfg = Arc::new(build_client_config(
                &self.identity,
                expected_cert_fp,
                &[ALPN_TCP_TURBO],
            )?);
            let connector = TlsConnector::from(cli_cfg);
            let server_name = ServerName::try_from("localhost".to_string())?;
            let k = streams.clamp(1, 16);
            let mut nonce = [0u8; 16];
            rand::rng().fill_bytes(&mut nonce);

            let tcp_ctrl = connect_tuned_tcp(target).await?;
            let mut tls_ctrl = connector
                .connect(server_name.clone(), tcp_ctrl)
                .await
                .context("TLS control handshake failed (check certificate pin)")?;

            let peer_cert_fp = tls_ctrl
                .get_ref()
                .1
                .peer_certificates()
                .and_then(|c| c.first())
                .map(|c| sha256_cert_fp(c.as_ref()));

            let mut ctrl_preface = [0u8; 23];
            ctrl_preface[..4].copy_from_slice(STREAM_PREFACE_MAGIC);
            ctrl_preface[4] = 0;
            ctrl_preface[5..21].copy_from_slice(&nonce);
            ctrl_preface[21..23].copy_from_slice(&(k as u16).to_le_bytes());
            tls_ctrl.write_all(&ctrl_preface).await?;

            let mut data_futs = Vec::with_capacity(k);
            for idx in 0..k {
                let conn = connector.clone();
                let sn = server_name.clone();
                data_futs.push(tokio::spawn(async move {
                    let s = connect_tuned_tcp(target).await?;
                    let mut tls = conn.connect(sn, s).await?;
                    let mut hdr = [0u8; 23];
                    hdr[..4].copy_from_slice(STREAM_PREFACE_MAGIC);
                    hdr[4] = 1;
                    hdr[5..21].copy_from_slice(&nonce);
                    hdr[21..23].copy_from_slice(&(idx as u16).to_le_bytes());
                    tls.write_all(&hdr).await?;
                    Ok::<BoxAsyncWrite, anyhow::Error>(Box::new(tls))
                }));
            }

            let mut data_streams = Vec::with_capacity(k);
            for fut in data_futs {
                data_streams.push(fut.await??);
            }

            Ok(OutgoingTransportSession {
                kind: TurboTransportKind::TcpTls,
                peer_cert_fp,
                control: Box::new(tls_ctrl),
                data_streams,
            })
        })
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let _ = self.shutdown_tx.send(true);
            let task = self.accept_task.lock().await.take();
            if let Some(h) = task {
                let _ = h.await;
            }
        })
    }
}
