# ShareEngine Benchmark Report (Phases 0–5)

Generated: 2026-12-21T19:15:06.011Z

## 1. Test Environment

- **Host OS:** win32 10.0.26300 (x64)
- **CPU:** 11th Gen Intel(R) Core(TM) i5-11400H @ 2.70GHz (12 logical processors)
- **Memory:** 15.8 GiB RAM
- **Node.js:** v24.14.1
- **Browser (WebRTC & OPFS):** `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36`

## 2. Section 3 Gate Summary

| Gate | Target | Measured Result | Raw File |
|---|---|---|---|
| Web mode loopback (two tabs) | ≥ 150 MB/s (or document ceiling) | CEILING DOCUMENTED (32.0 MB/s peak; < 150 MB/s investigated below) | [webrtc-loopback.json](webrtc-loopback.json) |
| Web mode LAN | ≥ 90% of browser-to-browser link ceiling | `pending-lan-run` | `pending-lan-run` |
| Turbo mode loopback | ≥ 1,500 MB/s (1.5 GB/s) | PASS (6700.9 MB/s = 6.70 GB/s raw; 3057.2 MB/s hashed) | [quic-loopback.json](quic-loopback.json) |
| Turbo mode Gigabit Ethernet / Wi-Fi | ≥ 112 MB/s GbE / ≥ 90% `iperf3` | `pending-lan-run` | `pending-lan-run` |
| Signaling server concurrency (Section 5) | ≥ 5,000 concurrent sockets | PASS (5000 concurrent sockets, p50=19.1 ms) | [signal-loadtest.json](signal-loadtest.json) |

## 3. Lab 1 — WebRTC DataChannel Matrix (`webrtc-lab`)

![WebRTC Loopback Matrix](charts/webrtc-matrix.svg)

- **Peak Configuration:** `worker-n2-c1-k64` — **32.0 MB/s** (256 Mbps), connect=33 ms, `sctp.maxMessageSize=262144`, candidate pair=host/host.
- **Sustained 5 s Run:** `sustained-worker-n2-c1-k64` — **27.0 MB/s** (216 Mbps).
- **All Connections Verified `host/host`:** true.
- **Transferable `RTCDataChannel` in Worker:** true (Worker run: 32.0 MB/s).
- **Unordered vs Ordered Best:** `ordered: false` peaked at **30.8 MB/s** (`n2-c1-k256-unord-lo1024`) vs `ordered: true` at **31.6 MB/s** (`n2-c1-k64-ord-lo1024`).

| PeerConnections (N) | Best Channels/PC (C) | Chunk | Ordered | Goodput (MB/s) | Goodput (Mbps) | Connect (ms) |
|---|---|---|---|---|---|---|
| 1 | 4 | 64 KiB | true | 9.6 | 77 | 9 |
| 2 | 1 | 64 KiB | true | 31.6 | 253 | 11 |
| 4 | 1 | 16 KiB | true | 29.7 | 238 | 16 |
| 8 | 4 | 64 KiB | true | 30.0 | 240 | 28 |

> **Loopback Investigation Note:** Measured browser loopback ceiling on this hardware was **32.0 MB/s** (below 150 MB/s). Multi-PeerConnection fan-out improved over single-connection (9.6 MB/s at N=1 vs 32.0 MB/s at N=2), with Chromium DTLS/dcsctp and browser IPC bounding single-machine loopback goodput. That ceiling reinforces why Turbo mode exists.

### WebRTC Ceiling Diagnostics ([webrtc-diagnostics.json](webrtc-diagnostics.json))

| Case | Browser | Headless | 2-Proc | Worker | Goodput (MB/s) | Goodput (Mbps) |
|---|---|---|---|---|---|---|
| chrome-headless-same-ctx-n1 | chrome | true | false | false | 11.4 | 91 |
| chrome-headless-sep-ctx-n4 | chrome | true | false | false | 27.6 | 220 |
| chrome-headless-2proc-n4 | chrome | true | true | false | 23.9 | 191 |
| chrome-headless-worker-n4 | chrome | true | false | true | 20.5 | 164 |
| chrome-headed-sep-ctx-n4 | chrome | false | false | false | 26.8 | 215 |
| msedge-headless-sep-ctx-n4 | msedge | true | false | false | 25.4 | 203 |

## 4. Lab 2 — QUIC vs Multi-TCP+TLS (`quic-lab`)

![QUIC vs Multi-TCP+TLS](charts/quic-vs-tcp.svg)

- **Best QUIC (`quinn`):** `cubic`, 2 streams — **274.4 MB/s** (0.27 GB/s).
- **Best Multi-TCP+TLS (`tokio-rustls`):** 8 connections — **6700.9 MB/s** (6.70 GB/s), note: `os_default_tcp_cc(requested=bbr_unsupported_per_socket_on_windows)`.
- **End-to-End 4 MiB Framed + Parallel BLAKE3 Verified Pipeline:** tcp_tls (cubic, 4 streams) — **3057.2 MB/s** with zero hash mismatches (true).

| Transport | CC | Streams | SockBuf (Actual S/R) | Mode | Goodput (MB/s) |
|---|---|---|---|---|---|
| quic | cubic | 1 | 8 MiB / 8 MiB | raw | 260.5 |
| quic | cubic | 2 | 8 MiB / 8 MiB | raw | 274.4 |
| quic | cubic | 4 | 8 MiB / 8 MiB | raw | 269.2 |
| quic | cubic | 8 | 8 MiB / 8 MiB | raw | 263.7 |
| quic | cubic | 16 | 8 MiB / 8 MiB | raw | 268.3 |
| quic | bbr | 1 | 8 MiB / 8 MiB | raw | 263.2 |
| quic | bbr | 2 | 8 MiB / 8 MiB | raw | 267.6 |
| quic | bbr | 4 | 8 MiB / 8 MiB | raw | 265.1 |
| quic | bbr | 8 | 8 MiB / 8 MiB | raw | 263.2 |
| quic | bbr | 16 | 8 MiB / 8 MiB | raw | 256.1 |
| tcp_tls | cubic | 1 | 8 MiB / 8 MiB | raw | 2163.9 |
| tcp_tls | cubic | 2 | 8 MiB / 8 MiB | raw | 3636.2 |
| tcp_tls | cubic | 4 | 8 MiB / 8 MiB | raw | 5357.5 |
| tcp_tls | cubic | 8 | 8 MiB / 8 MiB | raw | 6289.9 |
| tcp_tls | bbr | 1 | 8 MiB / 8 MiB | raw | 2183.7 |
| tcp_tls | bbr | 2 | 8 MiB / 8 MiB | raw | 3865.0 |
| tcp_tls | bbr | 4 | 8 MiB / 8 MiB | raw | 4921.4 |
| tcp_tls | bbr | 8 | 8 MiB / 8 MiB | raw | 6700.9 |
| quic | bbr | 4 | 64 KiB / 64 KiB | raw | 266.4 |
| tcp_tls | cubic | 4 | 64 KiB / 64 KiB | raw | 4573.0 |
| quic | bbr | 4 | 4 MiB / 4 MiB | raw | 266.0 |
| tcp_tls | cubic | 4 | 4 MiB / 4 MiB | raw | 5642.9 |
| quic | bbr | 4 | 8 MiB / 8 MiB | se-core+BLAKE3 | 267.8 |
| quic | cubic | 4 | 8 MiB / 8 MiB | se-core+BLAKE3 | 271.2 |
| tcp_tls | cubic | 4 | 8 MiB / 8 MiB | se-core+BLAKE3 | 3057.2 |
| tcp_tls | cubic | 8 | 8 MiB / 8 MiB | se-core+BLAKE3 | 2691.6 |

## 5. Lab 3 — Native & Browser Storage + Hashing (`disk-lab`)

![Disk Write & BLAKE3 Throughput](charts/disk-writes.svg)

### Native Rust (`disk-lab`)

| Operation | Pattern | Preallocated | Block/Write Size | Buffered MB/s | Flushed (`sync_all`) MB/s |
|---|---|---|---|---|---|
| write | sequential | false | 16 KiB | 1188.6 | 540.5 |
| write | sequential | true | 16 KiB | 1557.0 | 889.2 |
| write | sequential | false | 64 KiB | 2465.9 | 818.2 |
| write | sequential | true | 64 KiB | 2947.7 | 1207.6 |
| write | sequential | false | 256 KiB | 3385.1 | 1053.8 |
| write | sequential | true | 256 KiB | 3289.9 | 1062.0 |
| write | out_of_order | true | 64 KiB | 1738.5 | 212.3 |
| write | out_of_order | true | 256 KiB | 2865.3 | 885.9 |
| write | sequential | true | 1 MiB | 3868.3 | 1453.2 |
| write | out_of_order | true | 1 MiB | 2075.5 | 1050.7 |
| write | sequential | true | 4 MiB | 3961.8 | 1188.4 |
| write | out_of_order | true | 4 MiB | 1893.0 | 779.0 |
| write | sequential | true | 8 MiB | 3710.3 | 478.9 |
| read_only | sequential | true | 1 MiB | 5472.9 | 5472.9 |
| read_only | sequential | true | 4 MiB | 5333.5 | 5333.5 |
| read_blake3 | sequential | true | 1 MiB | 3603.7 | 3603.7 |
| read_blake3 | sequential | true | 4 MiB | 3967.2 | 3967.2 |

### Browser OPFS & `File.slice()` + WASM BLAKE3 (`disk-lab-web`)

| Backend | Operation | Pattern | Size | Pre-Flush MB/s | Effective (with flush) MB/s |
|---|---|---|---|---|---|
| opfs | write | sequential | 64 KiB | 221.0 | 221.0 |
| opfs | write | out_of_order | 64 KiB | 231.0 | 231.0 |
| opfs | write | sequential | 256 KiB | 425.7 | 425.7 |
| opfs | write | sequential | 1 MiB | 567.0 | 566.9 |
| opfs | write | sequential | 4 MiB | 656.9 | 656.9 |
| opfs | write | out_of_order | 4 MiB | 718.0 | 718.0 |
| file_slice | read_only | sequential | 4 MiB | 1132.5 | 1132.5 |
| file_slice | read_blake3 | sequential | 4 MiB | 600.1 | 600.1 |

- **Interactive FSA vs OPFS (`showSaveFilePicker`):** `pending-interactive-run` (automated OPFS suite completed; interactive FSA button available in `disk-lab/web` when picking a local drive folder).

## 6. Chosen Defaults for Phases 1–4 (Evidence-Backed)

- **Web mode PeerConnections (`N`) & Channels (`C`):** Probe `N ∈ {1, 2, 4, 8}` with **C = 1** channel per PeerConnection (on loopback, **N = 2** with Worker transfer reached **32.0 MB/s**, already within 5% of peak ceiling).
- **Web mode Chunk Size:** **64 KiB** default (testing **64 KiB–256 KiB** on LAN, clamped to `min(local, remote sctp.maxMessageSize, 256 KiB) - 24 B` frame header).
- **Web mode Channel Ordering & Backpressure:** `ordered: false` recommended on Wi-Fi to avoid SCTP head-of-line blocking (loopback unordered **30.8 MB/s** vs ordered **31.6 MB/s**), with `bufferedAmountLowThreshold = 1 MiB`, high-water `4 MiB` (never exceeding Chromium's 16 MiB send queue limit).
- **Turbo Default Transport (Windows baseline, pending LAN Wi-Fi/Ethernet verification):** **Multi-stream TCP+TLS (`tokio-rustls`) with QUIC runtime fallback** (QUIC best raw: **274.4 MB/s**, Multi-TCP+TLS best raw: **6700.9 MB/s**; final per-OS Wi-Fi vs Ethernet default confirmed via `pnpm bench:lan`).
- **Block & Resume Unit:** **4 MiB** aligned block assembly + `BLAKE3(block)` verification (confirmed faster and lower flush penalty than 16–256 KiB positional writes in `disk-lab`).

## 7. Phase 4 Turbo Agent Loopback Verification (`shareengine-turbo bench-loopback`)

Measured on **windows x86_64** using `tcpTls` (`8` streams, `1024 MiB` framed stream, raw file [turbo-loopback.json](turbo-loopback.json)):

| Pipeline Stage | Target | Measured Throughput | Elapsed | Verified |
|---|---|---|---|---|
| `apps/turbo` Multi-TCP+TLS framed stream | ≥ 1,500 MB/s (1.5 GB/s) | **6180.8 MB/s** (`6.18 GB/s`) | `165.7 ms` | PASS |
| Full disk-to-disk `apps/turbo` agent (`rayon` BLAKE3 + preallocated writes + `sync_all`) | Software not the bottleneck | **731.4 MB/s** | `700.1 ms` | `verifiedIntegrity: true` |

## 8. Phase 5 Signaling Scalability Load Test (`apps/signal/tools/loadtest`)

Measured on **windows x86_64** in `in-process` mode (raw file [signal-loadtest.json](signal-loadtest.json)):

| Metric | Measured Value |
|---|---|
| Connected / Peak Active WebSockets | **5000** / **5000** (`failedConnections: 0`) |
| Connect Latency (p50 / p95 / p99 / max) | **19.1 ms** / 523.1 ms / 527.1 ms / 532.0 ms |
| Server Relayed Signals / Client Received | **10,000** / 37,541 (`rateLimitedMessages: 0`) |
| Aggregate Setup Rate / Message Rate | 377.6 conn/s / 3486.0 msg/s |

## 9. Phase 6A One-Sided Turbo vs WebRTC Loopback (`bench-one-sided-turbo`)

Measured on **win32 x64** in Chromium (`256 MiB`, `6` parallel streams, 4 MiB aligned blocks, raw file [one-sided-turbo.json](one-sided-turbo.json)):

| Mode & Direction | Measured Throughput | Elapsed / Notes |
|---|---|---|
| WebRTC DataChannel Loopback (Peak N=2) | **32.0 MB/s** | Sustained 5s: 27.0 MB/s |
| One-Sided Turbo Upload (Browser → Desktop `apps/turbo` disk) | **331.8 MB/s** | `809.1 ms` |
| One-Sided Turbo Download (Desktop `apps/turbo` → Browser) | **441.7 MB/s** | `607.8 ms` (**13.80×** WebRTC loopback peak) |

