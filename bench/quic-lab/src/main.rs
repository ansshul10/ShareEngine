mod protocol;
mod quic_transport;
mod tcp_transport;

use anyhow::{Context, Result, anyhow};
use clap::{Parser, Subcommand};
use protocol::{
    BenchResult, BenchSpec, CongestionKind, ControlAck, LabCert, TransportKind,
    parse_iperf3_mb_per_s,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::Command;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

#[derive(Debug, Parser)]
#[command(
    name = "quic-lab",
    about = "ShareEngine Phase 0 QUIC vs Multi-TCP+TLS benchmark harness"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run the automated QUIC vs Multi-TCP+TLS matrix on loopback.
    Loopback {
        /// Payload size per test run in MiB.
        #[arg(long, default_value_t = 512)]
        bytes_mib: u64,
        /// Output directory for JSON and CSV files.
        #[arg(long, default_value = "bench/results")]
        out_dir: PathBuf,
        /// Run extended matrix including block/chunk sweeps and 1 GiB pipeline check.
        #[arg(long, default_value_t = true)]
        full: bool,
    },
    /// Run as LAN benchmark server listening for client matrix runs.
    Server {
        /// Control TCP bind address.
        #[arg(long, default_value = "0.0.0.0:47900")]
        bind: SocketAddr,
        /// Data port used for QUIC (UDP) and TCP+TLS (TCP) listeners.
        #[arg(long, default_value_t = 47901)]
        data_port: u16,
    },
    /// Run LAN matrix against a running `quic-lab server`.
    Client {
        /// Target control socket address (<ip>:47900).
        #[arg(long)]
        target: SocketAddr,
        /// Payload size per test run in MiB.
        #[arg(long, default_value_t = 512)]
        bytes_mib: u64,
        /// Output directory for JSON and CSV files.
        #[arg(long, default_value = "bench/results")]
        out_dir: PathBuf,
        /// Attempt to run `iperf3` against the same target host for baseline comparison.
        #[arg(long, default_value_t = true)]
        with_iperf3: bool,
    },
}

#[derive(Debug, Serialize, Deserialize)]
struct StartRunMsg {
    spec: BenchSpec,
}

#[derive(Debug, Serialize, Deserialize)]
struct ServerReadyMsg {
    data_port: u16,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Loopback {
            bytes_mib,
            out_dir,
            full,
        } => run_loopback(bytes_mib, &out_dir, full).await,
        Commands::Server { bind, data_port } => run_server(bind, Some(data_port)).await,
        Commands::Client {
            target,
            bytes_mib,
            out_dir,
            with_iperf3,
        } => run_lan_client(target, bytes_mib, &out_dir, with_iperf3).await,
    }
}

fn build_matrix(bytes_mib: u64, include_extended: bool) -> Vec<BenchSpec> {
    let total_bytes = bytes_mib * 1024 * 1024;
    let mut specs = Vec::new();

    // 1. QUIC matrix: streams {1, 2, 4, 8, 16} x CC {cubic, bbr} at 4 MiB block / 256 KiB chunk / 8 MiB socket buffer
    for cc in [CongestionKind::Cubic, CongestionKind::Bbr] {
        for streams in [1, 2, 4, 8, 16] {
            specs.push(BenchSpec {
                transport: TransportKind::Quic,
                cc,
                streams,
                block_size: se_core::DEFAULT_BLOCK_SIZE,
                chunk_size: 256 * 1024,
                total_bytes,
                sock_buf_bytes: 8 * 1024 * 1024,
                pipeline_hash: false,
            });
        }
    }

    // 2. Multi-TCP+TLS matrix: connections {1, 2, 4, 8} x CC {cubic, bbr} at 8 MiB socket buffer
    for cc in [CongestionKind::Cubic, CongestionKind::Bbr] {
        for streams in [1, 2, 4, 8] {
            specs.push(BenchSpec {
                transport: TransportKind::TcpTls,
                cc,
                streams,
                block_size: se_core::DEFAULT_BLOCK_SIZE,
                chunk_size: 256 * 1024,
                total_bytes,
                sock_buf_bytes: 8 * 1024 * 1024,
                pipeline_hash: false,
            });
        }
    }

    if include_extended {
        // 3. Socket buffer tuning comparison (OS default vs 4 MiB vs 8 MiB) on 4-stream QUIC & TCP+TLS
        for sock_buf in [0usize, 4 * 1024 * 1024] {
            specs.push(BenchSpec {
                transport: TransportKind::Quic,
                cc: CongestionKind::Bbr,
                streams: 4,
                block_size: se_core::DEFAULT_BLOCK_SIZE,
                chunk_size: 256 * 1024,
                total_bytes,
                sock_buf_bytes: sock_buf,
                pipeline_hash: false,
            });
            specs.push(BenchSpec {
                transport: TransportKind::TcpTls,
                cc: CongestionKind::Cubic,
                streams: 4,
                block_size: se_core::DEFAULT_BLOCK_SIZE,
                chunk_size: 256 * 1024,
                total_bytes,
                sock_buf_bytes: sock_buf,
                pipeline_hash: false,
            });
        }

        // 4. End-to-end framed + BLAKE3 verified pipeline runs (1 GiB minimum or 2x bytes_mib)
        let pipeline_bytes = (bytes_mib.max(1024)) * 1024 * 1024;
        for (transport, cc, streams) in [
            (TransportKind::Quic, CongestionKind::Bbr, 4),
            (TransportKind::Quic, CongestionKind::Cubic, 4),
            (TransportKind::TcpTls, CongestionKind::Cubic, 4),
            (TransportKind::TcpTls, CongestionKind::Cubic, 8),
        ] {
            specs.push(BenchSpec {
                transport,
                cc,
                streams,
                block_size: se_core::DEFAULT_BLOCK_SIZE,
                chunk_size: 256 * 1024,
                total_bytes: pipeline_bytes,
                sock_buf_bytes: 8 * 1024 * 1024,
                pipeline_hash: true,
            });
        }
    }

    specs
}

async fn run_loopback(bytes_mib: u64, out_dir: &Path, full: bool) -> Result<()> {
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
    let listener = TcpListener::bind(bind_addr).await?;
    let control_addr = listener.local_addr()?;

    let server_handle = tokio::spawn(async move { serve_loop(listener, None).await });

    let matrix = build_matrix(bytes_mib, full);
    let results = execute_matrix(control_addr, &matrix, "loopback", None).await?;
    server_handle.abort();

    write_outputs(&results, out_dir, "quic-loopback")?;
    Ok(())
}

async fn run_server(bind: SocketAddr, fixed_data_port: Option<u16>) -> Result<()> {
    let listener = TcpListener::bind(bind)
        .await
        .with_context(|| format!("failed to bind quic-lab control server on {bind}"))?;
    println!(
        "quic-lab control server listening on {bind} (data port {:?})",
        fixed_data_port
    );
    serve_loop(listener, fixed_data_port).await
}

async fn serve_loop(listener: TcpListener, fixed_data_port: Option<u16>) -> Result<()> {
    let bind_ip = listener.local_addr()?.ip();
    loop {
        let (stream, peer) = listener.accept().await?;
        let cert = LabCert::generate()?;
        let data_port = fixed_data_port.unwrap_or(0);
        if let Err(err) = handle_control_connection(stream, bind_ip, data_port, cert).await {
            eprintln!("control session from {peer} failed: {err:#}");
        }
    }
}

async fn handle_control_connection(
    stream: TcpStream,
    bind_ip: IpAddr,
    data_port: u16,
    cert: LabCert,
) -> Result<()> {
    let (read_half, mut write_half) = stream.into_split();
    let mut lines = BufReader::new(read_half).lines();

    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let msg: StartRunMsg = serde_json::from_str(&line).context("invalid StartRunMsg")?;
        let data_bind = SocketAddr::new(bind_ip, data_port);

        let (actual_addr, data_task) = match msg.spec.transport {
            TransportKind::Quic => {
                quic_transport::start_quic_server(data_bind, msg.spec, cert.clone()).await?
            }
            TransportKind::TcpTls => {
                tcp_transport::start_tcp_tls_server(data_bind, msg.spec, cert.clone()).await?
            }
        };

        let ready = serde_json::to_string(&ServerReadyMsg {
            data_port: actual_addr.port(),
        })?;
        write_half.write_all(ready.as_bytes()).await?;
        write_half.write_all(b"\n").await?;
        write_half.flush().await?;

        let ack = data_task.await.context("server data task join failed")??;
        let ack_json = serde_json::to_string(&ack)?;
        write_half.write_all(ack_json.as_bytes()).await?;
        write_half.write_all(b"\n").await?;
        write_half.flush().await?;
    }
    Ok(())
}

async fn run_lan_client(
    target: SocketAddr,
    bytes_mib: u64,
    out_dir: &Path,
    with_iperf3: bool,
) -> Result<()> {
    let iperf3_mb_s = if with_iperf3 {
        measure_iperf3(&target.ip().to_string())
    } else {
        None
    };

    let matrix = build_matrix(bytes_mib, true);
    let results = execute_matrix(target, &matrix, "lan", iperf3_mb_s).await?;
    write_outputs(&results, out_dir, "quic-lan")?;
    Ok(())
}

fn measure_iperf3(host: &str) -> Option<f64> {
    let output = Command::new("iperf3")
        .args(["-c", host, "-P", "4", "-t", "5", "-J"])
        .output();
    match output {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let parsed = parse_iperf3_mb_per_s(&stdout);
            if let Some(mb_s) = parsed {
                println!("iperf3 baseline (-P 4): {mb_s:.2} MB/s");
            }
            parsed
        }
        Ok(out) => {
            eprintln!(
                "iperf3 returned non-zero status ({}); continuing without iperf3 baseline",
                out.status
            );
            None
        }
        Err(_) => {
            eprintln!("iperf3 not installed on PATH; recording iperf3_mb_per_s = null");
            None
        }
    }
}

async fn execute_matrix(
    control_addr: SocketAddr,
    matrix: &[BenchSpec],
    environment: &str,
    iperf3_mb_s: Option<f64>,
) -> Result<Vec<BenchResult>> {
    let stream = TcpStream::connect(control_addr)
        .await
        .with_context(|| format!("failed to connect to control server at {control_addr}"))?;
    let (read_half, mut write_half) = stream.into_split();
    let mut lines = BufReader::new(read_half).lines();
    let mut results = Vec::with_capacity(matrix.len());

    for (idx, spec) in matrix.iter().enumerate() {
        let req = serde_json::to_string(&StartRunMsg { spec: spec.clone() })?;
        write_half.write_all(req.as_bytes()).await?;
        write_half.write_all(b"\n").await?;
        write_half.flush().await?;

        let ready_line = lines
            .next_line()
            .await?
            .ok_or_else(|| anyhow!("control closed waiting for ServerReadyMsg"))?;
        let ready: ServerReadyMsg = serde_json::from_str(&ready_line)?;
        let data_addr = SocketAddr::new(control_addr.ip(), ready.data_port);

        let (client_elapsed_ms, actual_send, actual_recv, cc_note) = match spec.transport {
            TransportKind::Quic => {
                let (ms, sb, rb) = quic_transport::run_quic_client(data_addr, spec).await?;
                (ms, sb, rb, format!("quinn_{}", spec.cc))
            }
            TransportKind::TcpTls => tcp_transport::run_tcp_tls_client(data_addr, spec).await?,
        };

        let ack_line = lines
            .next_line()
            .await?
            .ok_or_else(|| anyhow!("control closed waiting for ControlAck"))?;
        let ack: ControlAck = serde_json::from_str(&ack_line)?;

        let effective_ms = client_elapsed_ms.max(ack.server_elapsed_ms).max(0.001);
        let secs = effective_ms / 1000.0;
        let mb_per_s = (ack.bytes_received as f64 / 1_000_000.0) / secs;
        let mib_per_s = (ack.bytes_received as f64 / (1024.0 * 1024.0)) / secs;
        let mbps = mb_per_s * 8.0;

        println!(
            "[{}/{}] {} {} streams={} buf={}KiB hash={} -> {:.1} MB/s ({:.1} MiB/s, {:.0} Mbps) verified={} mismatches={}",
            idx + 1,
            matrix.len(),
            spec.transport,
            spec.cc,
            spec.streams,
            spec.sock_buf_bytes / 1024,
            spec.pipeline_hash,
            mb_per_s,
            mib_per_s,
            mbps,
            ack.blocks_verified,
            ack.hash_mismatches
        );

        results.push(BenchResult {
            environment: environment.to_string(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            transport: spec.transport,
            cc: spec.cc,
            cc_note,
            streams: spec.streams,
            block_size: spec.block_size,
            chunk_size: spec.chunk_size,
            total_bytes: ack.bytes_received,
            sock_buf_requested_bytes: spec.sock_buf_bytes,
            sock_buf_actual_send_bytes: actual_send,
            sock_buf_actual_recv_bytes: actual_recv.max(ack.sock_buf_actual_recv_bytes),
            pipeline_hash: spec.pipeline_hash,
            elapsed_ms: effective_ms,
            goodput_mbps: mbps,
            goodput_mib_per_s: mib_per_s,
            goodput_mb_per_s: mb_per_s,
            blocks_verified: ack.blocks_verified,
            hash_mismatches: ack.hash_mismatches,
            iperf3_mb_per_s: iperf3_mb_s,
        });
    }

    Ok(results)
}

fn write_outputs(results: &[BenchResult], out_dir: &Path, prefix: &str) -> Result<()> {
    fs::create_dir_all(out_dir)?;

    let json_path = out_dir.join(format!("{prefix}.json"));
    let json_str = serde_json::to_string_pretty(results)?;
    fs::write(&json_path, json_str)?;

    let csv_path = out_dir.join(format!("{prefix}.csv"));
    let mut csv = File::create(&csv_path)?;
    writeln!(
        csv,
        "environment,os,arch,transport,cc,cc_note,streams,block_size,chunk_size,total_bytes,sock_buf_requested_bytes,sock_buf_actual_send_bytes,sock_buf_actual_recv_bytes,pipeline_hash,elapsed_ms,goodput_mbps,goodput_mib_per_s,goodput_mb_per_s,blocks_verified,hash_mismatches,iperf3_mb_per_s"
    )?;
    for r in results {
        let iperf = r
            .iperf3_mb_per_s
            .map_or_else(String::new, |v| format!("{v:.3}"));
        writeln!(
            csv,
            "{},{},{},{},{},{},{},{},{},{},{},{},{},{},{:.3},{:.3},{:.3},{:.3},{},{},{}",
            r.environment,
            r.os,
            r.arch,
            r.transport,
            r.cc,
            r.cc_note,
            r.streams,
            r.block_size,
            r.chunk_size,
            r.total_bytes,
            r.sock_buf_requested_bytes,
            r.sock_buf_actual_send_bytes,
            r.sock_buf_actual_recv_bytes,
            r.pipeline_hash,
            r.elapsed_ms,
            r.goodput_mbps,
            r.goodput_mib_per_s,
            r.goodput_mb_per_s,
            r.blocks_verified,
            r.hash_mismatches,
            iperf
        )?;
    }
    println!(
        "Saved {} results to {} and {}",
        results.len(),
        json_path.display(),
        csv_path.display()
    );
    Ok(())
}
