//! Unified dual-backend transport trait (`MultiTcpTls` primary + `Quic` fallback).

pub mod quic;
pub mod tcp_tls;

use anyhow::Result;
use se_proto::TurboTransportKind;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use tokio::io::{AsyncRead, AsyncWrite};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type BoxAsyncRead = Box<dyn AsyncRead + Unpin + Send>;
pub type BoxAsyncWrite = Box<dyn AsyncWrite + Unpin + Send>;
pub type BoxBidiStream = Box<dyn BidiStream + Send>;

pub trait BidiStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> BidiStream for T {}

/// Established authenticated transport session containing a reliable ordered control channel
/// and `K` parallel binary data streams.
pub struct IncomingTransportSession {
    pub kind: TurboTransportKind,
    pub peer_addr: SocketAddr,
    pub peer_cert_fp: Option<String>,
    pub control: BoxBidiStream,
    pub data_streams: Vec<BoxAsyncRead>,
}

/// Outgoing authenticated transport session initiated by a sender.
pub struct OutgoingTransportSession {
    pub kind: TurboTransportKind,
    pub peer_cert_fp: Option<String>,
    pub control: BoxBidiStream,
    pub data_streams: Vec<BoxAsyncWrite>,
}

/// Transport abstraction allowing identical framing/pipeline code over `tokio-rustls` TCP
/// and `quinn` QUIC.
pub trait TurboTransport: Send + Sync {
    fn kind(&self) -> TurboTransportKind;
    fn listen_addr(&self) -> SocketAddr;
    fn accept_session(&self) -> BoxFuture<'_, Result<IncomingTransportSession>>;
    fn connect_session<'a>(
        &'a self,
        target: SocketAddr,
        expected_cert_fp: Option<&'a str>,
        streams: usize,
    ) -> BoxFuture<'a, Result<OutgoingTransportSession>>;
    fn shutdown(&self) -> BoxFuture<'_, ()>;
}
