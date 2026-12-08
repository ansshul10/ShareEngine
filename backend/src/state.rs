use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use arc_swap::{ArcSwap, ArcSwapOption};
use axum::extract::ws::Message;
use bytes::Bytes;
use dashmap::DashMap;
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::config::Config;

static COARSE_CLOCK_ORIGIN: OnceLock<Instant> = OnceLock::new();
static COARSE_CLOCK_MS: AtomicU64 = AtomicU64::new(0);

/// Refreshes the shared coarse monotonic millisecond clock (~1s resolution from reaper).
/// Hot-path packet forwarding only reads `coarse_now_ms()` with zero kernel clock syscalls.
pub fn tick_coarse_clock() -> u64 {
    let origin = COARSE_CLOCK_ORIGIN.get_or_init(Instant::now);
    let now_ms = Instant::now().saturating_duration_since(*origin).as_millis() as u64;
    COARSE_CLOCK_MS.store(now_ms, Ordering::Release);
    now_ms
}

#[inline]
pub fn coarse_now_ms() -> u64 {
    COARSE_CLOCK_MS.load(Ordering::Relaxed)
}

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

#[derive(Debug, Clone)]
pub struct LaneSlot {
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
    pub lane_gen: AtomicU64,
    pub extra_sender_lanes: [ArcSwapOption<LaneSlot>; 4],
    pub extra_rx_lanes: [ArcSwapOption<LaneSlot>; 4],
    pub metadata_json: RwLock<Option<String>>,
    pub burn_after_read: RwLock<bool>,
    pub completed: AtomicBool,
    pub streaming_started: AtomicBool,
    pub completed_peers: RwLock<HashSet<String>>,
    receivers_snapshot: ArcSwap<Vec<(String, mpsc::Sender<WireMessage>)>>,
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
        let initial_activity = tick_coarse_clock();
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
            lane_gen: AtomicU64::new(0),
            extra_sender_lanes: [
                ArcSwapOption::from(None),
                ArcSwapOption::from(None),
                ArcSwapOption::from(None),
                ArcSwapOption::from(None),
            ],
            extra_rx_lanes: [
                ArcSwapOption::from(None),
                ArcSwapOption::from(None),
                ArcSwapOption::from(None),
                ArcSwapOption::from(None),
            ],
            metadata_json: RwLock::new(None),
            burn_after_read: RwLock::new(burn_after_read),
            completed: AtomicBool::new(false),
            streaming_started: AtomicBool::new(false),
            completed_peers: RwLock::new(HashSet::new()),
            receivers_snapshot: ArcSwap::from_pointee(Vec::new()),
            created_at: now,
            expires_at: now + Duration::from_secs(ttl_secs),
            last_activity_ms: AtomicU64::new(initial_activity),
            grace_deadline: RwLock::new(None),
        }
    }

    #[inline]
    pub fn touch(&self) {
        self.last_activity_ms.store(coarse_now_ms(), Ordering::Relaxed);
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
        let now_ms = tick_coarse_clock();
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
        self.receivers_snapshot.store(next);
    }

    pub fn clear_receivers(&self) {
        if let Ok(mut guard) = self.receivers.write() {
            guard.clear();
            self.refresh_receivers_snapshot_locked(&guard);
        }
        for lane in &self.extra_rx_lanes {
            lane.store(None);
        }
    }

    #[inline]
    pub fn receiver_snapshot(&self) -> Arc<Vec<(String, mpsc::Sender<WireMessage>)>> {
        self.receivers_snapshot.load_full()
    }

    pub fn register_extra_lane(
        &self,
        is_sender: bool,
        lane: u8,
        tx: mpsc::Sender<WireMessage>,
    ) -> Option<u64> {
        let idx = lane.checked_sub(1)? as usize;
        if idx >= 4 {
            return None;
        }
        let next_gen = self.lane_gen.fetch_add(1, Ordering::AcqRel) + 1;
        let slot = Arc::new(LaneSlot { tx, gen: next_gen });
        let target = if is_sender {
            &self.extra_sender_lanes[idx]
        } else {
            &self.extra_rx_lanes[idx]
        };
        target.store(Some(slot));
        Some(next_gen)
    }

    pub fn clear_extra_lane(&self, is_sender: bool, lane: u8, gen: u64) {
        let Some(idx) = lane.checked_sub(1).map(|v| v as usize) else {
            return;
        };
        if idx >= 4 {
            return;
        }
        let target = if is_sender {
            &self.extra_sender_lanes[idx]
        } else {
            &self.extra_rx_lanes[idx]
        };
        let current = target.load();
        if let Some(slot) = current.as_ref() {
            if slot.gen == gen {
                target.compare_and_swap(&current, None::<Arc<LaneSlot>>);
            }
        }
    }

    #[inline]
    pub fn pick_rx_data_sender(&self, lane: u8) -> Option<mpsc::Sender<WireMessage>> {
        if let Some(idx) = lane.checked_sub(1).map(|v| v as usize) {
            if idx < 4 {
                if let Some(slot) = self.extra_rx_lanes[idx].load_full() {
                    return Some(slot.tx.clone());
                }
                for offset in 1..4 {
                    let probe = (idx + offset) & 3;
                    if let Some(slot) = self.extra_rx_lanes[probe].load_full() {
                        return Some(slot.tx.clone());
                    }
                }
            }
        }
        let primary = self.receivers_snapshot.load();
        primary.first().map(|(_id, tx)| tx.clone())
    }

    pub async fn close_all_extra_lanes(&self) {
        for slot_ref in &self.extra_sender_lanes {
            if let Some(slot) = slot_ref.swap(None) {
                let _ = slot.tx.send(WireMessage::Close).await;
            }
        }
        for slot_ref in &self.extra_rx_lanes {
            if let Some(slot) = slot_ref.swap(None) {
                let _ = slot.tx.send(WireMessage::Close).await;
            }
        }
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
        let _now_ms = tick_coarse_clock();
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

    /// Atomically reserves a group-unique display name (`CALLSIGN · PLATFORM`)
    /// and inserts the peer into `nearby_groups` while holding the shard lock.
    pub fn register_nearby_peer(
        &self,
        ip_key: &str,
        peer_id: String,
        platform_label: &str,
        callsigns: &[&str],
        start_idx: usize,
        tx: mpsc::Sender<Message>,
    ) -> Option<String> {
        let mut group = self.nearby_groups.entry(ip_key.to_string()).or_default();
        if group.len() >= self.config.max_nearby_per_ip {
            return None;
        }

        let used_callsigns: HashSet<String> = group
            .iter()
            .filter_map(|p| {
                p.device_name
                    .split(" · ")
                    .next()
                    .map(|head| head.trim().to_string())
            })
            .collect();

        let total = callsigns.len().max(1);
        let picked_head = (0..total)
            .map(|offset| callsigns[(start_idx + offset) % total])
            .find(|&name| !used_callsigns.contains(name))
            .map(|name| name.to_string())
            .unwrap_or_else(|| {
                let base = callsigns[start_idx % total];
                let mut suffix = 2usize;
                loop {
                    let candidate = format!("{base} #{suffix}");
                    if !used_callsigns.contains(&candidate) {
                        break candidate;
                    }
                    suffix += 1;
                }
            });

        let device_name = format!("{picked_head} · {platform_label}");
        group.push(NearbyPeer {
            peer_id,
            device_name: device_name.clone(),
            tx,
        });
        Some(device_name)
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
