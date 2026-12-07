use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::{Buf, BufMut, BytesMut};
use dashmap::DashMap;
use tokio::io::AsyncReadExt;
use tracing::{info, warn};
use wtransport::endpoint::IncomingSession;
use wtransport::stream::{RecvStream, SendStream};
use wtransport::{Endpoint, Identity, ServerConfig};

use crate::middleware::is_origin_allowed;
use crate::relay::{handle_peer_disconnect, handle_room_wire_inbound, join_room_peer, PeerRole};
use crate::signaling::error_json;
use crate::state::{AppState, WireMessage};

const FRAME_HELLO: u8 = 0x00;
const FRAME_TEXT: u8 = 0x01;
const FRAME_BINARY: u8 = 0x02;
const FRAME_CLOSE: u8 = 0x03;
const MAX_FRAME_LEN: usize = 2 * 1024 * 1024;
const WT_BURST_CAPACITY: f64 = 15.0;
const WT_REFILL_PER_SEC: f64 = 3.0;

struct IpBucket {
    tokens: f64,
    last: Instant,
}

fn allow_wt_ip(buckets: &DashMap<IpAddr, IpBucket>, ip: IpAddr) -> bool {
    if buckets.len() > 4096 {
        let now = Instant::now();
        buckets.retain(|_, b| now.duration_since(b.last) < Duration::from_secs(120));
    }

    let now = Instant::now();
    let mut entry = buckets.entry(ip).or_insert(IpBucket {
        tokens: WT_BURST_CAPACITY,
        last: now,
    });

    let elapsed = now.duration_since(entry.last).as_secs_f64();
    entry.last = now;
    entry.tokens = (entry.tokens + elapsed * WT_REFILL_PER_SEC).min(WT_BURST_CAPACITY);

    if entry.tokens >= 1.0 {
        entry.tokens -= 1.0;
        true
    } else {
        false
    }
}

pub async fn serve_webtransport(state: Arc<AppState>) {
    let identity = match (
        state.config.wt_cert_path.as_ref(),
        state.config.wt_key_path.as_ref(),
    ) {
        (Some(cert), Some(key)) => match Identity::load_pemfiles(cert, key).await {
            Ok(id) => {
                info!(
                    cert = %cert.display(),
                    port = state.config.wt_port,
                    "loaded PEM TLS identity for WebTransport server"
                );
                id
            }
            Err(err) => {
                warn!(
                    error = %err,
                    "failed loading WT_CERT_PATH/WT_KEY_PATH; falling back to self-signed identity"
                );
                match Identity::self_signed(["localhost", "127.0.0.1"]) {
                    Ok(id) => id,
                    Err(e) => {
                        warn!(error = ?e, "failed generating self-signed WebTransport cert");
                        return;
                    }
                }
            }
        },
        _ => match Identity::self_signed(["localhost", "127.0.0.1"]) {
            Ok(id) => {
                info!(
                    port = state.config.wt_port,
                    "using self-signed dev identity for WebTransport server"
                );
                id
            }
            Err(err) => {
                warn!(error = ?err, "failed generating self-signed WebTransport identity");
                return;
            }
        },
    };

    let server_config = ServerConfig::builder()
        .with_bind_default(state.config.wt_port)
        .with_identity(identity)
        .keep_alive_interval(Some(Duration::from_secs(5)))
        .build();

    let server = match Endpoint::server(server_config) {
        Ok(ep) => ep,
        Err(err) => {
            warn!(
                error = %err,
                port = state.config.wt_port,
                "failed binding WebTransport QUIC endpoint; continuing with WebSocket relay only"
            );
            return;
        }
    };

    info!(port = state.config.wt_port, "WebTransport HTTP/3 QUIC server listening");

    let rate_limiter = Arc::new(DashMap::<IpAddr, IpBucket>::new());

    loop {
        let incoming_session = server.accept().await;
        let state_clone = state.clone();
        let limiter_clone = rate_limiter.clone();
        tokio::spawn(async move {
            handle_wt_session(incoming_session, state_clone, limiter_clone).await;
        });
    }
}

fn parse_wt_path(raw_path: &str) -> Option<(String, PeerRole, bool, Option<String>)> {
    let (path, query) = raw_path.split_once('?').unwrap_or((raw_path, ""));
    let pin = path.strip_prefix("/wt/")?;
    if pin.contains('/') {
        return None;
    }

    let mut params = HashMap::<String, String>::new();
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            params.insert(k.to_string(), v.to_string());
        }
    }

    let role = PeerRole::parse(params.get("role")?.as_str())?;
    let reconnect = params
        .get("reconnect")
        .is_some_and(|v| v == "true" || v == "1");
    let peer_id = params.get("peer_id").cloned().filter(|s| !s.is_empty());

    Some((pin.to_string(), role, reconnect, peer_id))
}

async fn write_framed_wire(
    stream: &mut SendStream,
    msg: &WireMessage,
) -> Result<(), wtransport::error::StreamWriteError> {
    let buf = match msg {
        WireMessage::Text(text) => {
            let bytes = text.as_bytes();
            let mut buf = BytesMut::with_capacity(5 + bytes.len());
            buf.put_u8(FRAME_TEXT);
            buf.put_u32(bytes.len() as u32);
            buf.extend_from_slice(bytes);
            buf
        }
        WireMessage::Binary(bin) => {
            let mut buf = BytesMut::with_capacity(5 + bin.len());
            buf.put_u8(FRAME_BINARY);
            buf.put_u32(bin.len() as u32);
            buf.extend_from_slice(bin);
            buf
        }
        WireMessage::Close => {
            let mut buf = BytesMut::with_capacity(5);
            buf.put_u8(FRAME_CLOSE);
            buf.put_u32(0);
            buf
        }
    };
    stream.write_all(&buf).await?;
    Ok(())
}

async fn read_framed_wire(stream: &mut RecvStream, read_buf: &mut BytesMut) -> Option<WireMessage> {
    loop {
        while read_buf.len() < 5 {
            if stream.read_buf(read_buf).await.ok()? == 0 {
                return None;
            }
        }

        let kind = read_buf[0];
        let len = u32::from_be_bytes([read_buf[1], read_buf[2], read_buf[3], read_buf[4]]) as usize;
        if len > MAX_FRAME_LEN {
            return None;
        }

        let frame_total = 5usize.checked_add(len)?;
        if read_buf.capacity() < frame_total {
            read_buf.reserve(frame_total - read_buf.len());
        }
        while read_buf.len() < frame_total {
            if stream.read_buf(read_buf).await.ok()? == 0 {
                return None;
            }
        }

        read_buf.advance(5);
        let payload = read_buf.split_to(len).freeze();

        if kind == FRAME_CLOSE {
            return Some(WireMessage::Close);
        }

        if kind == FRAME_HELLO {
            continue;
        }

        return match kind {
            FRAME_TEXT => {
                let text = String::from_utf8(payload.to_vec()).ok()?;
                Some(WireMessage::Text(text))
            }
            FRAME_BINARY => Some(WireMessage::Binary(payload)),
            _ => None,
        };
    }
}

async fn handle_wt_session(
    incoming: IncomingSession,
    state: Arc<AppState>,
    rate_limiter: Arc<DashMap<IpAddr, IpBucket>>,
) {
    let remote_ip = incoming.remote_address().ip();
    if !allow_wt_ip(&rate_limiter, remote_ip) {
        incoming.refuse();
        return;
    }

    let Ok(session_request) = incoming.await else {
        return;
    };

    if !state.config.is_development {
        let allowed = session_request
            .origin()
            .is_some_and(|origin| is_origin_allowed(&state.config, origin));
        if !allowed {
            session_request.forbidden().await;
            return;
        }
    }

    let Some((pin, role, reconnect, peer_id)) = parse_wt_path(session_request.path()) else {
        session_request.forbidden().await;
        return;
    };

    let Ok(connection) = session_request.accept().await else {
        return;
    };

    let Ok((mut send_stream, mut recv_stream)) = connection.accept_bi().await else {
        return;
    };

    let joined = match join_room_peer(&state, &pin, role, reconnect, peer_id).await {
        Ok(j) => j,
        Err(code) => {
            let err_msg = WireMessage::Text(error_json(code));
            let _ = write_framed_wire(&mut send_stream, &err_msg).await;
            let _ = write_framed_wire(&mut send_stream, &WireMessage::Close).await;
            let _ = tokio::time::timeout(Duration::from_millis(500), send_stream.finish()).await;
            return;
        }
    };

    let crate::relay::JoinedPeer {
        room,
        peer_id: my_peer_id,
        gen: my_gen,
        mut rx,
    } = joined;

    let mut outbound_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            let is_close = matches!(msg, WireMessage::Close);
            if write_framed_wire(&mut send_stream, &msg).await.is_err() || is_close {
                break;
            }
        }
    });

    let state_for_read = state.clone();
    let pin_for_read = pin.clone();
    let room_for_read = room.clone();
    let peer_for_read = my_peer_id.clone();

    let mut inbound_task = tokio::spawn(async move {
        let mut read_buf = BytesMut::with_capacity(64 * 1024);
        while let Some(wire) = read_framed_wire(&mut recv_stream, &mut read_buf).await {
            if !handle_room_wire_inbound(
                &state_for_read,
                &pin_for_read,
                &room_for_read,
                role,
                &peer_for_read,
                wire,
            )
            .await
            {
                break;
            }
        }
    });

    tokio::select! {
        _ = &mut outbound_task => inbound_task.abort(),
        _ = &mut inbound_task => outbound_task.abort(),
    }

    handle_peer_disconnect(&state, &pin, &room, role, &my_peer_id, my_gen).await;
}
