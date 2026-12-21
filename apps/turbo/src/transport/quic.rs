//! QUIC (`quinn`) fallback transport backend with large flow-control windows and UDP tuning.

use super::{
    BoxAsyncRead, BoxAsyncWrite, BoxFuture, IncomingTransportSession, OutgoingTransportSession,
    TurboTransport,
};
use crate::cert::{TurboIdentityCert, build_client_config, build_server_config, sha256_cert_fp};
use anyhow::{Context, Result, anyhow};
use quinn::congestion::BbrConfig;
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{
    ClientConfig, Connection, Endpoint, EndpointConfig, RecvStream, SendStream, ServerConfig,
    TokioRuntime, TransportConfig, VarInt,
};
use rustls::pki_types::CertificateDer;
use se_proto::TurboTransportKind;
use socket2::{Domain, Protocol, Socket, Type};
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{Mutex, mpsc, watch};

const ALPN_QUIC_TURBO: &[u8] = b"se-turbo-quic-1";
const UDP_BUF_BYTES: usize = 8 * 1024 * 1024;
const QUIC_STREAM_PREFACE: &[u8; 4] = b"SEQ1";

struct QuicCtrlStream {
    recv: RecvStream,
    send: SendStream,
    _conn: Connection,
}

impl AsyncRead for QuicCtrlStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.recv).poll_read(cx, buf)
    }
}

impl AsyncWrite for QuicCtrlStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.send)
            .poll_write(cx, buf)
            .map_err(io::Error::other)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_shutdown(cx)
    }
}

fn bind_udp(addr: SocketAddr) -> Result<UdpSocket> {
    let domain = if addr.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock =
        Socket::new(domain, Type::DGRAM, Some(Protocol::UDP)).context("create QUIC UDP socket")?;
    sock.set_reuse_address(true).ok();
    let _ = sock.set_send_buffer_size(UDP_BUF_BYTES);
    let _ = sock.set_recv_buffer_size(UDP_BUF_BYTES);
    sock.bind(&addr.into())
        .with_context(|| format!("bind QUIC UDP socket on {addr}"))?;
    Ok(sock.into())
}

fn make_transport_config() -> Arc<TransportConfig> {
    let mut cfg = TransportConfig::default();
    cfg.max_concurrent_uni_streams(VarInt::from_u32(32));
    cfg.max_concurrent_bidi_streams(VarInt::from_u32(8));
    cfg.stream_receive_window(VarInt::from_u32(16 * 1024 * 1024));
    cfg.receive_window(VarInt::from_u32(64 * 1024 * 1024));
    cfg.send_window(64 * 1024 * 1024);
    cfg.congestion_controller_factory(Arc::new(BbrConfig::default()));
    Arc::new(cfg)
}

/// QUIC transport listener & connector implementing `TurboTransport`.
pub struct QuicBackend {
    local_addr: SocketAddr,
    identity: TurboIdentityCert,
    server_endpoint: Endpoint,
    client_endpoint: Endpoint,
    accept_rx: Mutex<mpsc::Receiver<IncomingTransportSession>>,
    shutdown_tx: watch::Sender<bool>,
    accept_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for QuicBackend {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Ok(mut guard) = self.accept_task.try_lock()
            && let Some(h) = guard.take()
        {
            h.abort();
        }
        self.server_endpoint.close(VarInt::from_u32(0), b"shutdown");
        self.client_endpoint.close(VarInt::from_u32(0), b"shutdown");
    }
}

impl QuicBackend {
    /// Creates an active QUIC server/client endpoint pair bound on `bind_addr`.
    pub fn bind(bind_addr: SocketAddr, cert: TurboIdentityCert) -> Result<Arc<Self>> {
        let srv_tls = build_server_config(&cert, &[ALPN_QUIC_TURBO])?;
        let quic_srv = QuicServerConfig::try_from(srv_tls)
            .map_err(|e| anyhow!("invalid QUIC server TLS config: {e}"))?;
        let mut server_cfg = ServerConfig::with_crypto(Arc::new(quic_srv));
        server_cfg.transport_config(make_transport_config());

        let udp = bind_udp(bind_addr)?;
        let local_addr = udp.local_addr()?;
        let server_ep = Endpoint::new(
            EndpointConfig::default(),
            Some(server_cfg),
            udp,
            Arc::new(TokioRuntime),
        )?;

        let client_bind = SocketAddr::new(
            if bind_addr.is_ipv4() {
                IpAddr::V4(Ipv4Addr::UNSPECIFIED)
            } else {
                IpAddr::V6(std::net::Ipv6Addr::UNSPECIFIED)
            },
            0,
        );
        let client_ep = Endpoint::new(
            EndpointConfig::default(),
            None,
            bind_udp(client_bind)?,
            Arc::new(TokioRuntime),
        )?;

        let (accept_tx, accept_rx) = mpsc::channel::<IncomingTransportSession>(16);
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let server_ep_clone = server_ep.clone();
        let task = tokio::spawn(async move {
            loop {
                let next_incoming = tokio::select! {
                    biased;
                    _ = shutdown_rx.wait_for(|&stopped| stopped) => break,
                    incoming = server_ep_clone.accept() => incoming,
                };
                let Some(incoming) = next_incoming else {
                    break;
                };
                let tx = accept_tx.clone();
                tokio::spawn(async move {
                    let Ok(conn) = incoming.await else {
                        return;
                    };
                    let peer_addr = conn.remote_address();
                    let peer_cert_fp = conn.peer_identity().and_then(|any| {
                        any.downcast::<Vec<CertificateDer<'static>>>()
                            .ok()
                            .and_then(|certs| certs.first().map(|c| sha256_cert_fp(c.as_ref())))
                    });
                    let Ok((ctrl_send, mut ctrl_recv)) = conn.accept_bi().await else {
                        return;
                    };
                    let mut count_buf = [0u8; 2];
                    if ctrl_recv.read_exact(&mut count_buf).await.is_err() {
                        return;
                    }
                    let k = usize::from(u16::from_le_bytes(count_buf));
                    let mut indexed: Vec<(u16, BoxAsyncRead)> = Vec::with_capacity(k);
                    for _ in 0..k {
                        let Ok(mut recv) = conn.accept_uni().await else {
                            return;
                        };
                        let mut hdr = [0u8; 6];
                        if recv.read_exact(&mut hdr).await.is_err()
                            || &hdr[..4] != QUIC_STREAM_PREFACE
                        {
                            return;
                        }
                        let s_idx = u16::from_le_bytes([hdr[4], hdr[5]]);
                        indexed.push((s_idx, Box::new(recv)));
                    }
                    indexed.sort_by_key(|(idx, _)| *idx);
                    let data_streams = indexed.into_iter().map(|(_, s)| s).collect();
                    let ctrl = QuicCtrlStream {
                        recv: ctrl_recv,
                        send: ctrl_send,
                        _conn: conn,
                    };
                    let _ = tx
                        .send(IncomingTransportSession {
                            kind: TurboTransportKind::Quic,
                            peer_addr,
                            peer_cert_fp,
                            control: Box::new(ctrl),
                            data_streams,
                        })
                        .await;
                });
            }
        });

        Ok(Arc::new(Self {
            local_addr,
            identity: cert,
            server_endpoint: server_ep,
            client_endpoint: client_ep,
            accept_rx: Mutex::new(accept_rx),
            shutdown_tx,
            accept_task: Mutex::new(Some(task)),
        }))
    }
}

impl TurboTransport for QuicBackend {
    fn kind(&self) -> TurboTransportKind {
        TurboTransportKind::Quic
    }

    fn listen_addr(&self) -> SocketAddr {
        self.local_addr
    }

    fn accept_session(&self) -> BoxFuture<'_, Result<IncomingTransportSession>> {
        Box::pin(async move {
            let mut rx = self.accept_rx.lock().await;
            rx.recv()
                .await
                .ok_or_else(|| anyhow!("QUIC endpoint closed"))
        })
    }

    fn connect_session<'a>(
        &'a self,
        target: SocketAddr,
        expected_cert_fp: Option<&'a str>,
        streams: usize,
    ) -> BoxFuture<'a, Result<OutgoingTransportSession>> {
        Box::pin(async move {
            let tls_cfg =
                build_client_config(&self.identity, expected_cert_fp, &[ALPN_QUIC_TURBO])?;
            let quic_crypto = QuicClientConfig::try_from(tls_cfg)
                .map_err(|e| anyhow!("invalid QUIC client TLS config: {e}"))?;
            let mut client_cfg = ClientConfig::new(Arc::new(quic_crypto));
            client_cfg.transport_config(make_transport_config());

            let conn = self
                .client_endpoint
                .connect_with(client_cfg, target, "localhost")
                .context("QUIC connect_with")?
                .await
                .context("QUIC handshake failed")?;

            let peer_cert_fp = conn.peer_identity().and_then(|any| {
                any.downcast::<Vec<CertificateDer<'static>>>()
                    .ok()
                    .and_then(|certs| certs.first().map(|c| sha256_cert_fp(c.as_ref())))
            });

            let k = streams.clamp(1, 16);
            let (mut ctrl_send, ctrl_recv) = conn.open_bi().await?;
            ctrl_send.write_all(&(k as u16).to_le_bytes()).await?;

            let mut data_streams: Vec<BoxAsyncWrite> = Vec::with_capacity(k);
            for idx in 0..k {
                let mut uni = conn.open_uni().await?;
                let mut preface = [0u8; 6];
                preface[..4].copy_from_slice(QUIC_STREAM_PREFACE);
                preface[4..6].copy_from_slice(&(idx as u16).to_le_bytes());
                uni.write_all(&preface).await?;
                data_streams.push(Box::new(uni));
            }
            let ctrl = QuicCtrlStream {
                recv: ctrl_recv,
                send: ctrl_send,
                _conn: conn,
            };
            Ok(OutgoingTransportSession {
                kind: TurboTransportKind::Quic,
                peer_cert_fp,
                control: Box::new(ctrl),
                data_streams,
            })
        })
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let _ = self.shutdown_tx.send(true);
            self.server_endpoint.close(VarInt::from_u32(0), b"shutdown");
            self.client_endpoint.close(VarInt::from_u32(0), b"shutdown");
            let task = self.accept_task.lock().await.take();
            if let Some(h) = task {
                let _ = h.await;
            }
        })
    }
}
