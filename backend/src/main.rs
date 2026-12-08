mod config;
mod middleware;
mod relay;
mod signaling;
mod state;
mod webtransport;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::serve::ListenerExt;
use axum::{Json, Router};
use serde::Serialize;
use tracing::{info, warn};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

use crate::config::Config;
use crate::middleware::{apply_ip_rate_limiter, build_cors_layer};
use crate::relay::{broadcast_to_receivers, send_to_sender, ws_handler};
use crate::signaling::{
    create_room, get_ice_servers, nearby_ws_handler, ControlMessage, ErrorResponse,
};
use crate::state::{tick_coarse_clock, AppState, WireMessage};

fn tune_accepted_tcp_socket(tcp_stream: &tokio::net::TcpStream) {
    let sock = socket2::SockRef::from(tcp_stream);
    let _ = sock.set_nodelay(true);
    let _ = sock.set_send_buffer_size(4 * 1024 * 1024);
    let _ = sock.set_recv_buffer_size(4 * 1024 * 1024);
}

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
    active_rooms: usize,
    nearby_groups: usize,
    outbound_bytes: u64,
    max_monthly_bytes: u64,
}

#[derive(Serialize)]
struct StatsResponse {
    active_rooms: usize,
    outbound_bytes_month: u64,
    cap_bytes: u64,
}

async fn health(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        service: "shareengine",
        active_rooms: state.rooms.len(),
        nearby_groups: state.nearby_groups.len(),
        outbound_bytes: state.current_outbound_bytes(),
        max_monthly_bytes: state.config.max_monthly_bytes,
    })
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let a_bytes = a.as_bytes();
    let b_bytes = b.as_bytes();
    if a_bytes.len() != b_bytes.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a_bytes.iter().zip(b_bytes.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_admin_token(headers: &HeaderMap) -> Option<&str> {
    if let Some(val) = headers.get("x-admin-token").and_then(|v| v.to_str().ok()) {
        return Some(val.trim());
    }
    if let Some(val) = headers.get("admin_token").and_then(|v| v.to_str().ok()) {
        return Some(val.trim());
    }
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = auth.trim();
        if let Some(token) = trimmed.strip_prefix("Bearer ") {
            return Some(token.trim());
        }
        if let Some(token) = trimmed.strip_prefix("bearer ") {
            return Some(token.trim());
        }
        return Some(trimmed);
    }
    None
}

async fn stats(headers: HeaderMap, State(state): State<Arc<AppState>>) -> impl IntoResponse {
    if let Some(expected) = state.config.admin_token.as_deref() {
        let provided = extract_admin_token(&headers);
        if !provided.is_some_and(|token| constant_time_eq(token, expected)) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(ErrorResponse {
                    error: "UNAUTHORIZED",
                }),
            )
                .into_response();
        }
    }

    Json(StatsResponse {
        active_rooms: state.rooms.len(),
        outbound_bytes_month: state.current_outbound_bytes(),
        cap_bytes: state.config.max_monthly_bytes,
    })
    .into_response()
}

pub fn build_app(state: Arc<AppState>) -> Router {
    let cors = build_cors_layer(&state.config);
    let room_routes = apply_ip_rate_limiter(
        Router::new().route("/api/room", post(create_room)),
        Duration::from_millis(500),
        10,
    );
    let ice_routes = apply_ip_rate_limiter(
        Router::new().route("/api/ice", get(get_ice_servers)),
        Duration::from_millis(500),
        10,
    );
    let ws_pin_routes = apply_ip_rate_limiter(
        Router::new().route("/ws/{pin}", get(ws_handler)),
        Duration::from_millis(167),
        30,
    );
    let nearby_routes = apply_ip_rate_limiter(
        Router::new().route("/ws/nearby", get(nearby_ws_handler)),
        Duration::from_millis(200),
        25,
    );
    let stats_routes = apply_ip_rate_limiter(
        Router::new().route("/api/stats", get(stats)),
        Duration::from_secs(1),
        5,
    );

    Router::new()
        .route("/health", get(health))
        .merge(room_routes)
        .merge(ice_routes)
        .merge(ws_pin_routes)
        .merge(nearby_routes)
        .merge(stats_routes)
        .with_state(state)
        .layer(cors)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with(tracing_subscriber::fmt::layer())
        .init();

    let config = Config::from_env();
    let port = config.port;
    let state = AppState::new(config);

    let reaper_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        let mut sweep_tick = false;
        loop {
            interval.tick().await;
            tick_coarse_clock();
            sweep_tick = !sweep_tick;
            if sweep_tick {
                continue;
            }
            let expired = reaper_state.sweep_expired_rooms();
            if !expired.is_empty() {
                let count = expired.len();
                for (_pin, room) in expired {
                    let notice = serde_json::to_string(&ControlMessage::RoomDestroyed {
                        reason: "ROOM_EXPIRED".to_string(),
                    })
                    .unwrap_or_default();
                    send_to_sender(&room, WireMessage::Text(notice.clone())).await;
                    broadcast_to_receivers(&room, WireMessage::Text(notice), None).await;
                    if let Ok(mut g) = room.sender_tx.write() {
                        *g = None;
                    }
                    room.clear_receivers();
                }
                info!(removed = count, "swept expired/idle rooms");
            }
        }
    });

    let persist_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        loop {
            interval.tick().await;
            persist_state.roll_month_if_needed();
            if let Err(err) = persist_state.save_usage_to_disk().await {
                warn!(error = %err, "failed to persist monthly outbound usage");
            }
        }
    });

    let shutdown_state = state.clone();
    if state.config.wt_enabled {
        let wt_state = state.clone();
        tokio::spawn(async move {
            crate::webtransport::serve_webtransport(wt_state).await;
        });
    }
    let app = build_app(state);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("failed to bind TCP listener")
        .tap_io(|tcp_stream| {
            tune_accepted_tcp_socket(tcp_stream);
        });

    info!("shareengine backend listening on {}", addr);

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .expect("server error");

    if let Err(err) = shutdown_state.save_usage_to_disk().await {
        warn!(error = %err, "failed to flush monthly outbound usage during shutdown");
    } else {
        info!(
            outbound_bytes = shutdown_state.current_outbound_bytes(),
            "flushed monthly outbound usage counter to disk"
        );
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }

    info!("shutdown signal received, draining connections");
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use futures_util::{SinkExt, StreamExt};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    async fn spawn_test_server(max_monthly_bytes: u64) -> (SocketAddr, Arc<AppState>) {
        let mut config = Config::from_env();
        config.max_monthly_bytes = max_monthly_bytes;
        config.reconnect_grace_secs = 2;
        config.usage_file_path = None;
        config.wt_enabled = false;
        spawn_test_server_with_config(config).await
    }

    async fn spawn_test_server_with_config(config: Config) -> (SocketAddr, Arc<AppState>) {
        use axum::serve::Listener;
        let state = AppState::new(config);
        let app = build_app(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .tap_io(|tcp_stream| {
                tune_accepted_tcp_socket(tcp_stream);
            });
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        (addr, state)
    }

    async fn http_post_room_opts(
        addr: SocketAddr,
        burn_after_read: bool,
        swarm_mode: bool,
        room_type: &str,
        password_protected: bool,
    ) -> String {
        let body = format!(
            r#"{{"burn_after_read":{burn_after_read},"swarm_mode":{swarm_mode},"room_type":"{room_type}","password_protected":{password_protected}}}"#
        );
        let req = format!(
            "POST /api/room HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await.unwrap();
        let json_part = resp.split("\r\n\r\n").nth(1).unwrap();
        let val: serde_json::Value = serde_json::from_str(json_part).unwrap();
        val["pin"].as_str().unwrap().to_string()
    }

    #[tokio::test]
    async fn room_creation_and_zero_copy_relay_burn_after_read() {
        let (addr, state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, true, false, "file", false).await;
        assert_eq!(pin.len(), 6);
        assert!(state.rooms.contains_key(&pin));

        let sender_url = format!("ws://{addr}/ws/{pin}?role=sender");
        let receiver_url = format!("ws://{addr}/ws/{pin}?role=receiver");

        let (mut sender_ws, _) = tokio_tungstenite::connect_async(&sender_url).await.unwrap();
        let meta = r#"{"type":"metadata","file_name":"sample.bin","file_size":5,"mime_type":"application/octet-stream","total_chunks":1,"burn_after_read":true}"#;
        sender_ws.send(WsMsg::Text(meta.into())).await.unwrap();

        let (mut receiver_ws, _) = tokio_tungstenite::connect_async(&receiver_url).await.unwrap();

        let rx_welcome = receiver_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(rx_welcome.contains("welcome"));
        let sender_notice = sender_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(sender_notice.contains("peer_joined"));
        let rx_meta = receiver_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(rx_meta.contains("sample.bin"));

        receiver_ws
            .send(WsMsg::Text(r#"{"type":"ready_to_receive"}"#.into()))
            .await
            .unwrap();
        let ready = sender_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(ready.contains("ready_to_receive"));

        let payload = Bytes::from_static(b"encrypted-chunk-bytes");
        sender_ws
            .send(WsMsg::Binary(payload.clone()))
            .await
            .unwrap();

        let forwarded = receiver_ws.next().await.unwrap().unwrap().into_data();
        assert_eq!(forwarded, payload);
        assert_eq!(state.current_outbound_bytes(), payload.len() as u64);

        receiver_ws
            .send(WsMsg::Text(r#"{"type":"transfer_complete"}"#.into()))
            .await
            .unwrap();
        let complete = sender_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(complete.contains("transfer_complete"));

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!state.rooms.contains_key(&pin));
    }

    #[tokio::test]
    async fn monthly_cap_blocks_excess_relay_frames() {
        let (addr, state) = spawn_test_server(10).await;
        let pin = http_post_room_opts(addr, false, false, "file", false).await;

        let (mut sender_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender"))
                .await
                .unwrap();
        let (mut receiver_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();

        let _ = receiver_ws.next().await; // welcome
        let _ = sender_ws.next().await; // peer_joined

        sender_ws
            .send(WsMsg::Binary(Bytes::from_static(b"12345678901")))
            .await
            .unwrap();

        let err_msg = receiver_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(err_msg.contains("MONTHLY_CAP_REACHED"));
        assert_eq!(state.current_outbound_bytes(), 0);
    }

    #[tokio::test]
    async fn webrtc_signaling_and_grace_period_resume() {
        let (addr, state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, false, false, "file", false).await;

        let (mut sender_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender"))
                .await
                .unwrap();
        let (mut receiver_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();

        let _ = receiver_ws.next().await; // welcome
        let _ = sender_ws.next().await; // peer_joined

        sender_ws
            .send(WsMsg::Text(r#"{"type":"webrtc_offer","sdp":"v=0..."}"#.into()))
            .await
            .unwrap();
        let offer = receiver_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(offer.contains("webrtc_offer"));

        receiver_ws.close(None).await.unwrap();
        let reconnecting = sender_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(reconnecting.contains("peer_reconnecting"));
        assert!(state.rooms.contains_key(&pin));

        let (mut receiver_ws2, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver&reconnect=true"))
                .await
                .unwrap();
        let _ = receiver_ws2.next().await; // welcome
        let rejoined = sender_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(rejoined.contains("peer_joined"));

        receiver_ws2
            .send(WsMsg::Text(r#"{"type":"resume_from","chunkIndex":15,"byteOffset":983040}"#.into()))
            .await
            .unwrap();
        let resume_msg = sender_ws.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(resume_msg.contains("resume_from"));
    }

    #[tokio::test]
    async fn nearby_lan_discovery_and_direct_invite() {
        let (addr, _state) = spawn_test_server(1_000_000).await;

        let (mut peer1, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/nearby"))
            .await
            .unwrap();
        let w1: serde_json::Value =
            serde_json::from_str(&peer1.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(w1["type"], "welcome");
        let _p1_empty = peer1.next().await.unwrap().unwrap();

        let (mut peer2, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/nearby"))
            .await
            .unwrap();
        let w2: serde_json::Value =
            serde_json::from_str(&peer2.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        let p2_id = w2["peer_id"].as_str().unwrap().to_string();

        let p1_list: serde_json::Value =
            serde_json::from_str(&peer1.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(p1_list["peers"].as_array().unwrap().len(), 1);
        assert_eq!(p1_list["peers"][0]["peer_id"], p2_id);

        let _ = peer2.next().await.unwrap().unwrap();

        let invite = format!(
            r#"{{"type":"invite","target_peer_id":"{p2_id}","pin":"482910","hash_key":"abc123","file_name":"demo.mp4","file_size":2048}}"#
        );
        peer1.send(WsMsg::Text(invite.into())).await.unwrap();

        let rx_invite: serde_json::Value =
            serde_json::from_str(&peer2.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(rx_invite["type"], "incoming_invite");
        assert_eq!(rx_invite["pin"], "482910");
        assert_eq!(rx_invite["file_name"], "demo.mp4");
    }

    #[tokio::test]
    async fn nearby_assigns_unique_non_browser_hardware_callsigns() {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;

        let (addr, _state) = spawn_test_server(1_000_000).await;
        let url = format!("ws://{addr}/ws/nearby");
        let chrome_win_ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
        let iphone_ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

        let mut names = std::collections::HashSet::new();
        let mut sockets = Vec::new();
        for i in 0..4 {
            let mut req = url.as_str().into_client_request().unwrap();
            let ua = if i == 3 { iphone_ua } else { chrome_win_ua };
            req.headers_mut()
                .insert("user-agent", ua.parse().unwrap());
            let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
            let welcome: serde_json::Value =
                serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            let name = welcome["device_name"].as_str().unwrap().to_string();
            for forbidden in ["CHROME", "SAFARI", "FIREFOX", "EDGE"] {
                assert!(
                    !name.contains(forbidden),
                    "device_name `{name}` unexpectedly exposed browser token `{forbidden}`"
                );
            }
            if i == 3 {
                assert!(name.ends_with(" · IPHONE"), "expected IPHONE suffix, got {name}");
            } else {
                assert!(name.ends_with(" · WINDOWS"), "expected WINDOWS suffix, got {name}");
            }
            assert!(names.insert(name.clone()), "duplicate device_name generated: {name}");
            sockets.push(ws);
        }
        assert_eq!(names.len(), 4);
    }

    #[tokio::test]
    async fn swarm_multi_receiver_targeted_signaling_and_fanout() {
        let (addr, _state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, false, true, "file", true).await;

        let (mut sender_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender"))
                .await
                .unwrap();
        sender_ws
            .send(WsMsg::Text(
                r#"{"type":"metadata","file_name":"swarm.bin","file_size":4,"mime_type":"application/octet-stream","total_chunks":1,"swarm_mode":true,"password_protected":true}"#.into(),
            ))
            .await
            .unwrap();

        let (mut rx1, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let w1: serde_json::Value =
            serde_json::from_str(&rx1.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        let rx1_id = w1["peer_id"].as_str().unwrap().to_string();
        assert_eq!(w1["swarm_mode"], true);
        let _ = rx1.next().await; // metadata
        let _ = sender_ws.next().await; // peer_joined
        let _ = sender_ws.next().await; // swarm_peer_joined

        let (mut rx2, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let w2: serde_json::Value =
            serde_json::from_str(&rx2.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        let rx2_id = w2["peer_id"].as_str().unwrap().to_string();
        assert_ne!(rx1_id, rx2_id);
        assert_eq!(w2["existing_peers"].as_array().unwrap()[0], rx1_id);
        let _ = rx2.next().await; // metadata

        // Targeted signaling from sender -> rx2 only
        let offer_rx2 = format!(
            r#"{{"type":"webrtc_offer","target_peer_id":"{rx2_id}","sdp":"offer-2"}}"#
        );
        sender_ws.send(WsMsg::Text(offer_rx2.into())).await.unwrap();

        let rx1_swarm_notice = rx1.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(rx1_swarm_notice.contains("swarm_peer_joined"));
        let rx2_offer = rx2.next().await.unwrap().unwrap().into_text().unwrap();
        assert!(rx2_offer.contains("offer-2"));

        // Zero-copy fanout binary chunk to both rx1 and rx2
        let payload = Bytes::from_static(b"test");
        sender_ws
            .send(WsMsg::Binary(payload.clone()))
            .await
            .unwrap();
        assert_eq!(rx1.next().await.unwrap().unwrap().into_data(), payload);
        assert_eq!(rx2.next().await.unwrap().unwrap().into_data(), payload);
    }

    #[tokio::test]
    async fn usage_persistence_restores_same_month_and_resets_new_month() {
        let dir = std::env::temp_dir().join(format!(
            "shareengine-usage-test-{}",
            std::process::id()
        ));
        let usage_path = dir.join("usage.json");
        let _ = std::fs::remove_dir_all(&dir);

        let mut config = Config::from_env();
        config.usage_file_path = Some(usage_path.clone());
        let state = AppState::new(config.clone());
        state.try_record_outbound(42_000).unwrap();
        state.save_usage_to_disk().await.unwrap();

        let restored = AppState::new(config.clone());
        assert_eq!(restored.current_outbound_bytes(), 42_000);

        // Stale previous month should reset cleanly to 0 on startup
        std::fs::write(
            &usage_path,
            r#"{"month":"2020-01","outbound_bytes":999999}"#,
        )
        .unwrap();
        let rolled_over = AppState::new(config);
        assert_eq!(rolled_over.current_outbound_bytes(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stats_endpoint_enforces_optional_admin_token_and_prod_cors() {
        let mut config = Config::from_env();
        config.usage_file_path = None;
        config.is_development = false;
        config.allowed_origins = vec!["https://shareengine.app".to_string()];
        config.admin_token = Some("secret-ops-token".to_string());

        let (addr, state) = spawn_test_server_with_config(config).await;
        state.try_record_outbound(1_234).unwrap();

        // Missing token -> 401
        let mut s1 = TcpStream::connect(addr).await.unwrap();
        s1.write_all(
            format!("GET /api/stats HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://localhost:5173\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .unwrap();
        let mut r1 = String::new();
        s1.read_to_string(&mut r1).await.unwrap();
        assert!(r1.starts_with("HTTP/1.1 401"));
        assert!(!r1.to_ascii_lowercase().contains("access-control-allow-origin: http://localhost:5173"));

        // Valid token + production origin -> 200 + allowed CORS header
        let mut s2 = TcpStream::connect(addr).await.unwrap();
        s2.write_all(
            format!(
                "GET /api/stats HTTP/1.1\r\nHost: {addr}\r\nOrigin: https://shareengine.app\r\nAuthorization: Bearer secret-ops-token\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        let mut r2 = String::new();
        s2.read_to_string(&mut r2).await.unwrap();
        assert!(r2.starts_with("HTTP/1.1 200"));
        assert!(r2.contains("access-control-allow-origin: https://shareengine.app"));
        let json_part = r2.split("\r\n\r\n").nth(1).unwrap();
        let val: serde_json::Value = serde_json::from_str(json_part).unwrap();
        assert_eq!(val["active_rooms"], 0);
        assert_eq!(val["outbound_bytes_month"], 1_234);
        assert_eq!(val["cap_bytes"], 9_500_000_000_000u64);
    }

    #[tokio::test]
    async fn rate_limiter_blocks_stats_and_ws_pin_floods() {
        let (addr, _state) = spawn_test_server(1_000_000).await;

        // Exceed /api/stats burst of 5
        let mut stats_statuses = Vec::new();
        for _ in 0..7 {
            let mut s = TcpStream::connect(addr).await.unwrap();
            s.write_all(
                format!("GET /api/stats HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
            let mut resp = String::new();
            s.read_to_string(&mut resp).await.unwrap();
            stats_statuses.push(resp.lines().next().unwrap_or("").to_string());
        }
        assert!(
            stats_statuses.iter().any(|line| line.starts_with("HTTP/1.1 429")),
            "expected HTTP 429 on /api/stats burst: {stats_statuses:?}"
        );

        // Exceed /ws/{pin} burst of 30
        let mut ws_rate_limited = false;
        for i in 0..35 {
            let pin = format!("{:06}", 100_000 + i);
            let res = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await;
            if let Err(tokio_tungstenite::tungstenite::Error::Http(resp)) = res {
                if resp.status().as_u16() == 429 {
                    ws_rate_limited = true;
                    break;
                }
            }
        }
        assert!(ws_rate_limited, "expected HTTP 429 when exceeding /ws/{{pin}} burst limit");
    }

    #[tokio::test]
    async fn swarm_allows_late_joiners_mesh_and_waits_all_receivers_for_burn() {
        let (addr, state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, true, true, "file", false).await;

        let (mut sender_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender"))
                .await
                .unwrap();

        let (mut rx1, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let w1: serde_json::Value =
            serde_json::from_str(&rx1.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        let rx1_id = w1["peer_id"].as_str().unwrap().to_string();
        assert_eq!(w1["sender_peer_id"], "sender");
        let _ = sender_ws.next().await; // peer_joined
        let _ = sender_ws.next().await; // swarm_peer_joined

        let (mut rx2, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let w2: serde_json::Value =
            serde_json::from_str(&rx2.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        let rx2_id = w2["peer_id"].as_str().unwrap().to_string();
        let _ = rx1.next().await; // swarm_peer_joined
        let _ = sender_ws.next().await; // peer_joined
        let _ = sender_ws.next().await; // swarm_peer_joined

        // Start streaming binary chunk -> sets streaming_started
        let payload = Bytes::from_static(b"chunk-0");
        sender_ws
            .send(WsMsg::Binary(payload.clone()))
            .await
            .unwrap();
        assert_eq!(rx1.next().await.unwrap().unwrap().into_data(), payload);
        assert_eq!(rx2.next().await.unwrap().unwrap().into_data(), payload);

        // v2.0: Late-joining receiver rx3 connects cleanly and learns existing_peers for mesh
        let (mut rx3, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let w3: serde_json::Value =
            serde_json::from_str(&rx3.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        let rx3_id = w3["peer_id"].as_str().unwrap().to_string();
        let existing = w3["existing_peers"].as_array().unwrap();
        assert!(existing.iter().any(|p| p == &rx1_id));
        assert!(existing.iter().any(|p| p == &rx2_id));
        assert_eq!(w3["sender_peer_id"], "sender");
        let _ = rx1.next().await; // swarm_peer_joined (rx3)
        let _ = rx2.next().await; // swarm_peer_joined (rx3)
        let _ = sender_ws.next().await; // peer_joined
        let _ = sender_ws.next().await; // swarm_peer_joined

        // Mesh chunk gossip & targeted request between receivers
        rx1.send(WsMsg::Text(
            format!(r#"{{"type":"have_chunk","target_peer_id":"{rx3_id}","chunks":[0]}}"#).into(),
        ))
        .await
        .unwrap();
        let have_msg: serde_json::Value =
            serde_json::from_str(&rx3.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(have_msg["type"], "have_chunk");
        assert_eq!(have_msg["from_peer_id"], rx1_id);

        rx3.send(WsMsg::Text(
            format!(r#"{{"type":"request_chunk","target_peer_id":"{rx1_id}","chunk_index":0}}"#)
                .into(),
        ))
        .await
        .unwrap();
        let req_msg: serde_json::Value =
            serde_json::from_str(&rx1.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(req_msg["type"], "request_chunk");
        assert_eq!(req_msg["from_peer_id"], rx3_id);

        // rx1 & rx2 complete first -> room remains active until rx3 also completes
        rx1.send(WsMsg::Text(r#"{"type":"transfer_complete"}"#.into()))
            .await
            .unwrap();
        let _ = sender_ws.next().await;
        rx2.send(WsMsg::Text(r#"{"type":"transfer_complete"}"#.into()))
            .await
            .unwrap();
        let _ = sender_ws.next().await;
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(state.rooms.contains_key(&pin));

        // rx3 completes -> burn_after_read removes the room cleanly
        rx3.send(WsMsg::Text(r#"{"type":"transfer_complete"}"#.into()))
            .await
            .unwrap();
        let _ = sender_ws.next().await; // transfer_complete
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!state.rooms.contains_key(&pin));
    }

    #[tokio::test]
    async fn ice_endpoint_returns_stun_and_ephemeral_hmac_turn() {
        let mut config = Config::from_env();
        config.usage_file_path = None;
        config.wt_enabled = false;
        config.turn_secret = Some("super-secret-turn-key".to_string());
        config.turn_urls = vec!["turn:turn.shareengine.app:3478?transport=udp".to_string()];

        let (addr, _state) = spawn_test_server_with_config(config).await;
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream
            .write_all(
                format!("GET /api/ice HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200"));
        let json_part = resp.split("\r\n\r\n").nth(1).unwrap();
        let val: serde_json::Value = serde_json::from_str(json_part).unwrap();
        let servers = val["iceServers"].as_array().unwrap();
        assert!(servers.len() >= 2);
        let turn_entry = servers
            .iter()
            .find(|s| s["username"].is_string())
            .expect("expected ephemeral HMAC TURN entry");
        assert!(turn_entry["credential"].is_string());
    }

    #[tokio::test]
    async fn room_ttl_and_max_downloads_destroy_room_when_exhausted() {
        let (addr, state) = spawn_test_server(1_000_000).await;
        let body = r#"{"burn_after_read":false,"swarm_mode":false,"room_type":"file","password_protected":false,"ttl_secs":300,"max_downloads":2}"#;
        let req = format!(
            "POST /api/room HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await.unwrap();
        let json_part = resp.split("\r\n\r\n").nth(1).unwrap();
        let created: serde_json::Value = serde_json::from_str(json_part).unwrap();
        let pin = created["pin"].as_str().unwrap().to_string();
        assert_eq!(created["ttl_secs"], 300);
        assert_eq!(created["max_downloads"], 2);

        let (mut sender_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender"))
                .await
                .unwrap();

        let (mut rx1, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let _ = rx1.next().await; // welcome
        let _ = sender_ws.next().await; // peer_joined

        rx1.send(WsMsg::Text(r#"{"type":"transfer_complete"}"#.into()))
            .await
            .unwrap();
        let _ = sender_ws.next().await; // transfer_complete
        rx1.close(None).await.unwrap();
        let _ = sender_ws.next().await; // peer_reconnecting (after rx1 leaves 1-to-1 room)
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(state.rooms.contains_key(&pin));

        let (mut rx2, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let _ = rx2.next().await; // welcome
        let _ = sender_ws.next().await; // peer_joined

        rx2.send(WsMsg::Text(r#"{"type":"transfer_complete"}"#.into()))
            .await
            .unwrap();
        let _ = sender_ws.next().await; // transfer_complete
        let destroyed: serde_json::Value =
            serde_json::from_str(&sender_ws.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(destroyed["type"], "room_destroyed");
        assert_eq!(destroyed["reason"], "MAX_DOWNLOADS_REACHED");
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(!state.rooms.contains_key(&pin));
    }

    #[tokio::test]
    async fn text_sync_room_supports_bidirectional_updates_and_burn() {
        let (addr, state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, false, false, "text", false).await;

        let (mut sender_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender"))
                .await
                .unwrap();
        let (mut rx_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let _ = rx_ws.next().await; // welcome
        let _ = sender_ws.next().await; // peer_joined

        // Receiver edits scratchpad -> Sender receives live update
        rx_ws
            .send(WsMsg::Text(
                r#"{"type":"text_sync_update","encrypted_text":"ciphertext-from-receiver"}"#.into(),
            ))
            .await
            .unwrap();
        let sender_got: serde_json::Value =
            serde_json::from_str(&sender_ws.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(sender_got["type"], "text_sync_update");
        assert_eq!(sender_got["encrypted_text"], "ciphertext-from-receiver");

        // Receiver triggers clear & burn -> room destroyed
        rx_ws
            .send(WsMsg::Text(r#"{"type":"text_room_clear","burn":true}"#.into()))
            .await
            .unwrap();
        let sender_clear: serde_json::Value =
            serde_json::from_str(&sender_ws.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(sender_clear["type"], "text_room_clear");
        let sender_destroyed: serde_json::Value =
            serde_json::from_str(&sender_ws.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(sender_destroyed["type"], "room_destroyed");
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(!state.rooms.contains_key(&pin));
    }

    #[tokio::test]
    async fn active_streaming_room_survives_ttl_when_heartbeats_touch() {
        let room = crate::state::Room::new(false, false, "file".to_string(), false, 1, None);
        room.expires_at
            .checked_sub(Duration::from_secs(10))
            .unwrap_or(room.expires_at);
        // Wait past 1s TTL on a non-streaming room vs streaming room
        tokio::time::sleep(Duration::from_millis(1050)).await;
        assert!(room.is_expired(), "waiting room should expire after ttl_secs");

        room.mark_streaming_started();
        room.touch();
        assert!(
            !room.is_expired(),
            "active transfer should not be killed by waiting TTL while heartbeats/chunks keep touching"
        );
        assert!(!room.is_idle(Duration::from_secs(10)));
    }

    #[tokio::test]
    async fn nearby_ws_route_enforces_ip_rate_limiter() {
        let (addr, _state) = spawn_test_server(1_000_000).await;
        let mut limited = false;
        for _ in 0..30 {
            let res = tokio_tungstenite::connect_async(format!("ws://{addr}/ws/nearby")).await;
            if let Err(tokio_tungstenite::tungstenite::Error::Http(resp)) = res {
                if resp.status().as_u16() == 429 {
                    limited = true;
                    break;
                }
            }
        }
        assert!(limited, "expected HTTP 429 when flooding /ws/nearby");
    }

    #[tokio::test]
    async fn multi_lane_ws_routes_one_to_one_and_records_outbound() {
        let (addr, state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, false, false, "file", false).await;

        let (mut sender_ctrl, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender&lane=0"))
                .await
                .unwrap();
        let (mut rx_ctrl, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver&lane=0"))
                .await
                .unwrap();
        let _ = rx_ctrl.next().await; // welcome
        let _ = sender_ctrl.next().await; // peer_joined

        let (mut sender_l1, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender&lane=1"))
                .await
                .unwrap();
        let (mut sender_l2, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender&lane=2"))
                .await
                .unwrap();
        let (mut rx_l1, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver&lane=1"))
                .await
                .unwrap();
        let (mut rx_l2, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver&lane=2"))
                .await
                .unwrap();

        tokio::time::sleep(Duration::from_millis(30)).await;

        let b1 = Bytes::from_static(b"lane-1-chunk-payload");
        let b2 = Bytes::from_static(b"lane-2-chunk-payload");
        sender_l1.send(WsMsg::Binary(b1.clone())).await.unwrap();
        sender_l2.send(WsMsg::Binary(b2.clone())).await.unwrap();

        assert_eq!(rx_l1.next().await.unwrap().unwrap().into_data(), b1);
        assert_eq!(rx_l2.next().await.unwrap().unwrap().into_data(), b2);
        assert_eq!(
            state.current_outbound_bytes(),
            (b1.len() + b2.len()) as u64,
            "multi-lane routing must deliver 1:1 without duplicating bytes across lanes"
        );

        // Closing extra lane 2 must NOT tear down the primary room or trigger disconnect
        rx_l2.close(None).await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(state.rooms.contains_key(&pin));

        // Sender lane 2 cleanly falls back to open lane 1 rather than dropping frames
        let b2_fallback = Bytes::from_static(b"lane-2-fallback-chunk");
        sender_l2
            .send(WsMsg::Binary(b2_fallback.clone()))
            .await
            .unwrap();
        assert_eq!(
            rx_l1.next().await.unwrap().unwrap().into_data(),
            b2_fallback
        );
    }

    #[tokio::test]
    async fn arc_swap_snapshot_and_coarse_clock_activity_work_lock_free() {
        let room = crate::state::Room::new(false, false, "file".to_string(), false, 60, None);
        assert!(room.receiver_snapshot().is_empty());

        let (tx, _rx) = tokio::sync::mpsc::channel(8);
        {
            let mut guard = room.receivers.write().unwrap();
            guard.insert(
                "rx-1".to_string(),
                crate::state::ReceiverSlot { tx, gen: 1 },
            );
            room.refresh_receivers_snapshot_locked(&guard);
        }
        assert_eq!(room.receiver_snapshot().len(), 1);
        room.touch();
        assert!(!room.is_idle(Duration::from_secs(10)));
    }

    #[tokio::test]
    async fn webtransport_bbr_config_and_binary_header_build_cleanly() {
        let _cfg = crate::webtransport::build_tuned_quic_transport_config();
        let hdr = crate::webtransport::encode_binary_frame_header(512 * 1024);
        assert_eq!(hdr[0], 0x02);
        assert_eq!(u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]), 512 * 1024);
    }

    #[tokio::test]
    async fn v2_2_frame_header_preserved_verbatim_across_ws_lanes() {
        let (addr, _state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, false, false, "file", false).await;

        let (mut s0, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender&lane=0"))
                .await
                .unwrap();
        let (mut r0, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver&lane=0"))
                .await
                .unwrap();
        let _ = r0.next().await;
        let _ = s0.next().await;

        let (mut s3, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender&lane=3"))
                .await
                .unwrap();
        let (mut r3, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver&lane=3"))
                .await
                .unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;

        // Construct v2.2 21-byte AAD frame header + 16-byte tag + 4-byte ciphertext
        let mut frame = Vec::with_capacity(41);
        frame.extend_from_slice(&42u32.to_be_bytes()); // chunkIndex = 42
        frame.extend_from_slice(&5_368_709_120u64.to_be_bytes()); // 5 GiB offset (BigUint64BE)
        frame.push(0x00); // FLAG_RAW
        frame.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]); // ivSalt
        frame.extend_from_slice(&[0xAA; 20]); // ciphertext + 16B GCM tag

        s3.send(WsMsg::Binary(Bytes::from(frame.clone())))
            .await
            .unwrap();
        let got = r3.next().await.unwrap().unwrap().into_data();
        assert_eq!(got.as_ref(), frame.as_slice());
        assert_eq!(u32::from_be_bytes(got[0..4].try_into().unwrap()), 42);
        assert_eq!(
            u64::from_be_bytes(got[4..12].try_into().unwrap()),
            5_368_709_120
        );
        assert_eq!(got[12], 0x00);
    }

    #[tokio::test]
    async fn v3_opaque_sealed_signaling_routes_verbatim() {
        let (addr, _state) = spawn_test_server(1_000_000).await;
        let pin = http_post_room_opts(addr, false, false, "file", false).await;

        let (mut sender_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=sender"))
                .await
                .unwrap();
        let (mut rx_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws/{pin}?role=receiver"))
                .await
                .unwrap();
        let _ = rx_ws.next().await; // welcome
        let _ = sender_ws.next().await; // peer_joined

        // Ensure opaque v3 ControlMessage::WebrtcOffer & IceCandidate deserialize cleanly and route intact
        let sealed_offer = serde_json::json!({
            "type": "webrtc_offer",
            "pcIndex": 0,
            "seq": 1,
            "sdp": "e2ee-v3",
            "sdp_enc": "iv-and-ciphertext-offer-b64url"
        });
        assert!(serde_json::from_value::<ControlMessage>(sealed_offer.clone()).is_ok());
        sender_ws
            .send(WsMsg::Text(sealed_offer.to_string().into()))
            .await
            .unwrap();
        let got_offer: serde_json::Value =
            serde_json::from_str(&rx_ws.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(got_offer["type"], "webrtc_offer");
        assert_eq!(got_offer["sdp"], "e2ee-v3");
        assert_eq!(got_offer["sdp_enc"], "iv-and-ciphertext-offer-b64url");

        let sealed_cand = serde_json::json!({
            "type": "ice_candidate",
            "pcIndex": 1,
            "seq": 2,
            "cand_enc": "iv-and-ciphertext-cand-b64url"
        });
        assert!(serde_json::from_value::<ControlMessage>(sealed_cand.clone()).is_ok());
        rx_ws
            .send(WsMsg::Text(sealed_cand.to_string().into()))
            .await
            .unwrap();
        let got_cand: serde_json::Value =
            serde_json::from_str(&sender_ws.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(got_cand["type"], "ice_candidate");
        assert!(got_cand.get("candidate").is_none());
        assert_eq!(got_cand["cand_enc"], "iv-and-ciphertext-cand-b64url");
    }
}
