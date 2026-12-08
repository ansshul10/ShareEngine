use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket};
use axum::extract::{ConnectInfo, Extension, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::config::{MAX_DOWNLOADS_CAP, MAX_TTL_SECS, MIN_TTL_SECS};
use crate::state::{AppState, NearbyPeerInfo};

fn default_room_type() -> String {
    "file".to_string()
}

#[derive(Debug, Deserialize, Default)]
pub struct CreateRoomRequest {
    #[serde(default)]
    pub burn_after_read: bool,
    #[serde(default)]
    pub swarm_mode: bool,
    #[serde(default = "default_room_type")]
    pub room_type: String,
    #[serde(default)]
    pub password_protected: bool,
    #[serde(default)]
    pub ttl_secs: Option<u64>,
    #[serde(default)]
    pub max_downloads: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct CreateRoomResponse {
    pub pin: String,
    pub monthly_cap_reached: bool,
    pub swarm_mode: bool,
    pub room_type: String,
    pub password_protected: bool,
    pub ttl_secs: u64,
    pub max_downloads: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IceServerEntry {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IceConfigResponse {
    pub ice_servers: Vec<IceServerEntry>,
    pub turn_enabled: bool,
    pub ttl_secs: u64,
}

#[derive(Debug, Serialize)]
pub struct ErrorResponse {
    pub error: &'static str,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlMessage {
    Metadata {
        #[serde(default)]
        file_name: String,
        #[serde(default)]
        file_size: u64,
        #[serde(default)]
        mime_type: String,
        #[serde(default)]
        total_chunks: u32,
        #[serde(default)]
        burn_after_read: bool,
        #[serde(default)]
        swarm_mode: bool,
        #[serde(default = "default_room_type")]
        room_type: String,
        #[serde(default)]
        password_protected: bool,
        #[serde(default)]
        password_salt: Option<String>,
        #[serde(default)]
        wrapped_key: Option<String>,
        #[serde(default)]
        encrypted_text: Option<String>,
        #[serde(default)]
        is_folder_zip: bool,
    },
    Welcome {
        peer_id: String,
        swarm_mode: bool,
        existing_peers: Vec<String>,
        #[serde(default)]
        sender_peer_id: String,
    },
    RoomDestroyed {
        reason: String,
    },
    TextSyncUpdate {
        encrypted_text: String,
        #[serde(default)]
        updated_at: u64,
        #[serde(default)]
        from_peer_id: Option<String>,
    },
    TextRoomClear {
        #[serde(default)]
        burn: bool,
        #[serde(default)]
        from_peer_id: Option<String>,
    },
    HaveChunk {
        #[serde(default)]
        chunks: Vec<u32>,
        #[serde(default)]
        from_peer_id: Option<String>,
        #[serde(default)]
        target_peer_id: Option<String>,
    },
    RequestChunk {
        chunk_index: u32,
        #[serde(default)]
        from_peer_id: Option<String>,
        #[serde(default)]
        target_peer_id: Option<String>,
    },
    PqPublicKey {
        pq_public_key: String,
        #[serde(default)]
        from_peer_id: Option<String>,
        #[serde(default)]
        target_peer_id: Option<String>,
    },
    PqCiphertext {
        pq_ciphertext: String,
        #[serde(default)]
        from_peer_id: Option<String>,
        #[serde(default)]
        target_peer_id: Option<String>,
    },
    Pause,
    Resume,
    QueueManifest {
        files: serde_json::Value,
    },
    QueueSelect {
        file_ids: Vec<String>,
        #[serde(default)]
        stealth: bool,
    },
    PeerJoined {
        role: String,
        #[serde(default)]
        peer_id: String,
    },
    SwarmPeerJoined {
        peer_id: String,
        existing_peers: Vec<String>,
        peer_count: usize,
    },
    SwarmPeerLeft {
        peer_id: String,
        peer_count: usize,
    },
    PeerReconnecting {
        role: String,
        grace_secs: u64,
        #[serde(default)]
        peer_id: String,
    },
    PeerDisconnected {
        role: String,
    },
    ReadyToReceive {
        #[serde(default)]
        stealth: bool,
        #[serde(default)]
        from_peer_id: Option<String>,
    },
    ResumeFrom {
        #[serde(alias = "chunkIndex")]
        chunk_index: u32,
        #[serde(default, alias = "byteOffset")]
        byte_offset: Option<u64>,
        #[serde(default)]
        from_peer_id: Option<String>,
    },
    Eof {
        total_chunks: u32,
        #[serde(default)]
        final_file_size: Option<u64>,
        #[serde(default)]
        blake3: Option<String>,
    },
    StreamingStarted,
    Heartbeat,
    TransferComplete,
    WebrtcOffer {
        #[serde(default)]
        sdp: Option<String>,
        #[serde(default)]
        sdp_enc: Option<String>,
        #[serde(default)]
        target_peer_id: Option<String>,
        #[serde(default)]
        from_peer_id: Option<String>,
    },
    WebrtcAnswer {
        #[serde(default)]
        sdp: Option<String>,
        #[serde(default)]
        sdp_enc: Option<String>,
        #[serde(default)]
        target_peer_id: Option<String>,
        #[serde(default)]
        from_peer_id: Option<String>,
    },
    IceCandidate {
        #[serde(default)]
        candidate: Option<serde_json::Value>,
        #[serde(default)]
        cand_enc: Option<String>,
        #[serde(default)]
        target_peer_id: Option<String>,
        #[serde(default)]
        from_peer_id: Option<String>,
    },
    Error {
        error: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum NearbyInbound {
    #[serde(alias = "direct_invite")]
    Invite {
        target_peer_id: String,
        pin: String,
        hash_key: String,
        #[serde(default)]
        file_name: String,
        #[serde(default)]
        file_size: u64,
    },
    Ping,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum NearbyOutbound {
    Welcome {
        peer_id: String,
        device_name: String,
    },
    Peers {
        peers: Vec<NearbyPeerInfo>,
    },
    IncomingInvite {
        from_peer_id: String,
        from_device_name: String,
        pin: String,
        hash_key: String,
        file_name: String,
        file_size: u64,
    },
    Error {
        error: String,
    },
}

pub fn is_valid_pin(pin: &str) -> bool {
    pin.len() == 6 && pin.bytes().all(|b| b.is_ascii_digit())
}

pub fn error_json(code: &str) -> String {
    serde_json::to_string(&ControlMessage::Error {
        error: code.to_string(),
        code: None,
        message: None,
    })
    .unwrap_or_else(|_| format!(r#"{{"type":"error","error":"{code}"}}"#))
}

pub fn detailed_error_json(code: &str, message: &str) -> String {
    serde_json::to_string(&ControlMessage::Error {
        error: code.to_string(),
        code: Some(code.to_string()),
        message: Some(message.to_string()),
    })
    .unwrap_or_else(|_| {
        format!(r#"{{"type":"error","error":"{code}","code":"{code}","message":"{message}"}}"#)
    })
}

pub async fn create_room(
    State(state): State<Arc<AppState>>,
    payload: Option<Json<CreateRoomRequest>>,
) -> Result<Json<CreateRoomResponse>, (StatusCode, Json<ErrorResponse>)> {
    let monthly_cap_reached = state.current_outbound_bytes() >= state.config.max_monthly_bytes;
    let req = payload.map(|p| p.0).unwrap_or_default();
    let room_type = if req.room_type == "text" {
        "text".to_string()
    } else {
        "file".to_string()
    };

    let ttl_secs = req
        .ttl_secs
        .unwrap_or(state.config.default_ttl_secs)
        .clamp(MIN_TTL_SECS, MAX_TTL_SECS);

    let max_downloads = match req.max_downloads {
        Some(n) => Some(n.clamp(1, MAX_DOWNLOADS_CAP)),
        None if req.burn_after_read && !req.swarm_mode => Some(1),
        None => None,
    };

    match state.create_room(
        req.burn_after_read,
        req.swarm_mode,
        room_type.clone(),
        req.password_protected,
        ttl_secs,
        max_downloads,
    ) {
        Some(pin) => Ok(Json(CreateRoomResponse {
            pin,
            monthly_cap_reached,
            swarm_mode: req.swarm_mode,
            room_type,
            password_protected: req.password_protected,
            ttl_secs,
            max_downloads,
        })),
        None => Err((
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ErrorResponse {
                error: "ROOM_CAPACITY_EXCEEDED",
            }),
        )),
    }
}

#[derive(Debug, Deserialize)]
struct CloudflareIcePayload {
    #[serde(rename = "iceServers", default)]
    ice_servers: Vec<IceServerEntry>,
}

pub async fn get_ice_servers(State(state): State<Arc<AppState>>) -> Json<IceConfigResponse> {
    const TURN_TTL_SECS: u64 = 3600;
    let mut ice_servers = vec![IceServerEntry {
        urls: vec![
            "stun:stun.l.google.com:19302".to_string(),
            "stun:stun.cloudflare.com:3478".to_string(),
        ],
        username: None,
        credential: None,
    }];
    let mut turn_enabled = false;

    if let Some(secret) = state.config.turn_secret.as_deref() {
        if !state.config.turn_urls.is_empty() {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let expiry = now.saturating_add(TURN_TTL_SECS);
            let nonce: u32 = rand::rng().random();
            let username = format!("{expiry}:{nonce:08x}");
            let mac = hmac_sha1::hmac_sha1(secret.as_bytes(), username.as_bytes());
            let credential = BASE64_STANDARD.encode(mac);

            ice_servers.push(IceServerEntry {
                urls: state.config.turn_urls.clone(),
                username: Some(username),
                credential: Some(credential),
            });
            turn_enabled = true;
        }
    } else if let (Some(token_id), Some(api_token)) = (
        state.config.cloudflare_turn_token_id.as_deref(),
        state.config.cloudflare_turn_api_token.as_deref(),
    ) {
        let url = format!(
            "https://rtc.live.cloudflare.com/v1/turn/keys/{token_id}/credentials/generate-ice-servers"
        );
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build();
        if let Ok(http) = client {
            match http
                .post(url)
                .bearer_auth(api_token)
                .json(&serde_json::json!({ "ttl": TURN_TTL_SECS }))
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(parsed) = resp.json::<CloudflareIcePayload>().await {
                        if !parsed.ice_servers.is_empty() {
                            ice_servers.extend(parsed.ice_servers);
                            turn_enabled = true;
                        }
                    }
                }
                Ok(resp) => {
                    warn!(status = %resp.status(), "cloudflare TURN credential endpoint returned non-2xx");
                }
                Err(err) => {
                    warn!(error = %err, "failed to request Cloudflare TURN ICE servers; falling back to STUN");
                }
            }
        }
    }

    Json(IceConfigResponse {
        ice_servers,
        turn_enabled,
        ttl_secs: TURN_TTL_SECS,
    })
}

pub async fn nearby_ws_handler(
    headers: HeaderMap,
    connect_info: Option<Extension<ConnectInfo<SocketAddr>>>,
    State(state): State<Arc<AppState>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    let ip_key = extract_public_ip(&headers, connect_info.as_ref().map(|c| c.0 .0));
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    ws.max_message_size(64 * 1024)
        .on_upgrade(move |socket| handle_nearby_socket(socket, ip_key, user_agent, state))
}

fn extract_public_ip(headers: &HeaderMap, peer_addr: Option<SocketAddr>) -> String {
    // Prefer Caddy-supplied X-Forwarded-For / X-Real-IP headers before falling back.
    let from_xff = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.split(',')
                .next_back()
                .and_then(|part| part.trim().parse::<IpAddr>().ok())
        });

    let from_xri = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<IpAddr>().ok());

    let from_cf = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<IpAddr>().ok());

    let ip = from_xff
        .or(from_xri)
        .or(from_cf)
        .or_else(|| peer_addr.map(|a| a.ip()));

    match ip {
        Some(addr) => {
            let canonical = addr.to_canonical();
            if canonical.is_loopback() {
                "127.0.0.1".to_string()
            } else {
                canonical.to_string()
            }
        }
        None => "127.0.0.1".to_string(),
    }
}

const NEARBY_CALLSIGNS: &[&str] = &[
    "APEX", "ATLAS", "BOLT", "CIPHER", "COBALT", "COMET",
    "DELTA", "DRIFT", "ECHO", "EMBER", "FALCON", "FLUX",
    "HORIZON", "IGNITE", "ION", "KINETIC", "LYNX", "MERCURY",
    "METEOR", "NEBULA", "NEXUS", "NITRO", "NOVA", "ORBIT",
    "ORION", "PHANTOM", "PRISM", "PULSE", "QUARTZ", "RAPTOR",
    "SIGNAL", "SPARK", "STRIDE", "TITAN", "VECTOR", "VORTEX",
];

fn detect_platform_label(user_agent: &str) -> &'static str {
    let ua = user_agent.to_ascii_lowercase();
    if ua.contains("iphone") {
        "IPHONE"
    } else if ua.contains("ipad") {
        "IPAD"
    } else if ua.contains("android") {
        "ANDROID"
    } else if ua.contains("cros") {
        "LAPTOP"
    } else if ua.contains("windows") {
        "WINDOWS"
    } else if ua.contains("mac os") || ua.contains("macintosh") {
        "MAC"
    } else if ua.contains("linux") {
        "LINUX"
    } else {
        "DEVICE"
    }
}

fn generate_peer_seed() -> (String, usize) {
    let mut rng = rand::rng();
    let peer_num: u64 = rng.random();
    let peer_id = format!("{peer_num:016x}");
    let start_idx = rng.random_range(0..NEARBY_CALLSIGNS.len());
    (peer_id, start_idx)
}

async fn handle_nearby_socket(
    socket: WebSocket,
    ip_key: String,
    user_agent: String,
    state: Arc<AppState>,
) {
    let (peer_id, start_idx) = generate_peer_seed();
    let platform_label = detect_platform_label(&user_agent);
    let (tx, mut rx) = mpsc::channel::<Message>(32);

    let Some(device_name) = state.register_nearby_peer(
        &ip_key,
        peer_id.clone(),
        platform_label,
        NEARBY_CALLSIGNS,
        start_idx,
        tx.clone(),
    ) else {
        let mut s = socket;
        let msg = serde_json::to_string(&NearbyOutbound::Error {
            error: "NEARBY_GROUP_FULL".to_string(),
        })
        .unwrap_or_default();
        let _ = s.send(Message::Text(msg.into())).await;
        let _ = s.close().await;
        return;
    };

    info!(peer_id = %peer_id, device = %device_name, ip = %ip_key, "nearby peer joined");

    let welcome = serde_json::to_string(&NearbyOutbound::Welcome {
        peer_id: peer_id.clone(),
        device_name: device_name.clone(),
    })
    .unwrap_or_default();
    let _ = tx.send(Message::Text(welcome.into())).await;

    broadcast_nearby_peers(&state, &ip_key).await;

    let (mut ws_sender, mut ws_receiver) = socket.split();

    let mut outbound_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if ws_sender.send(msg).await.is_err() {
                break;
            }
        }
    });

    let state_for_read = state.clone();
    let ip_for_read = ip_key.clone();
    let id_for_read = peer_id.clone();
    let name_for_read = device_name.clone();

    let mut inbound_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws_receiver.next().await {
            match msg {
                Message::Text(text) => {
                    let Ok(parsed) = serde_json::from_str::<NearbyInbound>(&text) else {
                        continue;
                    };
                    if let NearbyInbound::Invite {
                        target_peer_id,
                        pin,
                        hash_key,
                        file_name,
                        file_size,
                    } = parsed
                    {
                        if !is_valid_pin(&pin) {
                            continue;
                        }
                        let peers = state_for_read.snapshot_nearby_group(&ip_for_read);
                        if let Some(target) = peers.into_iter().find(|p| p.peer_id == target_peer_id)
                        {
                            let invite_msg = serde_json::to_string(&NearbyOutbound::IncomingInvite {
                                from_peer_id: id_for_read.clone(),
                                from_device_name: name_for_read.clone(),
                                pin,
                                hash_key,
                                file_name,
                                file_size,
                            })
                            .unwrap_or_default();
                            let _ = target.tx.send(Message::Text(invite_msg.into())).await;
                        }
                    }
                }
                Message::Close(_) => break,
                Message::Binary(_) | Message::Ping(_) | Message::Pong(_) => {}
            }
        }
    });

    tokio::select! {
        _ = &mut outbound_task => inbound_task.abort(),
        _ = &mut inbound_task => outbound_task.abort(),
    }

    state.remove_nearby_peer(&ip_key, &peer_id);
    broadcast_nearby_peers(&state, &ip_key).await;
    info!(peer_id = %peer_id, ip = %ip_key, "nearby peer left");
}

async fn broadcast_nearby_peers(state: &AppState, ip_key: &str) {
    let snapshot = state.snapshot_nearby_group(ip_key);
    for recipient in &snapshot {
        let others: Vec<NearbyPeerInfo> = snapshot
            .iter()
            .filter(|other| other.peer_id != recipient.peer_id)
            .map(|other| NearbyPeerInfo {
                peer_id: other.peer_id.clone(),
                device_name: other.device_name.clone(),
            })
            .collect();

        let payload = serde_json::to_string(&NearbyOutbound::Peers { peers: others })
            .unwrap_or_default();
        let _ = recipient.tx.send(Message::Text(payload.into())).await;
    }
}
