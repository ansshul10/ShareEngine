//! Concurrent WebSocket load-test harness for `apps/signal` (Section 5 5,000+ socket target).

use anyhow::{Context, Result};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use se_proto::{ClientMessage, DeviceCaps, DeviceKind, PROTOCOL_VERSION, ServerMessage};
use serde::Serialize;
use signal::build_router;
use signal::config::SignalConfig;
use signal::state::AppState;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

#[derive(Debug, Parser)]
#[command(
    name = "signal-loadtest",
    about = "ShareEngine signaling scale benchmark"
)]
struct Args {
    /// External WebSocket URL (`ws://host:port/ws`). Omit to boot an isolated in-process `signal` server.
    #[arg(long)]
    url: Option<String>,
    /// Target number of simultaneous concurrent WebSocket connections.
    #[arg(long, default_value_t = 5000)]
    connections: usize,
    /// Concurrent connection handshakes per ramp batch.
    #[arg(long, default_value_t = 200)]
    batch_size: usize,
    /// Simulated peers sharing one virtual LAN IP when booting `--in-process`.
    #[arg(long, default_value_t = 10)]
    room_size: usize,
    /// Number of opaque `signal` frames relayed per connection after joining.
    #[arg(long, default_value_t = 2)]
    signals_per_conn: usize,
    /// Milliseconds to hold all connections open concurrently with heartbeats.
    #[arg(long, default_value_t = 1200)]
    hold_ms: u64,
    /// Optional JSON output path (e.g. `bench/results/signal-loadtest.json`).
    #[arg(long)]
    out: Option<PathBuf>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencySummary {
    pub p50: f64,
    pub p95: f64,
    pub p99: f64,
    pub max: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalLoadTestReport {
    pub os: String,
    pub arch: String,
    pub mode: String,
    pub target_connections: usize,
    pub connected_sockets: usize,
    pub failed_connections: usize,
    pub peak_active_connections: u64,
    pub server_relayed_messages: u64,
    pub rate_limited_messages: u64,
    pub client_messages_sent: u64,
    pub client_messages_received: u64,
    pub connect_latency_ms: LatencySummary,
    pub setup_elapsed_ms: f64,
    pub signal_elapsed_ms: f64,
    pub total_elapsed_ms: f64,
    pub connections_per_sec: f64,
    pub messages_per_sec: f64,
    pub first_error: Option<String>,
}

fn percentile_sorted(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() - 1) as f64 * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    let report = run_loadtest(&args).await?;
    let json = serde_json::to_string_pretty(&report)?;
    println!("{json}");
    if let Some(ref out_path) = args.out {
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(out_path, format!("{json}\n"))?;
    }
    Ok(())
}

async fn run_loadtest(args: &Args) -> Result<SignalLoadTestReport> {
    let total_t0 = Instant::now();
    let origin = "http://localhost:5173".to_string();

    let mut in_proc_state: Option<Arc<AppState>> = None;
    let mut server_task: Option<tokio::task::JoinHandle<()>> = None;
    let ws_url = if let Some(ref external) = args.url {
        external.clone()
    } else {
        let cfg = SignalConfig {
            bind: "127.0.0.1:0".parse()?,
            allowed_origins: vec![origin.clone()],
            room_secret: b"loadtest-ephemeral-secret".to_vec(),
            trust_cf: true,
            cf_cidrs: vec!["127.0.0.1/32".parse()?],
            max_conns_per_ip: args.connections.max(1000) + 1024,
            metrics_loopback_only: true,
        };
        let state = AppState::new(cfg);
        let router = build_router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .context("bind in-process signal listener")?;
        let addr = listener.local_addr()?;
        in_proc_state = Some(state);
        server_task = Some(tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        }));
        format!("ws://{addr}/ws")
    };

    let room_size = args.room_size.max(1);
    let batch_size = args.batch_size.max(1);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (send_tx, send_rx) = watch::channel(false);
    let sent_counter = Arc::new(AtomicU64::new(0));
    let recv_counter = Arc::new(AtomicU64::new(0));
    let peak_active = Arc::new(AtomicU64::new(0));

    let mut connect_latencies_ms = Vec::with_capacity(args.connections);
    let mut client_handles = Vec::with_capacity(args.connections);
    let mut failed_connections = 0usize;
    let mut first_error: Option<String> = None;

    let setup_t0 = Instant::now();
    for start in (0..args.connections).step_by(batch_size) {
        let end = (start + batch_size).min(args.connections);
        let mut batch = Vec::with_capacity(end - start);

        for idx in start..end {
            let url = ws_url.clone();
            let orig = origin.clone();
            let mut s_rx = send_rx.clone();
            let mut d_rx = shutdown_rx.clone();
            let sent_c = Arc::clone(&sent_counter);
            let recv_c = Arc::clone(&recv_counter);
            let sig_count = args.signals_per_conn;
            let room_idx = idx / room_size;
            let dev_in_room = idx % room_size;
            let next_peer_id = format!(
                "lt-dev-{}-{}",
                room_idx,
                (dev_in_room + 1) % room_size.min(args.connections - room_idx * room_size)
            );
            let dev_id = format!("lt-dev-{room_idx}-{dev_in_room}");
            let fake_ip = format!("198.18.{}.{}", (room_idx / 250) % 250, (room_idx % 250) + 1);

            batch.push(tokio::spawn(async move {
                let t0 = Instant::now();
                let mut req = url.into_client_request()?;
                let headers = req.headers_mut();
                headers.insert("Origin", HeaderValue::from_str(&orig)?);
                headers.insert("CF-Connecting-IP", HeaderValue::from_str(&fake_ip)?);

                let (ws, _) = connect_async(req).await?;
                let (mut tx, mut rx) = ws.split();

                let hello = ClientMessage::Hello {
                    v: PROTOCOL_VERSION,
                    device_id: dev_id.clone(),
                    name: format!("Node-{idx}"),
                    kind: DeviceKind::Desktop,
                    browser: "LoadTest".into(),
                    caps: DeviceCaps {
                        web: true,
                        turbo: None,
                    },
                    pub_key: String::new(),
                };
                tx.send(Message::Text(serde_json::to_string(&hello)?.into()))
                    .await?;
                sent_c.fetch_add(1, Ordering::Relaxed);

                // Wait cleanly for Welcome
                loop {
                    match rx.next().await {
                        Some(Ok(Message::Text(txt))) => {
                            recv_c.fetch_add(1, Ordering::Relaxed);
                            if let Ok(ServerMessage::Welcome { .. }) =
                                serde_json::from_str::<ServerMessage>(&txt)
                            {
                                break;
                            }
                        }
                        Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => continue,
                        _ => anyhow::bail!("closed before welcome"),
                    }
                }
                let connect_ms = t0.elapsed().as_secs_f64() * 1000.0;

                let handle = tokio::spawn(async move {
                    let s_fut = async {
                        let _ = s_rx.wait_for(|&go| go).await;
                    };
                    let d_fut = async {
                        let _ = d_rx.wait_for(|&done| done).await;
                    };
                    tokio::pin!(s_fut);
                    tokio::pin!(d_fut);

                    loop {
                        tokio::select! {
                            _ = &mut s_fut => {
                                for s_i in 0..sig_count {
                                    if next_peer_id != dev_id {
                                        let sig = ClientMessage::Signal {
                                            to: next_peer_id.clone(),
                                            payload: serde_json::json!({ "kind": "ping", "seq": s_i }),
                                        };
                                        if let Ok(txt) = serde_json::to_string(&sig)
                                            && tx.send(Message::Text(txt.into())).await.is_ok()
                                        {
                                            sent_c.fetch_add(1, Ordering::Relaxed);
                                        }
                                    } else {
                                        let ping = ClientMessage::Ping;
                                        if let Ok(txt) = serde_json::to_string(&ping)
                                            && tx.send(Message::Text(txt.into())).await.is_ok()
                                        {
                                            sent_c.fetch_add(1, Ordering::Relaxed);
                                        }
                                    }
                                }
                                break;
                            }
                            _ = &mut d_fut => {
                                let _ = tx.close().await;
                                return;
                            }
                            msg = rx.next() => {
                                match msg {
                                    Some(Ok(Message::Text(_))) => {
                                        recv_c.fetch_add(1, Ordering::Relaxed);
                                    }
                                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                                    _ => return,
                                }
                            }
                        }
                    }

                    loop {
                        tokio::select! {
                            _ = &mut d_fut => {
                                let _ = tx.close().await;
                                return;
                            }
                            msg = rx.next() => {
                                match msg {
                                    Some(Ok(Message::Text(_))) => {
                                        recv_c.fetch_add(1, Ordering::Relaxed);
                                    }
                                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                                    _ => return,
                                }
                            }
                        }
                    }
                });

                Ok::<(f64, tokio::task::JoinHandle<()>), anyhow::Error>((connect_ms, handle))
            }));
        }

        for item in batch {
            match item.await {
                Ok(Ok((ms, h))) => {
                    connect_latencies_ms.push(ms);
                    client_handles.push(h);
                }
                Ok(Err(err)) => {
                    failed_connections += 1;
                    if first_error.is_none() {
                        first_error = Some(err.to_string());
                    }
                }
                Err(join_err) => {
                    failed_connections += 1;
                    if first_error.is_none() {
                        first_error = Some(join_err.to_string());
                    }
                }
            }
        }

        if let Some(ref st) = in_proc_state {
            let cur = st.metrics.active_connections.load(Ordering::Relaxed);
            peak_active.fetch_max(cur, Ordering::Relaxed);
        }
    }
    let setup_elapsed_ms = setup_t0.elapsed().as_secs_f64() * 1000.0;

    if let Some(ref st) = in_proc_state {
        let cur = st.metrics.active_connections.load(Ordering::Relaxed);
        peak_active.fetch_max(cur, Ordering::Relaxed);
    }

    let sig_t0 = Instant::now();
    let _ = send_tx.send(true);
    let min_hold = Duration::from_millis(args.hold_ms);
    if let Some(ref st) = in_proc_state
        && args.room_size > 1
        && args.signals_per_conn > 0
    {
        let trailing_single = usize::from(args.connections % room_size == 1);
        let expected_relayed =
            (client_handles.len().saturating_sub(trailing_single) * args.signals_per_conn) as u64;
        let max_wait = Duration::from_millis(args.hold_ms.max(3_000));
        loop {
            let elapsed = sig_t0.elapsed();
            let relayed = st.metrics.messages_relayed_total.load(Ordering::Relaxed);
            if elapsed >= min_hold && (relayed >= expected_relayed || elapsed >= max_wait) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    } else {
        tokio::time::sleep(min_hold).await;
    }
    let signal_elapsed_ms = sig_t0.elapsed().as_secs_f64() * 1000.0;

    if let Some(ref st) = in_proc_state {
        let cur = st.metrics.active_connections.load(Ordering::Relaxed);
        peak_active.fetch_max(cur, Ordering::Relaxed);
    } else {
        peak_active.store(client_handles.len() as u64, Ordering::Relaxed);
    }

    let server_relayed_messages = in_proc_state.as_ref().map_or(0, |s| {
        s.metrics.messages_relayed_total.load(Ordering::Relaxed)
    });
    let rate_limited_messages = in_proc_state
        .as_ref()
        .map_or(0, |s| s.metrics.rate_limited_total.load(Ordering::Relaxed));

    let _ = shutdown_tx.send(true);
    for h in client_handles {
        let _ = h.await;
    }
    if let Some(srv) = server_task {
        srv.abort();
    }

    connect_latencies_ms.sort_by(f64::total_cmp);
    let connected_sockets = connect_latencies_ms.len();
    let total_elapsed_ms = total_t0.elapsed().as_secs_f64() * 1000.0;
    let client_messages_sent = sent_counter.load(Ordering::Relaxed);
    let client_messages_received = recv_counter.load(Ordering::Relaxed);

    Ok(SignalLoadTestReport {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        mode: if args.url.is_some() {
            "external".into()
        } else {
            "in-process".into()
        },
        target_connections: args.connections,
        connected_sockets,
        failed_connections,
        peak_active_connections: peak_active.load(Ordering::Relaxed),
        server_relayed_messages,
        rate_limited_messages,
        client_messages_sent,
        client_messages_received,
        connect_latency_ms: LatencySummary {
            p50: percentile_sorted(&connect_latencies_ms, 0.50),
            p95: percentile_sorted(&connect_latencies_ms, 0.95),
            p99: percentile_sorted(&connect_latencies_ms, 0.99),
            max: connect_latencies_ms.last().copied().unwrap_or(0.0),
        },
        setup_elapsed_ms,
        signal_elapsed_ms,
        total_elapsed_ms,
        connections_per_sec: (connected_sockets as f64) / (setup_elapsed_ms / 1000.0).max(0.001),
        messages_per_sec: ((client_messages_sent + client_messages_received) as f64)
            / (total_elapsed_ms / 1000.0).max(0.001),
        first_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn smoke_loadtest_connects_200_concurrent_sockets() {
        let report = run_loadtest(&Args {
            url: None,
            connections: 200,
            batch_size: 50,
            room_size: 8,
            signals_per_conn: 1,
            hold_ms: 150,
            out: None,
        })
        .await
        .expect("smoke loadtest");
        assert_eq!(report.connected_sockets, 200);
        assert_eq!(report.failed_connections, 0);
        assert_eq!(report.peak_active_connections, 200);
        assert!(report.server_relayed_messages >= 200);
    }
}
