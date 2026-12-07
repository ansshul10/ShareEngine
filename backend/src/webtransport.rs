use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::{Buf, Bytes, BytesMut};
use dashmap::DashMap;
use tokio::io::AsyncReadExt;
use tracing::{info, warn};
use wtransport::endpoint::IncomingSession;
use wtransport::quinn::{self, TransportConfig, VarInt};
use wtransport::stream::{RecvStream, SendStream};
use wtransport::{Endpoint, Identity, ServerConfig};

use crate::middleware::is_origin_allowed;
use crate::relay::{
    handle_peer_disconnect_lane, handle_room_wire_inbound_lane, join_room_lane, JoinedPeer,
    PeerRole,
};
use crate::signaling::error_json;
use crate::state::{AppState, Room, WireMessage};

const FRAME_HELLO: u8 = 0x00;
const FRAME_TEXT: u8 = 0x01;
const FRAME_BINARY: u8 = 0x02;
const FRAME_CLOSE: u8 = 0x03;
const MAX_FRAME_LEN: usize = 2 * 1024 * 1024;
const MAX_EXTRA_DATA_STREAMS_PER_SESSION: u8 = 4;
const WT_BURST_CAPACITY: f64 = 15.0;
const WT_REFILL_PER_SEC: f64 = 3.0;

pub(crate) fn build_tuned_quic_transport_config() -> TransportConfig {
    let mut cfg = TransportConfig::default();
    cfg.congestion_controller_factory(Arc::new(quinn::congestion::BbrConfig::default()));
    cfg.stream_receive_window(VarInt::from_u32(32 * 1024 * 1024));
    cfg.receive_window(VarInt::from_u32(64 * 1024 * 1024));
    cfg.send_window(64 * 1024 * 1024);
    cfg.keep_alive_interval(Some(Duration::from_secs(5)));
    cfg
}

#[inline]
pub(crate) fn encode_binary_frame_header(len: usize) -> [u8; 5] {
    let mut header = [0u8; 5];
    header[0] = FRAME_BINARY;
    header[1..5].copy_from_slice(&(len as u32).to_be_bytes());
    header
}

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
        .with_custom_transport(identity, build_tuned_quic_transport_config())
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

fn parse_wt_path(raw_path: &str) -> Option<(String, PeerRole, bool, Option<String>, u8)> {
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
    let lane = params
        .get("lane")
        .and_then(|v| v.parse::<u8>().ok())
        .unwrap_or(0);
    if lane > 4 {
        return None;
    }

    Some((pin.to_string(), role, reconnect, peer_id, lane))
}

async fn write_framed_wire(
    stream: &mut SendStream,
    msg: &WireMessage,
) -> Result<(), quinn::WriteError> {
    match msg {
        WireMessage::Text(text) => {
            let bytes = text.as_bytes();
            let mut header = [0u8; 5];
            header[0] = FRAME_TEXT;
            header[1..5].copy_from_slice(&(bytes.len() as u32).to_be_bytes());
            let mut chunks = [Bytes::copy_from_slice(&header), Bytes::copy_from_slice(bytes)];
            stream.quic_stream_mut().write_all_chunks(&mut chunks).await
        }
        WireMessage::Binary(bin) => {
            let header = encode_binary_frame_header(bin.len());
            let mut chunks = [Bytes::copy_from_slice(&header), bin.clone()];
            stream.quic_stream_mut().write_all_chunks(&mut chunks).await
        }
        WireMessage::Close => {
            stream
                .quic_stream_mut()
                .write_all(&[FRAME_CLOSE, 0, 0, 0, 0])
                .await
        }
    }
}

enum ReadFrame {
    Hello(Bytes),
    Wire(WireMessage),
}

async fn read_raw_frame(stream: &mut RecvStream, read_buf: &mut BytesMut) -> Option<ReadFrame> {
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

    match kind {
        FRAME_HELLO => Some(ReadFrame::Hello(payload)),
        FRAME_CLOSE => Some(ReadFrame::Wire(WireMessage::Close)),
        FRAME_TEXT => {
            let text = String::from_utf8(payload.to_vec()).ok()?;
            Some(ReadFrame::Wire(WireMessage::Text(text)))
        }
        FRAME_BINARY => Some(ReadFrame::Wire(WireMessage::Binary(payload))),
        _ => None,
    }
}

async fn read_framed_wire(stream: &mut RecvStream, read_buf: &mut BytesMut) -> Option<WireMessage> {
    loop {
        match read_raw_frame(stream, read_buf).await? {
            ReadFrame::Hello(_) => continue,
            ReadFrame::Wire(msg) => return Some(msg),
        }
    }
}

async fn run_wt_stream_bridge(
    state: Arc<AppState>,
    pin: String,
    room: Arc<Room>,
    role: PeerRole,
    peer_id: String,
    lane: u8,
    mut send_stream: SendStream,
    mut recv_stream: RecvStream,
    mut rx: tokio::sync::mpsc::Receiver<WireMessage>,
    mut read_buf: BytesMut,
    first_wire: Option<WireMessage>,
) {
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
    let peer_for_read = peer_id.clone();

    let mut inbound_task = tokio::spawn(async move {
        if let Some(initial) = first_wire {
            if !handle_room_wire_inbound_lane(
                &state_for_read,
                &pin_for_read,
                &room_for_read,
                role,
                &peer_for_read,
                lane,
                initial,
            )
            .await
            {
                return;
            }
        }
        while let Some(wire) = read_framed_wire(&mut recv_stream, &mut read_buf).await {
            if !handle_room_wire_inbound_lane(
                &state_for_read,
                &pin_for_read,
                &room_for_read,
                role,
                &peer_for_read,
                lane,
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

    let Some((pin, role, reconnect, peer_id, base_lane)) = parse_wt_path(session_request.path())
    else {
        session_request.forbidden().await;
        return;
    };

    let Ok(connection) = session_request.accept().await else {
        return;
    };

    let Ok((mut send_stream, recv_stream)) = connection.accept_bi().await else {
        return;
    };

    let joined = match join_room_lane(&state, &pin, role, reconnect, peer_id, base_lane).await {
        Ok(j) => j,
        Err(code) => {
            let err_msg = WireMessage::Text(error_json(code));
            let _ = write_framed_wire(&mut send_stream, &err_msg).await;
            let _ = write_framed_wire(&mut send_stream, &WireMessage::Close).await;
            let _ = tokio::time::timeout(Duration::from_millis(500), send_stream.finish()).await;
            return;
        }
    };

    let JoinedPeer {
        room,
        peer_id: my_peer_id,
        gen: my_gen,
        lane: my_lane,
        rx,
    } = joined;

    // Accept up to 4 parallel binary data streams per WebTransport session concurrently.
    let conn_extra = Arc::new(connection);
    let extra_accept_task = if !room.swarm_mode && room.room_type == "file" {
        let conn_clone = conn_extra.clone();
        let state_clone = state.clone();
        let pin_clone = pin.clone();
        let peer_base = my_peer_id.clone();
        Some(tokio::spawn(async move {
            let mut stream_tasks = tokio::task::JoinSet::new();
            let mut next_fallback_lane: u8 = if base_lane == 0 { 1 } else { 2 };
            for _ in 0..MAX_EXTRA_DATA_STREAMS_PER_SESSION {
                let Ok((mut extra_send, mut extra_recv)) = conn_clone.accept_bi().await else {
                    break;
                };
                let state_s = state_clone.clone();
                let pin_s = pin_clone.clone();
                let peer_s = peer_base.clone();
                let default_lane = next_fallback_lane.clamp(1, 4);
                next_fallback_lane = if next_fallback_lane >= 4 { 1 } else { next_fallback_lane + 1 };

                stream_tasks.spawn(async move {
                    let mut buf = BytesMut::with_capacity(64 * 1024);
                    let first = read_raw_frame(&mut extra_recv, &mut buf).await;
                    let (stream_lane, first_wire) = match first {
                        Some(ReadFrame::Hello(bytes)) => {
                            let l = bytes
                                .first()
                                .copied()
                                .filter(|&b| (1..=4).contains(&b))
                                .unwrap_or(default_lane);
                            (l, None)
                        }
                        Some(ReadFrame::Wire(w)) => (default_lane, Some(w)),
                        None => return,
                    };

                    let Ok(joined_lane) =
                        join_room_lane(&state_s, &pin_s, role, false, Some(peer_s), stream_lane)
                            .await
                    else {
                        let _ = write_framed_wire(&mut extra_send, &WireMessage::Close).await;
                        return;
                    };
                    run_wt_stream_bridge(
                        state_s.clone(),
                        pin_s.clone(),
                        joined_lane.room.clone(),
                        role,
                        joined_lane.peer_id.clone(),
                        joined_lane.lane,
                        extra_send,
                        extra_recv,
                        joined_lane.rx,
                        buf,
                        first_wire,
                    )
                    .await;
                    handle_peer_disconnect_lane(
                        &state_s,
                        &pin_s,
                        &joined_lane.room,
                        role,
                        &joined_lane.peer_id,
                        joined_lane.gen,
                        joined_lane.lane,
                    )
                    .await;
                });
            }
            while stream_tasks.join_next().await.is_some() {}
        }))
    } else {
        None
    };

    run_wt_stream_bridge(
        state.clone(),
        pin.clone(),
        room.clone(),
        role,
        my_peer_id.clone(),
        my_lane,
        send_stream,
        recv_stream,
        rx,
        BytesMut::with_capacity(64 * 1024),
        None,
    )
    .await;

    if let Some(task) = extra_accept_task {
        task.abort();
    }

    handle_peer_disconnect_lane(&state, &pin, &room, role, &my_peer_id, my_gen, my_lane).await;
}
