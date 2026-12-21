//! Persistent device state, trusted peer certificate pinning, offer rate limits, and resume bitmaps.

use anyhow::{Context, Result};
use dashmap::DashMap;
use rand::RngCore;
use se_proto::TurboTransportKind;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Record persisted per trusted or blocked Turbo peer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedTurboPeer {
    pub device_id: String,
    pub name: String,
    pub cert_fp: String,
    pub auto_accept: bool,
    pub blocked: bool,
    pub first_seen_ms: u64,
}

/// Persistent local configuration & identity for `apps/turbo`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPersistedState {
    pub device_id: String,
    pub device_name: String,
    pub download_dir: PathBuf,
    pub start_at_login: bool,
    #[serde(default)]
    pub one_sided_enabled: bool,
    pub transport: TurboTransportKind,
    pub approved_origins: Vec<String>,
    pub trusted_peers: HashMap<String, TrustedTurboPeer>,
}

/// Persistent resume checkpoint stored per transfer fingerprint.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurboResumeRecord {
    pub fingerprint_key: String,
    pub root_name: String,
    pub is_folder: bool,
    pub total_bytes: u64,
    pub block_size: usize,
    pub total_blocks: u32,
    pub verified_blocks: Vec<bool>,
    pub block_hashes: Vec<Option<String>>,
    pub temp_paths: Vec<String>,
}

/// Sliding-window rate limiter protecting the native accept prompt from malicious LAN spam.
pub struct OfferRateLimiter {
    window: Duration,
    max_per_window: usize,
    buckets: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl OfferRateLimiter {
    #[must_use]
    pub fn new(window: Duration, max_per_window: usize) -> Self {
        Self {
            window,
            max_per_window,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn allow(&self, sender_id: &str) -> bool {
        let mut guard = self.buckets.lock().expect("rate limiter mutex poisoned");
        let now = Instant::now();
        let entry = guard.entry(sender_id.to_string()).or_default();
        while entry
            .front()
            .is_some_and(|&ts| now.duration_since(ts) > self.window)
        {
            entry.pop_front();
        }
        if entry.len() >= self.max_per_window {
            return false;
        }
        entry.push_back(now);
        true
    }
}

/// Thread-safe state repository rooted in `data_dir`.
pub struct StateStore {
    data_dir: PathBuf,
    state: Mutex<AgentPersistedState>,
    sessions: DashMap<String, (String, u64)>,
}

impl StateStore {
    /// Loads existing `identity.json` or creates defaults inside `data_dir`.
    pub fn open(
        data_dir: &Path,
        default_name: Option<String>,
        default_transport: TurboTransportKind,
    ) -> Result<Self> {
        fs::create_dir_all(data_dir)?;
        fs::create_dir_all(data_dir.join("resumes"))?;
        let state_path = data_dir.join("identity.json");

        let mut loaded: AgentPersistedState = if state_path.exists() {
            let raw = fs::read_to_string(&state_path).context("read identity.json")?;
            serde_json::from_str(&raw).context("parse identity.json")?
        } else {
            let dl_dir = default_download_dir(data_dir);
            fs::create_dir_all(&dl_dir)?;
            let mut id_bytes = [0u8; 16];
            rand::rng().fill_bytes(&mut id_bytes);
            AgentPersistedState {
                device_id: format!("turbo-{}", hex::encode(id_bytes)),
                device_name: default_name.clone().unwrap_or_else(default_hostname),
                download_dir: dl_dir,
                start_at_login: false,
                one_sided_enabled: false,
                transport: default_transport,
                approved_origins: Vec::new(),
                trusted_peers: HashMap::new(),
            }
        };

        if let Some(name) = default_name
            && !name.trim().is_empty()
        {
            loaded.device_name = name;
        }
        loaded.transport = default_transport;
        fs::create_dir_all(&loaded.download_dir)?;

        let store = Self {
            data_dir: data_dir.to_path_buf(),
            state: Mutex::new(loaded),
            sessions: DashMap::new(),
        };
        store.persist()?;
        Ok(store)
    }

    pub fn snapshot(&self) -> AgentPersistedState {
        self.state.lock().expect("state mutex poisoned").clone()
    }

    pub fn update<F>(&self, f: F) -> Result<AgentPersistedState>
    where
        F: FnOnce(&mut AgentPersistedState),
    {
        let next = {
            let mut guard = self.state.lock().expect("state mutex poisoned");
            f(&mut guard);
            guard.clone()
        };
        self.persist_state(&next)?;
        Ok(next)
    }

    pub fn approve_origin(&self, origin: &str) -> Result<()> {
        self.update(|s| {
            if !s.approved_origins.iter().any(|o| o == origin) {
                s.approved_origins.push(origin.to_string());
            }
        })?;
        Ok(())
    }

    #[must_use]
    pub fn is_origin_approved(&self, origin: &str) -> bool {
        self.state
            .lock()
            .expect("state mutex poisoned")
            .approved_origins
            .iter()
            .any(|o| o == origin)
    }

    /// Mints a random 256-bit bearer token for an approved browser origin.
    pub fn issue_session(&self, origin: &str) -> (String, u64) {
        let mut raw = [0u8; 32];
        rand::rng().fill_bytes(&mut raw);
        let token = hex::encode(raw);
        let expires_at = now_ms() + 12 * 3600 * 1000;
        self.sessions
            .insert(token.clone(), (origin.to_string(), expires_at));
        (token, expires_at)
    }

    /// Validates bearer token in constant time and checks expiration.
    #[must_use]
    pub fn validate_session(&self, candidate: &str) -> bool {
        let now = now_ms();
        let mut valid = false;
        self.sessions.retain(|_, (_, exp)| *exp > now);
        for entry in self.sessions.iter() {
            if crate::cert::constant_time_eq(entry.key().as_bytes(), candidate.as_bytes())
                && entry.value().1 > now
            {
                valid = true;
            }
        }
        valid
    }

    pub fn upsert_trusted_peer(&self, peer: TrustedTurboPeer) -> Result<()> {
        self.update(|s| {
            s.trusted_peers.insert(peer.device_id.clone(), peer);
        })?;
        Ok(())
    }

    pub fn verify_peer_pin(
        &self,
        device_id: &str,
        cert_fp: &str,
    ) -> Result<Option<TrustedTurboPeer>> {
        let guard = self.state.lock().expect("state mutex poisoned");
        let Some(existing) = guard.trusted_peers.get(device_id) else {
            return Ok(None);
        };
        if !crate::cert::constant_time_eq(
            existing.cert_fp.to_ascii_lowercase().as_bytes(),
            cert_fp.to_ascii_lowercase().as_bytes(),
        ) {
            anyhow::bail!(
                "pinned certificate fingerprint mismatch for peer {device_id} (possible impersonation)"
            );
        }
        Ok(Some(existing.clone()))
    }

    pub fn save_resume(&self, rec: &TurboResumeRecord) -> Result<()> {
        let path = self.resume_path(&rec.fingerprint_key);
        let tmp = path.with_extension("json.tmp");
        let json = serde_json::to_string_pretty(rec)?;
        fs::write(&tmp, json)?;
        fs::rename(tmp, path)?;
        Ok(())
    }

    #[must_use]
    pub fn load_resume(&self, fingerprint_key: &str) -> Option<TurboResumeRecord> {
        let path = self.resume_path(fingerprint_key);
        let raw = fs::read_to_string(path).ok()?;
        serde_json::from_str(&raw).ok()
    }

    pub fn delete_resume(&self, fingerprint_key: &str) {
        let _ = fs::remove_file(self.resume_path(fingerprint_key));
    }

    fn resume_path(&self, key: &str) -> PathBuf {
        let clean: String = key
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(96)
            .collect();
        self.data_dir.join("resumes").join(format!("{clean}.json"))
    }

    fn persist(&self) -> Result<()> {
        let snap = self.snapshot();
        self.persist_state(&snap)
    }

    fn persist_state(&self, state: &AgentPersistedState) -> Result<()> {
        let path = self.data_dir.join("identity.json");
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, serde_json::to_string_pretty(state)?)?;
        fs::rename(tmp, path)?;
        Ok(())
    }
}

/// Resolves platform default data directory (`~/.local/share/shareengine-turbo` / `%LOCALAPPDATA%`).
#[must_use]
pub fn default_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(local).join("ShareEngineTurbo");
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home).join("Library/Application Support/ShareEngineTurbo");
    }
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
        return PathBuf::from(xdg).join("shareengine-turbo");
    }
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home).join(".local/share/shareengine-turbo");
    }
    PathBuf::from(".shareengine-turbo")
}

fn default_download_dir(data_dir: &Path) -> PathBuf {
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let dl = PathBuf::from(home).join("Downloads").join("ShareEngine");
        if dl.parent().is_some_and(Path::exists) {
            return dl;
        }
    }
    data_dir.join("downloads")
}

fn default_hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if cfg!(target_os = "windows") {
                "Windows PC".to_string()
            } else if cfg!(target_os = "macos") {
                "Mac".to_string()
            } else {
                "Linux PC".to_string()
            }
        })
}

#[must_use]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_pinning_rejects_mismatched_cert_fp_and_rate_limiter_enforces_cap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = StateStore::open(
            dir.path(),
            Some("Test Box".into()),
            TurboTransportKind::TcpTls,
        )
        .expect("open");

        store
            .upsert_trusted_peer(TrustedTurboPeer {
                device_id: "peer-1".into(),
                name: "Peer One".into(),
                cert_fp: "aaaa".into(),
                auto_accept: true,
                blocked: false,
                first_seen_ms: now_ms(),
            })
            .expect("upsert");

        assert!(
            store
                .verify_peer_pin("peer-1", "AAAA")
                .expect("ok")
                .is_some()
        );
        assert!(store.verify_peer_pin("peer-1", "bbbb").is_err());

        let (tok, _) = store.issue_session("http://localhost:5173");
        assert!(store.validate_session(&tok));
        assert!(!store.validate_session("wrong-token"));

        let rl = OfferRateLimiter::new(Duration::from_secs(60), 2);
        assert!(rl.allow("sender-x"));
        assert!(rl.allow("sender-x"));
        assert!(!rl.allow("sender-x"));
    }
}
