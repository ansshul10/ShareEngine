//! `shareengine-turbo` CLI and system tray entrypoint.

use anyhow::Result;
use clap::{Parser, Subcommand, ValueEnum};
use mimalloc::MiMalloc;
use se_proto::TurboTransportKind;
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use tracing::info;
use tracing_subscriber::EnvFilter;
use turbo::transfer::run_loopback_benchmark;
use turbo::{AgentConfig, RunningTurboAgent};

#[global_allocator]
static GLOBAL: MiMalloc = MiMalloc;

#[derive(Debug, Clone, Copy, ValueEnum)]
enum TransportArg {
    TcpTls,
    Quic,
}

impl From<TransportArg> for TurboTransportKind {
    fn from(value: TransportArg) -> Self {
        match value {
            TransportArg::TcpTls => Self::TcpTls,
            TransportArg::Quic => Self::Quic,
        }
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "shareengine-turbo",
    about = "ShareEngine native high-speed LAN helper"
)]
struct Cli {
    /// Run without system tray GUI dialogs (headless daemon / CI mode).
    #[arg(long)]
    headless: bool,

    /// Custom directory for identity, certificates, resume bitmaps, and downloads.
    #[arg(long)]
    data_dir: Option<PathBuf>,

    /// Explicit local device display name.
    #[arg(long)]
    name: Option<String>,

    /// Preferred native transport backend (`tcp-tls` default on Windows; `quic` fallback).
    #[arg(long, value_enum, default_value_t = TransportArg::TcpTls)]
    transport: TransportArg,

    /// Native transport listener port (`0` selects an available OS port).
    #[arg(long, default_value_t = 0)]
    port: u16,

    /// Override loopback API port instead of scanning `47821..=47830`.
    #[arg(long)]
    loopback_port: Option<u16>,

    /// Disable `_shareengine._tcp` mDNS LAN broadcast/browse.
    #[arg(long)]
    no_mdns: bool,

    /// Auto-accept incoming transfers without GUI prompt (intended for headless CI tests only).
    #[arg(long)]
    auto_accept: bool,

    /// Additional exact web origins allowed to access the loopback API (repeatable).
    #[arg(long)]
    allow_origin: Vec<String>,

    /// Pre-approved origins skipping interactive consent in headless CI runs (repeatable).
    #[arg(long)]
    auto_approve_origin: Vec<String>,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run sustained loopback benchmark (`>= 1.5 GB/s` gate) and write JSON output.
    BenchLoopback {
        #[arg(long, default_value_t = 1024)]
        bytes_mib: u64,
        #[arg(long, default_value_t = 4)]
        streams: usize,
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let filter = std::env::var("SE_TURBO_LOG").unwrap_or_else(|_| "turbo=info".to_string());
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::new(filter))
        .init();

    let cli = Cli::parse();
    if let Some(Commands::BenchLoopback {
        bytes_mib,
        streams,
        out,
    }) = cli.command
    {
        let report = run_loopback_benchmark(bytes_mib, streams, out.as_deref()).await?;
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }

    let mut cfg = AgentConfig {
        data_dir: cli
            .data_dir
            .unwrap_or_else(turbo::state_store::default_data_dir),
        device_name: cli.name,
        transport: cli.transport.into(),
        listen_ip: IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        listen_port: cli.port,
        loopback_port: cli.loopback_port,
        enable_mdns: !cli.no_mdns,
        enable_quic: true,
        headless: cli.headless,
        auto_accept_transfers: cli.auto_accept,
        extra_allowed_origins: cli.allow_origin,
        auto_approve_origins: cli.auto_approve_origin,
    };
    if cfg.extra_allowed_origins.is_empty() && !cfg.auto_approve_origins.is_empty() {
        cfg.extra_allowed_origins = cfg.auto_approve_origins.clone();
    } else {
        for origin in &cfg.auto_approve_origins {
            if !cfg.extra_allowed_origins.contains(origin) {
                cfg.extra_allowed_origins.push(origin.clone());
            }
        }
    }

    let mut agent = RunningTurboAgent::start(cfg.clone()).await?;
    info!(
        device_id = %agent.device_id,
        cert_fp = %agent.cert.cert_fp,
        loopback = %agent.loopback_addr,
        transport_tcp = %agent.tcp_addr,
        "ShareEngine Turbo ready"
    );
    // Print single parseable JSON banner line on stdout for E2E harness discovery
    println!(
        "{}",
        serde_json::json!({
            "event": "ready",
            "deviceId": agent.device_id,
            "certFp": agent.cert.cert_fp,
            "loopbackPort": agent.loopback_addr.port(),
            "transportPort": agent.tcp_addr.port(),
        })
    );

    if cli.headless {
        tokio::signal::ctrl_c().await?;
        agent.shutdown().await;
    } else {
        let rt = tokio::runtime::Handle::current();
        let store = std::sync::Arc::clone(&agent.state_store);
        let disc = std::sync::Arc::clone(&agent.discovery);
        let tr = std::sync::Arc::clone(&agent.transfer);
        if let Some(tx) = agent.take_shutdown_sender() {
            let tray_handle = std::thread::spawn(move || {
                turbo::tray::run_tray_loop(rt, store, disc, tr, tx);
            });
            let _ = tokio::signal::ctrl_c().await;
            let _ = tray_handle;
        }
        agent.shutdown().await;
    }

    Ok(())
}
