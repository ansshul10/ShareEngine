use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use axum::extract::{Path, Query, State, WebSocketUpgrade};
use axum::response::IntoResponse;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::signaling::{detailed_error_json, error_json, is_valid_pin, ControlMessage};
use crate::state::{AppState, ReceiverSlot, Room, WireMessage};

const MAX_TEXT_SYNC_FRAME_BYTES: usize = 1_500_000;

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    pub role: String,
    #[serde(default)]
    pub reconnect: bool,
    #[serde(default)]
    pub peer_id: Option<String>,
    #[serde(default)]
    pub lane: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerRole {
    Sender,
    Receiver,
}

impl PeerRole {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "sender" => Some(Self::Sender),
            "receiver" => Some(Self::Receiver),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sender => "sender",
            Self::Receiver => "receiver",
        }
    }
}

pub struct JoinedPeer {
    pub room: Arc<Room>,
    pub peer_id: String,
    pub gen: u64,
    pub lane: u8,
    pub rx: mpsc::Receiver<WireMessage>,
}

pub async fn ws_handler(
    Path(pin): Path<String>,
    Query(query): Query<WsQuery>,
    State(state): State<Arc<AppState>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.read_buffer_size(1024 * 1024)
        .write_buffer_size(1024 * 1024)
        .max_write_buffer_size(16 * 1024 * 1024)
        .max_message_size(2 * 1024 * 1024)
        .max_frame_size(2 * 1024 * 1024)
        .on_upgrade(move |socket| {
            handle_socket(
                socket,
                pin,
                query.role,
                query.reconnect,
                query.peer_id,
                query.lane,
                state,
            )
        })
}

async fn send_error_and_close(mut socket: WebSocket, code: &str) {
    let _ = socket.send(Message::Text(error_json(code).into())).await;
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: 1008,
            reason: code.to_string().into(),
        })))
        .await;
    let _ = socket.close().await;
}

pub async fn join_room_lane(
    state: &Arc<AppState>,
    pin: &str,
    role: PeerRole,
    reconnect: bool,
    requested_peer_id: Option<String>,
    lane: u8,
) -> Result<JoinedPeer, &'static str> {
    if !is_valid_pin(pin) {
        return Err("INVALID_PIN");
    }
    if lane > 4 {
        return Err("INVALID_LANE");
    }

    let Some(room) = state.rooms.get(pin).map(|entry| entry.value().clone()) else {
        return Err("ROOM_NOT_FOUND");
    };

    if room.is_expired() {
        return Err("ROOM_NOT_FOUND");
    }

    room.touch();

    let channel_cap = if lane > 0 {
        state.config.channel_capacity.max(128)
    } else {
        state.config.channel_capacity
    };
    let (tx, rx) = mpsc::channel::<WireMessage>(channel_cap);

    if lane > 0 {
        if room.swarm_mode || room.room_type != "file" {
            return Err("LANE_UNSUPPORTED");
        }
        let Some(lane_gen) = room.register_extra_lane(role == PeerRole::Sender, lane, tx) else {
            return Err("INVALID_LANE");
        };
        let lane_peer_id = if role == PeerRole::Sender {
            format!("sender-lane-{lane}")
        } else {
            format!("rx-lane-{lane}")
        };
        info!(
            pin = %pin,
            role = role.as_str(),
            lane,
            "data lane connected"
        );
        return Ok(JoinedPeer {
            room,
            peer_id: lane_peer_id,
            gen: lane_gen,
            lane,
            rx,
        });
    }

    let Some((my_peer_id, my_gen, existing_peers)) =
        register_peer(&room, role, tx.clone(), reconnect, requested_peer_id)
    else {
        return Err("ROOM_FULL");
    };

    if has_sender_and_receiver(&room) {
        room.clear_grace_deadline();
    }

    info!(
        pin = %pin,
        role = role.as_str(),
        peer_id = %my_peer_id,
        swarm = room.swarm_mode,
        reconnect,
        "peer connected"
    );

    if role == PeerRole::Receiver {
        let welcome = serde_json::to_string(&ControlMessage::Welcome {
            peer_id: my_peer_id.clone(),
            swarm_mode: room.swarm_mode,
            existing_peers: existing_peers.clone(),
            sender_peer_id: "sender".to_string(),
        })
        .unwrap_or_default();
        let _ = tx.send(WireMessage::Text(welcome)).await;
    }

    notify_peer_joined(&room, role, &my_peer_id, &existing_peers).await;

    Ok(JoinedPeer {
        room,
        peer_id: my_peer_id,
        gen: my_gen,
        lane: 0,
        rx,
    })
}

async fn handle_socket(
    socket: WebSocket,
    pin: String,
    role_raw: String,
    reconnect: bool,
    requested_peer_id: Option<String>,
    lane: u8,
    state: Arc<AppState>,
) {
    let Some(role) = PeerRole::parse(&role_raw) else {
        send_error_and_close(socket, "INVALID_ROLE").await;
        return;
    };

    let joined = match join_room_lane(&state, &pin, role, reconnect, requested_peer_id, lane).await {
        Ok(j) => j,
        Err(code) => {
            send_error_and_close(socket, code).await;
            return;
        }
    };

    let JoinedPeer {
        room,
        peer_id: my_peer_id,
        gen: my_gen,
        lane: my_lane,
        mut rx,
    } = joined;

    let (mut ws_sender, mut ws_receiver) = socket.split();

    let mut outbound_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            let mut is_close = matches!(msg, WireMessage::Close);
            if ws_sender.feed(Message::from(msg)).await.is_err() {
                break;
            }
            if !is_close {
                let mut burst = 1usize;
                while burst < 32 {
                    match rx.try_recv() {
                        Ok(next_msg) => {
                            is_close = matches!(next_msg, WireMessage::Close);
                            if ws_sender.feed(Message::from(next_msg)).await.is_err() {
                                return;
                            }
                            burst += 1;
                            if is_close {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
            if ws_sender.flush().await.is_err() || is_close {
                break;
            }
        }
    });

    let room_for_read = room.clone();
    let state_for_read = state.clone();
    let pin_for_read = pin.clone();
    let peer_id_for_read = my_peer_id.clone();

    let mut inbound_task = tokio::spawn(async move {
        while let Some(result) = ws_receiver.next().await {
            let msg = match result {
                Ok(m) => m,
                Err(_) => break,
            };

            let wire = match msg {
                Message::Binary(payload) => WireMessage::Binary(payload),
                Message::Text(text) => WireMessage::Text(text.to_string()),
                Message::Close(_) => WireMessage::Close,
                Message::Ping(_) | Message::Pong(_) => continue,
            };

            if !handle_room_wire_inbound_lane(
                &state_for_read,
                &pin_for_read,
                &room_for_read,
                role,
                &peer_id_for_read,
                my_lane,
                wire,
            )
            .await
            {
                break;
            }
        }
    });

    tokio::select! {
        _ = &mut outbound_task => {
            inbound_task.abort();
        }
        _ = &mut inbound_task => {
            outbound_task.abort();
        }
    }

    handle_peer_disconnect_lane(&state, &pin, &room, role, &my_peer_id, my_gen, my_lane).await;
}

/// Processes an inbound text or binary frame from either WebSocket or WebTransport.
/// Returns `false` if the connection loop should terminate.
pub async fn handle_room_wire_inbound_lane(
    state: &AppState,
    pin: &str,
    room: &Room,
    role: PeerRole,
    peer_id: &str,
    lane: u8,
    msg: WireMessage,
) -> bool {
    room.touch();

    match msg {
        WireMessage::Binary(payload) => {
            if role != PeerRole::Sender {
                return true;
            }
            room.mark_streaming_started();

            if lane > 0 && !room.swarm_mode {
                let Some(rx_tx) = room.pick_rx_data_sender(lane) else {
                    return true;
                };
                let frame_len = payload.len() as u64;
                if state.try_record_outbound(frame_len).is_err() {
                    warn!(pin = %pin, "monthly 9.5 TB outbound cap reached");
                    let cap_err = error_json("MONTHLY_CAP_REACHED");
                    send_to_sender(room, WireMessage::Text(cap_err.clone())).await;
                    broadcast_to_receivers(room, WireMessage::Text(cap_err), None).await;
                    send_to_sender(room, WireMessage::Close).await;
                    broadcast_to_receivers(room, WireMessage::Close, None).await;
                    room.close_all_extra_lanes().await;
                    room.mark_completed();
                    state.rooms.remove(pin);
                    return false;
                }
                let _ = rx_tx.send(WireMessage::Binary(payload)).await;
                return true;
            }

            let receivers = room.receiver_snapshot();
            if receivers.is_empty() {
                return true;
            }
            let frame_len = (payload.len() as u64).saturating_mul(receivers.len() as u64);
            if state.try_record_outbound(frame_len).is_err() {
                warn!(pin = %pin, "monthly 9.5 TB outbound cap reached");
                let cap_err = error_json("MONTHLY_CAP_REACHED");
                send_to_sender(room, WireMessage::Text(cap_err.clone())).await;
                broadcast_to_receivers(room, WireMessage::Text(cap_err), None).await;
                send_to_sender(room, WireMessage::Close).await;
                broadcast_to_receivers(room, WireMessage::Close, None).await;
                room.close_all_extra_lanes().await;
                room.mark_completed();
                state.rooms.remove(pin);
                return false;
            }

            for (_rx_id, rx_tx) in receivers.iter() {
                let _ = rx_tx.send(WireMessage::Binary(payload.clone())).await;
            }
            true
        }
        WireMessage::Text(raw) => {
            let parsed_ctrl = serde_json::from_str::<ControlMessage>(&raw).ok();

            if room.room_type == "text"
                && raw.len() > MAX_TEXT_SYNC_FRAME_BYTES
                && matches!(
                    parsed_ctrl,
                    Some(ControlMessage::Metadata { .. }) | Some(ControlMessage::TextSyncUpdate { .. })
                )
            {
                let err = detailed_error_json(
                    "PAYLOAD_TOO_LARGE",
                    "Text payload exceeds 1 MB limit for encrypted clipboard rooms.",
                );
                send_to_peer(room, peer_id, WireMessage::Text(err)).await;
                return true;
            }

            if let Some(ControlMessage::Metadata {
                burn_after_read,
                password_protected,
                ..
            }) = &parsed_ctrl
            {
                room.set_burn_after_read(*burn_after_read);
                room.set_password_protected(*password_protected);
                if let Ok(mut meta_guard) = room.metadata_json.write() {
                    *meta_guard = Some(raw.clone());
                }
            }

            if let Some(ControlMessage::TextSyncUpdate {
                encrypted_text, ..
            }) = &parsed_ctrl
            {
                update_cached_encrypted_text(room, encrypted_text);
            }

            let mut burn_text_room = false;
            if let Some(ControlMessage::TextRoomClear { burn, .. }) = &parsed_ctrl {
                update_cached_encrypted_text(room, "");
                burn_text_room = *burn;
            }

            if matches!(
                parsed_ctrl,
                Some(ControlMessage::StreamingStarted) | Some(ControlMessage::Eof { .. })
            ) {
                room.mark_streaming_started();
            }

            let mut should_destroy_room = false;
            if matches!(parsed_ctrl, Some(ControlMessage::TransferComplete)) {
                room.mark_peer_completed(peer_id);
                let (_count, max_reached) = room.increment_downloads();

                if max_reached {
                    should_destroy_room = true;
                } else if room.is_burn_after_read()
                    && (!room.swarm_mode || room.room_type == "text")
                {
                    should_destroy_room = true;
                } else if room.swarm_mode
                    && room.is_burn_after_read()
                    && room.all_connected_receivers_completed()
                {
                    should_destroy_room = true;
                }

                if should_destroy_room {
                    room.mark_completed();
                }
            }

            // Route JSON control messages (supporting targeted peer_id & live text rooms)
            route_text_message(room, role, peer_id, raw).await;

            if burn_text_room || should_destroy_room {
                let reason = if burn_text_room {
                    "BURN_AFTER_READ"
                } else {
                    "MAX_DOWNLOADS_REACHED"
                };
                let destroyed = serde_json::to_string(&ControlMessage::RoomDestroyed {
                    reason: reason.to_string(),
                })
                .unwrap_or_default();
                room.mark_completed();
                send_to_sender(room, WireMessage::Text(destroyed.clone())).await;
                broadcast_to_receivers(room, WireMessage::Text(destroyed), None).await;
                info!(pin = %pin, reason, "room destroyed after completion/burn threshold");
                room.close_all_extra_lanes().await;
                state.rooms.remove(pin);
                return false;
            }

            true
        }
        WireMessage::Close => false,
    }
}

fn update_cached_encrypted_text(room: &Room, next_encrypted_text: &str) {
    if let Ok(mut meta_guard) = room.metadata_json.write() {
        if let Some(existing) = meta_guard.as_ref() {
            if let Ok(mut val) = serde_json::from_str::<Value>(existing) {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert(
                        "encrypted_text".to_string(),
                        Value::String(next_encrypted_text.to_string()),
                    );
                    if let Ok(updated) = serde_json::to_string(&val) {
                        *meta_guard = Some(updated);
                    }
                }
            }
        }
    }
}

async fn route_text_message(
    room: &Room,
    sender_role: PeerRole,
    from_peer_id: &str,
    raw: String,
) {
    let Ok(mut val) = serde_json::from_str::<Value>(&raw) else {
        return;
    };

    let target_peer_id = val
        .get("target_peer_id")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let msg_type = val
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if let Some(obj) = val.as_object_mut() {
        obj.insert(
            "from_peer_id".to_string(),
            Value::String(from_peer_id.to_string()),
        );
    }

    let enriched = serde_json::to_string(&val).unwrap_or(raw);

    if msg_type == "heartbeat" {
        return;
    }

    if let Some(target) = target_peer_id {
        send_to_peer(room, &target, WireMessage::Text(enriched)).await;
        return;
    }

    // Two-way live encrypted clipboard updates broadcast to every other peer in the room
    if matches!(
        msg_type.as_str(),
        "text_sync_update" | "text_room_clear"
    ) {
        if sender_role != PeerRole::Sender {
            send_to_sender(room, WireMessage::Text(enriched.clone())).await;
        }
        broadcast_to_receivers(room, WireMessage::Text(enriched), Some(from_peer_id)).await;
        return;
    }

    match sender_role {
        PeerRole::Sender => {
            broadcast_to_receivers(room, WireMessage::Text(enriched), None).await;
        }
        PeerRole::Receiver => {
            if room.swarm_mode && matches!(msg_type.as_str(), "have_chunk" | "request_chunk") {
                broadcast_to_receivers(room, WireMessage::Text(enriched), Some(from_peer_id)).await;
            } else {
                send_to_sender(room, WireMessage::Text(enriched)).await;
            }
        }
    }
}

fn register_peer(
    room: &Room,
    role: PeerRole,
    tx: mpsc::Sender<WireMessage>,
    allow_replace: bool,
    requested_peer_id: Option<String>,
) -> Option<(String, u64, Vec<String>)> {
    match role {
        PeerRole::Sender => {
            let mut guard = room.sender_tx.write().ok()?;
            if guard.is_some() && !allow_replace {
                return None;
            }
            let next_gen = room.sender_gen.fetch_add(1, Ordering::AcqRel) + 1;
            *guard = Some(tx);
            let existing = room.receiver_ids();
            Some(("sender".to_string(), next_gen, existing))
        }
        PeerRole::Receiver => {
            let mut guard = room.receivers.write().ok()?;
            let multi_receiver = room.swarm_mode || room.room_type == "text";
            if !multi_receiver {
                let peer_id = "rx-1".to_string();
                if !guard.is_empty() && !(allow_replace && guard.contains_key(&peer_id)) {
                    return None;
                }
                let next_gen = room.next_rx_seq.fetch_add(1, Ordering::AcqRel) + 1;
                guard.insert(peer_id.clone(), ReceiverSlot { tx, gen: next_gen });
                room.refresh_receivers_snapshot_locked(&guard);
                return Some((peer_id, next_gen, Vec::new()));
            }

            if guard.len() >= 32 {
                return None;
            }

            let next_gen = room.next_rx_seq.fetch_add(1, Ordering::AcqRel) + 1;
            let peer_id = requested_peer_id
                .filter(|id| !id.is_empty() && id != "sender")
                .unwrap_or_else(|| format!("rx-{next_gen}"));

            if guard.contains_key(&peer_id) && !allow_replace {
                return None;
            }

            let existing_peers: Vec<String> = guard
                .keys()
                .filter(|id| *id != &peer_id)
                .cloned()
                .collect();

            guard.insert(peer_id.clone(), ReceiverSlot { tx, gen: next_gen });
            room.refresh_receivers_snapshot_locked(&guard);
            Some((peer_id, next_gen, existing_peers))
        }
    }
}

fn has_sender_and_receiver(room: &Room) -> bool {
    let has_sender = room.sender_tx.read().map(|g| g.is_some()).unwrap_or(false);
    has_sender && room.has_any_receiver()
}

async fn notify_peer_joined(
    room: &Room,
    joined_role: PeerRole,
    peer_id: &str,
    existing_peers: &[String],
) {
    let joined_msg = serde_json::to_string(&ControlMessage::PeerJoined {
        role: joined_role.as_str().to_string(),
        peer_id: peer_id.to_string(),
    })
    .unwrap_or_default();

    match joined_role {
        PeerRole::Sender => {
            broadcast_to_receivers(room, WireMessage::Text(joined_msg), None).await;
        }
        PeerRole::Receiver => {
            send_to_sender(room, WireMessage::Text(joined_msg)).await;

            if room.swarm_mode {
                let peer_count = room.receiver_ids().len();
                let swarm_notice = serde_json::to_string(&ControlMessage::SwarmPeerJoined {
                    peer_id: peer_id.to_string(),
                    existing_peers: existing_peers.to_vec(),
                    peer_count,
                })
                .unwrap_or_default();
                send_to_sender(room, WireMessage::Text(swarm_notice.clone())).await;
                broadcast_to_receivers(room, WireMessage::Text(swarm_notice), Some(peer_id)).await;
            }

            let cached_meta = room.metadata_json.read().ok().and_then(|g| g.clone());
            if let Some(meta) = cached_meta {
                send_to_receiver(room, peer_id, WireMessage::Text(meta)).await;
            }
        }
    }
}

async fn send_to_peer(room: &Room, peer_id: &str, msg: WireMessage) -> bool {
    if peer_id == "sender" {
        send_to_sender(room, msg).await
    } else {
        send_to_receiver(room, peer_id, msg).await
    }
}

pub async fn send_to_sender(room: &Room, msg: WireMessage) -> bool {
    let sender = room.sender_tx.read().ok().and_then(|g| g.clone());
    match sender {
        Some(tx) => tx.send(msg).await.is_ok(),
        None => false,
    }
}

pub async fn send_to_receiver(room: &Room, peer_id: &str, msg: WireMessage) -> bool {
    let target = room
        .receivers
        .read()
        .ok()
        .and_then(|g| g.get(peer_id).map(|slot| slot.tx.clone()));
    match target {
        Some(tx) => tx.send(msg).await.is_ok(),
        None => false,
    }
}

pub async fn broadcast_to_receivers(
    room: &Room,
    msg: WireMessage,
    exclude_peer_id: Option<&str>,
) {
    let targets = room.receiver_snapshot();
    for (id, tx) in targets.iter() {
        if exclude_peer_id == Some(id.as_str()) {
            continue;
        }
        let _ = tx.send(msg.clone()).await;
    }
}

pub async fn handle_peer_disconnect_lane(
    state: &AppState,
    pin: &str,
    room: &Room,
    disconnected_role: PeerRole,
    my_peer_id: &str,
    my_gen: u64,
    lane: u8,
) {
    if lane > 0 {
        room.clear_extra_lane(disconnected_role == PeerRole::Sender, lane, my_gen);
        return;
    }

    match disconnected_role {
        PeerRole::Sender => {
            if room.sender_gen.load(Ordering::Acquire) != my_gen {
                return;
            }
            if let Ok(mut guard) = room.sender_tx.write() {
                *guard = None;
            }

            if room.is_completed() {
                state.rooms.remove(pin);
                room.clear_receivers();
                room.close_all_extra_lanes().await;
                info!(pin = %pin, "completed transfer sender closed, room cleared");
                return;
            }

            // In Swarm mode, receivers can still mesh cached chunks even while sender reconnects
            let grace_secs = state.config.reconnect_grace_secs;
            room.set_grace_deadline(Duration::from_secs(grace_secs));
            let notice = serde_json::to_string(&ControlMessage::PeerReconnecting {
                role: "sender".to_string(),
                grace_secs,
                peer_id: "sender".to_string(),
            })
            .unwrap_or_default();
            broadcast_to_receivers(room, WireMessage::Text(notice), None).await;
            info!(pin = %pin, grace_secs, "sender disconnected transiently; grace started");
        }
        PeerRole::Receiver => {
            let removed = {
                let Ok(mut guard) = room.receivers.write() else {
                    return;
                };
                match guard.get(my_peer_id) {
                    Some(slot) if slot.gen == my_gen => {
                        guard.remove(my_peer_id);
                        room.refresh_receivers_snapshot_locked(&guard);
                        true
                    }
                    _ => false,
                }
            };

            if !removed {
                return;
            }

            if room.swarm_mode && room.is_burn_after_read() && room.all_connected_receivers_completed()
            {
                room.mark_completed();
            }

            if room.is_completed() && !room.has_any_receiver() {
                state.rooms.remove(pin);
                if let Ok(mut g) = room.sender_tx.write() {
                    *g = None;
                }
                room.close_all_extra_lanes().await;
                info!(pin = %pin, "completed transfer receiver closed, room cleared");
                return;
            }

            if room.swarm_mode || room.room_type == "text" {
                let peer_count = room.receiver_ids().len();
                let left_msg = serde_json::to_string(&ControlMessage::SwarmPeerLeft {
                    peer_id: my_peer_id.to_string(),
                    peer_count,
                })
                .unwrap_or_default();
                send_to_sender(room, WireMessage::Text(left_msg.clone())).await;
                broadcast_to_receivers(room, WireMessage::Text(left_msg), None).await;
                if room.is_completed() && room.is_burn_after_read() {
                    state.rooms.remove(pin);
                    info!(pin = %pin, "swarm burn-after-read completed after lagging peer left");
                } else {
                    info!(pin = %pin, peer_id = %my_peer_id, peer_count, "peer left multi-peer room");
                }
                return;
            }

            let grace_secs = state.config.reconnect_grace_secs;
            room.set_grace_deadline(Duration::from_secs(grace_secs));
            let notice = serde_json::to_string(&ControlMessage::PeerReconnecting {
                role: "receiver".to_string(),
                grace_secs,
                peer_id: my_peer_id.to_string(),
            })
            .unwrap_or_default();
            send_to_sender(room, WireMessage::Text(notice)).await;
            info!(pin = %pin, grace_secs, "receiver disconnected transiently; grace started");
        }
    }
}
