use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::Message;
use bytes::Bytes;
use dashmap::DashMap;
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::config::Config;

#[derive(Debug, Clone)]
pub enum WireMessage {
    Text(String),
    Binary(Bytes),
    Close,
}

impl From<WireMessage> for Message {
    fn from(value: WireMessage) -> Self {
        match value {
            WireMessage::Text(text) => Message::Text(text.into()),
            WireMessage::Binary(bin) => Message::Binary(bin),
            WireMessage::Close => Message::Close(None),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageSnapshot {
    pub month: String,
    pub outbound_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct NearbyPeer {
    pub peer_id: String,
    pub device_name: String,
    pub tx: mpsc::Sender<Message>,
}

#[derive(Debug, Clone, Serialize)]
pub struct NearbyPeerInfo {
    pub peer_id: String,
    pub device_name: String,
}

#[derive(Debug, Clone)]
pub struct ReceiverSlot {
    pub tx: mpsc::Sender<WireMessage>,
    pub gen: u64,
}

#[derive(Debug)]
pub struct Room {
    pub swarm_mode: bool,
    pub room_type: String,
    pub ttl_secs: u64,
    pub max_downloads: Option<u32>,
    pub completed_downloads: AtomicU32,
    pub password_protected: RwLock<bool>,
    pub sender_tx: RwLock<Option<mpsc::Sender<WireMessage>>>,
    pub receivers: RwLock<HashMap<String, ReceiverSlot>>,
    pub sender_gen: AtomicU64,
    pub next_rx_seq: AtomicU64,
    pub metadata_json: RwLock<Option<String>>,
    pub burn_after_read: RwLock<bool>,
    pub completed: AtomicBool,
    pub streaming_started: AtomicBool,
    pub completed_peers: RwLock<HashSet<String>>,
    receivers_snapshot: RwLock<Arc<Vec<(String, mpsc::Sender<WireMessage>)>>>,
    pub created_at: Instant,
    pub expires_at: Instant,
    pub last_activity_ms: AtomicU64,
    pub grace_deadline: RwLock<Option<Instant>>,
}

impl Room {
    pub fn new(
        burn_after_read: bool,
        swarm_mode: bool,
        room_type: String,
        password_protected: bool,
        ttl_secs: u64,
        max_downloads: Option<u32>,
    ) -> Self {
        let now = Instant::now();
        Self {
            swarm_mode,
            room_type,
            ttl_secs,
            max_downloads,
            completed_downloads: AtomicU32::new(0),
            password_protected: RwLock::new(password_protected),
            sender_tx: RwLock::new(None),
            receivers: RwLock::new(HashMap::new()),
            sender_gen: AtomicU64::new(0),
            next_rx_seq: AtomicU64::new(0),
            metadata_json: RwLock::new(None),
            burn_after_read: RwLock::new(burn_after_read),
            completed: AtomicBool::new(false),
            streaming_started: AtomicBool::new(false),
            completed_peers: RwLock::new(HashSet::new()),
            receivers_snapshot: RwLock::new(Arc::new(Vec::new())),
            created_at: now,
            expires_at: now + Duration::from_secs(ttl_secs),
            last_activity_ms: AtomicU64::new(0),
            grace_deadline: RwLock::new(None),
        }
    }

    pub fn touch(&self) {
        let elapsed_ms = self.created_at.elapsed().as_millis() as u64;
        self.last_activity_ms.store(elapsed_ms, Ordering::Relaxed);
    }

    pub fn set_grace_deadline(&self, duration: Duration) {
        if let Ok(mut guard) = self.grace_deadline.write() {
            *guard = Some(Instant::now() + duration);
        }
    }

    pub fn clear_grace_deadline(&self) {
        if let Ok(mut guard) = self.grace_deadline.write() {
            *guard = None;
        }
    }

    pub fn is_grace_expired(&self) -> bool {
        self.grace_deadline
            .read()
            .ok()
            .and_then(|d| *d)
            .map(|deadline| Instant::now() >= deadline)
            .unwrap_or(false)
    }

    pub fn is_expired(&self) -> bool {
        const ACTIVE_STREAM_HARD_CAP: Duration = Duration::from_secs(12 * 3600);
        if self.created_at.elapsed() >= ACTIVE_STREAM_HARD_CAP {
            return true;
        }
        if self.has_streaming_started() {
            return false;
        }
        Instant::now() >= self.expires_at
    }

    pub fn is_idle(&self, timeout: Duration) -> bool {
        if self.is_expired() {
            return true;
        }
        let now_ms = self.created_at.elapsed().as_millis() as u64;
        let last_ms = self.last_activity_ms.load(Ordering::Relaxed);
        now_ms.saturating_sub(last_ms) > (timeout.as_millis() as u64)
    }

    pub fn increment_downloads(&self) -> (u32, bool) {
        let count = self.completed_downloads.fetch_add(1, Ordering::AcqRel) + 1;
        let reached_max = self.max_downloads.is_some_and(|max| count >= max);
        (count, reached_max)
    }

    pub fn set_burn_after_read(&self, value: bool) {
        if let Ok(mut guard) = self.burn_after_read.write() {
            *guard = value;
        }
    }

    pub fn is_burn_after_read(&self) -> bool {
        self.burn_after_read.read().map(|v| *v).unwrap_or(false)
    }

    pub fn set_password_protected(&self, value: bool) {
        if let Ok(mut guard) = self.password_protected.write() {
            *guard = value;
        }
    }

    pub fn mark_completed(&self) {
        self.completed.store(true, Ordering::Release);
    }

    pub fn is_completed(&self) -> bool {
        self.completed.load(Ordering::Acquire)
    }

    pub fn mark_streaming_started(&self) {
        self.streaming_started.store(true, Ordering::Release);
    }

    pub fn has_streaming_started(&self) -> bool {
        self.streaming_started.load(Ordering::Acquire)
    }

    pub fn mark_peer_completed(&self, peer_id: &str) {
        if let Ok(mut guard) = self.completed_peers.write() {
            guard.insert(peer_id.to_string());
        }
    }

    pub fn all_connected_receivers_completed(&self) -> bool {
        let Ok(receivers) = self.receivers.read() else {
            return false;
        };
        let Ok(completed) = self.completed_peers.read() else {
            return false;
        };
        !completed.is_empty() && receivers.keys().all(|id| completed.contains(id))
    }

    pub fn receiver_ids(&self) -> Vec<String> {
        self.receivers
            .read()
            .map(|r| r.keys().cloned().collect())
            .unwrap_or_default()
    }

    pub fn refresh_receivers_snapshot_locked(&self, receivers: &HashMap<String, ReceiverSlot>) {
        let next = Arc::new(
            receivers
                .iter()
                .map(|(k, v)| (k.clone(), v.tx.clone()))
                .collect::<Vec<_>>(),
        );
        if let Ok(mut guard) = self.receivers_snapshot.write() {
            *guard = next;
        }
    }

    pub fn clear_receivers(&self) {
        if let Ok(mut guard) = self.receivers.write() {
            guard.clear();
            self.refresh_receivers_snapshot_locked(&guard);
        }
    }

    pub fn receiver_snapshot(&self) -> Arc<Vec<(String, mpsc::Sender<WireMessage>)>> {
        self.receivers_snapshot
            .read()
            .map(|g| Arc::clone(&g))
            .unwrap_or_else(|_| Arc::new(Vec::new()))
    }

    pub fn has_any_receiver(&self) -> bool {
        self.receivers.read().map(|r| !r.is_empty()).unwrap_or(false)
    }
}

pub struct AppState {
    pub config: Config,
    pub rooms: DashMap<String, Arc<Room>>,
    pub nearby_groups: DashMap<String, Vec<NearbyPeer>>,
    pub outbound_bytes: AtomicU64,
    outbound_month: AtomicU64,
}

impl AppState {
    pub fn new(config: Config) -> Arc<Self> {
        let (year, month) = current_utc_year_month_parts();
        let current_ym = year_month_index(year, month);
        let current_month_str = format_utc_year_month(year, month);
        let initial_bytes = load_initial_outbound_bytes(
            config.usage_file_path.as_deref(),
            &current_month_str,
        );

        Arc::new(Self {
            config,
            rooms: DashMap::new(),
            nearby_groups: DashMap::new(),
            outbound_bytes: AtomicU64::new(initial_bytes),
            outbound_month: AtomicU64::new(current_ym),
        })
    }

    pub async fn save_usage_to_disk(&self) -> std::io::Result<()> {
        let Some(path) = self.config.usage_file_path.as_ref() else {
            return Ok(());
        };

        self.roll_month_if_needed();
        let tracked_ym = self.outbound_month.load(Ordering::Acquire);
        let outbound_bytes = self.outbound_bytes.load(Ordering::Acquire);
        let year = (tracked_ym / 12) as i64;
        let month = (tracked_ym % 12) + 1;

        let snapshot = UsageSnapshot {
            month: format_utc_year_month(year, month),
            outbound_bytes,
        };
        let json = serde_json::to_vec_pretty(&snapshot).map_err(std::io::Error::other)?;

        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                tokio::fs::create_dir_all(parent).await?;
            }
        }

        let tmp_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| format!("{n}.tmp"))
            .unwrap_or_else(|| "usage.json.tmp".to_string());
        let tmp_path = path.with_file_name(tmp_name);

        tokio::fs::write(&tmp_path, &json).await?;
        if tokio::fs::rename(&tmp_path, path).await.is_err() {
            tokio::fs::write(path, &json).await?;
            let _ = tokio::fs::remove_file(&tmp_path).await;
        }
        Ok(())
    }

    /// Generates and inserts a unique 6-digit numeric PIN room into the in-memory DashMap.
    pub fn create_room(
        &self,
        burn_after_read: bool,
        swarm_mode: bool,
        room_type: String,
        password_protected: bool,
        ttl_secs: u64,
        max_downloads: Option<u32>,
    ) -> Option<String> {
        if self.rooms.len() >= self.config.max_rooms {
            return None;
        }

        let mut rng = rand::rng();
        for _ in 0..32 {
            let pin = format!("{:06}", rng.random_range(0..1_000_000u32));
            if !self.rooms.contains_key(&pin) {
                let room = Arc::new(Room::new(
                    burn_after_read,
                    swarm_mode,
                    room_type.clone(),
                    password_protected,
                    ttl_secs,
                    max_downloads,
                ));
                if self.rooms.insert(pin.clone(), room).is_none() {
                    return Some(pin);
                }
            }
        }
        None
    }

    /// Atomically reserves `bytes_len` against the monthly 9.5 TB outbound cap.
    /// Monthly rollover is handled periodically by the background tick (`roll_month_if_needed`)
    /// so the binary hot path performs only lock-free atomic operations.
    pub fn try_record_outbound(&self, bytes_len: u64) -> Result<u64, u64> {
        let mut current = self.outbound_bytes.load(Ordering::Acquire);
        loop {
            let next = current.saturating_add(bytes_len);
            if next > self.config.max_monthly_bytes {
                return Err(current);
            }
            match self.outbound_bytes.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Ok(next),
                Err(actual) => current = actual,
            }
        }
    }

    pub fn current_outbound_bytes(&self) -> u64 {
        self.roll_month_if_needed();
        self.outbound_bytes.load(Ordering::Acquire)
    }

    /// Sweeps both idle rooms and rooms whose 30s reconnect grace window expired.
    pub fn sweep_expired_rooms(&self) -> Vec<(String, Arc<Room>)> {
        let timeout = Duration::from_secs(self.config.idle_timeout_secs);
        let expired_pins: Vec<String> = self
            .rooms
            .iter()
            .filter(|entry| {
                let room = entry.value();
                room.is_grace_expired() || room.is_idle(timeout)
            })
            .map(|entry| entry.key().clone())
            .collect();

        let mut removed = Vec::new();
        for pin in expired_pins {
            if let Some(entry) = self.rooms.remove(&pin) {
                removed.push(entry);
            }
        }
        removed
    }

    pub fn add_nearby_peer(&self, ip_key: &str, peer: NearbyPeer) -> bool {
        let mut group = self.nearby_groups.entry(ip_key.to_string()).or_default();
        if group.len() >= self.config.max_nearby_per_ip {
            return false;
        }
        group.push(peer);
        true
    }

    pub fn remove_nearby_peer(&self, ip_key: &str, peer_id: &str) {
        if let Some(mut entry) = self.nearby_groups.get_mut(ip_key) {
            entry.retain(|p| p.peer_id != peer_id);
            if entry.is_empty() {
                drop(entry);
                self.nearby_groups.remove(ip_key);
            }
        }
    }

    pub fn snapshot_nearby_group(&self, ip_key: &str) -> Vec<NearbyPeer> {
        self.nearby_groups
            .get(ip_key)
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn roll_month_if_needed(&self) {
        let now_ym = current_utc_year_month();
        let tracked = self.outbound_month.load(Ordering::Acquire);
        if now_ym != tracked
            && self
                .outbound_month
                .compare_exchange(tracked, now_ym, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        {
            self.outbound_bytes.store(0, Ordering::Release);
        }
    }
}

fn load_initial_outbound_bytes(path: Option<&Path>, current_month_str: &str) -> u64 {
    let Some(path) = path else {
        return 0;
    };

    let Ok(raw) = std::fs::read_to_string(path) else {
        return 0;
    };

    match serde_json::from_str::<UsageSnapshot>(&raw) {
        Ok(snapshot) if snapshot.month.trim() == current_month_str => {
            info!(
                month = %current_month_str,
                outbound_bytes = snapshot.outbound_bytes,
                path = %path.display(),
                "restored monthly outbound counter from disk"
            );
            snapshot.outbound_bytes
        }
        Ok(snapshot) => {
            info!(
                previous_month = %snapshot.month,
                current_month = %current_month_str,
                "new UTC month detected, reset monthly outbound counter to 0"
            );
            0
        }
        Err(err) => {
            warn!(
                error = %err,
                path = %path.display(),
                "ignoring malformed usage snapshot file, starting counter at 0"
            );
            0
        }
    }
}

fn current_utc_year_month() -> u64 {
    let (year, month) = current_utc_year_month_parts();
    year_month_index(year, month)
}

fn current_utc_year_month_parts() -> (i64, u64) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m)
}

fn year_month_index(year: i64, month: u64) -> u64 {
    (year as u64) * 12 + (month - 1)
}

fn format_utc_year_month(year: i64, month: u64) -> String {
    format!("{year:04}-{month:02}")
}
