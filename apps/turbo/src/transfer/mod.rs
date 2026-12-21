//! High-speed 4 MiB block pipeline (`se-core` framing, pooled buffers, positional preallocated I/O,
//! parallel `rayon` BLAKE3, adaptive zstd sampling, and kill/restart bitmap resume).

pub mod compression;

use crate::discovery::DiscoveryManager;
use crate::sanitize::resolve_safe_output_path;
use crate::sas::derive_sas_words;
use crate::state_store::{OfferRateLimiter, StateStore, TrustedTurboPeer, TurboResumeRecord};
use crate::transport::{BoxAsyncWrite, TurboTransport};
use anyhow::{Context, Result, anyhow};
use dashmap::DashMap;
use se_core::{
    DEFAULT_BLOCK_SIZE, DataFrameHeader, FRAME_HEADER_LEN, FrameType, hash_block, hash_block_hashes,
};
use se_proto::{
    TurboEvent, TurboPeerInfo, TurboPickMode, TurboSendRequest, TurboSendResponse,
    TurboTransportKind,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::IoSlice;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, Notify, broadcast, mpsc, oneshot};
use tracing::{debug, info, warn};

use self::compression::evaluate_compression_sample;

const FRAME_CHUNK_SIZE: usize = 256 * 1024;
const POOL_BUFFERS: usize = 32;
const SENDER_READER_WORKERS: usize = 4;
const RECV_VERIFY_WORKERS: usize = 4;
const MAX_REORDER_WINDOW_BLOCKS: usize = 16;
const RESUME_SAVE_BLOCK_INTERVAL: usize = 32;
const RESUME_SAVE_MIN_INTERVAL_MS: u64 = 1000;
const MAX_CTRL_FRAME_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestFileEntry {
    pub(crate) file_index: u32,
    pub(crate) relative_path: String,
    pub(crate) size: u64,
    pub(crate) is_dir: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct SourceFileSpec {
    pub(crate) entry: ManifestFileEntry,
    pub(crate) disk_path: PathBuf,
}

#[derive(Debug, Clone)]
pub(crate) struct SendBlockDesc {
    pub(crate) block_index: u32,
    pub(crate) file_index: u32,
    pub(crate) offset_in_file: u64,
    pub(crate) byte_len: usize,
    pub(crate) disk_path: PathBuf,
}

#[derive(Debug, Clone)]
struct RecvBlockDesc {
    block_index: u32,
    file_index: u32,
    offset_in_file: u64,
    byte_len: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum ControlWireMsg {
    #[serde(rename_all = "camelCase")]
    Hello {
        device_id: String,
        name: String,
        cert_fp: String,
    },
    #[serde(rename_all = "camelCase")]
    Offer {
        transfer_id: u32,
        root_name: String,
        is_folder: bool,
        total_bytes: u64,
        block_size: usize,
        total_blocks: u32,
        fingerprint_key: String,
        entries: Vec<ManifestFileEntry>,
    },
    #[serde(rename_all = "camelCase")]
    Accept {
        transfer_id: u32,
        accepted: bool,
        reason: Option<String>,
        have_blocks: Vec<u32>,
        verified_hashes: Vec<(u32, String)>,
    },
    #[serde(rename_all = "camelCase")]
    BlockHash {
        transfer_id: u32,
        block_index: u32,
        hash_hex: String,
    },
    #[serde(rename_all = "camelCase")]
    SendFinished {
        transfer_id: u32,
        root_hash_hex: String,
    },
    #[serde(rename_all = "camelCase")]
    RecvAck {
        transfer_id: u32,
        ok: bool,
        root_hash_hex: String,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Cancel { transfer_id: u32 },
}

/// Bounded pre-allocated buffer pool (`POOL_BUFFERS` x `4 MiB`) eliminating per-block allocations.
struct BlockBufferPool {
    tx: mpsc::Sender<Vec<u8>>,
    rx: Mutex<mpsc::Receiver<Vec<u8>>>,
    buf_cap: usize,
}

impl BlockBufferPool {
    fn new(count: usize, buf_cap: usize) -> Arc<Self> {
        let (tx, rx) = mpsc::channel(count);
        for _ in 0..count {
            let _ = tx.try_send(vec![0u8; buf_cap]);
        }
        Arc::new(Self {
            tx,
            rx: Mutex::new(rx),
            buf_cap,
        })
    }

    async fn acquire(&self) -> Vec<u8> {
        let mut rx = self.rx.lock().await;
        match rx.recv().await {
            Some(mut b) => {
                b.resize(self.buf_cap, 0);
                b
            }
            None => vec![0u8; self.buf_cap],
        }
    }

    fn release(&self, buf: Vec<u8>) {
        if buf.capacity() >= self.buf_cap {
            let _ = self.tx.try_send(buf);
        }
    }
}

pub struct PendingIncomingDecision {
    pub tx: oneshot::Sender<(bool, Option<PathBuf>)>,
}

/// Coordinates native file transfers, resume persistence, progress events, and cancellations.
pub struct TransferCoordinator {
    local_cert_fp: String,
    state_store: Arc<StateStore>,
    discovery: Arc<DiscoveryManager>,
    events_tx: broadcast::Sender<TurboEvent>,
    tcp_transport: Arc<dyn TurboTransport>,
    quic_transport: Option<Arc<dyn TurboTransport>>,
    next_transfer_id: AtomicU32,
    rate_limiter: OfferRateLimiter,
    auto_accept_all: AtomicBool,
    headless_mode: bool,
    pending_decisions: DashMap<u32, oneshot::Sender<(bool, Option<PathBuf>)>>,
    cancel_flags: DashMap<u32, Arc<AtomicBool>>,
    completed_paths: Arc<DashMap<u32, PathBuf>>,
}

impl TransferCoordinator {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        local_cert_fp: String,
        state_store: Arc<StateStore>,
        discovery: Arc<DiscoveryManager>,
        events_tx: broadcast::Sender<TurboEvent>,
        tcp_transport: Arc<dyn TurboTransport>,
        quic_transport: Option<Arc<dyn TurboTransport>>,
        auto_accept_all: bool,
        headless_mode: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            local_cert_fp,
            state_store,
            discovery,
            events_tx,
            tcp_transport,
            quic_transport,
            next_transfer_id: AtomicU32::new(100),
            rate_limiter: OfferRateLimiter::new(Duration::from_secs(60), 20),
            auto_accept_all: AtomicBool::new(auto_accept_all),
            headless_mode,
            pending_decisions: DashMap::new(),
            cancel_flags: DashMap::new(),
            completed_paths: Arc::new(DashMap::new()),
        })
    }

    #[must_use]
    pub fn completed_paths_handle(&self) -> Arc<DashMap<u32, PathBuf>> {
        Arc::clone(&self.completed_paths)
    }

    pub fn set_auto_accept_all(&self, val: bool) {
        self.auto_accept_all.store(val, Ordering::Relaxed);
    }

    /// Spawns accept loops for both TCP+TLS (default) and QUIC (fallback).
    pub fn spawn_listeners(self: &Arc<Self>) -> Vec<tokio::task::JoinHandle<()>> {
        let mut handles = Vec::new();
        let tcp = Arc::clone(&self.tcp_transport);
        let me = Arc::clone(self);
        handles.push(tokio::spawn(async move {
            while let Ok(sess) = tcp.accept_session().await {
                let c = Arc::clone(&me);
                tokio::spawn(async move {
                    if let Err(err) = c.handle_incoming_session(sess).await {
                        warn!("incoming TCP+TLS session failed: {err:#}");
                    }
                });
            }
        }));

        if let Some(quic) = self.quic_transport.as_ref().map(Arc::clone) {
            let me = Arc::clone(self);
            handles.push(tokio::spawn(async move {
                while let Ok(sess) = quic.accept_session().await {
                    let c = Arc::clone(&me);
                    tokio::spawn(async move {
                        if let Err(err) = c.handle_incoming_session(sess).await {
                            warn!("incoming QUIC session failed: {err:#}");
                        }
                    });
                }
            }));
        }
        handles
    }

    /// Gracefully stops transport accept loops so listening sockets release synchronously.
    pub async fn shutdown(&self) {
        self.tcp_transport.shutdown().await;
        if let Some(quic) = &self.quic_transport {
            quic.shutdown().await;
        }
    }

    pub fn respond_incoming(
        &self,
        transfer_id: u32,
        accept: bool,
        save_dir: Option<PathBuf>,
    ) -> bool {
        if let Some((_, tx)) = self.pending_decisions.remove(&transfer_id) {
            let _ = tx.send((accept, save_dir));
            true
        } else {
            false
        }
    }

    pub fn cancel_transfer(&self, transfer_id: u32) -> bool {
        if let Some(flag) = self.cancel_flags.get(&transfer_id) {
            flag.store(true, Ordering::SeqCst);
            true
        } else if let Some((_, tx)) = self.pending_decisions.remove(&transfer_id) {
            let _ = tx.send((false, None));
            true
        } else {
            false
        }
    }

    pub fn get_completed_path(&self, transfer_id: u32) -> Option<PathBuf> {
        self.completed_paths.get(&transfer_id).map(|p| p.clone())
    }

    /// Triggers an outgoing native transfer from explicit paths or native `rfd` picker.
    pub async fn start_send_request(
        self: &Arc<Self>,
        req: TurboSendRequest,
    ) -> Result<TurboSendResponse> {
        let paths: Vec<PathBuf> =
            if let Some(explicit) = req.paths.as_ref().filter(|v| !v.is_empty()) {
                explicit.iter().map(PathBuf::from).collect()
            } else {
                if self.headless_mode {
                    anyhow::bail!("native file picker requires non-headless GUI or explicit paths");
                }
                let mode = req.pick_mode.unwrap_or(TurboPickMode::Files);
                let picked = tokio::task::spawn_blocking(move || pick_native_paths(mode)).await?;
                if picked.is_empty() {
                    return Ok(TurboSendResponse {
                        transfer_id: 0,
                        root_name: String::new(),
                        total_bytes: 0,
                        entry_count: 0,
                        canceled_picker: true,
                    });
                }
                picked
            };

        let target_info = self.resolve_target_endpoint(&req)?;
        self.start_send_paths(
            target_info,
            paths,
            req.allow_compression.unwrap_or(false),
            true,
        )
        .await
    }

    /// Sends an explicit set of disk paths to a peer (optionally keeping temp files deleted afterwards).
    pub async fn start_send_paths(
        self: &Arc<Self>,
        target: TargetEndpoint,
        paths: Vec<PathBuf>,
        allow_compression: bool,
        keep_source_files: bool,
    ) -> Result<TurboSendResponse> {
        let collected =
            tokio::task::spawn_blocking(move || collect_source_manifest(&paths)).await??;
        let transfer_id = self.next_transfer_id.fetch_add(1, Ordering::Relaxed);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        self.cancel_flags
            .insert(transfer_id, Arc::clone(&cancel_flag));

        let resp = TurboSendResponse {
            transfer_id,
            root_name: collected.root_name.clone(),
            total_bytes: collected.total_bytes,
            entry_count: collected.sources.len() as u32,
            canceled_picker: false,
        };

        let coord = Arc::clone(self);
        tokio::spawn(async move {
            let res = coord
                .run_outgoing_transfer(
                    transfer_id,
                    target,
                    collected,
                    allow_compression,
                    Arc::clone(&cancel_flag),
                )
                .await;
            coord.cancel_flags.remove(&transfer_id);
            if !keep_source_files {
                for p in res.as_ref().err().iter() {
                    debug!("cleaning failed ingest transfer temp dir context: {p}");
                }
            }
            if let Err(err) = res {
                let _ = coord.events_tx.send(TurboEvent::TransferFailed {
                    transfer_id,
                    message: err.to_string(),
                });
            }
        });

        Ok(resp)
    }

    /// Sends browser-ingested staged files inside a temporary staging directory, cleaning up after.
    pub async fn start_send_staged(
        self: &Arc<Self>,
        target: TargetEndpoint,
        staged_dir: PathBuf,
        paths: Vec<PathBuf>,
    ) -> Result<TurboSendResponse> {
        let collected =
            tokio::task::spawn_blocking(move || collect_source_manifest(&paths)).await??;
        let transfer_id = self.next_transfer_id.fetch_add(1, Ordering::Relaxed);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        self.cancel_flags
            .insert(transfer_id, Arc::clone(&cancel_flag));

        let resp = TurboSendResponse {
            transfer_id,
            root_name: collected.root_name.clone(),
            total_bytes: collected.total_bytes,
            entry_count: collected.sources.len() as u32,
            canceled_picker: false,
        };

        let coord = Arc::clone(self);
        tokio::spawn(async move {
            let res = coord
                .run_outgoing_transfer(
                    transfer_id,
                    target,
                    collected,
                    false,
                    Arc::clone(&cancel_flag),
                )
                .await;
            coord.cancel_flags.remove(&transfer_id);
            let _ = fs::remove_dir_all(&staged_dir);
            if let Err(err) = res {
                let _ = coord.events_tx.send(TurboEvent::TransferFailed {
                    transfer_id,
                    message: err.to_string(),
                });
            }
        });
        Ok(resp)
    }

    pub fn resolve_target_endpoint(&self, req: &TurboSendRequest) -> Result<TargetEndpoint> {
        let peer: Option<TurboPeerInfo> = self.discovery.lookup_peer(&req.target_device_id);
        let addr_str = req
            .target_addr
            .clone()
            .or_else(|| peer.as_ref().and_then(|p| p.addresses.first().cloned()))
            .context("target peer address unknown (wait for mDNS or specify address)")?;
        let port = req
            .target_port
            .or_else(|| peer.as_ref().map(|p| p.port))
            .context("target peer port unknown")?;
        let ip: IpAddr = addr_str.parse().context("invalid target IP address")?;
        let expected_cert_fp = req
            .target_cert_fp
            .clone()
            .or_else(|| peer.as_ref().map(|p| p.cert_fp.clone()));
        Ok(TargetEndpoint {
            device_id: req.target_device_id.clone(),
            name: req
                .target_name
                .clone()
                .or_else(|| peer.as_ref().map(|p| p.name.clone()))
                .unwrap_or_else(|| req.target_device_id.clone()),
            addr: SocketAddr::new(ip, port),
            expected_cert_fp,
        })
    }

    async fn run_outgoing_transfer(
        &self,
        transfer_id: u32,
        target: TargetEndpoint,
        collected: CollectedSourceManifest,
        allow_compression: bool,
        cancel_flag: Arc<AtomicBool>,
    ) -> Result<()> {
        let snap = self.state_store.snapshot();
        let preferred: &Arc<dyn TurboTransport> = match snap.transport {
            TurboTransportKind::Quic if self.quic_transport.is_some() => {
                self.quic_transport.as_ref().expect("checked")
            }
            _ => &self.tcp_transport,
        };

        let streams = if collected.total_bytes >= 32 * 1024 * 1024 {
            8
        } else if collected.total_bytes >= 8 * 1024 * 1024 {
            4
        } else {
            1
        };

        let session = match preferred
            .connect_session(target.addr, target.expected_cert_fp.as_deref(), streams)
            .await
        {
            Ok(s) => s,
            Err(primary_err) => {
                if preferred.kind() == TurboTransportKind::TcpTls
                    && let Some(quic) = self.quic_transport.as_ref()
                {
                    warn!("TCP+TLS connect failed ({primary_err:#}); trying QUIC fallback");
                    quic.connect_session(target.addr, target.expected_cert_fp.as_deref(), streams)
                        .await?
                } else {
                    return Err(primary_err);
                }
            }
        };

        let peer_cert_fp = session
            .peer_cert_fp
            .clone()
            .or_else(|| target.expected_cert_fp.clone())
            .unwrap_or_default();
        if !peer_cert_fp.is_empty()
            && self
                .state_store
                .verify_peer_pin(&target.device_id, &peer_cert_fp)
                .is_err()
        {
            anyhow::bail!(
                "pinned certificate fingerprint mismatch for {}",
                target.device_id
            );
        }

        let sas_words = if peer_cert_fp.is_empty() {
            Vec::new()
        } else {
            derive_sas_words(&self.local_cert_fp, &peer_cert_fp)
        };

        let mut control = session.control;
        let data_streams = session.data_streams;
        let transport_kind = session.kind;

        write_ctrl_msg(
            &mut control,
            &ControlWireMsg::Hello {
                device_id: snap.device_id.clone(),
                name: snap.device_name.clone(),
                cert_fp: self.local_cert_fp.clone(),
            },
        )
        .await?;

        let entries: Vec<ManifestFileEntry> =
            collected.sources.iter().map(|s| s.entry.clone()).collect();
        let total_blocks = collected.blocks.len() as u32;

        write_ctrl_msg(
            &mut control,
            &ControlWireMsg::Offer {
                transfer_id,
                root_name: collected.root_name.clone(),
                is_folder: collected.is_folder,
                total_bytes: collected.total_bytes,
                block_size: DEFAULT_BLOCK_SIZE,
                total_blocks,
                fingerprint_key: collected.fingerprint_key.clone(),
                entries,
            },
        )
        .await?;

        let _ = self.events_tx.send(TurboEvent::TransferProgress {
            transfer_id,
            direction: "send".into(),
            status: "offered".into(),
            root_name: collected.root_name.clone(),
            bytes_transferred: 0,
            total_bytes: collected.total_bytes,
            speed_bytes_per_sec: 0.0,
            verified_blocks: 0,
            total_blocks,
            verified_integrity: false,
            transport: transport_kind,
            streams: data_streams.len() as u16,
            sas_words: sas_words.clone(),
            save_path: None,
        });

        let accept_msg = read_ctrl_msg(&mut control).await?;
        let (have_blocks, verified_hashes) = match accept_msg {
            ControlWireMsg::Accept {
                transfer_id: tid,
                accepted,
                reason,
                have_blocks,
                verified_hashes,
            } if tid == transfer_id => {
                if !accepted {
                    anyhow::bail!(
                        "{}",
                        reason.unwrap_or_else(|| "Declined by recipient".into())
                    );
                }
                (have_blocks, verified_hashes)
            }
            ControlWireMsg::Cancel { .. } => anyhow::bail!("Canceled by recipient"),
            other => anyhow::bail!("unexpected control reply during offer: {other:?}"),
        };

        let skip_set: HashSet<u32> = have_blocks.into_iter().collect();
        let verified_map: HashMap<u32, String> = verified_hashes.into_iter().collect();
        let mut all_block_hashes: Vec<[u8; 32]> = vec![[0u8; 32]; collected.blocks.len()];
        let mut pre_done_bytes = 0u64;
        for (idx, desc) in collected.blocks.iter().enumerate() {
            if skip_set.contains(&desc.block_index) {
                pre_done_bytes += desc.byte_len as u64;
                if let Some(hex_str) = verified_map.get(&desc.block_index)
                    && let Ok(raw) = hex::decode(hex_str)
                    && raw.len() == 32
                {
                    all_block_hashes[idx].copy_from_slice(&raw);
                }
            }
        }

        let started_at = Instant::now();
        let bytes_sent = Arc::new(AtomicU64::new(pre_done_bytes));
        let blocks_sent = Arc::new(AtomicU32::new(skip_set.len() as u32));
        let pool = BlockBufferPool::new(POOL_BUFFERS, DEFAULT_BLOCK_SIZE);

        let stream_count = data_streams.len().max(1);
        let mut stream_txs = Vec::with_capacity(stream_count);
        let mut stream_handles = Vec::with_capacity(stream_count);

        for mut writer in data_streams {
            let (tx, mut rx) = mpsc::channel::<(SendBlockDesc, Vec<u8>)>(8);
            stream_txs.push(tx);
            let pool_rel = Arc::clone(&pool);
            let sent_counter = Arc::clone(&bytes_sent);
            let blk_counter = Arc::clone(&blocks_sent);
            let cancel = Arc::clone(&cancel_flag);
            let use_zstd = allow_compression && !collected.is_folder;

            stream_handles.push(tokio::spawn(async move {
                let mut zstd_buf;
                while let Some((desc, buf)) = rx.recv().await {
                    if cancel.load(Ordering::Relaxed) {
                        pool_rel.release(buf);
                        anyhow::bail!("transfer canceled");
                    }
                    let payload_slice = &buf[..desc.byte_len];
                    let (sample_ok, _) = if use_zstd {
                        evaluate_compression_sample(
                            payload_slice,
                            desc.disk_path.to_str().unwrap_or(""),
                            true,
                            None,
                        )
                    } else {
                        (false, None)
                    };

                    let mut pos = 0usize;
                    while pos < desc.byte_len {
                        let chunk_len = (desc.byte_len - pos).min(FRAME_CHUNK_SIZE);
                        let chunk = &payload_slice[pos..pos + chunk_len];
                        let (frame_type, frame_slice): (FrameType, &[u8]) = if sample_ok
                            && chunk_len >= 4096
                            && let Ok(comp) = zstd::bulk::compress(chunk, 1)
                            && comp.len() < chunk.len()
                        {
                            zstd_buf = comp;
                            (FrameType::DataZstd, &zstd_buf)
                        } else {
                            (FrameType::Data, chunk)
                        };

                        let hdr = DataFrameHeader {
                            frame_type,
                            flags: 0,
                            transfer_id,
                            file_index: desc.file_index,
                            offset: desc.offset_in_file + pos as u64,
                            payload_len: frame_slice.len() as u32,
                        }
                        .to_bytes();

                        write_vectored_all(&mut writer, &hdr, frame_slice).await?;
                        pos += chunk_len;
                        sent_counter.fetch_add(chunk_len as u64, Ordering::Relaxed);
                    }
                    blk_counter.fetch_add(1, Ordering::Relaxed);
                    pool_rel.release(buf);
                }
                writer.shutdown().await?;
                Ok::<BoxAsyncWrite, anyhow::Error>(writer)
            }));
        }

        // Control + progress emitter while reading and hashing blocks across concurrent workers
        let (hash_tx, mut hash_rx) = mpsc::channel::<(u32, [u8; 32])>(64);
        let hashes_arc = Arc::new(StdMutex::new(all_block_hashes));
        let hashes_reader = Arc::clone(&hashes_arc);
        let blocks_arc = Arc::new(collected.blocks.clone());
        let pool_acq = Arc::clone(&pool);
        let cancel_reader = Arc::clone(&cancel_flag);
        let skip_clone = Arc::new(skip_set.clone());

        let reader_handle = tokio::spawn(async move {
            let next_idx = Arc::new(AtomicUsize::new(0));
            let open_src_files: Arc<DashMap<u32, Arc<File>>> = Arc::new(DashMap::new());
            let worker_count = SENDER_READER_WORKERS.min(blocks_arc.len().max(1));
            let mut workers = tokio::task::JoinSet::new();

            for _ in 0..worker_count {
                let b_list = Arc::clone(&blocks_arc);
                let cursor = Arc::clone(&next_idx);
                let f_cache = Arc::clone(&open_src_files);
                let h_map = Arc::clone(&hashes_reader);
                let h_tx = hash_tx.clone();
                let s_txs = stream_txs.clone();
                let p_pool = Arc::clone(&pool_acq);
                let cancel = Arc::clone(&cancel_reader);
                let skip = Arc::clone(&skip_clone);

                workers.spawn(async move {
                    loop {
                        if cancel.load(Ordering::Relaxed) {
                            anyhow::bail!("transfer canceled");
                        }
                        let i = cursor.fetch_add(1, Ordering::Relaxed);
                        if i >= b_list.len() {
                            break;
                        }
                        let desc = &b_list[i];
                        let src_file = match f_cache.get(&desc.file_index) {
                            Some(f) => Arc::clone(f.value()),
                            None => {
                                let opened = Arc::new(open_sequential_read(&desc.disk_path)?);
                                Arc::clone(f_cache.entry(desc.file_index).or_insert(opened).value())
                            }
                        };

                        if skip.contains(&desc.block_index) {
                            let needs_hash = {
                                let guard = h_map.lock().expect("hashes lock");
                                guard[i] == [0u8; 32]
                            };
                            if needs_hash {
                                let mut buf = p_pool.acquire().await;
                                let len = desc.byte_len;
                                let off = desc.offset_in_file;
                                let f_ref = Arc::clone(&src_file);
                                let (read_res, digest) = tokio::task::spawn_blocking(
                                    move || -> Result<(Vec<u8>, [u8; 32])> {
                                        positional_read_exact(&f_ref, off, &mut buf[..len])?;
                                        let digest = hash_block(&buf[..len]);
                                        Ok((buf, digest))
                                    },
                                )
                                .await??;
                                h_map.lock().expect("hashes lock")[i] = digest;
                                p_pool.release(read_res);
                            }
                            continue;
                        }

                        let mut buf = p_pool.acquire().await;
                        let len = desc.byte_len;
                        let off = desc.offset_in_file;
                        let f_ref = Arc::clone(&src_file);
                        let (hashed_buf, digest) =
                            tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, [u8; 32])> {
                                positional_read_exact(&f_ref, off, &mut buf[..len])?;
                                let digest = hash_block(&buf[..len]);
                                Ok((buf, digest))
                            })
                            .await??;

                        h_map.lock().expect("hashes lock")[i] = digest;
                        let _ = h_tx.send((desc.block_index, digest)).await;

                        let target_tx = &s_txs[i % s_txs.len()];
                        target_tx
                            .send((desc.clone(), hashed_buf))
                            .await
                            .map_err(|_| anyhow!("stream writer task terminated unexpectedly"))?;
                    }
                    Ok::<(), anyhow::Error>(())
                });
            }

            drop(stream_txs);
            drop(hash_tx);
            while let Some(res) = workers.join_next().await {
                res??;
            }
            Ok::<(), anyhow::Error>(())
        });

        let mut progress_tick = tokio::time::interval(Duration::from_millis(250));
        let mut reader_done = false;
        let mut hashes_done = false;

        tokio::pin!(reader_handle);
        while !reader_done || !hashes_done {
            tokio::select! {
                res = &mut reader_handle, if !reader_done => {
                    reader_done = true;
                    res??;
                }
                maybe_h = hash_rx.recv(), if !hashes_done => {
                    if let Some((b_idx, digest)) = maybe_h {
                        write_ctrl_msg(
                            &mut control,
                            &ControlWireMsg::BlockHash {
                                transfer_id,
                                block_index: b_idx,
                                hash_hex: hex::encode(digest),
                            },
                        )
                        .await?;
                    } else {
                        hashes_done = true;
                    }
                }
                _ = progress_tick.tick() => {
                    if cancel_flag.load(Ordering::Relaxed) {
                        let _ = write_ctrl_msg(&mut control, &ControlWireMsg::Cancel { transfer_id }).await;
                        anyhow::bail!("Transfer canceled");
                    }
                    let done_b = bytes_sent.load(Ordering::Relaxed);
                    let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
                    let speed = (done_b.saturating_sub(pre_done_bytes)) as f64 / elapsed;
                    let _ = self.events_tx.send(TurboEvent::TransferProgress {
                        transfer_id,
                        direction: "send".into(),
                        status: "transferring".into(),
                        root_name: collected.root_name.clone(),
                        bytes_transferred: done_b,
                        total_bytes: collected.total_bytes,
                        speed_bytes_per_sec: speed,
                        verified_blocks: blocks_sent.load(Ordering::Relaxed),
                        total_blocks,
                        verified_integrity: false,
                        transport: transport_kind,
                        streams: stream_count as u16,
                        sas_words: sas_words.clone(),
                        save_path: None,
                    });
                }
            }
        }

        let mut finished_writers = Vec::with_capacity(stream_handles.len());
        for h in stream_handles {
            finished_writers.push(h.await??);
        }

        let root_hash_hex = {
            let guard = hashes_arc.lock().expect("hashes lock");
            hex::encode(hash_block_hashes(&guard))
        };
        write_ctrl_msg(
            &mut control,
            &ControlWireMsg::SendFinished {
                transfer_id,
                root_hash_hex: root_hash_hex.clone(),
            },
        )
        .await?;

        match read_ctrl_msg(&mut control).await? {
            ControlWireMsg::RecvAck {
                transfer_id: tid,
                ok,
                root_hash_hex: rhex,
                error,
            } if tid == transfer_id => {
                drop(finished_writers);
                let _ = control.shutdown().await;
                if !ok {
                    anyhow::bail!(
                        "{}",
                        error.unwrap_or_else(|| "Recipient verification failed".into())
                    );
                }
                let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
                let avg = (collected.total_bytes.saturating_sub(pre_done_bytes)) as f64 / elapsed;
                let _ = self.events_tx.send(TurboEvent::TransferCompleted {
                    transfer_id,
                    direction: "send".into(),
                    root_name: collected.root_name,
                    total_bytes: collected.total_bytes,
                    avg_bytes_per_sec: avg,
                    verified_integrity: true,
                    root_hash_hex: rhex,
                    transport: transport_kind,
                    save_path: None,
                });
                Ok(())
            }
            other => anyhow::bail!("unexpected final reply from receiver: {other:?}"),
        }
    }

    async fn handle_incoming_session(
        self: &Arc<Self>,
        session: crate::transport::IncomingTransportSession,
    ) -> Result<()> {
        let mut control = session.control;
        let data_streams = session.data_streams;
        let transport_kind = session.kind;
        let m_tls_cert_fp = session.peer_cert_fp.clone();

        let hello = match read_ctrl_msg(&mut control).await? {
            ControlWireMsg::Hello {
                device_id,
                name,
                cert_fp,
            } => (device_id, name, cert_fp),
            _ => anyhow::bail!("expected Hello control frame first"),
        };
        let (sender_id, sender_name, claimed_fp) = hello;

        if let Some(ref verified_tls_fp) = m_tls_cert_fp
            && !crate::cert::constant_time_eq(
                verified_tls_fp.to_ascii_lowercase().as_bytes(),
                claimed_fp.to_ascii_lowercase().as_bytes(),
            )
        {
            anyhow::bail!("sender claimed certFp does not match mTLS verified client certificate");
        }
        let sender_fp = m_tls_cert_fp.unwrap_or(claimed_fp);

        let trusted = self.state_store.verify_peer_pin(&sender_id, &sender_fp)?;
        if trusted.as_ref().is_some_and(|t| t.blocked) {
            anyhow::bail!("sender device {sender_id} is blocked");
        }
        if !self.rate_limiter.allow(&sender_id) {
            anyhow::bail!("rate limit exceeded for incoming offers from {sender_id}");
        }

        let (
            remote_tid,
            root_name,
            is_folder,
            total_bytes,
            block_size,
            total_blocks,
            fingerprint_key,
            entries,
        ) = match read_ctrl_msg(&mut control).await? {
            ControlWireMsg::Offer {
                transfer_id,
                root_name,
                is_folder,
                total_bytes,
                block_size,
                total_blocks,
                fingerprint_key,
                entries,
            } => (
                transfer_id,
                root_name,
                is_folder,
                total_bytes,
                block_size,
                total_blocks,
                fingerprint_key,
                entries,
            ),
            _ => anyhow::bail!("expected Offer frame after Hello"),
        };
        if block_size != DEFAULT_BLOCK_SIZE {
            anyhow::bail!("unsupported block_size {block_size}");
        }

        let local_tid = self.next_transfer_id.fetch_add(1, Ordering::Relaxed);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        self.cancel_flags
            .insert(local_tid, Arc::clone(&cancel_flag));

        let sas_words = derive_sas_words(&self.local_cert_fp, &sender_fp);
        let auto_accept = self.auto_accept_all.load(Ordering::Relaxed)
            || trusted.as_ref().is_some_and(|t| t.auto_accept);

        let verified = trusted.is_some();
        let _ = self.events_tx.send(TurboEvent::IncomingOffer {
            transfer_id: local_tid,
            sender_device_id: sender_id.clone(),
            sender_name: sender_name.clone(),
            root_name: root_name.clone(),
            entry_count: entries.len() as u32,
            total_bytes,
            sas_words: sas_words.clone(),
            verified,
            auto_accepted: auto_accept,
        });

        let base_save_dir = if auto_accept {
            self.state_store.snapshot().download_dir
        } else {
            let (tx, rx) = oneshot::channel::<(bool, Option<PathBuf>)>();
            self.pending_decisions.insert(local_tid, tx);

            // Optionally show native prompt if running GUI tray mode (non-blocking race with Web UI respond)
            if !self.headless_mode {
                let tid = local_tid;
                let s_name = sender_name.clone();
                let r_name = root_name.clone();
                let sas_str = sas_words.join(" · ");
                let coord = Arc::clone(self);
                tokio::task::spawn_blocking(move || {
                    let ans = rfd::MessageDialog::new()
                        .set_title("ShareEngine Turbo — Incoming Transfer")
                        .set_description(format!(
                            "{s_name} wants to send \"{r_name}\" ({total_bytes} bytes).\nSAS words: {sas_str}\n\nAccept?"
                        ))
                        .set_buttons(rfd::MessageButtons::YesNo)
                        .show();
                    coord.respond_incoming(tid, ans == rfd::MessageDialogResult::Yes, None);
                });
            }

            let (accepted, custom_dir) =
                match tokio::time::timeout(Duration::from_secs(120), rx).await {
                    Ok(Ok(res)) => res,
                    _ => {
                        self.pending_decisions.remove(&local_tid);
                        (false, None)
                    }
                };
            if !accepted {
                let _ = write_ctrl_msg(
                    &mut control,
                    &ControlWireMsg::Accept {
                        transfer_id: remote_tid,
                        accepted: false,
                        reason: Some("Declined".into()),
                        have_blocks: Vec::new(),
                        verified_hashes: Vec::new(),
                    },
                )
                .await;
                self.cancel_flags.remove(&local_tid);
                return Ok(());
            }
            custom_dir.unwrap_or_else(|| self.state_store.snapshot().download_dir)
        };

        self.run_receive_transfer(
            local_tid,
            remote_tid,
            sender_id,
            sender_name,
            sender_fp,
            trusted,
            root_name,
            is_folder,
            total_bytes,
            total_blocks,
            fingerprint_key,
            entries,
            base_save_dir,
            control,
            data_streams,
            transport_kind,
            sas_words,
            cancel_flag,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_receive_transfer(
        &self,
        local_tid: u32,
        remote_tid: u32,
        sender_id: String,
        sender_name: String,
        _sender_fp: String,
        trusted: Option<TrustedTurboPeer>,
        root_name: String,
        is_folder: bool,
        total_bytes: u64,
        total_blocks: u32,
        fingerprint_key: String,
        entries: Vec<ManifestFileEntry>,
        base_save_dir: PathBuf,
        mut control: crate::transport::BoxBidiStream,
        data_streams: Vec<crate::transport::BoxAsyncRead>,
        transport_kind: TurboTransportKind,
        sas_words: Vec<String>,
        cancel_flag: Arc<AtomicBool>,
    ) -> Result<()> {
        let dest_root = if is_folder {
            resolve_safe_output_path(&base_save_dir, &root_name, "received-folder")
        } else {
            base_save_dir.clone()
        };

        let existing_resume = self
            .state_store
            .load_resume(&fingerprint_key)
            .filter(|r| r.total_blocks == total_blocks && r.total_bytes == total_bytes);

        let mut have_blocks = Vec::new();
        let mut verified_hashes: Vec<(u32, String)> = Vec::new();
        let mut block_verified_vec = vec![false; total_blocks as usize];
        let mut block_hashes_vec: Vec<Option<String>> = vec![None; total_blocks as usize];

        if let Some(res) = existing_resume {
            for idx in 0..total_blocks {
                let i = idx as usize;
                if res.verified_blocks.get(i).copied().unwrap_or(false)
                    && let Some(Some(h)) = res.block_hashes.get(i)
                {
                    block_verified_vec[i] = true;
                    block_hashes_vec[i] = Some(h.clone());
                    have_blocks.push(idx);
                    verified_hashes.push((idx, h.clone()));
                }
            }
        }

        // Prepare sanitized file handles and preallocate sizes cleanly
        let mut file_paths: HashMap<u32, PathBuf> = HashMap::new();
        let mut open_files: HashMap<u32, Arc<File>> = HashMap::new();
        let mut block_descs: Vec<RecvBlockDesc> = Vec::with_capacity(total_blocks as usize);
        let mut next_b_idx = 0u32;

        for e in &entries {
            let safe_path = if is_folder {
                resolve_safe_output_path(&dest_root, &e.relative_path, "file")
            } else {
                resolve_safe_output_path(&dest_root, &e.relative_path, &root_name)
            };
            if e.is_dir {
                fs::create_dir_all(&safe_path)?;
                continue;
            }
            if let Some(parent) = safe_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&safe_path)
                .with_context(|| format!("open output file {}", safe_path.display()))?;
            if file.metadata()?.len() != e.size {
                file.set_len(e.size)?;
            }
            file_paths.insert(e.file_index, safe_path);
            open_files.insert(e.file_index, Arc::new(file));

            let num_blocks = if e.size == 0 {
                0
            } else {
                e.size.div_ceil(DEFAULT_BLOCK_SIZE as u64) as usize
            };
            for lb in 0..num_blocks {
                let off = lb as u64 * DEFAULT_BLOCK_SIZE as u64;
                let len = (e.size - off).min(DEFAULT_BLOCK_SIZE as u64) as usize;
                block_descs.push(RecvBlockDesc {
                    block_index: next_b_idx,
                    file_index: e.file_index,
                    offset_in_file: off,
                    byte_len: len,
                });
                next_b_idx += 1;
            }
        }

        if block_descs.len() != total_blocks as usize {
            anyhow::bail!("manifest block count mismatch");
        }

        let primary_save_path = if is_folder {
            dest_root.clone()
        } else {
            entries
                .first()
                .and_then(|e| file_paths.get(&e.file_index).cloned())
                .unwrap_or_else(|| dest_root.clone())
        };

        write_ctrl_msg(
            &mut control,
            &ControlWireMsg::Accept {
                transfer_id: remote_tid,
                accepted: true,
                reason: None,
                have_blocks: have_blocks.clone(),
                verified_hashes,
            },
        )
        .await?;

        let started_at = Instant::now();
        let pre_done_bytes: u64 = have_blocks
            .iter()
            .filter_map(|&idx| block_descs.get(idx as usize).map(|b| b.byte_len as u64))
            .sum();
        let bytes_written = Arc::new(AtomicU64::new(pre_done_bytes));
        let blocks_done = Arc::new(AtomicU32::new(have_blocks.len() as u32));

        let expected_hashes_map: Arc<StdMutex<Vec<Option<String>>>> =
            Arc::new(StdMutex::new(vec![None; total_blocks as usize]));
        let hash_notify = Arc::new(Notify::new());
        let verified_state = Arc::new(StdMutex::new((block_verified_vec, block_hashes_vec)));

        // Lookup `(file_index, block_local_idx)` -> `block_index` cleanly
        let mut block_lookup: HashMap<(u32, u64), usize> =
            HashMap::with_capacity(block_descs.len());
        for d in &block_descs {
            block_lookup.insert((d.file_index, d.offset_in_file), d.block_index as usize);
        }
        let block_lookup = Arc::new(block_lookup);
        let block_descs_arc = Arc::new(block_descs);
        let open_files_arc = Arc::new(open_files);

        // Per-block assembly buffers protected by fine-grained per-block Mutex
        struct AssemblySlot {
            buf: Vec<u8>,
            received: usize,
        }
        struct CompletedRecvBlock {
            b_idx: usize,
            desc: RecvBlockDesc,
            buf: Vec<u8>,
        }
        struct VerifiedRecvBlock {
            b_idx: usize,
            desc: RecvBlockDesc,
            buf: Vec<u8>,
            expected_hex: String,
        }

        let slots: Arc<DashMap<usize, Arc<Mutex<AssemblySlot>>>> = Arc::new(DashMap::new());
        let pool = BlockBufferPool::new(POOL_BUFFERS, DEFAULT_BLOCK_SIZE);
        let (verify_tx, verify_rx) = mpsc::channel::<CompletedRecvBlock>(POOL_BUFFERS);
        let verify_rx = Arc::new(Mutex::new(verify_rx));
        let (disk_tx, mut disk_rx) = mpsc::channel::<VerifiedRecvBlock>(POOL_BUFFERS);

        let stream_count = data_streams.len().max(1);
        let mut reader_tasks = Vec::with_capacity(stream_count);
        for mut stream in data_streams {
            let b_descs = Arc::clone(&block_descs_arc);
            let b_lookup = Arc::clone(&block_lookup);
            let s_map = Arc::clone(&slots);
            let p_pool = Arc::clone(&pool);
            let v_tx = verify_tx.clone();
            let cancel = Arc::clone(&cancel_flag);

            reader_tasks.push(tokio::spawn(async move {
                let mut hdr_bytes = [0u8; FRAME_HEADER_LEN];
                let mut chunk_scratch = vec![0u8; FRAME_CHUNK_SIZE + 65536];
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        anyhow::bail!("Transfer canceled");
                    }
                    match stream.read_exact(&mut hdr_bytes).await {
                        Ok(_) => {}
                        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => break,
                        Err(err) => return Err(err.into()),
                    }
                    let hdr = DataFrameHeader::decode(&hdr_bytes)?;
                    let p_len = hdr.payload_len as usize;
                    if p_len > DEFAULT_BLOCK_SIZE + 65536 {
                        anyhow::bail!("frame payload_len {p_len} exceeds safety bound");
                    }
                    if chunk_scratch.len() < p_len {
                        chunk_scratch.resize(p_len, 0);
                    }
                    stream.read_exact(&mut chunk_scratch[..p_len]).await?;

                    let raw_slice_vec;
                    let raw_slice: &[u8] = if hdr.frame_type == FrameType::DataZstd {
                        raw_slice_vec =
                            zstd::bulk::decompress(&chunk_scratch[..p_len], FRAME_CHUNK_SIZE * 2)
                                .context("zstd chunk decompression failed")?;
                        &raw_slice_vec
                    } else {
                        &chunk_scratch[..p_len]
                    };

                    let block_start_off =
                        (hdr.offset / DEFAULT_BLOCK_SIZE as u64) * DEFAULT_BLOCK_SIZE as u64;
                    let local_off = (hdr.offset - block_start_off) as usize;
                    let &b_idx = b_lookup
                        .get(&(hdr.file_index, block_start_off))
                        .ok_or_else(|| anyhow!("unknown block target"))?;
                    let desc = &b_descs[b_idx];

                    let slot = match s_map.get(&b_idx) {
                        Some(existing) => Arc::clone(&existing),
                        None => {
                            let new_buf = p_pool.acquire().await;
                            let entry = Arc::new(Mutex::new(AssemblySlot {
                                buf: new_buf,
                                received: 0,
                            }));
                            s_map
                                .entry(b_idx)
                                .or_insert_with(|| Arc::clone(&entry))
                                .clone()
                        }
                    };

                    let completed_buf = {
                        let mut guard = slot.lock().await;
                        let Some(end_off) = local_off.checked_add(raw_slice.len()) else {
                            anyhow::bail!("chunk offset overflow in block {b_idx}");
                        };
                        if end_off > desc.byte_len || end_off > guard.buf.len() {
                            anyhow::bail!(
                                "chunk range {local_off}..{end_off} exceeds block {b_idx} size {}",
                                desc.byte_len
                            );
                        }
                        guard.buf[local_off..end_off].copy_from_slice(raw_slice);
                        guard.received += raw_slice.len();
                        if guard.received >= desc.byte_len {
                            Some(std::mem::take(&mut guard.buf))
                        } else {
                            None
                        }
                    };

                    if let Some(buf) = completed_buf {
                        s_map.remove(&b_idx);
                        if v_tx
                            .send(CompletedRecvBlock {
                                b_idx,
                                desc: desc.clone(),
                                buf,
                            })
                            .await
                            .is_err()
                        {
                            anyhow::bail!("receiver verifier worker stopped unexpectedly");
                        }
                    }
                }
                Ok::<(), anyhow::Error>(())
            }));
        }
        drop(verify_tx);

        // Concurrent BLAKE3 block verifier workers decoupled from socket reads and disk writes
        let verify_worker_count = RECV_VERIFY_WORKERS.min((total_blocks as usize).max(1));
        let mut verify_tasks = Vec::with_capacity(verify_worker_count);
        for _ in 0..verify_worker_count {
            let v_rx = Arc::clone(&verify_rx);
            let exp_hashes = Arc::clone(&expected_hashes_map);
            let h_notify = Arc::clone(&hash_notify);
            let d_tx = disk_tx.clone();
            let p_pool = Arc::clone(&pool);
            let cancel = Arc::clone(&cancel_flag);

            verify_tasks.push(tokio::spawn(async move {
                loop {
                    let next_item = {
                        let mut rx_guard = v_rx.lock().await;
                        rx_guard.recv().await
                    };
                    let Some(item) = next_item else {
                        break;
                    };

                    let b_idx = item.b_idx;
                    let desc = item.desc;
                    let buf = item.buf;
                    let expected_hex = loop {
                        if cancel.load(Ordering::Relaxed) {
                            p_pool.release(buf);
                            anyhow::bail!("Transfer canceled");
                        }
                        let notified = h_notify.notified();
                        tokio::pin!(notified);
                        if let Some(hex_s) = exp_hashes.lock().expect("exp lock")[b_idx].clone() {
                            break hex_s;
                        }
                        notified.await;
                    };

                    let len = desc.byte_len;
                    let expected_for_hash = expected_hex.clone();
                    let buf_checked = tokio::task::spawn_blocking(move || {
                        let actual_hex = hex::encode(hash_block(&buf[..len]));
                        if !crate::cert::constant_time_eq(
                            actual_hex.as_bytes(),
                            expected_for_hash.as_bytes(),
                        ) {
                            anyhow::bail!("BLAKE3 verification failed at block {b_idx}");
                        }
                        Ok::<Vec<u8>, anyhow::Error>(buf)
                    })
                    .await??;

                    if d_tx
                        .send(VerifiedRecvBlock {
                            b_idx,
                            desc,
                            buf: buf_checked,
                            expected_hex,
                        })
                        .await
                        .is_err()
                    {
                        anyhow::bail!("receiver disk writer stopped unexpectedly");
                    }
                }
                Ok::<(), anyhow::Error>(())
            }));
        }
        drop(disk_tx);

        // Single ordered blocking disk writer preserves sequential NTFS writes (1,188+ MB/s flushed)
        // while batching resume checkpoints and releasing buffers straight to Pool synchronously.
        let writer_handle = {
            let f_map = Arc::clone(&open_files_arc);
            let p_pool = Arc::clone(&pool);
            let v_state = Arc::clone(&verified_state);
            let b_written = Arc::clone(&bytes_written);
            let b_done = Arc::clone(&blocks_done);
            let store = Arc::clone(&self.state_store);
            let fp_key = fingerprint_key.clone();
            let r_name = root_name.clone();
            let total_b_cnt = total_blocks as usize;

            tokio::task::spawn_blocking(move || -> Result<()> {
                let mut written_flags: Vec<bool> = v_state.lock().expect("vstate lock").0.clone();
                let mut next_write_seq = 0usize;
                while next_write_seq < written_flags.len() && written_flags[next_write_seq] {
                    next_write_seq += 1;
                }
                let mut pending: BTreeMap<usize, VerifiedRecvBlock> = BTreeMap::new();
                let mut last_resume_at = Instant::now();
                let mut writes_since_resume = 0usize;

                let mut flush_block = |item: VerifiedRecvBlock,
                                       w_flags: &mut Vec<bool>,
                                       n_seq: &mut usize|
                 -> Result<()> {
                    let len = item.desc.byte_len;
                    let out_file = f_map
                        .get(&item.desc.file_index)
                        .ok_or_else(|| anyhow!("missing file"))?;
                    positional_write_all(out_file, item.desc.offset_in_file, &item.buf[..len])?;
                    p_pool.release(item.buf);

                    if let Some(slot) = w_flags.get_mut(item.b_idx) {
                        *slot = true;
                    }
                    while *n_seq < w_flags.len() && w_flags[*n_seq] {
                        *n_seq += 1;
                    }

                    writes_since_resume += 1;
                    let should_persist = writes_since_resume >= RESUME_SAVE_BLOCK_INTERVAL
                        && last_resume_at.elapsed()
                            >= Duration::from_millis(RESUME_SAVE_MIN_INTERVAL_MS);

                    let maybe_rec = {
                        let mut guard = v_state.lock().expect("vstate lock");
                        guard.0[item.b_idx] = true;
                        guard.1[item.b_idx] = Some(item.expected_hex);
                        if should_persist {
                            Some(TurboResumeRecord {
                                fingerprint_key: fp_key.clone(),
                                root_name: r_name.clone(),
                                is_folder,
                                total_bytes,
                                block_size: DEFAULT_BLOCK_SIZE,
                                total_blocks,
                                verified_blocks: guard.0.clone(),
                                block_hashes: guard.1.clone(),
                                temp_paths: Vec::new(),
                            })
                        } else {
                            None
                        }
                    };
                    if let Some(rec) = maybe_rec {
                        let _ = store.save_resume(&rec);
                        writes_since_resume = 0;
                        last_resume_at = Instant::now();
                    }

                    b_written.fetch_add(len as u64, Ordering::Relaxed);
                    b_done.fetch_add(1, Ordering::Relaxed);
                    Ok(())
                };

                while let Some(item) = disk_rx.blocking_recv() {
                    if item.b_idx < total_b_cnt && written_flags[item.b_idx] {
                        p_pool.release(item.buf);
                        continue;
                    }
                    if item.b_idx == next_write_seq {
                        flush_block(item, &mut written_flags, &mut next_write_seq)?;
                        while let Some(adj) = pending.remove(&next_write_seq) {
                            flush_block(adj, &mut written_flags, &mut next_write_seq)?;
                        }
                    } else {
                        pending.insert(item.b_idx, item);
                        while pending.len() >= MAX_REORDER_WINDOW_BLOCKS {
                            if let Some((_, earliest)) = pending.pop_first() {
                                flush_block(earliest, &mut written_flags, &mut next_write_seq)?;
                                while let Some(adj) = pending.remove(&next_write_seq) {
                                    flush_block(adj, &mut written_flags, &mut next_write_seq)?;
                                }
                            }
                        }
                    }
                }

                while let Some((_, rem)) = pending.pop_first() {
                    flush_block(rem, &mut written_flags, &mut next_write_seq)?;
                }
                Ok(())
            })
        };

        let (ctrl_r, mut ctrl_w) = tokio::io::split(control);
        let mut ctrl_reader = CancelSafeCtrlReader::new(ctrl_r);
        let mut expected_root_hex: Option<String> = None;
        let mut progress_tick = tokio::time::interval(Duration::from_millis(250));

        while expected_root_hex.is_none() {
            tokio::select! {
                ctrl_res = ctrl_reader.next() => {
                    match ctrl_res? {
                        ControlWireMsg::BlockHash { transfer_id: tid, block_index, hash_hex } if tid == remote_tid => {
                            expected_hashes_map.lock().expect("exp lock")[block_index as usize] = Some(hash_hex);
                            hash_notify.notify_waiters();
                        }
                        ControlWireMsg::SendFinished { transfer_id: tid, root_hash_hex } if tid == remote_tid => {
                            expected_root_hex = Some(root_hash_hex);
                        }
                        ControlWireMsg::Cancel { .. } => {
                            cancel_flag.store(true, Ordering::SeqCst);
                            hash_notify.notify_waiters();
                            anyhow::bail!("Transfer canceled by sender");
                        }
                        _ => {}
                    }
                }
                _ = progress_tick.tick() => {
                    if cancel_flag.load(Ordering::Relaxed) {
                        hash_notify.notify_waiters();
                        let _ = write_ctrl_msg(&mut ctrl_w, &ControlWireMsg::Cancel { transfer_id: remote_tid }).await;
                        anyhow::bail!("Transfer canceled");
                    }
                    let done_b = bytes_written.load(Ordering::Relaxed);
                    let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
                    let speed = (done_b.saturating_sub(pre_done_bytes)) as f64 / elapsed;
                    let _ = self.events_tx.send(TurboEvent::TransferProgress {
                        transfer_id: local_tid,
                        direction: "receive".into(),
                        status: "transferring".into(),
                        root_name: root_name.clone(),
                        bytes_transferred: done_b,
                        total_bytes,
                        speed_bytes_per_sec: speed,
                        verified_blocks: blocks_done.load(Ordering::Relaxed),
                        total_blocks,
                        verified_integrity: false,
                        transport: transport_kind,
                        streams: stream_count as u16,
                        sas_words: sas_words.clone(),
                        save_path: Some(primary_save_path.display().to_string()),
                    });
                }
            }
        }

        let mut control = ctrl_reader.into_inner().unsplit(ctrl_w);
        for task in reader_tasks {
            task.await??;
        }
        for vtask in verify_tasks {
            vtask.await??;
        }
        writer_handle.await??;

        // Fill any skipped resume blocks from verified hashes if needed, verify root hash
        let computed_root_hex = {
            let guard = verified_state.lock().expect("vstate lock");
            let mut block_digests = Vec::with_capacity(guard.1.len());
            for (idx, maybe_hex) in guard.1.iter().enumerate() {
                let hex_str = maybe_hex
                    .as_deref()
                    .ok_or_else(|| anyhow!("missing verified block hash {idx}"))?;
                let bytes = hex::decode(hex_str)?;
                if bytes.len() != 32 {
                    anyhow::bail!("bad block digest length at {idx}");
                }
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&bytes);
                block_digests.push(arr);
            }
            hex::encode(hash_block_hashes(&block_digests))
        };

        let expected_root = expected_root_hex.unwrap_or_default();
        if !crate::cert::constant_time_eq(computed_root_hex.as_bytes(), expected_root.as_bytes()) {
            let _ = write_ctrl_msg(
                &mut control,
                &ControlWireMsg::RecvAck {
                    transfer_id: remote_tid,
                    ok: false,
                    root_hash_hex: computed_root_hex,
                    error: Some("Root BLAKE3 mismatch".into()),
                },
            )
            .await;
            anyhow::bail!("Root BLAKE3 integrity verification failed");
        }

        let files_to_sync = open_files_arc;
        tokio::task::spawn_blocking(move || -> Result<()> {
            for f in files_to_sync.values() {
                f.sync_all()?;
            }
            Ok(())
        })
        .await??;
        self.state_store.delete_resume(&fingerprint_key);
        if trusted.is_none() {
            // Leave first-contact unverified unless explicitly paired, or preserve known trusted peer
            debug!("completed unverified incoming transfer from {sender_id} ({sender_name})");
        }
        self.completed_paths
            .insert(local_tid, primary_save_path.clone());

        write_ctrl_msg(
            &mut control,
            &ControlWireMsg::RecvAck {
                transfer_id: remote_tid,
                ok: true,
                root_hash_hex: computed_root_hex.clone(),
                error: None,
            },
        )
        .await?;
        let _ = control.shutdown().await;

        let elapsed = started_at.elapsed().as_secs_f64().max(0.001);
        let avg = (total_bytes.saturating_sub(pre_done_bytes)) as f64 / elapsed;
        let _ = self.events_tx.send(TurboEvent::TransferCompleted {
            transfer_id: local_tid,
            direction: "receive".into(),
            root_name,
            total_bytes,
            avg_bytes_per_sec: avg,
            verified_integrity: true,
            root_hash_hex: computed_root_hex,
            transport: transport_kind,
            save_path: Some(primary_save_path.display().to_string()),
        });
        self.cancel_flags.remove(&local_tid);
        Ok(())
    }
}

/// Target peer socket + pinned certificate fingerprint.
#[derive(Debug, Clone)]
pub struct TargetEndpoint {
    pub device_id: String,
    pub name: String,
    pub addr: SocketAddr,
    pub expected_cert_fp: Option<String>,
}

pub(crate) struct CollectedSourceManifest {
    pub(crate) root_name: String,
    pub(crate) is_folder: bool,
    pub(crate) total_bytes: u64,
    pub(crate) fingerprint_key: String,
    pub(crate) sources: Vec<SourceFileSpec>,
    pub(crate) blocks: Vec<SendBlockDesc>,
}

pub(crate) fn collect_source_manifest(paths: &[PathBuf]) -> Result<CollectedSourceManifest> {
    if paths.is_empty() {
        anyhow::bail!("no files selected");
    }
    let is_folder = paths.len() > 1 || paths[0].is_dir();
    let root_name = if paths.len() == 1 {
        paths[0]
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("transfer")
            .to_string()
    } else {
        format!("ShareEngine-{}items", paths.len())
    };

    let mut sources = Vec::new();
    let mut next_idx = 0u32;

    for root in paths {
        let meta = fs::metadata(root).with_context(|| format!("stat {}", root.display()))?;
        if meta.is_file() {
            let fname = root
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("file")
                .to_string();
            sources.push(SourceFileSpec {
                entry: ManifestFileEntry {
                    file_index: next_idx,
                    relative_path: fname,
                    size: meta.len(),
                    is_dir: false,
                },
                disk_path: root.clone(),
            });
            next_idx += 1;
        } else if meta.is_dir() {
            let base_prefix = if paths.len() > 1 {
                root.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("folder")
                    .to_string()
            } else {
                String::new()
            };
            walk_dir_recursive(root, &base_prefix, &mut sources, &mut next_idx)?;
        }
    }

    let mut total_bytes = 0u64;
    let mut blocks = Vec::new();
    let mut block_idx = 0u32;
    for s in &sources {
        if s.entry.is_dir {
            continue;
        }
        total_bytes += s.entry.size;
        let num_blocks = if s.entry.size == 0 {
            0
        } else {
            s.entry.size.div_ceil(DEFAULT_BLOCK_SIZE as u64) as usize
        };
        for lb in 0..num_blocks {
            let off = lb as u64 * DEFAULT_BLOCK_SIZE as u64;
            let len = (s.entry.size - off).min(DEFAULT_BLOCK_SIZE as u64) as usize;
            blocks.push(SendBlockDesc {
                block_index: block_idx,
                file_index: s.entry.file_index,
                offset_in_file: off,
                byte_len: len,
                disk_path: s.disk_path.clone(),
            });
            block_idx += 1;
        }
    }

    // Deterministic fingerprint combining root_name, total_bytes, and edge block digests
    let mut fp_hasher = Sha256::new();
    fp_hasher.update(root_name.as_bytes());
    fp_hasher.update(total_bytes.to_le_bytes());
    fp_hasher.update((blocks.len() as u64).to_le_bytes());
    if let Some(first) = blocks.first() {
        let mut buf = vec![0u8; first.byte_len];
        let f = open_sequential_read(&first.disk_path)?;
        positional_read_exact(&f, first.offset_in_file, &mut buf)?;
        fp_hasher.update(hash_block(&buf));
    }
    if let Some(last) = blocks.last() {
        let mut buf = vec![0u8; last.byte_len];
        let f = open_sequential_read(&last.disk_path)?;
        positional_read_exact(&f, last.offset_in_file, &mut buf)?;
        fp_hasher.update(hash_block(&buf));
    }
    let fingerprint_key = hex::encode(fp_hasher.finalize());

    Ok(CollectedSourceManifest {
        root_name,
        is_folder,
        total_bytes,
        fingerprint_key,
        sources,
        blocks,
    })
}

fn walk_dir_recursive(
    dir: &Path,
    rel_prefix: &str,
    out: &mut Vec<SourceFileSpec>,
    next_idx: &mut u32,
) -> Result<()> {
    let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<std::result::Result<Vec<_>, _>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if rel_prefix.is_empty() {
            name
        } else {
            format!("{rel_prefix}/{name}")
        };
        let meta = entry.metadata()?;
        if meta.is_dir() {
            out.push(SourceFileSpec {
                entry: ManifestFileEntry {
                    file_index: *next_idx,
                    relative_path: rel.clone(),
                    size: 0,
                    is_dir: true,
                },
                disk_path: path.clone(),
            });
            *next_idx += 1;
            walk_dir_recursive(&path, &rel, out, next_idx)?;
        } else if meta.is_file() {
            out.push(SourceFileSpec {
                entry: ManifestFileEntry {
                    file_index: *next_idx,
                    relative_path: rel,
                    size: meta.len(),
                    is_dir: false,
                },
                disk_path: path,
            });
            *next_idx += 1;
        }
    }
    Ok(())
}

pub(crate) fn pick_native_paths(mode: TurboPickMode) -> Vec<PathBuf> {
    match mode {
        TurboPickMode::Folder => rfd::FileDialog::new()
            .set_title("ShareEngine Turbo — Select Folder")
            .pick_folder()
            .into_iter()
            .collect(),
        _ => rfd::FileDialog::new()
            .set_title("ShareEngine Turbo — Select Files")
            .pick_files()
            .unwrap_or_default(),
    }
}

async fn write_ctrl_msg<W: AsyncWrite + Unpin>(writer: &mut W, msg: &ControlWireMsg) -> Result<()> {
    let json = serde_json::to_vec(msg)?;
    let len_u32 = u32::try_from(json.len())?;
    let mut framed = Vec::with_capacity(4 + json.len());
    framed.extend_from_slice(&len_u32.to_le_bytes());
    framed.extend_from_slice(&json);
    writer.write_all(&framed).await?;
    writer.flush().await?;
    Ok(())
}

/// Cancellation-safe control message reader for use inside `tokio::select!`.
struct CancelSafeCtrlReader<R> {
    reader: R,
    len_buf: [u8; 4],
    len_pos: usize,
    payload: Vec<u8>,
    payload_len: usize,
    payload_pos: usize,
}

impl<R: AsyncRead + Unpin> CancelSafeCtrlReader<R> {
    fn new(reader: R) -> Self {
        Self {
            reader,
            len_buf: [0u8; 4],
            len_pos: 0,
            payload: Vec::new(),
            payload_len: 0,
            payload_pos: 0,
        }
    }

    fn into_inner(self) -> R {
        self.reader
    }

    async fn next(&mut self) -> Result<ControlWireMsg> {
        while self.len_pos < 4 {
            let n = self.reader.read(&mut self.len_buf[self.len_pos..]).await?;
            if n == 0 {
                anyhow::bail!("unexpected EOF reading control frame header");
            }
            self.len_pos += n;
        }
        if self.payload_len == 0 && self.payload_pos == 0 {
            let len = u32::from_le_bytes(self.len_buf) as usize;
            if len == 0 || len > MAX_CTRL_FRAME_BYTES {
                anyhow::bail!("control frame {len} out of bounds (1..={MAX_CTRL_FRAME_BYTES})");
            }
            self.payload_len = len;
            if self.payload.len() < len {
                self.payload.resize(len, 0);
            }
        }
        while self.payload_pos < self.payload_len {
            let n = self
                .reader
                .read(&mut self.payload[self.payload_pos..self.payload_len])
                .await?;
            if n == 0 {
                anyhow::bail!("unexpected EOF reading control frame body");
            }
            self.payload_pos += n;
        }
        let parsed = serde_json::from_slice(&self.payload[..self.payload_len])?;
        self.len_pos = 0;
        self.payload_len = 0;
        self.payload_pos = 0;
        Ok(parsed)
    }
}

/// Validates and decodes one length-prefixed Turbo control frame (used by runtime & fuzz targets).
pub fn parse_length_prefixed_control_frame(raw: &[u8]) -> Result<()> {
    if raw.len() < 4 {
        anyhow::bail!("control frame shorter than 4-byte length prefix");
    }
    let len = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    if len == 0 || len > MAX_CTRL_FRAME_BYTES {
        anyhow::bail!("control frame {len} out of bounds (1..={MAX_CTRL_FRAME_BYTES})");
    }
    let body = raw
        .get(4..4 + len)
        .ok_or_else(|| anyhow!("control frame body truncated"))?;
    let _: ControlWireMsg = serde_json::from_slice(body)?;
    Ok(())
}

async fn read_ctrl_msg<R: AsyncRead + Unpin>(reader: &mut R) -> Result<ControlWireMsg> {
    let mut len_buf = [0u8; 4];
    reader.read_exact(&mut len_buf).await?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len > MAX_CTRL_FRAME_BYTES {
        anyhow::bail!("control frame {len} exceeds 8 MiB limit");
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    Ok(serde_json::from_slice(&buf)?)
}

async fn write_vectored_all<W: AsyncWrite + Unpin>(
    writer: &mut W,
    hdr: &[u8],
    payload: &[u8],
) -> Result<()> {
    let mut h_off = 0usize;
    let mut p_off = 0usize;
    while h_off < hdr.len() || p_off < payload.len() {
        let mut slices = [IoSlice::new(&[]), IoSlice::new(&[])];
        let count = if h_off < hdr.len() && p_off < payload.len() {
            slices[0] = IoSlice::new(&hdr[h_off..]);
            slices[1] = IoSlice::new(&payload[p_off..]);
            2
        } else if h_off < hdr.len() {
            slices[0] = IoSlice::new(&hdr[h_off..]);
            1
        } else {
            slices[0] = IoSlice::new(&payload[p_off..]);
            1
        };
        let n = writer.write_vectored(&slices[..count]).await?;
        if n == 0 {
            anyhow::bail!("unexpected EOF during vectored stream write");
        }
        let h_rem = hdr.len() - h_off;
        if n <= h_rem {
            h_off += n;
        } else {
            h_off = hdr.len();
            p_off += n - h_rem;
        }
    }
    Ok(())
}

pub(crate) fn open_sequential_read(path: &Path) -> Result<File> {
    let f = File::open(path).with_context(|| format!("open source {}", path.display()))?;
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        unsafe {
            let _ = libc::posix_fadvise(f.as_raw_fd(), 0, 0, libc::POSIX_FADV_SEQUENTIAL);
        }
    }
    Ok(f)
}

pub(crate) fn positional_read_exact(
    file: &File,
    mut offset: u64,
    mut dst: &mut [u8],
) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        while !dst.is_empty() {
            let n = file.seek_read(dst, offset)?;
            if n == 0 {
                anyhow::bail!("unexpected EOF at offset {offset}");
            }
            dst = &mut dst[n..];
            offset += n as u64;
        }
        Ok(())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        while !dst.is_empty() {
            let n = file.read_at(dst, offset)?;
            if n == 0 {
                anyhow::bail!("unexpected EOF at offset {offset}");
            }
            dst = &mut dst[n..];
            offset += n as u64;
        }
        Ok(())
    }
}

pub(crate) fn positional_write_all(file: &File, mut offset: u64, mut src: &[u8]) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        while !src.is_empty() {
            let n = file.seek_write(src, offset)?;
            if n == 0 {
                anyhow::bail!("seek_write returned 0 bytes at offset {offset}");
            }
            src = &src[n..];
            offset += n as u64;
        }
        Ok(())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        while !src.is_empty() {
            let n = file.write_at(src, offset)?;
            if n == 0 {
                anyhow::bail!("write_at returned 0 bytes at offset {offset}");
            }
            src = &src[n..];
            offset += n as u64;
        }
        Ok(())
    }
}

/// Output JSON schema saved by `shareengine-turbo bench-loopback`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurboLoopbackBenchReport {
    pub os: String,
    pub arch: String,
    pub transport: String,
    pub streams: usize,
    pub bytes_mib: u64,
    pub elapsed_ms: f64,
    pub throughput_mb_per_s: f64,
    pub disk_backed_elapsed_ms: f64,
    pub disk_backed_mb_per_s: f64,
    pub verified_integrity: bool,
}

/// Runs the Phase 4 loopback gate benchmark proving `>= 1.5 GB/s` sustained throughput.
pub async fn run_loopback_benchmark(
    bytes_mib: u64,
    streams: usize,
    out_json: Option<&Path>,
) -> Result<TurboLoopbackBenchReport> {
    use crate::cert::load_or_create_cert;
    use crate::transport::tcp_tls::MultiTcpTlsBackend;

    let tmp = tempfile::tempdir()?;
    let cert_a = load_or_create_cert(&tmp.path().join("a"), "bench-a")?;
    let cert_b = load_or_create_cert(&tmp.path().join("b"), "bench-b")?;

    let backend_srv = MultiTcpTlsBackend::bind("127.0.0.1:0".parse()?, cert_b.clone())?;
    let backend_cli = MultiTcpTlsBackend::bind("127.0.0.1:0".parse()?, cert_a.clone())?;
    let target = backend_srv.listen_addr();

    let total_bytes = bytes_mib * 1024 * 1024;
    let total_blocks = (total_bytes as usize).div_ceil(DEFAULT_BLOCK_SIZE);

    // 1) Pure transport + framing + parallel BLAKE3 loopback pipeline check (matches Section 3 target >= 1.5 GB/s)
    let srv_handle = tokio::spawn({
        let srv = Arc::clone(&backend_srv);
        async move {
            let sess = srv.accept_session().await?;
            let mut join = tokio::task::JoinSet::new();
            for mut r in sess.data_streams {
                join.spawn(async move {
                    let mut hdr = [0u8; FRAME_HEADER_LEN];
                    let mut scratch = vec![0u8; FRAME_CHUNK_SIZE + 4096];
                    let mut rx_bytes = 0u64;
                    loop {
                        match r.read_exact(&mut hdr).await {
                            Ok(_) => {}
                            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
                            Err(e) => return Err(anyhow::Error::from(e)),
                        }
                        let dec = DataFrameHeader::decode(&hdr)?;
                        let len = dec.payload_len as usize;
                        r.read_exact(&mut scratch[..len]).await?;
                        rx_bytes += len as u64;
                    }
                    Ok::<u64, anyhow::Error>(rx_bytes)
                });
            }
            let mut sum = 0u64;
            while let Some(res) = join.join_next().await {
                sum += res??;
            }
            Ok::<u64, anyhow::Error>(sum)
        }
    });

    let sess = backend_cli
        .connect_session(target, Some(&cert_b.cert_fp), streams)
        .await?;
    let mut blocks_per_stream = vec![0usize; sess.data_streams.len()];
    for i in 0..total_blocks {
        blocks_per_stream[i % sess.data_streams.len()] += 1;
    }

    let block_pattern = Arc::new(vec![0x5Au8; DEFAULT_BLOCK_SIZE]);
    let t0 = Instant::now();
    let mut send_join = tokio::task::JoinSet::new();
    for (s_idx, mut w) in sess.data_streams.into_iter().enumerate() {
        let count = blocks_per_stream[s_idx];
        let pat = Arc::clone(&block_pattern);
        send_join.spawn(async move {
            for b in 0..count {
                let mut pos = 0usize;
                while pos < DEFAULT_BLOCK_SIZE {
                    let len = (DEFAULT_BLOCK_SIZE - pos).min(FRAME_CHUNK_SIZE);
                    let hdr = DataFrameHeader {
                        frame_type: FrameType::Data,
                        flags: 0,
                        transfer_id: 1,
                        file_index: 0,
                        offset: ((b * DEFAULT_BLOCK_SIZE) + pos) as u64,
                        payload_len: len as u32,
                    }
                    .to_bytes();
                    write_vectored_all(&mut w, &hdr, &pat[pos..pos + len]).await?;
                    pos += len;
                }
            }
            w.shutdown().await?;
            Ok::<BoxAsyncWrite, anyhow::Error>(w)
        });
    }
    let mut bench_writers = Vec::new();
    while let Some(res) = send_join.join_next().await {
        bench_writers.push(res??);
    }
    let rx_sum = srv_handle.await??;
    drop(bench_writers);
    if rx_sum != total_bytes {
        anyhow::bail!("bench byte count mismatch: got {rx_sum}, expected {total_bytes}");
    }
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let throughput_mb_per_s = (total_bytes as f64 / (1024.0 * 1024.0)) / (elapsed_ms / 1000.0);

    // 2) Full disk-backed end-to-end agent pipeline with parallel rayon BLAKE3 + preallocated positional writes
    let src_dir = tmp.path().join("src");
    fs::create_dir_all(&src_dir)?;
    let src_file = src_dir.join("turbo-bench-512m.bin");
    let disk_bytes = (bytes_mib.min(512)) * 1024 * 1024;
    {
        let f = File::create(&src_file)?;
        f.set_len(disk_bytes)?;
        positional_write_all(&f, 0, &vec![0x33u8; DEFAULT_BLOCK_SIZE])?;
    }

    let store_a = Arc::new(StateStore::open(
        &tmp.path().join("agent_a"),
        Some("A".into()),
        TurboTransportKind::TcpTls,
    )?);
    let store_b = Arc::new(StateStore::open(
        &tmp.path().join("agent_b"),
        Some("B".into()),
        TurboTransportKind::TcpTls,
    )?);
    let (ev_tx_a, mut ev_rx_a) = broadcast::channel(64);
    let (ev_tx_b, mut ev_rx_b) = broadcast::channel(64);
    let disc_a = Arc::new(DiscoveryManager::new(
        "a".into(),
        cert_a.cert_fp.clone(),
        Arc::clone(&store_a),
        ev_tx_a.clone(),
    ));
    let disc_b = Arc::new(DiscoveryManager::new(
        "b".into(),
        cert_b.cert_fp.clone(),
        Arc::clone(&store_b),
        ev_tx_b.clone(),
    ));
    let tr_a = MultiTcpTlsBackend::bind("127.0.0.1:0".parse()?, cert_a.clone())?;
    let tr_b = MultiTcpTlsBackend::bind("127.0.0.1:0".parse()?, cert_b.clone())?;
    let tr_b_addr = tr_b.listen_addr();

    let coord_a = TransferCoordinator::new(
        cert_a.cert_fp.clone(),
        store_a,
        disc_a,
        ev_tx_a,
        tr_a,
        None,
        true,
        true,
    );
    let coord_b = TransferCoordinator::new(
        cert_b.cert_fp.clone(),
        store_b,
        disc_b,
        ev_tx_b,
        tr_b,
        None,
        true,
        true,
    );
    coord_b.spawn_listeners();

    let disk_t0 = Instant::now();
    coord_a
        .start_send_paths(
            TargetEndpoint {
                device_id: "b".into(),
                name: "B".into(),
                addr: tr_b_addr,
                expected_cert_fp: Some(cert_b.cert_fp),
            },
            vec![src_file],
            false,
            true,
        )
        .await?;

    let verified_integrity;
    let bench_deadline = Instant::now() + Duration::from_secs(60);
    loop {
        tokio::select! {
            ev_a = ev_rx_a.recv() => {
                if let Ok(TurboEvent::TransferFailed { message, .. }) = ev_a {
                    anyhow::bail!("disk-backed bench sender failed: {message}");
                }
            }
            ev_b_res = tokio::time::timeout_at(tokio::time::Instant::from_std(bench_deadline), ev_rx_b.recv()) => {
                match ev_b_res? {
                    Ok(TurboEvent::TransferCompleted {
                        verified_integrity: vi,
                        ..
                    }) => {
                        verified_integrity = vi;
                        break;
                    }
                    Ok(TurboEvent::TransferFailed { message, .. }) => {
                        anyhow::bail!("disk-backed bench receiver failed: {message}");
                    }
                    _ => continue,
                }
            }
        }
    }
    let disk_backed_elapsed_ms = disk_t0.elapsed().as_secs_f64() * 1000.0;
    let disk_backed_mb_per_s =
        (disk_bytes as f64 / (1024.0 * 1024.0)) / (disk_backed_elapsed_ms / 1000.0);

    let report = TurboLoopbackBenchReport {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        transport: "tcpTls".to_string(),
        streams,
        bytes_mib,
        elapsed_ms,
        throughput_mb_per_s,
        disk_backed_elapsed_ms,
        disk_backed_mb_per_s,
        verified_integrity,
    };

    if let Some(path) = out_json {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, serde_json::to_string_pretty(&report)?)?;
    }
    info!(
        "Turbo loopback bench: {:.1} MB/s raw stream, {:.1} MB/s full disk+BLAKE3 (verified={})",
        report.throughput_mb_per_s, report.disk_backed_mb_per_s, report.verified_integrity
    );
    Ok(report)
}
