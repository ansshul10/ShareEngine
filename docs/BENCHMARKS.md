# ShareEngine Benchmarks — Methodology & Runbook

All speed claims in ShareEngine must come directly from saved output files in `bench/results/` and their aggregated synthesis in [REPORT.md](../bench/results/REPORT.md).

---

## 1. Benchmark Labs

### 1.1 `bench/webrtc-lab` (Web Mode Matrix)
- **What it tests:** Browser-to-browser `RTCDataChannel` throughput across two separate tabs/pages (loopback) or two separate LAN devices.
- **Wire protocol:** Little-endian 24-byte ShareEngine binary frame header (`magic = 0x53`) + binary chunk payload (`ArrayBuffer`), event-driven `bufferedamountlow` flow control, `getStats()` candidate-pair validation (`host`/`host`).
- **Parameters swept:**
  - `N` PeerConnections: `1, 2, 4, 8`
  - `C` DataChannels per PeerConnection: `1, 2, 4`
  - Chunk size: `16 KiB, 64 KiB, 256 KiB` (clamped by negotiated `sctp.maxMessageSize`)
  - Ordering: `ordered: false` vs `ordered: true`
  - Buffer thresholds (`low / high`): `256 KiB / 1 MiB`, `1 MiB / 4 MiB` (spec baseline), `2 MiB / 8 MiB`, `4 MiB / 16 MiB`
- **Loopback Chromium flags:** Playwright launches Chromium with `--disable-features=WebRtcHideLocalIpsWithMdns` so host ICE candidates resolve cleanly in local/CI environments.

### 1.2 `bench/quic-lab` (Turbo Transport Matrix)
- **What it tests:** Native Rust **QUIC (`quinn`)** vs **Multi-stream TCP + TLS (`tokio-rustls` + `socket2`)**, comparing congestion control (`CUBIC` vs `BBR` where supported), stream/connection fan-out (`1, 2, 4, 8, 16`), socket buffer sizing, and full `se-core` framing + parallel `rayon` BLAKE3 hashing overhead.
- **Baseline:** Automatically invokes `iperf3` when available on `PATH` during LAN tests (`--with-iperf3`) and records `not_installed` otherwise.

### 1.3 `bench/disk-lab` (Storage Write/Read/Hash Path)
- **Native (`bench/disk-lab/native`):** Preallocation (`set_len`), sequential vs out-of-order positional writes (`16 KiB`, `64 KiB`, `256 KiB` small writes vs `1 MiB`, `4 MiB`, `8 MiB` aligned block writes), page-cache vs `sync_all()` flushed throughput, and sequential read + parallel `rayon` BLAKE3 hashing.
- **Browser (`bench/disk-lab/web`):** Automated OPFS (`FileSystemSyncAccessHandle` in a Web Worker) small vs 4 MiB aligned writes, `File.slice()` + WASM BLAKE3 throughput, plus interactive user-gesture File System Access (`showSaveFilePicker`) vs OPFS side-by-side runner.

---

## 2. Running Loopback Benchmarks

```bash
# Run all automated loopback labs (Rust quic-lab + disk-lab + Playwright webrtc-lab + browser disk-lab)
# and regenerate bench/results/REPORT.md + SVG charts
pnpm bench:loopback
```

Individual labs can also be run directly:

```bash
cargo run --release -p quic-lab -- loopback
cargo run --release -p turbo -- bench-loopback --bytes-mib 1024 --streams 8 --out bench/results/turbo-loopback.json
cargo run --release -p signal-loadtest -- --connections 5000 --batch-size 200 --room-size 10 --signals-per-conn 2 --hold-ms 1500 --out bench/results/signal-loadtest.json
cargo run --release -p disk-lab
pnpm --filter @shareengine/webrtc-lab bench:loopback
pnpm --filter @shareengine/disk-lab-web bench:loopback
pnpm bench:report
```

---

## 3. Running Two-Device LAN Benchmarks

On **Device A** (host running the repo):

```bash
pnpm bench:lan
```

`pnpm bench:lan` prints Device A's LAN IPv4 address(es) and starts:
1. An HTTPS + WSS `webrtc-lab` & `disk-lab` server (self-signed SAN cert; accept the local browser warning once on Device B).
2. `quic-lab server --bind 0.0.0.0:47900`.
3. Detection status for `iperf3 -s` (run `iperf3 -s` in another shell on Device A if testing Wi-Fi/Ethernet `iperf3` baselines).

On **Device B**:
- **Browser LAN test:** Open the printed `https://<device-a-ip>:<port>/` URL in Chrome, Edge, Firefox, or Safari, click **Join as Receiver** (Device A runs the matrix from its browser tab or CLI), and results automatically upload into `bench/results/`.
- **Native Rust LAN test:** Run the printed command on Device B:
  ```bash
  cargo run --release -p quic-lab -- client --target <device-a-ip>:47900 --with-iperf3
  ```
- Regenerate `bench/results/REPORT.md` and charts:
  ```bash
  pnpm bench:report
  ```

