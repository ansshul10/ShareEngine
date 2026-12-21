//! ShareEngine Turbo native helper crate (`lib.rs`) used by both CLI/tray binary and tests.

pub mod autostart;
pub mod cert;
pub mod discovery;
pub mod lan_server;
pub mod loopback;
pub mod protocol;
pub mod sanitize;
pub mod sas;
pub mod state_store;
pub mod transfer;
pub mod transport;
pub mod tray;

use crate::cert::{TurboIdentityCert, load_or_create_cert};
use crate::discovery::DiscoveryManager;
use crate::lan_server::{LanServerConfig, LanServerManager};
use crate::loopback::{
    LoopbackState, bind_loopback_listener, build_allowed_origins, build_loopback_router,
};
use crate::state_store::StateStore;
use crate::transfer::TransferCoordinator;
use crate::transport::TurboTransport;
use crate::transport::quic::QuicBackend;
use crate::transport::tcp_tls::MultiTcpTlsBackend;
use anyhow::Result;
use se_proto::{TurboEvent, TurboTransportKind};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU64;
use tokio::sync::{broadcast, oneshot};
use tracing::warn;

/// Configuration used to launch an isolated or desktop `TurboAgent`.
#[derive(Debug, Clone)]
pub struct AgentConfig {
    pub data_dir: PathBuf,
    pub device_name: Option<String>,
    pub transport: TurboTransportKind,
    pub listen_ip: IpAddr,
    pub listen_port: u16,
    pub loopback_port: Option<u16>,
    pub enable_mdns: bool,
    pub enable_quic: bool,
    pub headless: bool,
    pub auto_accept_transfers: bool,
    pub extra_allowed_origins: Vec<String>,
    pub auto_approve_origins: Vec<String>,
    pub lan: LanServerConfig,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            data_dir: state_store::default_data_dir(),
            device_name: None,
            transport: TurboTransportKind::TcpTls,
            listen_ip: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            listen_port: 0,
            loopback_port: None,
            enable_mdns: true,
            enable_quic: true,
            headless: true,
            auto_accept_transfers: false,
            extra_allowed_origins: Vec::new(),
            auto_approve_origins: Vec::new(),
            lan: LanServerConfig::default(),
        }
    }
}

/// Live running ShareEngine Turbo agent handle with loopback/transport endpoints & shutdown control.
pub struct RunningTurboAgent {
    pub device_id: String,
    pub cert: TurboIdentityCert,
    pub loopback_addr: SocketAddr,
    pub tcp_addr: SocketAddr,
    pub quic_addr: Option<SocketAddr>,
    pub state_store: Arc<StateStore>,
    pub discovery: Arc<DiscoveryManager>,
    pub transfer: Arc<TransferCoordinator>,
    pub lan_server: Arc<LanServerManager>,
    pub events_tx: broadcast::Sender<TurboEvent>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    server_task: tokio::task::JoinHandle<()>,
    listener_tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl RunningTurboAgent {
    /// Spawns transport listeners, optional mDNS, and loopback API server.
    pub async fn start(cfg: AgentConfig) -> Result<Self> {
        let state_store = Arc::new(StateStore::open(
            &cfg.data_dir,
            cfg.device_name,
            cfg.transport,
        )?);
        let snap = state_store.snapshot();
        let cert = load_or_create_cert(&cfg.data_dir, &snap.device_id)?;
        let (events_tx, _) = broadcast::channel::<TurboEvent>(256);

        let tcp_bind = SocketAddr::new(cfg.listen_ip, cfg.listen_port);
        let tcp_backend = MultiTcpTlsBackend::bind(tcp_bind, cert.clone())?;
        let tcp_addr = tcp_backend.listen_addr();

        let quic_backend: Option<Arc<dyn TurboTransport>> = if cfg.enable_quic {
            let quic_same_port = SocketAddr::new(cfg.listen_ip, tcp_addr.port());
            match QuicBackend::bind(quic_same_port, cert.clone()) {
                Ok(q) => Some(q),
                Err(_) => {
                    match QuicBackend::bind(SocketAddr::new(cfg.listen_ip, 0), cert.clone()) {
                        Ok(q) => Some(q),
                        Err(err) => {
                            warn!("QUIC fallback endpoint unavailable ({err:#})");
                            None
                        }
                    }
                }
            }
        } else {
            None
        };
        let quic_addr = quic_backend.as_ref().map(|q| q.listen_addr());

        let discovery = Arc::new(DiscoveryManager::new(
            snap.device_id.clone(),
            cert.cert_fp.clone(),
            Arc::clone(&state_store),
            events_tx.clone(),
        ));
        if cfg.enable_mdns {
            discovery.start_mdns(tcp_addr.port());
        }

        let transfer = TransferCoordinator::new(
            cert.cert_fp.clone(),
            Arc::clone(&state_store),
            Arc::clone(&discovery),
            events_tx.clone(),
            tcp_backend,
            quic_backend,
            cfg.auto_accept_transfers,
            cfg.headless,
        );
        let listener_tasks = transfer.spawn_listeners();

        let allowed_origins = build_allowed_origins(&cfg.extra_allowed_origins);
        let lan_server = LanServerManager::start(
            cfg.lan,
            allowed_origins.clone(),
            Arc::clone(&state_store),
            events_tx.clone(),
            transfer.completed_paths_handle(),
        )
        .await?;

        let auto_approve_origins: HashSet<String> = cfg
            .auto_approve_origins
            .into_iter()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let lb_state = Arc::new(LoopbackState {
            local_cert_fp: cert.cert_fp.clone(),
            transport_port: tcp_addr.port(),
            state_store: Arc::clone(&state_store),
            discovery: Arc::clone(&discovery),
            transfer: Arc::clone(&transfer),
            lan_server: Arc::clone(&lan_server),
            events_tx: events_tx.clone(),
            allowed_origins,
            auto_approve_origins,
            headless: cfg.headless,
            ingest_seq: AtomicU64::new(1),
        });

        let lb_listener = bind_loopback_listener(cfg.loopback_port).await?;
        let loopback_addr = lb_listener.local_addr()?;
        let router = build_loopback_router(lb_state);

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(lb_listener, router)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await;
        });

        Ok(Self {
            device_id: snap.device_id,
            cert,
            loopback_addr,
            tcp_addr,
            quic_addr,
            state_store,
            discovery,
            transfer,
            lan_server,
            events_tx,
            shutdown_tx: Some(shutdown_tx),
            server_task,
            listener_tasks,
        })
    }

    pub fn take_shutdown_sender(&mut self) -> Option<oneshot::Sender<()>> {
        self.shutdown_tx.take()
    }

    pub async fn shutdown(mut self) {
        self.lan_server.shutdown();
        self.discovery.shutdown();
        for h in self.listener_tasks.drain(..) {
            h.abort();
            let _ = h.await;
        }
        self.transfer.shutdown().await;
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if tokio::time::timeout(std::time::Duration::from_millis(300), &mut self.server_task)
            .await
            .is_err()
        {
            self.server_task.abort();
            let _ = (&mut self.server_task).await;
        }
    }
}
