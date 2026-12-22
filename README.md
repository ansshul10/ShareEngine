<div align="center">

<a href="https://shareengine.pages.dev">
  <img src="docs/assets/shareengine-hero.svg" alt="ShareEngine — Animated Hero Title Banner" width="820" />
</a>

<br />

**Send at the speed of your Wi-Fi. Open-source, LAN-first P2P file sharing — no accounts, no cloud storage, no size limits.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-F86939.svg)](LICENSE)
[![Live Web App](https://img.shields.io/badge/Web_App-shareengine.pages.dev-111111.svg?logo=cloudflarepages&logoColor=F5F4EB)](https://shareengine.pages.dev)
[![GitHub Release](https://img.shields.io/github/v/release/ansshul10/ShareEngine?color=F86939)](https://github.com/ansshul10/ShareEngine/releases/latest)
[![Rust](https://img.shields.io/badge/Core-Rust_%2B_Tokio_%2B_BLAKE3-222222.svg?logo=rust&logoColor=F86939)](#-architecture)
[![Svelte 5](https://img.shields.io/badge/Web-Svelte_5_%2B_WASM_SIMD128-222222.svg?logo=svelte&logoColor=F86939)](#-architecture)

[Live Web App](https://shareengine.pages.dev) · [Download Turbo](https://github.com/ansshul10/ShareEngine/releases/latest) · [How It Works](#-how-it-works) · [Benchmarks](#-measured-benchmarks) · [Gallery](#-screenshots-gallery) · [Build from Source](#-building-from-source)

</div>

<!-- DEMO VIDEO: Drag-and-drop an .mp4/.webm recording in GitHub's README editor here to auto-embed a playing video -->

<table>
  <tr>
    <td align="center" valign="top" width="68%">
      <img src="e2e/screenshots/desktop-dark-1440x900.png" alt="ShareEngine Desktop Web UI in Obsidian Dark" />
      <br />
      <sub><strong>Desktop Web UI</strong> — Live discovery radar, 6-digit room pairing &amp; QR, and native Turbo toggle</sub>
    </td>
    <td align="center" valign="top" width="32%">
      <img src="e2e/screenshots/mobile-liquid-dark-390x844.png" alt="ShareEngine Mobile Web UI in Obsidian Dark with Liquid Glass navbar" width="230" />
      <br />
      <sub><strong>Mobile Web UI (Dark)</strong> — Full-page responsive layout with bottom Liquid Glass dock</sub>
    </td>
  </tr>
</table>

---

## How It Works

1. **Open Anywhere:** Launch [`shareengine.pages.dev`](https://shareengine.pages.dev) (or install as a PWA) on two devices connected to the same Wi-Fi / LAN — no sign-up, accounts, or cloud storage.
2. **Discover or Pair Instantly:** Nearby devices on your subnet appear automatically via HMAC-grouped discovery, or connect across Wi-Fi / hotspot subnets in one tap with a **6-digit room code** or **QR scan**.
3. **Stream Directly Over LAN:** Drop files, folders, text, or URLs. ShareEngine negotiates direct WebRTC (`host/host`), One-Sided HTTP/HTTPS LAN streaming, or Native Rust Multi-TCP+TLS (`Turbo`) and verifies every `4 MiB` block end-to-end with `BLAKE3`.

---

## Transfer Modes Compared

| Mode | Install Needed | Transport | Best For | Key Advantage |
|---|---|---|---|---|
| **Web Mode** | None (any browser) | Multi-PC WebRTC (`N=1–8` probes, up to `256 KiB` chunks) | Phone ↔ Phone, quick cross-OS drops | Zero install, adaptive `zstd`, IndexedDB block resume |
| **One-Sided Turbo** | Desktop helper on 1 side only | Parallel LAN HTTP/HTTPS (`6` XHR + `Blob` streams) | Phone / Browser ↔ Desktop PC | Bypasses WebRTC SCTP limits (`331.8` up / `441.7 MB/s` down) |
| **Native Turbo Mode** | Desktop helper on both PCs | Multi-TCP+TLS 1.3 (mTLS) + QUIC fallback | Desktop ↔ Desktop large folders / NVMe | Saturates Gigabit / 2.5G+ LAN (`731.4 MB/s` full disk+BLAKE3 loopback) |

> **Honest network note on One-Sided Turbo:** When accessing from `https://shareengine.pages.dev`, browsers block plain HTTP requests on LAN as mixed content — live cross-device One-Sided HTTPS requires a trusted LAN TLS cert (`--lan-cert` / `--lan-key`). When unavailable or blocked, ShareEngine automatically falls back to WebRTC without failing the user workflow.

---

## Why ShareEngine?

- **Zero-Install Web & Installable PWA:** Sub-50 KB first-load JS (`43.12 KB` Desktop / `40.31 KB` Mobile gzipped) with separate tailored UIs (`DesktopShell` + `MobileShell`), Service Worker update notifications, and WCAG 2.2 AA contrast.
- **Mobile-First Liquid Glass Dock:** Pure TypeScript (`requestAnimationFrame`) spring physics, velocity squash/stretch, edge refraction lens, and `prefers-reduced-motion` support (`apps/web/src/views/mobile/LiquidGlassDock.svelte`).
- **Built-In Speed Lab & Speed Doctor:** Run live `1 / 2 / 4 / 8` PeerConnection ramps, track **Link Efficiency %**, and get plain-language diagnostics for Wi-Fi client isolation, background tab throttling, or router NAT paths.
- **Folder Streaming & Resume:** Small files under `1 MiB` pack automatically into `8 MiB` virtual streams; browser downloads support File System Access API streaming or store-only `ZIP64` OPFS fallback; dropped transfers resume block-by-block from IndexedDB bitmaps.
- **Transfer Duration & Local History Inspector:** Every completed, failed, or canceled session saves elapsed time (`durationMs`), average speed, byte size, peer metadata, transport path, and copyable `BLAKE3` root hash strictly inside local IndexedDB (click any item for full details).
- **Desktop Helper (`apps/turbo`):** Native Rust tray daemon with `shareengine://` OS protocol launch/wake-up, `Start at login`, mDNS peer discovery, and zero browser copy disk I/O.
- **Browser Extension (`apps/extension`):** Lightweight Manifest V3 extension for Chrome, Edge, and Firefox ("Right-Click → Send to ShareEngine") using only `activeTab`, `contextMenus`, and `storage`.
- **Native Mobile Scaffold (`apps/mobile`):** Open-source Tauri 2 + `se-mobile-core` Rust/FFI scaffold for Android Wi-Fi Direct (`WifiP2pManager`) and iOS Multipeer (`NWBrowser` / `NWListener`) — **In Progress / Build from Source** (not yet on app stores).
- **LAN-Only Privacy & Security:**
  - Zero TURN relays — WebRTC checks ICE `getStats()` after connect (`Verified on your network` for `host/host`, `Router NAT path` for `srflx`).
  - Zero file persistence or IP logging on the Oracle Cloud signaling relay (`apps/signal`).
  - TOFU SAS word verification, relative path traversal sanitization, `Cross-Origin-Resource-Policy: cross-origin`, and strict `style-src 'self'` CSP.

---

## Download & Platform Support

| Platform / Target | Mode | Status | Link / Source |
|---|---|---|---|
| **Any Browser (Desktop & Mobile)** | Web Mode + PWA (`WebRTC` / `One-Sided`) | Live | [`https://shareengine.pages.dev`](https://shareengine.pages.dev) |
| **Windows / macOS / Linux** | Turbo Desktop App (`Multi-TCP+TLS` / `QUIC`) | Release & Source | [`GitHub Releases`](https://github.com/ansshul10/ShareEngine/releases/latest) |
| **Chrome / Edge / Firefox** | MV3 Context Menu Extension | Release ZIP & Source | [`apps/extension`](apps/extension) |
| **Android / iOS** | Native Wi-Fi Direct + Multipeer (`Tauri 2` + `Rust`) | In Progress (Build from Source) | [`apps/mobile`](apps/mobile/README.md) |

---

## Measured Benchmarks

All figures below are **directly measured** on loopback hardware (`Win32 x64 · Intel Core i5-11400H · 15.8 GiB RAM · NVMe SSD · Chromium 159`) from [`bench/results/REPORT.md`](bench/results/REPORT.md) and [`bench/results/*.json`](bench/results/) — zero fabricated or extrapolated claims. Two-device hardware Wi-Fi / Gigabit Ethernet runs remain `pending-lan-run` via `pnpm bench:lan`.

| Benchmark | Measured Throughput | Key Details | Source |
|---|---|---|---|
| **Desktop Turbo (Raw Framed Loopback)** | **`6,180.8 MB/s`** (`6.18 GB/s`) | `1024 MiB`, Multi-TCP+TLS, 8 streams (`165.7 ms`) | [`turbo-loopback.json`](bench/results/turbo-loopback.json) |
| **Desktop Turbo (Full Disk-Backed + BLAKE3)** | **`731.4 MB/s`** | `512 MiB`, preallocated writes + `sync_all()` (`700.1 ms`) | [`turbo-loopback.json`](bench/results/turbo-loopback.json) |
| **One-Sided Turbo Download (Desktop → Browser)** | **`441.7 MB/s`** (`13.80×` WebRTC) | `256 MiB`, 6 XHR `Range` streams + BLAKE3 (`607.8 ms`) | [`one-sided-turbo.json`](bench/results/one-sided-turbo.json) |
| **One-Sided Turbo Upload (Browser → Desktop)** | **`331.8 MB/s`** | `256 MiB`, 6 XHR `Blob` PUT streams + `sync_all()` (`809.1 ms`) | [`one-sided-turbo.json`](bench/results/one-sided-turbo.json) |
| **Browser `File.slice()` + WASM SIMD128 BLAKE3** | **`600.1 MB/s`** | `256 MiB`, `4 MiB` blocks (`se_wasm_simd.wasm`, `447.3 ms`) | [`disk-browser.json`](bench/results/disk-browser.json) |
| **Browser OPFS Out-of-Order Write (`4 MiB`)** | **`718.0 MB/s`** | `256 MiB` via dedicated `SyncAccessHandle` (`373.9 ms`) | [`disk-browser.json`](bench/results/disk-browser.json) |
| **WebRTC Loopback (Browser ↔ Browser)** | **`32.0 MB/s`** peak / **`27.0 MB/s`** sustained | `N=2` PeerConnections, Worker transferable channel | [`webrtc-loopback.json`](bench/results/webrtc-loopback.json) |
| **Signaling Server Concurrency Load Test** | **`5,000`** concurrent sockets (`0` failed) | `10,000` relayed signals, **`19.1 ms`** p50 connect latency | [`signal-loadtest.json`](bench/results/signal-loadtest.json) |

### Web App Footprint & Lighthouse

- **First-load JS bundle (`<= 50 KB` budget):** **`43.12 KB`** Desktop / **`40.31 KB`** Mobile (gzipped transitive closure)
- **First-load CSS (`<= 15 KB` budget):** **`8.87 KB`** Desktop / **`9.24 KB`** Mobile (gzip)
- **Lighthouse CI scores:** Desktop **`100`** Performance (`586 ms` LCP, `0.004` CLS) · Mobile **`96`** Performance (`2531 ms` LCP, `0` CLS) · Accessibility, Best Practices & SEO **`100`** on both.

See [`bench/results/REPORT.md`](bench/results/REPORT.md) for the complete WebRTC matrix, `quic-lab` vs `tcp_tls`, and `disk-lab` storage breakdowns.

---

## Screenshots Gallery

<table>
  <tr>
    <td align="center" width="50%">
      <img src="e2e/screenshots/desktop-dark-1440x900.png" alt="Desktop Obsidian Dark UI" />
      <br />
      <sub><strong>Desktop · Obsidian Dark (`#111111`)</strong></sub>
    </td>
    <td align="center" width="50%">
      <img src="e2e/screenshots/desktop-light-1440x900.png" alt="Desktop Arctic White UI" />
      <br />
      <sub><strong>Desktop · Arctic White (`#F5F4EB`)</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="e2e/screenshots/mobile-liquid-dark-390x844.png" alt="Mobile Liquid Glass Dark UI full-page view" width="260" />
      <br />
      <sub><strong>Mobile · Obsidian Dark + Liquid Glass Dock</strong></sub>
    </td>
    <td align="center" valign="top" width="50%">
      <img src="e2e/screenshots/mobile-light-390x844.png" alt="Mobile Arctic White UI full-page view" width="260" />
      <br />
      <sub><strong>Mobile · Arctic White + Liquid Glass Dock</strong></sub>
    </td>
  </tr>
</table>

---

## Architecture

```text
+----------------------+      WSS /ws (SDP & presence only)     +----------------------+
|   Browser Peer A     | <------------------------------------> |  apps/signal (Rust)  |
|  Svelte 5 PWA + WASM |                                        | In-memory rooms only |
+----------+-----------+      WSS /ws (SDP & presence only)     +----------+-----------+
           |                                                               ^
           | 1. Web Mode: Multi-PC WebRTC (4 MiB BLAKE3, host/host only)   |
           | 2. One-Sided Turbo: Parallel LAN HTTP/HTTPS (XHR + Blob)      |
           v                                                               |
+----------+-----------+      Local Loopback (127.0.0.1 + Bearer)          |
|   Browser Peer B     | <------------------------------------------------>|
| or Mobile Browser    |                                                   |
+----------------------+      3. Turbo Mode: Multi-TCP+TLS / QUIC          v
                              +--------------------------------------------+
                              |           apps/turbo (Rust Daemon)         |
                              |  Tray · mDNS · shareengine:// · Disk I/O   |
                              +--------------------------------------------+
```

### Monorepo Directory Map

| Path | Purpose |
|---|---|
| [`apps/web`](apps/web) | Svelte 5 + Vite + TypeScript PWA with strict Desktop/Mobile shell separation, Web Workers, OPFS offload, and Service Worker |
| [`apps/turbo`](apps/turbo) | Native Rust Turbo helper daemon (Multi-TCP+TLS/QUIC, mDNS discovery, One-Sided LAN server, tray UI, `shareengine://` handler) |
| [`apps/signal`](apps/signal) | Lightweight Axum/Tokio WebSocket signaling server (`5,000+` concurrent sockets) + [`tools/loadtest`](apps/signal/tools/loadtest) |
| [`apps/extension`](apps/extension) | Manifest V3 right-click **"Send to ShareEngine"** extension targeting Chrome, Edge, and Firefox |
| [`apps/mobile`](apps/mobile) | Tauri 2 Mobile + Android Wi-Fi Direct / iOS Network scaffold *(build from source)* |
| [`crates/se-proto`](crates/se-proto) | Wire protocol structs shared between Rust and TypeScript (`ts-rs` bindings) |
| [`crates/se-core`](crates/se-core) | 24-byte frame codecs, `4 MiB` block constants, and `rayon`-accelerated `BLAKE3` hashing |
| [`crates/se-wasm`](crates/se-wasm) | Zero-glue Rust `wasm32` `BLAKE3` kernel compiled to both scalar (`se_wasm.wasm`) and SIMD128 (`se_wasm_simd.wasm`) |
| [`crates/se-mobile-core`](crates/se-mobile-core) | Shared Rust core & C FFI bridge for native mobile targets |
| [`docs/`](docs) | `SPEC.md`, `DECISIONS.md`, `THREAT_MODEL.md`, `DEPLOY.md`, `BENCHMARKS.md`, `THIRD_PARTY.md`, and `PHASE6A_ONE_SIDED_TURBO.md` |
| [`bench/`](bench) & [`e2e/`](e2e) | WebRTC/QUIC/Disk micro-benchmarks, Playwright E2E suite (25 specs), and Lighthouse CI runner |
| [`infra/`](infra) | Cloudflare Pages `_headers`/`_redirects`, Oracle Cloud Caddy/Docker scripts, and release manifest signer |

---

## Building from Source

### Prerequisites

- **Node.js** `>= 22` and **pnpm** `9.15.9`
- **Rust** toolchain (`stable`, plus `wasm32-unknown-unknown` target for `se-wasm`)

### 1. Web App (`apps/web`)

```bash
pnpm install
cargo run -p signal                  # Terminal 1: Start local WebSocket signaling server (:8787)
pnpm --filter @shareengine/web dev   # Terminal 2: Start Vite web client (:5173)
```

For cross-device LAN testing (HTTPS required for WebRTC/OPFS on non-localhost IPs):

```bash
mkcert -install
mkcert -cert-file cert.pem -key-file key.pem localhost 127.0.0.1 <YOUR_LAN_IP>
SE_BIND=0.0.0.0:8787 SE_ALLOWED_ORIGINS=https://<YOUR_LAN_IP>:5173 cargo run -p signal
SE_DEV_TLS_CERT=cert.pem SE_DEV_TLS_KEY=key.pem pnpm --filter @shareengine/web dev -- --host 0.0.0.0
```

### 2. Native Rust Binaries (`apps/turbo` & `apps/signal`)

```bash
cargo build --release -p turbo -p signal
# Run Turbo helper with opt-in One-Sided LAN listener:
./target/release/shareengine-turbo --port 47821 --lan-http
```

### 3. Browser Extension (`apps/extension`)

```bash
pnpm --filter @shareengine/extension build
```

- **Chrome / Edge:** Load unpacked from `apps/extension/dist/chrome`.
- **Firefox:** Load temporary add-on from `apps/extension/dist/firefox/manifest.json`.

---

## Contributing

Contributions are welcome! Before opening a pull request, please ensure all project quality and bundle gates stay green:

```bash
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm lint
pnpm typecheck
pnpm test
pnpm check:contrast
pnpm build
pnpm check:budgets
pnpm test:e2e
pnpm test:lighthouse
```

See [`AGENTS.md`](AGENTS.md), [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md), and [`docs/DECISIONS.md`](docs/DECISIONS.md) for engineering invariants, threat model, and architectural decision records.

---

## License

ShareEngine is open-source software licensed under the **[Apache License, Version 2.0](LICENSE)**.
