pub mod config;
pub mod rooms;
pub mod state;

use axum::extract::State;
use axum::extract::connect_info::ConnectInfo;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use rooms::{derive_ip_hmac, derive_network_room_keys, resolve_client_ip};
use se_proto::{ClientMessage, PROTOCOL_VERSION, PeerInfo, ServerMessage};
use serde_json::json;
use state::{AppState, ConnCommand, MAX_MESSAGE_BYTES, RATE_LIMIT_MSG_PER_SEC, TokenBucket};
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(20);
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/ws", get(ws_handler))
        .route("/healthz", get(healthz_handler))
        .route("/metrics", get(metrics_handler))
        .with_state(state)
}

async fn healthz_handler() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok" }))
}

async fn metrics_handler(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer_addr): ConnectInfo<SocketAddr>,
) -> Response {
    if state.config.metrics_loopback_only && !peer_addr.ip().is_loopback() {
        return (StatusCode::FORBIDDEN, "metrics restricted to loopback").into_response();
    }
    (
        StatusCode::OK,
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        state.render_prometheus_metrics(),
    )
        .into_response()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer_addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let origin = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    if !state.config.is_origin_allowed(origin) {
        return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
    }

    let client_ip = resolve_client_ip(
        peer_addr.ip(),
        &headers,
        state.config.trust_cf,
        &state.config.cf_cidrs,
    );
    let ip_hmac = derive_ip_hmac(&state.config.room_secret, client_ip);
    if !state.try_acquire_ip_slot(&ip_hmac) {
        return (StatusCode::TOO_MANY_REQUESTS, "too many connections").into_response();
    }
    let net_rooms = derive_network_room_keys(&state.config.room_secret, client_ip);

    ws.max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state, ip_hmac, net_rooms))
}

async fn handle_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    ip_hmac: String,
    net_rooms: Vec<String>,
) {
    state
        .metrics
        .active_connections
        .fetch_add(1, Ordering::Relaxed);
    state
        .metrics
        .connections_total
        .fetch_add(1, Ordering::Relaxed);

    let session_id = state.allocate_session_id();
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (cmd_tx, mut cmd_rx) = mpsc::channel::<ConnCommand>(64);

    let mut registered_device_id: Option<String> = None;
    let mut bucket = TokenBucket::new(RATE_LIMIT_MSG_PER_SEC, RATE_LIMIT_MSG_PER_SEC);
    let mut ping_interval = tokio::time::interval(HEARTBEAT_INTERVAL);
    ping_interval.tick().await;
    let mut last_activity = Instant::now();

    loop {
        tokio::select! {
            _ = ping_interval.tick() => {
                if last_activity.elapsed() > IDLE_TIMEOUT {
                    let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                        code: 1001,
                        reason: "idle timeout".into(),
                    }))).await;
                    break;
                }
                if ws_tx.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            Some(cmd) = cmd_rx.recv() => {
                match cmd {
                    ConnCommand::Send(msg) => {
                        if let Ok(json_text) = serde_json::to_string(&msg)
                            && ws_tx.send(Message::Text(json_text.into())).await.is_err()
                        {
                            break;
                        }
                    }
                    ConnCommand::Replaced => {
                        let err = ServerMessage::Error {
                            code: "replaced".into(),
                            message: "newer connection opened for this deviceId".into(),
                        };
                        if let Ok(json_text) = serde_json::to_string(&err) {
                            let _ = ws_tx.send(Message::Text(json_text.into())).await;
                        }
                        let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                            code: 4001,
                            reason: "replaced".into(),
                        }))).await;
                        break;
                    }
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        last_activity = Instant::now();
                        if text.len() > MAX_MESSAGE_BYTES {
                            let _ = send_error(&mut ws_tx, "message_too_large", "message exceeds 8 KiB").await;
                            break;
                        }
                        if !bucket.try_consume(1.0) {
                            state.metrics.rate_limited_total.fetch_add(1, Ordering::Relaxed);
                            let _ = send_error(&mut ws_tx, "rate_limited", "rate limit exceeded").await;
                            continue;
                        }
                        let parsed = match serde_json::from_str::<ClientMessage>(&text) {
                            Ok(m) => m,
                            Err(_) => {
                                let _ = send_error(&mut ws_tx, "bad_message", "invalid signaling payload").await;
                                continue;
                            }
                        };
                        handle_client_message(
                            parsed,
                            &state,
                            &session_id,
                            &ip_hmac,
                            &net_rooms,
                            &cmd_tx,
                            &mut ws_tx,
                            &mut registered_device_id,
                        ).await;
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Ping(_))) => {
                        last_activity = Instant::now();
                    }
                    Some(Ok(Message::Binary(_))) => {
                        last_activity = Instant::now();
                        let _ = send_error(&mut ws_tx, "unsupported_binary", "JSON text frames only").await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
        }
    }

    if let Some(dev_id) = registered_device_id {
        state.unregister_if_current(&dev_id, &session_id);
    }
    state.release_ip_slot(&ip_hmac);
    state
        .metrics
        .active_connections
        .fetch_sub(1, Ordering::Relaxed);
}

#[allow(clippy::too_many_arguments)]
async fn handle_client_message(
    msg: ClientMessage,
    state: &Arc<AppState>,
    session_id: &str,
    ip_hmac: &str,
    net_rooms: &[String],
    cmd_tx: &mpsc::Sender<ConnCommand>,
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    registered_device_id: &mut Option<String>,
) {
    match msg {
        ClientMessage::Hello {
            v,
            device_id,
            name,
            kind,
            browser,
            caps,
            pub_key,
        } => {
            if v != PROTOCOL_VERSION || device_id.trim().is_empty() || device_id.len() > 128 {
                let _ = send_error(ws_tx, "invalid_hello", "invalid version or deviceId").await;
                return;
            }
            if let Some(prev) = registered_device_id.take() {
                state.unregister_if_current(&prev, session_id);
            }
            let info = PeerInfo {
                device_id: device_id.clone(),
                name: name.chars().take(64).collect(),
                kind,
                browser: browser.chars().take(48).collect(),
                caps,
                pub_key,
            };
            let peers = state.register_peer(
                session_id.to_string(),
                info,
                ip_hmac.to_string(),
                net_rooms.to_vec(),
                cmd_tx.clone(),
            );
            *registered_device_id = Some(device_id);
            let welcome = ServerMessage::Welcome {
                session_id: session_id.to_string(),
                peers,
            };
            let _ = send_server_msg(ws_tx, &welcome).await;
        }
        ClientMessage::Ping => {}
        ClientMessage::CodeCreate => {
            let Some(dev_id) = registered_device_id.as_deref() else {
                let _ = send_error(ws_tx, "unregistered", "send hello first").await;
                return;
            };
            if !state.check_code_rate_limit(&format!("create:{ip_hmac}"))
                || !state.check_code_rate_limit(&format!("create_dev:{dev_id}"))
            {
                state
                    .metrics
                    .rate_limited_total
                    .fetch_add(1, Ordering::Relaxed);
                let _ = send_error(ws_tx, "rate_limited", "too many code creation requests").await;
                return;
            }
            match state.create_manual_code(dev_id) {
                Ok((code, expires_at)) => {
                    let _ = send_server_msg(ws_tx, &ServerMessage::CodeIssued { code, expires_at })
                        .await;
                }
                Err(code) => {
                    let _ = send_error(ws_tx, code, "failed to create manual room").await;
                }
            }
        }
        ClientMessage::CodeJoin { code } => {
            let Some(dev_id) = registered_device_id.as_deref() else {
                let _ = send_error(ws_tx, "unregistered", "send hello first").await;
                return;
            };
            if !state.check_code_rate_limit(&format!("join:{ip_hmac}"))
                || !state.check_code_rate_limit(&format!("join_dev:{dev_id}"))
            {
                state
                    .metrics
                    .rate_limited_total
                    .fetch_add(1, Ordering::Relaxed);
                let _ = send_error(ws_tx, "rate_limited", "too many room join attempts").await;
                return;
            }
            match state.join_manual_code(dev_id, &code) {
                Ok((peers, expires_at)) => {
                    for peer in peers {
                        let _ = send_server_msg(ws_tx, &ServerMessage::PeerJoined { peer }).await;
                    }
                    let _ = send_server_msg(
                        ws_tx,
                        &ServerMessage::CodeIssued {
                            code: code.trim().to_string(),
                            expires_at,
                        },
                    )
                    .await;
                }
                Err(err_code) => {
                    let _ =
                        send_error(ws_tx, err_code, "room code invalid, expired, or full").await;
                }
            }
        }
        ClientMessage::Signal { to, payload } => {
            let Some(dev_id) = registered_device_id.as_deref() else {
                let _ = send_error(ws_tx, "unregistered", "send hello first").await;
                return;
            };
            if !state.relay_signal(dev_id, &to, payload) {
                let _ =
                    send_error(ws_tx, "peer_unreachable", "target peer not in shared room").await;
            }
        }
    }
}

async fn send_server_msg(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    msg: &ServerMessage,
) -> Result<(), ()> {
    let text = serde_json::to_string(msg).map_err(|_| ())?;
    ws_tx.send(Message::Text(text.into())).await.map_err(|_| ())
}

async fn send_error(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    code: &str,
    message: &str,
) -> Result<(), ()> {
    send_server_msg(
        ws_tx,
        &ServerMessage::Error {
            code: code.to_string(),
            message: message.to_string(),
        },
    )
    .await
}
