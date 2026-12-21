use crate::config::SignalConfig;
use dashmap::DashMap;
use rand::Rng;
use se_proto::{PeerInfo, ServerMessage};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

pub const MAX_MESSAGE_BYTES: usize = 8 * 1024;
pub const MAX_PEERS_PER_ROOM: usize = 64;
pub const CODE_TTL_SECS: u64 = 300;
pub const RATE_LIMIT_MSG_PER_SEC: f64 = 20.0;
pub const CODE_ATTEMPTS_PER_MIN: usize = 10;

#[derive(Debug)]
pub enum ConnCommand {
    Send(ServerMessage),
    Replaced,
}

#[derive(Debug, Clone)]
pub struct ConnectedPeer {
    pub session_id: String,
    pub info: PeerInfo,
    pub ip_hmac: String,
    pub tx: mpsc::Sender<ConnCommand>,
    pub rooms: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct CodeRoomEntry {
    pub room_key: String,
    pub expires_at_ms: u64,
    pub expires_instant: Instant,
}

#[derive(Debug, Default)]
pub struct Metrics {
    pub active_connections: AtomicU64,
    pub connections_total: AtomicU64,
    pub messages_relayed_total: AtomicU64,
    pub rate_limited_total: AtomicU64,
}

#[derive(Debug, Clone)]
pub struct TokenBucket {
    tokens: f64,
    last_refill: Instant,
    capacity: f64,
    refill_per_sec: f64,
}

impl TokenBucket {
    pub fn new(capacity: f64, refill_per_sec: f64) -> Self {
        Self {
            tokens: capacity,
            last_refill: Instant::now(),
            capacity,
            refill_per_sec,
        }
    }

    pub fn try_consume(&mut self, amount: f64) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        self.tokens = (self.tokens + elapsed * self.refill_per_sec).min(self.capacity);
        self.last_refill = now;
        if self.tokens >= amount {
            self.tokens -= amount;
            true
        } else {
            false
        }
    }
}

pub struct AppState {
    pub config: SignalConfig,
    pub peers_by_device: DashMap<String, ConnectedPeer>,
    pub rooms: DashMap<String, HashSet<String>>,
    pub code_rooms: DashMap<String, CodeRoomEntry>,
    pub ip_conn_counts: DashMap<String, usize>,
    pub code_rate_limits: DashMap<String, Vec<Instant>>,
    pub metrics: Metrics,
    next_session_seq: AtomicU64,
}

impl AppState {
    pub fn new(config: SignalConfig) -> Arc<Self> {
        Arc::new(Self {
            config,
            peers_by_device: DashMap::new(),
            rooms: DashMap::new(),
            code_rooms: DashMap::new(),
            ip_conn_counts: DashMap::new(),
            code_rate_limits: DashMap::new(),
            metrics: Metrics::default(),
            next_session_seq: AtomicU64::new(1),
        })
    }

    pub fn allocate_session_id(&self) -> String {
        let seq = self.next_session_seq.fetch_add(1, Ordering::Relaxed);
        let rand_suffix: u32 = rand::rng().random();
        format!("s{seq}-{rand_suffix:08x}")
    }

    pub fn try_acquire_ip_slot(&self, ip_hmac: &str) -> bool {
        let mut entry = self.ip_conn_counts.entry(ip_hmac.to_string()).or_insert(0);
        if *entry >= self.config.max_conns_per_ip {
            return false;
        }
        *entry += 1;
        true
    }

    pub fn release_ip_slot(&self, ip_hmac: &str) {
        if let Some(mut entry) = self.ip_conn_counts.get_mut(ip_hmac) {
            if *entry <= 1 {
                drop(entry);
                self.ip_conn_counts.remove_if(ip_hmac, |_, v| *v <= 1);
            } else {
                *entry -= 1;
            }
        }
    }

    pub fn check_code_rate_limit(&self, key: &str) -> bool {
        let now = Instant::now();
        let window = Duration::from_secs(60);
        let mut entry = self.code_rate_limits.entry(key.to_string()).or_default();
        entry.retain(|t| now.duration_since(*t) < window);
        if entry.len() >= CODE_ATTEMPTS_PER_MIN {
            return false;
        }
        entry.push(now);
        true
    }

    pub fn purge_expired_codes(&self) {
        let now = Instant::now();
        let expired: Vec<(String, String)> = self
            .code_rooms
            .iter()
            .filter(|e| e.value().expires_instant <= now)
            .map(|e| (e.key().clone(), e.value().room_key.clone()))
            .collect();
        for (code, room_key) in expired {
            self.code_rooms.remove(&code);
            self.rooms.remove(&room_key);
        }
    }

    pub fn register_peer(
        &self,
        session_id: String,
        info: PeerInfo,
        ip_hmac: String,
        net_rooms: Vec<String>,
        tx: mpsc::Sender<ConnCommand>,
    ) -> Vec<PeerInfo> {
        let device_id = info.device_id.clone();

        // Replace existing connection for the same deviceId cleanly ("newest wins").
        if let Some((_, old)) = self.peers_by_device.remove(&device_id) {
            for room in &old.rooms {
                self.remove_from_room(room, &device_id);
            }
            let _ = old.tx.try_send(ConnCommand::Replaced);
        }

        let mut joined_rooms = Vec::new();
        let mut visible_peers: HashMap<String, PeerInfo> = HashMap::new();

        for room_key in net_rooms {
            let mut room_entry = self.rooms.entry(room_key.clone()).or_default();
            if room_entry.len() >= MAX_PEERS_PER_ROOM {
                continue;
            }
            room_entry.insert(device_id.clone());
            joined_rooms.push(room_key.clone());

            for member_id in room_entry.iter() {
                if member_id == &device_id {
                    continue;
                }
                if let Some(peer) = self.peers_by_device.get(member_id) {
                    visible_peers
                        .entry(member_id.clone())
                        .or_insert_with(|| peer.info.clone());
                }
            }
        }

        let connected = ConnectedPeer {
            session_id,
            info: info.clone(),
            ip_hmac,
            tx,
            rooms: joined_rooms,
        };
        self.peers_by_device.insert(device_id.clone(), connected);

        // Notify existing visible peers of newcomer
        let joined_msg = ServerMessage::PeerJoined { peer: info };
        for peer_id in visible_peers.keys() {
            if let Some(target) = self.peers_by_device.get(peer_id) {
                let _ = target.tx.try_send(ConnCommand::Send(joined_msg.clone()));
            }
        }

        visible_peers.into_values().collect()
    }

    pub fn create_manual_code(&self, device_id: &str) -> Result<(String, u64), &'static str> {
        self.purge_expired_codes();
        let mut code = String::new();
        for _ in 0..8 {
            let candidate = format!("{:06}", rand::rng().random_range(0..1_000_000u32));
            if !self.code_rooms.contains_key(&candidate) {
                code = candidate;
                break;
            }
        }
        if code.is_empty() {
            return Err("code_allocation_failed");
        }

        let room_key = format!("code:{code}");
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let expires_at_ms = now_ms + CODE_TTL_SECS * 1000;
        let expires_instant = Instant::now() + Duration::from_secs(CODE_TTL_SECS);

        self.code_rooms.insert(
            code.clone(),
            CodeRoomEntry {
                room_key: room_key.clone(),
                expires_at_ms,
                expires_instant,
            },
        );
        self.join_existing_room(device_id, &room_key)?;
        Ok((code, expires_at_ms))
    }

    pub fn join_manual_code(
        &self,
        device_id: &str,
        code: &str,
    ) -> Result<(Vec<PeerInfo>, u64), &'static str> {
        self.purge_expired_codes();
        let trimmed = code.trim();
        let Some(entry) = self.code_rooms.get(trimmed) else {
            return Err("invalid_or_expired_code");
        };
        if entry.expires_instant <= Instant::now() {
            drop(entry);
            self.code_rooms.remove(trimmed);
            return Err("invalid_or_expired_code");
        }
        let room_key = entry.room_key.clone();
        let expires_at_ms = entry.expires_at_ms;
        drop(entry);
        let peers = self.join_existing_room(device_id, &room_key)?;
        Ok((peers, expires_at_ms))
    }

    fn join_existing_room(
        &self,
        device_id: &str,
        room_key: &str,
    ) -> Result<Vec<PeerInfo>, &'static str> {
        let Some(self_info) = self.peers_by_device.get(device_id).map(|p| p.info.clone()) else {
            return Err("not_registered");
        };

        let mut room_members = self.rooms.entry(room_key.to_string()).or_default();
        if !room_members.contains(device_id) && room_members.len() >= MAX_PEERS_PER_ROOM {
            return Err("room_full");
        }
        room_members.insert(device_id.to_string());
        let other_ids: Vec<String> = room_members
            .iter()
            .filter(|id| id.as_str() != device_id)
            .cloned()
            .collect();
        drop(room_members);

        if let Some(mut peer) = self.peers_by_device.get_mut(device_id)
            && !peer.rooms.iter().any(|r| r == room_key)
        {
            peer.rooms.push(room_key.to_string());
        }

        let mut existing = Vec::new();
        let joined_msg = ServerMessage::PeerJoined { peer: self_info };
        for other_id in other_ids {
            if let Some(other) = self.peers_by_device.get(&other_id) {
                existing.push(other.info.clone());
                let _ = other.tx.try_send(ConnCommand::Send(joined_msg.clone()));
            }
        }
        Ok(existing)
    }

    pub fn relay_signal(
        &self,
        from_device_id: &str,
        to_device_id: &str,
        payload: serde_json::Value,
    ) -> bool {
        let Some(from_peer) = self.peers_by_device.get(from_device_id) else {
            return false;
        };
        let Some(to_peer) = self.peers_by_device.get(to_device_id) else {
            return false;
        };
        let shares_room = from_peer
            .rooms
            .iter()
            .any(|r| to_peer.rooms.iter().any(|tr| tr == r));
        if !shares_room {
            return false;
        }
        let msg = ServerMessage::Signal {
            from: from_device_id.to_string(),
            payload,
        };
        if to_peer.tx.try_send(ConnCommand::Send(msg)).is_ok() {
            self.metrics
                .messages_relayed_total
                .fetch_add(1, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    pub fn unregister_if_current(&self, device_id: &str, session_id: &str) {
        let is_current = self
            .peers_by_device
            .get(device_id)
            .is_some_and(|p| p.session_id == session_id);
        if !is_current {
            return;
        }

        if let Some((_, removed)) = self.peers_by_device.remove(device_id) {
            let mut notify_peers = HashSet::new();
            for room_key in &removed.rooms {
                if let Some(mut members) = self.rooms.get_mut(room_key) {
                    members.remove(device_id);
                    for m in members.iter() {
                        notify_peers.insert(m.clone());
                    }
                    let empty = members.is_empty();
                    drop(members);
                    if empty {
                        self.rooms.remove_if(room_key, |_, s| s.is_empty());
                    }
                }
            }

            let left_msg = ServerMessage::PeerLeft {
                device_id: device_id.to_string(),
            };
            for peer_id in notify_peers {
                if let Some(target) = self.peers_by_device.get(&peer_id) {
                    let _ = target.tx.try_send(ConnCommand::Send(left_msg.clone()));
                }
            }
        }
    }

    fn remove_from_room(&self, room_key: &str, device_id: &str) {
        if let Some(mut members) = self.rooms.get_mut(room_key) {
            members.remove(device_id);
            let empty = members.is_empty();
            drop(members);
            if empty {
                self.rooms.remove_if(room_key, |_, s| s.is_empty());
            }
        }
    }

    pub fn render_prometheus_metrics(&self) -> String {
        self.purge_expired_codes();
        format!(
            "# HELP se_active_connections Current open WebSocket connections\n\
             # TYPE se_active_connections gauge\n\
             se_active_connections {}\n\
             # HELP se_connections_total Total accepted WebSocket connections\n\
             # TYPE se_connections_total counter\n\
             se_connections_total {}\n\
             # HELP se_rooms_active Active signaling rooms\n\
             # TYPE se_rooms_active gauge\n\
             se_rooms_active {}\n\
             # HELP se_code_rooms_active Active 6-digit manual rooms\n\
             # TYPE se_code_rooms_active gauge\n\
             se_code_rooms_active {}\n\
             # HELP se_messages_relayed_total Total peer signals relayed\n\
             # TYPE se_messages_relayed_total counter\n\
             se_messages_relayed_total {}\n\
             # HELP se_rate_limited_total Total rate-limited client requests\n\
             # TYPE se_rate_limited_total counter\n\
             se_rate_limited_total {}\n",
            self.metrics.active_connections.load(Ordering::Relaxed),
            self.metrics.connections_total.load(Ordering::Relaxed),
            self.rooms.len(),
            self.code_rooms.len(),
            self.metrics.messages_relayed_total.load(Ordering::Relaxed),
            self.metrics.rate_limited_total.load(Ordering::Relaxed),
        )
    }
}
