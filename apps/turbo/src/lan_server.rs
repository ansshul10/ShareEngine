//! Opt-in LAN HTTP/HTTPS transfer server (`/lan/v1/*`) for One-Sided Turbo mode
//! (Browser <-> Desktop `shareengine-turbo` over parallel TCP streams without WebRTC SCTP caps).

use crate::cert::{build_lan_tls_server_config, constant_time_eq};
use crate::sanitize::resolve_safe_output_path;
use crate::state_store::{StateStore, TurboResumeRecord, now_ms};
use crate::transfer::{
    CollectedSourceManifest, SendBlockDesc, SourceFileSpec, collect_source_manifest,
    open_sequential_read, pick_native_paths, positional_read_exact, positional_write_all,
};
use crate::transport::tcp_tls::{SOCKET_BUF_BYTES, tune_socket, tune_tcp_stream};
use anyhow::{Context, Result};
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path as AxumPath, Request, State};
use axum::http::header::{
    ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, ACCESS_CONTROL_MAX_AGE,
    AUTHORIZATION, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, HOST,
    HeaderMap, HeaderName, HeaderValue, ORIGIN, RANGE, RETRY_AFTER, VARY,
};
use axum::http::{Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use dashmap::DashMap;
use futures_util::stream;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as AutoHttpBuilder;
use rand::RngCore;
use rustls::ServerConfig;
use se_core::{DEFAULT_BLOCK_SIZE, hash_block, hash_block_hashes};
use se_proto::{
    LanSessionFileEntry, OneSidedDirection, TurboEvent, TurboLanCaps, TurboLanSessionRequest,
    TurboLanSessionResponse,
};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::pin::pin;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify, broadcast, mpsc, watch};
use tokio_rustls::TlsAcceptor;
use tracing::{debug, warn};

static HEADER_CORP: HeaderName = HeaderName::from_static("cross-origin-resource-policy");
static HEADER_PNA: HeaderName = HeaderName::from_static("access-control-allow-private-network");
static HEADER_BLOCK_BLAKE3: HeaderName = HeaderName::from_static("x-block-blake3");
static HEADER_BLOCK_INDEX: HeaderName = HeaderName::from_static("x-block-index");

const MAX_INFLIGHT_BLOCK_WRITES: usize = 16;
const LAN_READ_POOL_BUFFERS: usize = 16;
const LAN_H2_INITIAL_STREAM_WINDOW: u32 = 8 * 1024 * 1024;
const LAN_H2_INITIAL_CONN_WINDOW: u32 = 32 * 1024 * 1024;
const LAN_H2_MAX_FRAME_SIZE: u32 = 64 * 1024;
const RESUME_SAVE_BLOCK_INTERVAL: u32 = 32;
const RESUME_SAVE_MIN_INTERVAL_MS: u64 = 1000;
const SESSION_TTL_MS: u64 = 30 * 60 * 1000;
const STREAM_CHUNK_BYTES: usize = 256 * 1024;

/// Configuration for the opt-in One-Sided Turbo LAN listener.
#[derive(Debug, Clone, Default)]
pub enum LanListenerMode {
    #[default]
    Disabled,
    LocalHttp,
    Tls {
        cert_path: PathBuf,
        key_path: PathBuf,
    },
}

#[derive(Debug, Clone, Default)]
pub struct LanServerConfig {
    pub mode: LanListenerMode,
    pub bind_ip: Option<IpAddr>,
    pub port: Option<u16>,
    pub public_host: Option<String>,
}

#[derive(Debug, Clone)]
struct RecvBlockSlot {
    file_slot: usize,
    offset_in_file: u64,
    byte_len: usize,
}

struct PendingWriteGuard {
    inflight: Arc<AtomicUsize>,
    drain_notify: Arc<Notify>,
}

impl Drop for PendingWriteGuard {
    fn drop(&mut self) {
        self.inflight.fetch_sub(1, Ordering::AcqRel);
        self.drain_notify.notify_waiters();
    }
}

struct QueuedBlockWrite {
    file: Arc<File>,
    offset: u64,
    data: Bytes,
    _guard: PendingWriteGuard,
}

struct LanReadBufferPool {
    bufs: StdMutex<Vec<Vec<u8>>>,
    buf_cap: usize,
}

impl LanReadBufferPool {
    fn new(count: usize, buf_cap: usize) -> Arc<Self> {
        let mut prealloc = Vec::with_capacity(count);
        for _ in 0..count {
            prealloc.push(vec![0u8; buf_cap]);
        }
        Arc::new(Self {
            bufs: StdMutex::new(prealloc),
            buf_cap,
        })
    }

    fn acquire(&self, min_len: usize) -> Vec<u8> {
        let mut guard = self.bufs.lock().expect("lan read pool lock");
        if let Some(mut buf) = guard.pop() {
            if buf.len() < min_len {
                buf.resize(min_len, 0);
            }
            return buf;
        }
        vec![0u8; min_len.max(self.buf_cap)]
    }

    fn release(&self, mut buf: Vec<u8>) {
        if buf.capacity() < self.buf_cap {
            return;
        }
        if buf.len() != self.buf_cap {
            buf.resize(self.buf_cap, 0);
        }
        let mut guard = self.bufs.lock().expect("lan read pool lock");
        if guard.len() < LAN_READ_POOL_BUFFERS {
            guard.push(buf);
        }
    }
}

struct PooledReadBytes {
    buf: Vec<u8>,
    len: usize,
    pool: Arc<LanReadBufferPool>,
}

impl AsRef<[u8]> for PooledReadBytes {
    fn as_ref(&self) -> &[u8] {
        &self.buf[..self.len]
    }
}

impl Drop for PooledReadBytes {
    fn drop(&mut self) {
        let buf = std::mem::take(&mut self.buf);
        if buf.capacity() > 0 {
            self.pool.release(buf);
        }
    }
}

enum SessionPayload {
    Send {
        sources: Vec<SourceFileSpec>,
        blocks: Vec<SendBlockDesc>,
        open_files: DashMap<u32, Arc<File>>,
        read_pool: Arc<LanReadBufferPool>,
        cached_block_hashes: StdMutex<Vec<Option<String>>>,
        bytes_served: AtomicU64,
    },
    Receive {
        entries: Vec<LanSessionFileEntry>,
        save_root: PathBuf,
        files: Vec<Arc<File>>,
        blocks: Vec<RecvBlockSlot>,
        verified_blocks: StdMutex<Vec<bool>>,
        block_hashes: StdMutex<Vec<Option<String>>>,
        bytes_received: AtomicU64,
        inflight_writes: Arc<AtomicUsize>,
        drain_notify: Arc<Notify>,
        write_tx: StdMutex<Option<mpsc::Sender<QueuedBlockWrite>>>,
        writer_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
        write_error: Arc<StdMutex<Option<String>>>,
        last_resume_save_ms: AtomicU64,
    },
}

struct ActiveLanSession {
    transfer_id: u32,
    direction: OneSidedDirection,
    token: String,
    expires_at_ms: u64,
    root_name: String,
    is_folder: bool,
    total_bytes: u64,
    block_size: usize,
    total_blocks: u32,
    fingerprint_key: String,
    started_at: Instant,
    last_progress_ms: AtomicU64,
    payload: SessionPayload,
}

struct LanRuntimeHandle {
    bound_addr: SocketAddr,
    shutdown_tx: Option<watch::Sender<bool>>,
    server_task: Option<tokio::task::JoinHandle<()>>,
}

/// Manages active per-transfer capability sessions and spawns the LAN HTTP/HTTPS server.
pub struct LanServerManager {
    cfg: LanServerConfig,
    state_store: Arc<StateStore>,
    events_tx: broadcast::Sender<TurboEvent>,
    completed_paths: Arc<DashMap<u32, PathBuf>>,
    sessions: DashMap<u32, Arc<ActiveLanSession>>,
    next_transfer_id: AtomicU32,
    allowed_origins: HashSet<String>,
    base_allowed_hosts: HashSet<String>,
    allowed_hosts: StdMutex<HashSet<String>>,
    cached_caps: StdMutex<Option<TurboLanCaps>>,
    runtime: StdMutex<Option<LanRuntimeHandle>>,
    toggle_lock: tokio::sync::Mutex<()>,
}

impl LanServerManager {
    /// Starts the LAN server if `cfg.mode` is enabled, or returns a toggleable dormant manager.
    pub async fn start(
        cfg: LanServerConfig,
        allowed_origins: HashSet<String>,
        state_store: Arc<StateStore>,
        events_tx: broadcast::Sender<TurboEvent>,
        completed_paths: Arc<DashMap<u32, PathBuf>>,
    ) -> Result<Arc<Self>> {
        let mut base_allowed_hosts = HashSet::new();
        base_allowed_hosts.insert("127.0.0.1".to_string());
        base_allowed_hosts.insert("localhost".to_string());

        let initially_enabled = !matches!(cfg.mode, LanListenerMode::Disabled);
        let mgr = Arc::new(Self {
            cfg,
            state_store,
            events_tx,
            completed_paths,
            sessions: DashMap::new(),
            next_transfer_id: AtomicU32::new(100_000),
            allowed_origins,
            base_allowed_hosts: base_allowed_hosts.clone(),
            allowed_hosts: StdMutex::new(base_allowed_hosts),
            cached_caps: StdMutex::new(None),
            runtime: StdMutex::new(None),
            toggle_lock: tokio::sync::Mutex::new(()),
        });

        if initially_enabled {
            mgr.set_enabled(true).await?;
        }

        Ok(mgr)
    }

    /// Returns `true` when custom/trusted LAN TLS cert paths are configured.
    #[must_use]
    pub fn has_tls_cert(&self) -> bool {
        matches!(self.cfg.mode, LanListenerMode::Tls { .. })
    }

    /// Enables or stops the opt-in One-Sided LAN listener dynamically at runtime.
    pub async fn set_enabled(self: &Arc<Self>, enabled: bool) -> Result<Option<TurboLanCaps>> {
        let _guard = self.toggle_lock.lock().await;
        if !enabled {
            self.shutdown();
            return Ok(None);
        }

        if let Some(existing) = self.caps() {
            return Ok(Some(existing));
        }

        let (tls_cfg, scheme): (Option<Arc<ServerConfig>>, &str) = match &self.cfg.mode {
            LanListenerMode::Tls {
                cert_path,
                key_path,
            } => {
                let sc = build_lan_tls_server_config(cert_path, key_path)?;
                (Some(Arc::new(sc)), "https")
            }
            LanListenerMode::LocalHttp | LanListenerMode::Disabled => (None, "http"),
        };

        let bind_ip = self
            .cfg
            .bind_ip
            .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        let listener = bind_lan_tcp_listener(bind_ip, self.cfg.port).await?;
        let bound_addr = listener.local_addr()?;

        let mut next_hosts = self.base_allowed_hosts.clone();
        let detected_lan_ip = detect_primary_lan_ip();
        if let Some(ip) = detected_lan_ip {
            next_hosts.insert(ip.to_string());
        }
        if let Some(ref h) = self.cfg.public_host {
            let clean = h.trim().to_ascii_lowercase();
            if !clean.is_empty() {
                next_hosts.insert(clean);
            }
        }

        let advertised_host = self
            .cfg
            .public_host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                if bind_ip.is_loopback() {
                    "127.0.0.1".to_string()
                } else if !bind_ip.is_unspecified() {
                    bind_ip.to_string()
                } else if let Some(ip) = detected_lan_ip {
                    ip.to_string()
                } else {
                    "127.0.0.1".to_string()
                }
            });

        let base_url = format!("{scheme}://{advertised_host}:{}", bound_addr.port());
        let caps = TurboLanCaps {
            base_url,
            tls_trusted: tls_cfg.is_some(),
        };

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let router = build_lan_router(Arc::clone(self));
        let task = if let Some(server_cfg) = tls_cfg {
            let acceptor = TlsAcceptor::from(server_cfg);
            tokio::spawn(async move {
                serve_lan_tls(listener, acceptor, router, shutdown_rx).await;
            })
        } else {
            tokio::spawn(async move {
                serve_lan_plain(listener, router, shutdown_rx).await;
            })
        };

        *self.allowed_hosts.lock().expect("allowed_hosts lock") = next_hosts;
        *self.cached_caps.lock().expect("cached_caps lock") = Some(caps.clone());
        *self.runtime.lock().expect("runtime lock") = Some(LanRuntimeHandle {
            bound_addr,
            shutdown_tx: Some(shutdown_tx),
            server_task: Some(task),
        });

        Ok(Some(caps))
    }

    #[must_use]
    pub fn caps(&self) -> Option<TurboLanCaps> {
        self.cached_caps.lock().expect("cached_caps lock").clone()
    }

    #[must_use]
    pub fn bound_addr(&self) -> Option<SocketAddr> {
        self.runtime
            .lock()
            .expect("runtime lock")
            .as_ref()
            .map(|r| r.bound_addr)
    }

    /// Provisions a scoped, short-lived capability session after explicit consent/selection.
    pub async fn provision_session(
        &self,
        req: TurboLanSessionRequest,
    ) -> Result<TurboLanSessionResponse> {
        let Some(caps) = self.caps() else {
            anyhow::bail!(
                "One-Sided Turbo LAN listener is not active (enable in tray/Settings or start helper with --lan-http / LAN TLS cert)"
            );
        };

        self.purge_expired();

        let transfer_id = req
            .transfer_id
            .unwrap_or_else(|| self.next_transfer_id.fetch_add(1, Ordering::Relaxed));
        let mut raw_tok = [0u8; 32];
        rand::rng().fill_bytes(&mut raw_tok);
        let token = hex::encode(raw_tok);
        let expires_at = now_ms() + SESSION_TTL_MS;

        match req.direction {
            OneSidedDirection::Send => {
                let paths: Vec<PathBuf> =
                    if let Some(explicit) = req.paths.filter(|p| !p.is_empty()) {
                        explicit.into_iter().map(PathBuf::from).collect()
                    } else {
                        let pick_mode = req.pick_mode.unwrap_or(se_proto::TurboPickMode::Files);
                        tokio::task::spawn_blocking(move || pick_native_paths(pick_mode))
                            .await
                            .unwrap_or_default()
                    };

                if paths.is_empty() {
                    return Ok(TurboLanSessionResponse {
                        transfer_id,
                        direction: OneSidedDirection::Send,
                        base_url: caps.base_url.clone(),
                        token: String::new(),
                        expires_at,
                        root_name: String::new(),
                        is_folder: false,
                        total_bytes: 0,
                        block_size: DEFAULT_BLOCK_SIZE as u32,
                        total_blocks: 0,
                        canceled_picker: true,
                        files: Vec::new(),
                        have_blocks: Vec::new(),
                    });
                }

                let collected: CollectedSourceManifest =
                    tokio::task::spawn_blocking(move || collect_source_manifest(&paths)).await??;
                let files: Vec<LanSessionFileEntry> = collected
                    .sources
                    .iter()
                    .filter(|s| !s.entry.is_dir)
                    .map(|s| LanSessionFileEntry {
                        file_index: s.entry.file_index,
                        relative_path: s.entry.relative_path.clone(),
                        size: s.entry.size,
                    })
                    .collect();
                let total_blocks = collected.blocks.len() as u32;
                let cached_hashes = vec![None; total_blocks as usize];

                let sess = Arc::new(ActiveLanSession {
                    transfer_id,
                    direction: OneSidedDirection::Send,
                    token: token.clone(),
                    expires_at_ms: expires_at,
                    root_name: collected.root_name.clone(),
                    is_folder: collected.is_folder,
                    total_bytes: collected.total_bytes,
                    block_size: DEFAULT_BLOCK_SIZE,
                    total_blocks,
                    fingerprint_key: collected.fingerprint_key.clone(),
                    started_at: Instant::now(),
                    last_progress_ms: AtomicU64::new(0),
                    payload: SessionPayload::Send {
                        sources: collected.sources,
                        blocks: collected.blocks,
                        open_files: DashMap::new(),
                        read_pool: LanReadBufferPool::new(
                            LAN_READ_POOL_BUFFERS,
                            DEFAULT_BLOCK_SIZE,
                        ),
                        cached_block_hashes: StdMutex::new(cached_hashes),
                        bytes_served: AtomicU64::new(0),
                    },
                });
                self.sessions.insert(transfer_id, sess);

                Ok(TurboLanSessionResponse {
                    transfer_id,
                    direction: OneSidedDirection::Send,
                    base_url: caps.base_url.clone(),
                    token,
                    expires_at,
                    root_name: collected.root_name,
                    is_folder: collected.is_folder,
                    total_bytes: collected.total_bytes,
                    block_size: DEFAULT_BLOCK_SIZE as u32,
                    total_blocks,
                    canceled_picker: false,
                    files,
                    have_blocks: Vec::new(),
                })
            }
            OneSidedDirection::Receive => {
                let raw_name = req
                    .root_name
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("received-transfer.bin")
                    .to_string();
                let block_size = req
                    .block_size
                    .map(|b| (b as usize).clamp(64 * 1024, DEFAULT_BLOCK_SIZE))
                    .unwrap_or(DEFAULT_BLOCK_SIZE);

                let entries = if !req.files.is_empty() {
                    req.files
                } else {
                    vec![LanSessionFileEntry {
                        file_index: 0,
                        relative_path: raw_name.clone(),
                        size: req.total_bytes.unwrap_or(0),
                    }]
                };
                let is_folder = req.is_folder.unwrap_or(entries.len() > 1);
                let total_bytes: u64 = entries.iter().map(|e| e.size).sum();

                let dl_dir = self.state_store.snapshot().download_dir;
                let save_root = if is_folder || entries.len() > 1 {
                    resolve_safe_output_path(&dl_dir, &raw_name, "ShareEngineFolder")
                } else {
                    dl_dir.clone()
                };
                if is_folder || entries.len() > 1 {
                    fs::create_dir_all(&save_root)?;
                }

                let mut files = Vec::with_capacity(entries.len());
                let mut temp_paths = Vec::with_capacity(entries.len());
                let mut blocks = Vec::new();
                let mut primary_output_path: Option<PathBuf> = None;

                for (slot_idx, entry) in entries.iter().enumerate() {
                    let target_path = if entries.len() == 1 && !is_folder {
                        resolve_safe_output_path(&save_root, &raw_name, "received.bin")
                    } else {
                        resolve_safe_output_path(&save_root, &entry.relative_path, "file.bin")
                    };
                    if primary_output_path.is_none() {
                        primary_output_path = Some(if is_folder || entries.len() > 1 {
                            save_root.clone()
                        } else {
                            target_path.clone()
                        });
                    }
                    if let Some(parent) = target_path.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    let f = OpenOptions::new()
                        .create(true)
                        .truncate(false)
                        .read(true)
                        .write(true)
                        .open(&target_path)
                        .with_context(|| format!("open {}", target_path.display()))?;
                    f.set_len(entry.size)?;
                    temp_paths.push(target_path.display().to_string());
                    files.push(Arc::new(f));

                    let count = if entry.size == 0 {
                        0
                    } else {
                        entry.size.div_ceil(block_size as u64) as usize
                    };
                    for b in 0..count {
                        let off = b as u64 * block_size as u64;
                        let len = (entry.size - off).min(block_size as u64) as usize;
                        blocks.push(RecvBlockSlot {
                            file_slot: slot_idx,
                            offset_in_file: off,
                            byte_len: len,
                        });
                    }
                }

                if let Some(out) = primary_output_path {
                    self.completed_paths.insert(transfer_id, out);
                }

                let total_blocks = blocks.len() as u32;
                let fp_key = req
                    .fingerprint_key
                    .unwrap_or_else(|| format!("lan-{transfer_id}-{total_bytes}"));

                let mut verified = vec![false; total_blocks as usize];
                let mut block_hashes = vec![None; total_blocks as usize];
                let mut have_blocks = Vec::new();
                let mut already_bytes = 0u64;

                if let Some(existing) = self.state_store.load_resume(&fp_key)
                    && existing.total_bytes == total_bytes
                    && existing.total_blocks == total_blocks
                    && existing.block_size == block_size
                {
                    for (idx, done) in existing.verified_blocks.iter().enumerate() {
                        if *done
                            && idx < blocks.len()
                            && existing
                                .block_hashes
                                .get(idx)
                                .and_then(|h| h.as_ref())
                                .is_some()
                        {
                            verified[idx] = true;
                            block_hashes[idx] = existing.block_hashes[idx].clone();
                            have_blocks.push(idx as u32);
                            already_bytes += blocks[idx].byte_len as u64;
                        }
                    }
                }

                let resume_rec = TurboResumeRecord {
                    fingerprint_key: fp_key.clone(),
                    root_name: raw_name.clone(),
                    is_folder,
                    total_bytes,
                    block_size,
                    total_blocks,
                    verified_blocks: verified.clone(),
                    block_hashes: block_hashes.clone(),
                    temp_paths,
                };
                let _ = self.state_store.save_resume(&resume_rec);

                let inflight_writes = Arc::new(AtomicUsize::new(0));
                let drain_notify = Arc::new(Notify::new());
                let write_error = Arc::new(StdMutex::new(None));
                let (write_tx, mut write_rx) =
                    mpsc::channel::<QueuedBlockWrite>(MAX_INFLIGHT_BLOCK_WRITES);
                let err_slot = Arc::clone(&write_error);
                let writer_task = tokio::task::spawn_blocking(move || {
                    while let Some(job) = write_rx.blocking_recv() {
                        if let Err(err) = positional_write_all(&job.file, job.offset, &job.data) {
                            let mut guard = err_slot.lock().expect("write_error lock");
                            if guard.is_none() {
                                *guard = Some(err.to_string());
                            }
                        }
                        // Ensure `_guard` drops after `positional_write_all` completes and records any error.
                        drop(job);
                    }
                });

                let sess = Arc::new(ActiveLanSession {
                    transfer_id,
                    direction: OneSidedDirection::Receive,
                    token: token.clone(),
                    expires_at_ms: expires_at,
                    root_name: raw_name.clone(),
                    is_folder,
                    total_bytes,
                    block_size,
                    total_blocks,
                    fingerprint_key: fp_key,
                    started_at: Instant::now(),
                    last_progress_ms: AtomicU64::new(0),
                    payload: SessionPayload::Receive {
                        entries: entries.clone(),
                        save_root,
                        files,
                        blocks,
                        verified_blocks: StdMutex::new(verified),
                        block_hashes: StdMutex::new(block_hashes),
                        bytes_received: AtomicU64::new(already_bytes),
                        inflight_writes,
                        drain_notify,
                        write_tx: StdMutex::new(Some(write_tx)),
                        writer_task: Mutex::new(Some(writer_task)),
                        write_error,
                        last_resume_save_ms: AtomicU64::new(0),
                    },
                });
                self.sessions.insert(transfer_id, sess);

                Ok(TurboLanSessionResponse {
                    transfer_id,
                    direction: OneSidedDirection::Receive,
                    base_url: caps.base_url.clone(),
                    token,
                    expires_at,
                    root_name: raw_name,
                    is_folder,
                    total_bytes,
                    block_size: block_size as u32,
                    total_blocks,
                    canceled_picker: false,
                    files: entries,
                    have_blocks,
                })
            }
        }
    }

    /// Cancels an active LAN session by ID (used by loopback `/v1/cancel`).
    pub fn cancel_session(&self, transfer_id: u32) -> bool {
        if let Some((_, sess)) = self.sessions.remove(&transfer_id) {
            if let SessionPayload::Receive { write_tx, .. } = &sess.payload {
                *write_tx.lock().expect("write_tx lock") = None;
            }
            true
        } else {
            false
        }
    }

    fn purge_expired(&self) {
        let now = now_ms();
        self.sessions.retain(|_, s| s.expires_at_ms > now);
    }

    pub fn shutdown(&self) {
        self.sessions.clear();
        *self.cached_caps.lock().expect("cached_caps lock") = None;
        if let Some(mut handle) = self.runtime.lock().expect("runtime lock").take() {
            if let Some(tx) = handle.shutdown_tx.take() {
                let _ = tx.send(true);
            }
            if let Some(h) = handle.server_task.take() {
                h.abort();
            }
        }
    }
}

/// Validates that a peer TCP source address is on the local network or loopback.
#[must_use]
pub fn is_lan_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_lan_or_loopback_ip(IpAddr::V4(v4));
            }
            v6.is_loopback()
                || ((v6.segments()[0] & 0xfe00) == 0xfc00)
                || ((v6.segments()[0] & 0xffc0) == 0xfe80)
        }
    }
}

/// Validates HTTP `Host` header against local LAN IP/hostname or `<a-b-c-d>.lan.*` private patterns.
#[must_use]
pub fn is_allowed_lan_host(raw_host: &str, allowed_hosts: &HashSet<String>) -> bool {
    let trimmed = raw_host.trim();
    let host_part = if let Some(rest) = trimmed.strip_prefix('[') {
        let Some((v6_host, after)) = rest.split_once(']') else {
            return false;
        };
        if let Some(port_part) = after.strip_prefix(':')
            && (port_part.is_empty() || !port_part.chars().all(|c| c.is_ascii_digit()))
        {
            return false;
        }
        v6_host.to_ascii_lowercase()
    } else if let Some((h, port_part)) = trimmed.split_once(':') {
        if port_part.is_empty() || !port_part.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
        h.to_ascii_lowercase()
    } else {
        trimmed.to_ascii_lowercase()
    };

    if allowed_hosts.contains(&host_part) {
        return true;
    }
    if let Ok(ip) = host_part.parse::<IpAddr>()
        && is_lan_or_loopback_ip(ip)
    {
        return true;
    }
    // Check algorithmic `<a-b-c-d>.lan.<domain>` hostnames for private IPv4s
    if let Some((first_label, rest)) = host_part.split_once('.')
        && rest.starts_with("lan.")
    {
        let octets: Vec<u8> = first_label
            .split('-')
            .filter_map(|p| p.parse::<u8>().ok())
            .collect();
        if octets.len() == 4 {
            let v4 = Ipv4Addr::new(octets[0], octets[1], octets[2], octets[3]);
            return is_lan_or_loopback_ip(IpAddr::V4(v4));
        }
    }
    false
}

fn detect_primary_lan_ip() -> Option<IpAddr> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    // UDP connect asks kernel routing table for preferred LAN egress IP without sending packets
    if sock.connect("192.0.2.1:80").is_ok()
        && let Ok(local) = sock.local_addr()
        && !local.ip().is_unspecified()
        && !local.ip().is_loopback()
    {
        return Some(local.ip());
    }
    None
}

fn bind_tuned_tcp_listener(addr: SocketAddr) -> Result<TcpListener> {
    let domain = if addr.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let sock =
        Socket::new(domain, Type::STREAM, Some(Protocol::TCP)).context("create LAN TCP socket")?;
    sock.set_reuse_address(true).ok();
    tune_socket(&sock);
    sock.bind(&addr.into())
        .with_context(|| format!("failed to bind One-Sided Turbo LAN listener on {addr}"))?;
    sock.listen(256).context("LAN TCP listen")?;
    sock.set_nonblocking(true)?;
    let std_listener: std::net::TcpListener = sock.into();
    TcpListener::from_std(std_listener).context("convert LAN TcpListener")
}

async fn bind_lan_tcp_listener(bind_ip: IpAddr, explicit_port: Option<u16>) -> Result<TcpListener> {
    if let Some(port) = explicit_port {
        return bind_tuned_tcp_listener(SocketAddr::new(bind_ip, port));
    }
    for port in 47901..=47910u16 {
        if let Ok(l) = bind_tuned_tcp_listener(SocketAddr::new(bind_ip, port)) {
            return Ok(l);
        }
    }
    bind_tuned_tcp_listener(SocketAddr::new(bind_ip, 0))
        .context("failed to bind fallback ephemeral LAN port")
}

#[derive(Debug, Clone, Copy)]
struct LanPeerAddr(SocketAddr);

struct LanHyperService {
    router: Router,
    peer_addr: SocketAddr,
}

impl hyper::service::Service<hyper::Request<hyper::body::Incoming>> for LanHyperService {
    type Response = Response;
    type Error = std::convert::Infallible;
    type Future = std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<Self::Response, Self::Error>> + Send>,
    >;

    fn call(&self, req: hyper::Request<hyper::body::Incoming>) -> Self::Future {
        let mut svc = self.router.clone();
        let mut req = req.map(Body::new);
        req.extensions_mut()
            .insert(ConnectInfo(LanPeerAddr(self.peer_addr)));
        Box::pin(async move {
            let _ = std::future::poll_fn(|cx| {
                <Router as tower_service::Service<Request>>::poll_ready(&mut svc, cx)
            })
            .await;
            <Router as tower_service::Service<Request>>::call(&mut svc, req).await
        })
    }
}

async fn serve_lan_conn<I>(
    io: I,
    peer_addr: SocketAddr,
    router: Router,
    mut shutdown_rx: watch::Receiver<bool>,
) where
    I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut builder = AutoHttpBuilder::new(TokioExecutor::new());
    builder.http1().max_buf_size(SOCKET_BUF_BYTES).writev(true);
    builder
        .http2()
        .initial_stream_window_size(LAN_H2_INITIAL_STREAM_WINDOW)
        .initial_connection_window_size(LAN_H2_INITIAL_CONN_WINDOW)
        .max_frame_size(LAN_H2_MAX_FRAME_SIZE)
        .max_send_buf_size(SOCKET_BUF_BYTES)
        .enable_connect_protocol();

    let svc = LanHyperService { router, peer_addr };
    let mut conn = pin!(builder.serve_connection_with_upgrades(TokioIo::new(io), svc));
    let mut closed = pin!(async {
        let _ = shutdown_rx.wait_for(|&stop| stop).await;
    });
    tokio::select! {
        res = conn.as_mut() => {
            if let Err(err) = res {
                debug!("LAN HTTP connection closed ({peer_addr}): {err:#}");
            }
        }
        _ = &mut closed => {
            conn.as_mut().graceful_shutdown();
            let _ = tokio::time::timeout(Duration::from_millis(250), conn).await;
        }
    }
}

async fn serve_lan_plain(
    listener: TcpListener,
    router: Router,
    mut loop_rx: watch::Receiver<bool>,
) {
    let base_rx = loop_rx.clone();
    loop {
        let accepted = tokio::select! {
            biased;
            _ = loop_rx.wait_for(|&stop| stop) => None,
            res = listener.accept() => Some(res),
        };
        let Some(res) = accepted else {
            break;
        };
        match res {
            Ok((stream, addr)) => {
                if !is_lan_or_loopback_ip(addr.ip()) {
                    continue;
                }
                tune_tcp_stream(&stream);
                tokio::spawn(serve_lan_conn(
                    stream,
                    addr,
                    router.clone(),
                    base_rx.clone(),
                ));
            }
            Err(err) => {
                warn!("LAN accept loop error: {err}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

async fn serve_lan_tls(
    listener: TcpListener,
    acceptor: TlsAcceptor,
    router: Router,
    mut loop_rx: watch::Receiver<bool>,
) {
    let base_rx = loop_rx.clone();
    loop {
        let accepted = tokio::select! {
            biased;
            _ = loop_rx.wait_for(|&stop| stop) => None,
            res = listener.accept() => Some(res),
        };
        let Some(res) = accepted else {
            break;
        };
        match res {
            Ok((stream, addr)) => {
                if !is_lan_or_loopback_ip(addr.ip()) {
                    continue;
                }
                tune_tcp_stream(&stream);
                let acc = acceptor.clone();
                let r = router.clone();
                let rx = base_rx.clone();
                tokio::spawn(async move {
                    match tokio::time::timeout(Duration::from_secs(5), acc.accept(stream)).await {
                        Ok(Ok(tls)) => {
                            serve_lan_conn(tls, addr, r, rx).await;
                        }
                        Ok(Err(err)) => {
                            debug!("LAN TLS handshake error from {addr}: {err}");
                        }
                        Err(_) => {
                            debug!("LAN TLS handshake timeout from {addr}");
                        }
                    }
                });
            }
            Err(err) => {
                warn!("LAN TLS accept loop error: {err}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

fn build_lan_router(mgr: Arc<LanServerManager>) -> Router {
    Router::new()
        .route("/lan/v1/status/{transfer_id}", get(handle_status))
        .route("/lan/v1/manifest/{transfer_id}", get(handle_manifest))
        .route(
            "/lan/v1/download/{transfer_id}/{file_index}",
            get(handle_download),
        )
        .route(
            "/lan/v1/upload/{transfer_id}",
            put(handle_upload_with_header),
        )
        .route(
            "/lan/v1/upload/{transfer_id}/{block_index}",
            put(handle_upload),
        )
        .route("/lan/v1/finalize/{transfer_id}", post(handle_finalize))
        .route("/lan/v1/cancel/{transfer_id}", post(handle_cancel))
        .layer(DefaultBodyLimit::max(DEFAULT_BLOCK_SIZE + 4096))
        .layer(middleware::from_fn_with_state(
            Arc::clone(&mgr),
            lan_security_middleware,
        ))
        .with_state(mgr)
}

async fn lan_security_middleware(
    State(mgr): State<Arc<LanServerManager>>,
    ConnectInfo(LanPeerAddr(peer_addr)): ConnectInfo<LanPeerAddr>,
    req: Request,
    next: Next,
) -> Response {
    if !is_lan_or_loopback_ip(peer_addr.ip()) {
        return with_lan_headers(
            (StatusCode::FORBIDDEN, "LAN peers only").into_response(),
            None,
        );
    }

    let host_ok = {
        let allowed = mgr.allowed_hosts.lock().expect("allowed_hosts lock");
        req.headers()
            .get(HOST)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|h| is_allowed_lan_host(h, &allowed))
    };
    if !host_ok {
        return with_lan_headers(
            (StatusCode::FORBIDDEN, "Invalid LAN Host").into_response(),
            None,
        );
    }

    let origin_header = req
        .headers()
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_end_matches('/').to_string());

    if let Some(ref origin) = origin_header
        && !mgr.allowed_origins.contains(origin)
    {
        return with_lan_headers(
            (StatusCode::FORBIDDEN, "Origin not in ShareEngine allowlist").into_response(),
            None,
        );
    }

    if req.method() == Method::OPTIONS {
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::NO_CONTENT;
        return with_lan_headers(resp, origin_header.as_deref());
    }

    let resp = next.run(req).await;
    with_lan_headers(resp, origin_header.as_deref())
}

fn with_lan_headers(mut resp: Response, validated_origin: Option<&str>) -> Response {
    let headers = resp.headers_mut();
    headers.insert(
        HEADER_CORP.clone(),
        HeaderValue::from_static("cross-origin"),
    );
    headers.insert(
        VARY,
        HeaderValue::from_static("Origin, Access-Control-Request-Private-Network"),
    );
    if let Some(origin) = validated_origin
        && let Ok(hv) = HeaderValue::from_str(origin)
    {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, hv);
        headers.insert(HEADER_PNA.clone(), HeaderValue::from_static("true"));
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, PUT, POST, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "Authorization, Content-Type, Range, X-Block-Blake3, X-Block-Index",
            ),
        );
        headers.insert(
            ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static(
                "Content-Range, Content-Length, Accept-Ranges, X-Block-Blake3",
            ),
        );
        headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
    }
    resp
}

fn extract_bearer(headers: &HeaderMap) -> Option<&str> {
    let auth = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let tok = auth
        .strip_prefix("Bearer ")
        .or_else(|| auth.strip_prefix("bearer "))?
        .trim();
    if tok.is_empty() { None } else { Some(tok) }
}

fn authorize_session(
    mgr: &LanServerManager,
    transfer_id: u32,
    headers: &HeaderMap,
) -> Result<Arc<ActiveLanSession>, Response> {
    let Some(token) = extract_bearer(headers) else {
        return Err((StatusCode::UNAUTHORIZED, "Missing Bearer token").into_response());
    };
    let Some(sess) = mgr
        .sessions
        .get(&transfer_id)
        .map(|e| Arc::clone(e.value()))
    else {
        return Err((
            StatusCode::UNAUTHORIZED,
            "Unknown or expired transfer session",
        )
            .into_response());
    };
    if sess.expires_at_ms <= now_ms() {
        mgr.sessions.remove(&transfer_id);
        return Err((StatusCode::UNAUTHORIZED, "Transfer session expired").into_response());
    }
    if !constant_time_eq(sess.token.as_bytes(), token.as_bytes()) {
        return Err((StatusCode::FORBIDDEN, "Invalid transfer capability token").into_response());
    }
    Ok(sess)
}

async fn handle_status(
    State(mgr): State<Arc<LanServerManager>>,
    AxumPath(transfer_id): AxumPath<u32>,
    headers: HeaderMap,
) -> Response {
    let sess = match authorize_session(&mgr, transfer_id, &headers) {
        Ok(s) => s,
        Err(err) => return err,
    };

    let (have_blocks, available_credits) = match &sess.payload {
        SessionPayload::Send { .. } => (Vec::new(), MAX_INFLIGHT_BLOCK_WRITES),
        SessionPayload::Receive {
            verified_blocks,
            inflight_writes,
            ..
        } => {
            let vb = verified_blocks.lock().expect("verified lock");
            let have: Vec<u32> = vb
                .iter()
                .enumerate()
                .filter_map(|(i, done)| if *done { Some(i as u32) } else { None })
                .collect();
            let used = inflight_writes.load(Ordering::Acquire);
            (have, MAX_INFLIGHT_BLOCK_WRITES.saturating_sub(used))
        }
    };

    Json(serde_json::json!({
        "transferId": sess.transfer_id,
        "direction": sess.direction,
        "rootName": sess.root_name,
        "totalBytes": sess.total_bytes,
        "blockSize": sess.block_size,
        "totalBlocks": sess.total_blocks,
        "haveBlocks": have_blocks,
        "availableCredits": available_credits,
    }))
    .into_response()
}

async fn handle_manifest(
    State(mgr): State<Arc<LanServerManager>>,
    AxumPath(transfer_id): AxumPath<u32>,
    headers: HeaderMap,
) -> Response {
    let sess = match authorize_session(&mgr, transfer_id, &headers) {
        Ok(s) => s,
        Err(err) => return err,
    };
    let files: Vec<LanSessionFileEntry> = match &sess.payload {
        SessionPayload::Send { sources, .. } => sources
            .iter()
            .filter(|s| !s.entry.is_dir)
            .map(|s| LanSessionFileEntry {
                file_index: s.entry.file_index,
                relative_path: s.entry.relative_path.clone(),
                size: s.entry.size,
            })
            .collect(),
        SessionPayload::Receive { entries, .. } => entries.clone(),
    };
    Json(serde_json::json!({
        "transferId": sess.transfer_id,
        "rootName": sess.root_name,
        "isFolder": sess.is_folder,
        "totalBytes": sess.total_bytes,
        "blockSize": sess.block_size,
        "totalBlocks": sess.total_blocks,
        "files": files,
    }))
    .into_response()
}

fn parse_byte_range(header_val: &str, file_size: u64) -> Result<(u64, u64), StatusCode> {
    if file_size == 0 {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let spec = header_val
        .trim()
        .strip_prefix("bytes=")
        .ok_or(StatusCode::RANGE_NOT_SATISFIABLE)?;
    if spec.contains(',') {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let (start_s, end_s) = spec
        .split_once('-')
        .ok_or(StatusCode::RANGE_NOT_SATISFIABLE)?;
    if start_s.is_empty() {
        let suffix: u64 = end_s
            .parse()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
        if suffix == 0 {
            return Err(StatusCode::RANGE_NOT_SATISFIABLE);
        }
        let start = file_size.saturating_sub(suffix);
        return Ok((start, file_size - 1));
    }
    let start: u64 = start_s
        .parse()
        .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
    if start >= file_size {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    let end = if end_s.is_empty() {
        file_size - 1
    } else {
        let parsed: u64 = end_s
            .parse()
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?;
        parsed.min(file_size - 1)
    };
    if end < start {
        return Err(StatusCode::RANGE_NOT_SATISFIABLE);
    }
    Ok((start, end))
}

async fn handle_download(
    State(mgr): State<Arc<LanServerManager>>,
    AxumPath((transfer_id, file_index)): AxumPath<(u32, u32)>,
    headers: HeaderMap,
) -> Response {
    let sess = match authorize_session(&mgr, transfer_id, &headers) {
        Ok(s) => s,
        Err(err) => return err,
    };

    let SessionPayload::Send {
        sources,
        blocks,
        open_files,
        read_pool,
        cached_block_hashes,
        bytes_served,
    } = &sess.payload
    else {
        return (StatusCode::BAD_REQUEST, "Transfer session is receive-only").into_response();
    };

    let Some(spec) = sources
        .iter()
        .find(|s| !s.entry.is_dir && s.entry.file_index == file_index)
        .cloned()
    else {
        return (StatusCode::NOT_FOUND, "File index not found").into_response();
    };

    let file_size = spec.entry.size;
    let range_hdr = headers.get(RANGE).and_then(|v| v.to_str().ok());
    let (is_partial, start, end) = if let Some(raw_range) = range_hdr {
        match parse_byte_range(raw_range, file_size) {
            Ok((s, e)) => (true, s, e),
            Err(code) => {
                let mut r = code.into_response();
                if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{file_size}")) {
                    r.headers_mut().insert(CONTENT_RANGE, hv);
                }
                return r;
            }
        }
    } else if file_size == 0 {
        (false, 0, 0)
    } else {
        (false, 0, file_size - 1)
    };

    let len = if file_size == 0 { 0 } else { end - start + 1 };
    let status = if is_partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };

    let safe_name = spec
        .entry
        .relative_path
        .rsplit('/')
        .next()
        .unwrap_or("file.bin")
        .replace('"', "_");

    if len <= sess.block_size as u64 {
        // Check if this read maps to an aligned tracked block & cache/reuse file handle + pooled buffer
        let tracked_block_idx = blocks.iter().position(|b| {
            b.file_index == file_index && b.offset_in_file == start && b.byte_len == len as usize
        });
        let pre_cached_hash = tracked_block_idx.and_then(|idx| {
            cached_block_hashes
                .lock()
                .expect("cached hash lock")
                .get(idx)
                .and_then(|v| v.clone())
        });

        let cached_handle = open_files.get(&file_index).map(|r| Arc::clone(r.value()));
        let path_clone = spec.disk_path.clone();
        let pool_ref = Arc::clone(read_pool);
        let skip_rehash = pre_cached_hash.is_some();

        let read_res =
            tokio::task::spawn_blocking(move || -> Result<(Arc<File>, Vec<u8>, Option<String>)> {
                let f = match cached_handle {
                    Some(existing) => existing,
                    None => Arc::new(open_sequential_read(&path_clone)?),
                };
                let mut buf = pool_ref.acquire(len as usize);
                if len > 0 {
                    positional_read_exact(&f, start, &mut buf[..len as usize])?;
                }
                let hash_hex = if skip_rehash {
                    None
                } else {
                    Some(hex::encode(hash_block(&buf[..len as usize])))
                };
                Ok((f, buf, hash_hex))
            })
            .await;

        let (file_handle, buf, computed_hash) = match read_res {
            Ok(Ok(triple)) => triple,
            Ok(Err(err)) => {
                return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response();
            }
            Err(err) => {
                return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response();
            }
        };

        open_files.entry(file_index).or_insert(file_handle);
        let hash_hex = match pre_cached_hash.or(computed_hash) {
            Some(h) => h,
            None => hex::encode(hash_block(&buf[..len as usize])),
        };

        if let Some(block_pos) = tracked_block_idx {
            let mut guard = cached_block_hashes.lock().expect("cached hash lock");
            if let Some(slot) = guard.get_mut(block_pos)
                && slot.is_none()
            {
                *slot = Some(hash_hex.clone());
            }
        }

        let total_sent = bytes_served.fetch_add(len, Ordering::AcqRel) + len;
        emit_lan_progress_if_due(&mgr.events_tx, &sess, total_sent, 4, None);

        let body_bytes = Bytes::from_owner(PooledReadBytes {
            buf,
            len: len as usize,
            pool: Arc::clone(read_pool),
        });
        let mut resp = Response::new(Body::from(body_bytes));
        *resp.status_mut() = status;
        let h = resp.headers_mut();
        h.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        h.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
        if let Ok(hv) = HeaderValue::from_str(&len.to_string()) {
            h.insert(CONTENT_LENGTH, hv);
        }
        if let Ok(hv) = HeaderValue::from_str(&hash_hex) {
            h.insert(HEADER_BLOCK_BLAKE3.clone(), hv);
        }
        if let Ok(hv) = HeaderValue::from_str(&format!("attachment; filename=\"{safe_name}\"")) {
            h.insert(CONTENT_DISPOSITION, hv);
        }
        if is_partial
            && let Ok(hv) = HeaderValue::from_str(&format!("bytes {start}-{end}/{file_size}"))
        {
            h.insert(CONTENT_RANGE, hv);
        }
        return resp;
    }

    // Large streaming download (> 4 MiB): async chunked file stream without loading into RAM
    let Ok(mut file) = tokio::fs::File::open(&spec.disk_path).await else {
        return (StatusCode::NOT_FOUND, "Source file unavailable").into_response();
    };
    if file.seek(io::SeekFrom::Start(start)).await.is_err() {
        return (StatusCode::INTERNAL_SERVER_ERROR, "File seek failed").into_response();
    }

    let mgr_ev = mgr.events_tx.clone();
    let sess_clone = Arc::clone(&sess);
    let stream_body = Body::from_stream(stream::unfold((file, len), move |(mut f, rem)| {
        let mgr_ev = mgr_ev.clone();
        let sess_clone = Arc::clone(&sess_clone);
        async move {
            if rem == 0 {
                return None;
            }
            let to_read = (rem as usize).min(STREAM_CHUNK_BYTES);
            let mut buf = vec![0u8; to_read];
            match f.read(&mut buf).await {
                Ok(0) => None,
                Ok(n) => {
                    buf.truncate(n);
                    if let SessionPayload::Send { bytes_served, .. } = &sess_clone.payload {
                        let cur = bytes_served.fetch_add(n as u64, Ordering::AcqRel) + n as u64;
                        emit_lan_progress_if_due(&mgr_ev, &sess_clone, cur, 4, None);
                    }
                    Some((
                        Ok::<Bytes, io::Error>(Bytes::from(buf)),
                        (f, rem - n as u64),
                    ))
                }
                Err(e) => Some((Err(e), (f, 0))),
            }
        }
    }));

    let mut resp = Response::new(stream_body);
    *resp.status_mut() = status;
    let h = resp.headers_mut();
    h.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(hv) = HeaderValue::from_str(&len.to_string()) {
        h.insert(CONTENT_LENGTH, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&format!("attachment; filename=\"{safe_name}\"")) {
        h.insert(CONTENT_DISPOSITION, hv);
    }
    if is_partial && let Ok(hv) = HeaderValue::from_str(&format!("bytes {start}-{end}/{file_size}"))
    {
        h.insert(CONTENT_RANGE, hv);
    }
    resp
}

async fn handle_upload_with_header(
    State(mgr): State<Arc<LanServerManager>>,
    AxumPath(transfer_id): AxumPath<u32>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(block_index) = headers
        .get(&HEADER_BLOCK_INDEX)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok())
    else {
        return (
            StatusCode::BAD_REQUEST,
            "Missing or invalid X-Block-Index header",
        )
            .into_response();
    };
    handle_upload_inner(mgr, transfer_id, block_index, headers, body).await
}

async fn handle_upload(
    State(mgr): State<Arc<LanServerManager>>,
    AxumPath((transfer_id, block_index)): AxumPath<(u32, u32)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_upload_inner(mgr, transfer_id, block_index, headers, body).await
}

async fn handle_upload_inner(
    mgr: Arc<LanServerManager>,
    transfer_id: u32,
    block_index: u32,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let sess = match authorize_session(&mgr, transfer_id, &headers) {
        Ok(s) => s,
        Err(err) => return err,
    };

    let SessionPayload::Receive {
        save_root,
        files,
        blocks,
        verified_blocks,
        block_hashes,
        bytes_received,
        inflight_writes,
        drain_notify,
        write_tx,
        write_error,
        last_resume_save_ms,
        entries,
        ..
    } = &sess.payload
    else {
        return (StatusCode::BAD_REQUEST, "Transfer session is send-only").into_response();
    };

    if let Some(err) = write_error.lock().expect("write_error lock").clone() {
        return (StatusCode::INTERNAL_SERVER_ERROR, err).into_response();
    }

    let Some(slot) = blocks.get(block_index as usize).cloned() else {
        return (StatusCode::NOT_FOUND, "Block index out of range").into_response();
    };

    if body.len() != slot.byte_len {
        return (
            StatusCode::BAD_REQUEST,
            format!(
                "Block byte length mismatch: expected {}, got {}",
                slot.byte_len,
                body.len()
            ),
        )
            .into_response();
    }

    let prev = inflight_writes.fetch_add(1, Ordering::AcqRel);
    if prev >= MAX_INFLIGHT_BLOCK_WRITES {
        inflight_writes.fetch_sub(1, Ordering::AcqRel);
        drain_notify.notify_waiters();
        let mut resp = (
            StatusCode::TOO_MANY_REQUESTS,
            "Write credit window full; retry shortly",
        )
            .into_response();
        resp.headers_mut()
            .insert(RETRY_AFTER, HeaderValue::from_static("1"));
        return resp;
    }
    let guard = PendingWriteGuard {
        inflight: Arc::clone(inflight_writes),
        drain_notify: Arc::clone(drain_notify),
    };

    let expected_hash = headers
        .get(&HEADER_BLOCK_BLAKE3)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase());

    let data_for_hash = body.clone();
    let hash_res = tokio::task::spawn_blocking(move || -> Result<String> {
        let hash_hex = hex::encode(hash_block(&data_for_hash));
        if let Some(ref exp) = expected_hash
            && !constant_time_eq(hash_hex.as_bytes(), exp.as_bytes())
        {
            anyhow::bail!("BLAKE3 block hash mismatch at block {block_index}");
        }
        Ok(hash_hex)
    })
    .await;

    let hash_hex = match hash_res {
        Ok(Ok(hex)) => hex,
        Ok(Err(err)) => {
            drop(guard);
            return (StatusCode::UNPROCESSABLE_ENTITY, err.to_string()).into_response();
        }
        Err(err) => {
            drop(guard);
            return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response();
        }
    };

    let file_arc = Arc::clone(&files[slot.file_slot]);
    let tx_opt = write_tx.lock().expect("write_tx lock").clone();
    let Some(tx) = tx_opt else {
        drop(guard);
        return (StatusCode::CONFLICT, "Upload writer closed").into_response();
    };
    let enqueue_res = tx.try_send(QueuedBlockWrite {
        file: file_arc,
        offset: slot.offset_in_file,
        data: body,
        _guard: guard,
    });
    if let Err(err) = enqueue_res {
        return match err {
            mpsc::error::TrySendError::Full(_) => {
                let mut resp = (
                    StatusCode::TOO_MANY_REQUESTS,
                    "Write credit window full; retry shortly",
                )
                    .into_response();
                resp.headers_mut()
                    .insert(RETRY_AFTER, HeaderValue::from_static("1"));
                resp
            }
            mpsc::error::TrySendError::Closed(_) => {
                (StatusCode::CONFLICT, "Upload writer closed").into_response()
            }
        };
    }

    let mut newly_added = false;
    let (verified_count, resume_to_save) = {
        let mut vb = verified_blocks.lock().expect("verified lock");
        let mut bh = block_hashes.lock().expect("hash lock");
        if !vb[block_index as usize] {
            vb[block_index as usize] = true;
            newly_added = true;
        }
        bh[block_index as usize] = Some(hash_hex.clone());
        let count = vb.iter().filter(|v| **v).count() as u32;
        let now = now_ms();
        let prev_save = last_resume_save_ms.load(Ordering::Relaxed);
        let should_save = (count == sess.total_blocks)
            || (count.is_multiple_of(RESUME_SAVE_BLOCK_INTERVAL)
                && now.saturating_sub(prev_save) >= RESUME_SAVE_MIN_INTERVAL_MS);
        let rec = if should_save
            && last_resume_save_ms
                .compare_exchange(prev_save, now, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        {
            Some(TurboResumeRecord {
                fingerprint_key: sess.fingerprint_key.clone(),
                root_name: sess.root_name.clone(),
                is_folder: sess.is_folder,
                total_bytes: sess.total_bytes,
                block_size: sess.block_size,
                total_blocks: sess.total_blocks,
                verified_blocks: vb.clone(),
                block_hashes: bh.clone(),
                temp_paths: Vec::new(),
            })
        } else {
            None
        };
        (count, rec)
    };

    if let Some(rec) = resume_to_save {
        let store = Arc::clone(&mgr.state_store);
        tokio::task::spawn_blocking(move || {
            let _ = store.save_resume(&rec);
        });
    }

    let total_rx = if newly_added {
        bytes_received.fetch_add(slot.byte_len as u64, Ordering::AcqRel) + slot.byte_len as u64
    } else {
        bytes_received.load(Ordering::Acquire)
    };

    let save_path_str = if entries.len() == 1 && !sess.is_folder {
        resolve_safe_output_path(save_root, &sess.root_name, "received.bin")
            .display()
            .to_string()
    } else {
        save_root.display().to_string()
    };
    emit_lan_progress_if_due(&mgr.events_tx, &sess, total_rx, 6, Some(save_path_str));

    let credits_left =
        MAX_INFLIGHT_BLOCK_WRITES.saturating_sub(inflight_writes.load(Ordering::Acquire));

    Json(serde_json::json!({
        "ok": true,
        "blockIndex": block_index,
        "blockHashHex": hash_hex,
        "verifiedBlocks": verified_count,
        "creditRemaining": credits_left,
    }))
    .into_response()
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FinalizeBody {
    expected_root_hash_hex: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalizeReply {
    ok: bool,
    root_hash_hex: String,
    total_bytes: u64,
    elapsed_ms: f64,
}

async fn handle_finalize(
    State(mgr): State<Arc<LanServerManager>>,
    AxumPath(transfer_id): AxumPath<u32>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let sess = match authorize_session(&mgr, transfer_id, &headers) {
        Ok(s) => s,
        Err(err) => return err,
    };
    let parsed_body: FinalizeBody = if body.is_empty() {
        FinalizeBody::default()
    } else {
        serde_json::from_slice(&body).unwrap_or_default()
    };

    match &sess.payload {
        SessionPayload::Receive {
            entries,
            save_root,
            files,
            verified_blocks,
            block_hashes,
            inflight_writes,
            drain_notify,
            write_tx,
            writer_task,
            write_error,
            ..
        } => {
            // Drain all queued background block writes before verifying & flushing to disk
            loop {
                let notified = drain_notify.notified();
                tokio::pin!(notified);
                if inflight_writes.load(Ordering::Acquire) == 0 {
                    break;
                }
                notified.await;
            }

            if let Some(err) = write_error.lock().expect("write_error lock").clone() {
                mgr.sessions.remove(&transfer_id);
                let _ = mgr.events_tx.send(TurboEvent::TransferFailed {
                    transfer_id,
                    message: err.clone(),
                });
                return (StatusCode::INTERNAL_SERVER_ERROR, err).into_response();
            }

            let (missing, root_hash_hex) = {
                let vb = verified_blocks.lock().expect("verified lock");
                let bh = block_hashes.lock().expect("hash lock");
                let missing: Vec<u32> = vb
                    .iter()
                    .enumerate()
                    .filter_map(|(i, done)| if !*done { Some(i as u32) } else { None })
                    .collect();
                if !missing.is_empty() {
                    (missing, String::new())
                } else {
                    let mut digests = Vec::with_capacity(bh.len());
                    for item in bh.iter() {
                        let Some(hex_s) = item.as_ref() else {
                            return (StatusCode::CONFLICT, "Missing block hash").into_response();
                        };
                        let Ok(raw) = hex::decode(hex_s) else {
                            return (StatusCode::INTERNAL_SERVER_ERROR, "Bad digest")
                                .into_response();
                        };
                        if raw.len() != 32 {
                            return (StatusCode::INTERNAL_SERVER_ERROR, "Bad digest length")
                                .into_response();
                        }
                        let mut arr = [0u8; 32];
                        arr.copy_from_slice(&raw);
                        digests.push(arr);
                    }
                    (Vec::new(), hex::encode(hash_block_hashes(&digests)))
                }
            };

            if !missing.is_empty() {
                return (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({
                        "ok": false,
                        "error": "Transfer incomplete",
                        "missingBlocks": missing,
                    })),
                )
                    .into_response();
            }

            if let Some(ref expected) = parsed_body.expected_root_hash_hex
                && !constant_time_eq(
                    root_hash_hex.to_ascii_lowercase().as_bytes(),
                    expected.trim().to_ascii_lowercase().as_bytes(),
                )
            {
                *write_tx.lock().expect("write_tx lock") = None;
                if let Some(handle) = writer_task.lock().await.take() {
                    let _ = handle.await;
                }
                mgr.sessions.remove(&transfer_id);
                let _ = mgr.events_tx.send(TurboEvent::TransferFailed {
                    transfer_id,
                    message: "Root BLAKE3 hash verification failed.".into(),
                });
                return (StatusCode::UNPROCESSABLE_ENTITY, "Root BLAKE3 mismatch").into_response();
            }

            // Close the session writer channel, await writer task exit, and flush all files cleanly
            *write_tx.lock().expect("write_tx lock") = None;
            if let Some(handle) = writer_task.lock().await.take() {
                let _ = handle.await;
            }
            if let Some(err) = write_error.lock().expect("write_error lock").clone() {
                mgr.sessions.remove(&transfer_id);
                let _ = mgr.events_tx.send(TurboEvent::TransferFailed {
                    transfer_id,
                    message: err.clone(),
                });
                return (StatusCode::INTERNAL_SERVER_ERROR, err).into_response();
            }

            let file_list = files.clone();
            let flush_res = tokio::task::spawn_blocking(move || -> Result<()> {
                for f in file_list {
                    f.sync_all()?;
                }
                Ok(())
            })
            .await;
            if let Ok(Err(err)) = flush_res {
                mgr.sessions.remove(&transfer_id);
                return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response();
            }

            mgr.state_store.delete_resume(&sess.fingerprint_key);
            mgr.sessions.remove(&transfer_id);

            let elapsed = sess.started_at.elapsed().as_secs_f64().max(0.001);
            let avg_bps = sess.total_bytes as f64 / elapsed;
            let save_path_str = if entries.len() == 1 && !sess.is_folder {
                resolve_safe_output_path(save_root, &sess.root_name, "received.bin")
                    .display()
                    .to_string()
            } else {
                save_root.display().to_string()
            };

            let _ = mgr.events_tx.send(TurboEvent::LanTransferCompleted {
                transfer_id,
                direction: "receive".into(),
                root_name: sess.root_name.clone(),
                total_bytes: sess.total_bytes,
                avg_bytes_per_sec: avg_bps,
                verified_integrity: true,
                root_hash_hex: root_hash_hex.clone(),
                save_path: Some(save_path_str),
            });

            Json(FinalizeReply {
                ok: true,
                root_hash_hex,
                total_bytes: sess.total_bytes,
                elapsed_ms: elapsed * 1000.0,
            })
            .into_response()
        }
        SessionPayload::Send {
            blocks,
            cached_block_hashes,
            ..
        } => {
            // Fill any uncached block digests (e.g. single large stream download) and verify root hash
            let missing_blocks: Vec<SendBlockDesc> = {
                let guard = cached_block_hashes.lock().expect("cached hash lock");
                blocks
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| guard.get(*i).and_then(|v| v.as_ref()).is_none())
                    .map(|(_, b)| b.clone())
                    .collect()
            };

            let computed = if missing_blocks.is_empty() {
                Vec::new()
            } else {
                tokio::task::spawn_blocking(move || -> Result<Vec<(usize, String)>> {
                    let mut out = Vec::with_capacity(missing_blocks.len());
                    for b in missing_blocks {
                        let f = open_sequential_read(&b.disk_path)?;
                        let mut buf = vec![0u8; b.byte_len];
                        if b.byte_len > 0 {
                            positional_read_exact(&f, b.offset_in_file, &mut buf)?;
                        }
                        out.push((b.block_index as usize, hex::encode(hash_block(&buf))));
                    }
                    Ok(out)
                })
                .await
                .unwrap_or_else(|_| Ok(Vec::new()))
                .unwrap_or_default()
            };

            let digests = {
                let mut guard = cached_block_hashes.lock().expect("cached hash lock");
                for (idx, h) in computed {
                    if let Some(slot) = guard.get_mut(idx) {
                        *slot = Some(h);
                    }
                }
                let mut out = Vec::with_capacity(guard.len());
                for item in guard.iter() {
                    if let Some(hex_s) = item.as_ref()
                        && let Ok(raw) = hex::decode(hex_s)
                        && raw.len() == 32
                    {
                        let mut arr = [0u8; 32];
                        arr.copy_from_slice(&raw);
                        out.push(arr);
                    }
                }
                out
            };

            let root_hash_hex = hex::encode(hash_block_hashes(&digests));
            mgr.sessions.remove(&transfer_id);

            let elapsed = sess.started_at.elapsed().as_secs_f64().max(0.001);
            let avg_bps = sess.total_bytes as f64 / elapsed;
            let _ = mgr.events_tx.send(TurboEvent::LanTransferCompleted {
                transfer_id,
                direction: "send".into(),
                root_name: sess.root_name.clone(),
                total_bytes: sess.total_bytes,
                avg_bytes_per_sec: avg_bps,
                verified_integrity: digests.len() == blocks.len(),
                root_hash_hex: root_hash_hex.clone(),
                save_path: None,
            });

            Json(FinalizeReply {
                ok: true,
                root_hash_hex,
                total_bytes: sess.total_bytes,
                elapsed_ms: elapsed * 1000.0,
            })
            .into_response()
        }
    }
}

async fn handle_cancel(
    State(mgr): State<Arc<LanServerManager>>,
    AxumPath(transfer_id): AxumPath<u32>,
    headers: HeaderMap,
) -> Response {
    if let Err(err) = authorize_session(&mgr, transfer_id, &headers) {
        return err;
    }
    if let Some((_, sess)) = mgr.sessions.remove(&transfer_id) {
        if let SessionPayload::Receive {
            write_tx,
            writer_task,
            ..
        } = &sess.payload
        {
            *write_tx.lock().expect("write_tx lock") = None;
            if let Some(handle) = writer_task.lock().await.take() {
                let _ = handle.await;
            }
        }
        let _ = mgr.events_tx.send(TurboEvent::TransferFailed {
            transfer_id,
            message: "One-Sided Turbo transfer canceled.".into(),
        });
    }
    StatusCode::NO_CONTENT.into_response()
}

fn emit_lan_progress_if_due(
    events_tx: &broadcast::Sender<TurboEvent>,
    sess: &ActiveLanSession,
    bytes_transferred: u64,
    streams: u16,
    save_path: Option<String>,
) {
    let now = now_ms();
    let prev = sess.last_progress_ms.load(Ordering::Relaxed);
    if bytes_transferred < sess.total_bytes && now.saturating_sub(prev) < 200 {
        return;
    }
    sess.last_progress_ms.store(now, Ordering::Relaxed);
    let elapsed = sess.started_at.elapsed().as_secs_f64().max(0.001);
    let speed = bytes_transferred as f64 / elapsed;
    let verified_blocks = match &sess.payload {
        SessionPayload::Receive {
            verified_blocks, ..
        } => verified_blocks
            .lock()
            .expect("verified lock")
            .iter()
            .filter(|v| **v)
            .count() as u32,
        SessionPayload::Send { .. } => {
            if sess.total_bytes == 0 {
                0
            } else {
                ((bytes_transferred as f64 / sess.total_bytes as f64) * sess.total_blocks as f64)
                    .floor() as u32
            }
        }
    };

    let _ = events_tx.send(TurboEvent::LanTransferProgress {
        transfer_id: sess.transfer_id,
        direction: match sess.direction {
            OneSidedDirection::Send => "send".into(),
            OneSidedDirection::Receive => "receive".into(),
        },
        root_name: sess.root_name.clone(),
        bytes_transferred: bytes_transferred.min(sess.total_bytes),
        total_bytes: sess.total_bytes,
        speed_bytes_per_sec: speed,
        verified_blocks,
        total_blocks: sess.total_blocks,
        verified_integrity: matches!(sess.payload, SessionPayload::Receive { .. }),
        streams,
        save_path,
    });
}
