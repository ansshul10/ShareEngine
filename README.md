<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/hero-light.svg" />
  <img alt="ShareEngine v2.0.0 — Zero-Storage P2P and QUIC Encrypted File Transfer Engine" src=".github/assets/hero-light.svg" width="100%" />
</picture>

<br /><br />

![Version](https://img.shields.io/badge/VERSION-v2.0.0-F86939?style=flat-square&labelColor=111111)
![Backend](https://img.shields.io/badge/BACKEND-RUST_%2B_AXUM_%2B_QUIC-39393b?style=flat-square&labelColor=111111)
![Frontend](https://img.shields.io/badge/FRONTEND-SVELTEKIT_%2B_CF_PAGES-39393b?style=flat-square&labelColor=111111)
![Crypto](https://img.shields.io/badge/CRYPTO-ML--KEM--768_%2B_AES--256--GCM-F86939?style=flat-square&labelColor=111111)
![Storage](https://img.shields.io/badge/STORAGE-ZERO_BYTES_ON_DISK-007d48?style=flat-square&labelColor=111111)

<br />

**UNLIMITED FILE SIZE. ZERO SERVER STORAGE. ZERO ACCOUNTS. ZERO TRACKING.**

Direct peer-to-peer and zero-copy QUIC / WebSocket file streaming behind an instant **6-digit PIN**, **QR code**, or **same-network LAN Radar** — end-to-end encrypted in browser Web Workers with **ML-KEM-768 + AES-256-GCM** and **BLAKE3** streaming verification.

[Architecture](docs/ARCHITECTURE.md) · [Design System](docs/DESIGN_SYSTEM.md) · [Deployment Runbook](docs/DEPLOYMENT.md) · [Build Changelog](docs/PROGRESS.md)

</div>

---

## Core Architecture

ShareEngine keeps **0 bytes of user payloads on disk** and **0 encryption keys on the server**. A tiny Rust signaling core (`axum` + `DashMap`) coordinates ephemeral 6-digit PIN rooms while browsers stream encrypted binary frames directly to disk via Web Workers.

```text
SENDER BROWSER (Client-Side Zero-Knowledge)                      RECEIVER BROWSER (Zero-RAM Disk Writer)
┌──────────────────────────────────────────┐                     ┌──────────────────────────────────────────┐
│  URL #hash Key (never leaves device)     │                     │  URL #hash + ML-KEM-768 Decapsulation    │
│  ├── mlkem (FIPS 203 ML-KEM-768 + HKDF)  │                     │  ├── decrypt.worker -> fflate inflate    │
│  ├── transfer.worker.ts (64KB–512KB)     │                     │  ├── BLAKE3 streaming integrity check    │
│  ├── encrypt.worker.ts (AES-256-GCM)     │                     │  └── 4-Tier Disk Saver:                  │
│  └── zip.worker.ts (On-the-fly folders)  │                     │      FS Access -> OPFS -> SW -> Blob     │
└────────────────────┬─────────────────────┘                     └────────────────────▲─────────────────────┘
                     │                                                                │
                     │        MODE 1 & 2: DIRECT LAN / 4x RTCDataChannel P2P          │
                     └────────────────────────────────────────────────────────────────┘
                     │               (0 File Bytes Touch Server)                      ▲
                     │                                                                │
                     │        MODE 3: STEALTH RELAY (HIDE MY IP / Firewall Fallback)  │
                     ▼                                                                │
         ┌────────────────────────────────────────────────────────────────────────────┴────┐
         │   RUST SIGNALING & ZERO-COPY RELAY (Oracle Cloud ARM + Caddy + 9.5 TB Guard)    │
         │   • POST /api/room (6-digit PIN, Dead-Man's Switch TTL & max_downloads)         │
         │   • GET  /api/ice  (STUN + HMAC coturn / Cloudflare Calls TURN fallback)        │
         │   • GET  /ws/{pin} & /wt/{pin} (Zero-copy bytes::Bytes WS / HTTP/3 QUIC)        │
         │   • GET  /ws/nearby (Same-network IP group LAN radar & 1-click invites)         │
         │   • AtomicU64 9.5 TB/mo hard cap + usage.json persistence (60s & SIGTERM)       │
         └─────────────────────────────────────────────────────────────────────────────────┘
```

---

## v2.0.0 Feature Breakdown

### Three-Mode Smart Routing

ShareEngine automatically upgrades peers to the fastest zero-cost path available, or forces complete IP masking when **HIDE MY IP** is toggled on.

| Route | Trigger Condition | Data Path & Concurrency | Server Exposure |
|---|---|---|---|
| **1. Local LAN** | Peers share network + ICE `host` candidate | Direct Wi-Fi / Gigabit Ethernet over `4` parallel `RTCDataChannel`s (`64 KB -> 512 KB`) | `0` file bytes, `0%` internet egress |
| **2. Direct WebRTC P2P** | Cross-network peers (default mode) | STUN (`GET /api/ice`) + optional TURN fallback, `4` parallel `RTCDataChannel`s (`256 KB`) | Ephemeral JSON SDP/ICE signaling only |
| **3. Stealth Rust Relay** | **HIDE MY IP** enabled, or 5s P2P fallback | Dual-stack HTTP/3 QUIC WebTransport (`/wt/{pin}`) or WebSocket (`/ws/{pin}`) via `bytes::Bytes` | `0%` peer IP leak; counted against `9.5 TB` monthly cap |

### Zero-Break Background Engine & 4-Tier Direct-to-Disk Saver

Browser tabs normally throttle `setInterval` timers or run out of RAM on multi-gigabyte downloads. ShareEngine prevents both:

| Subsystem | Implementation (`frontend/src/lib/`) | Behavior |
|---|---|---|
| **Worker Transfer Loop** | `workers/transfer.worker.ts` | Executes adaptive file slicing, optional `fflate` level-1 compression, `AES-256-GCM` encryption, and token-bucket rate limiting completely off the main thread. |
| **Tab Lock & Auto-Resume** | `engine/keepalive.ts`, `engine/wakelock.ts` | Holds `navigator.locks` (`shareengine-active-transfer`), engages Screen Wake Lock, detects `visibilitychange` pauses for `<1s` recovery, and supports opt-in silent PCM `MediaSession` mobile keep-alive. |
| **Tier 1 — FS Access API** | `engine/saver.ts` (`fs-access`) | Streams decrypted plaintext directly into the user-picked file (`showSaveFilePicker`) or folder (`showDirectoryPicker`) in Chromium desktop browsers. |
| **Tier 2 — OPFS Staging** | `workers/opfs.worker.ts` (`opfs-staging`) | Streams `10 GB+` files straight onto the Origin Private File System via `FileSystemSyncAccessHandle` in Safari, iOS, Firefox, and Android Chrome with flat RAM usage. |
| **Tier 3 — SW Stream** | `static/sw.js` (`sw-stream`) | Pipes chunks through a Service Worker `ReadableStream` synchronized by a `MessageChannel` registration ACK handshake (`60s` unclaimed cleanup). |
| **Tier 4 — Blob Fallback** | `engine/saver.ts` (`blob-fallback`) | Final compatibility fallback for restricted WebViews (displays RAM safeguard alert above `500 MB`). |

<details>
<summary><strong>v2.0.0 Power &amp; Viral Capabilities (Swarm Mesh, Selective Queue, E2EE Clipboard, QR Scanner, Dead-Man's Switch)</strong></summary>

<br />

| Capability | Files | What It Does |
|---|---|---|
| **True P2P Swarm Mesh** | `engine/swarm.ts`, `backend/src/relay.rs` | Broadcasts 1-to-Many simultaneously while receivers connect to each other over WebRTC mesh, exchanging `have_chunk` / `request_chunk` bitfield gossip every `250ms` with bounded cache and 3s gap recovery. |
| **Multi-File Queue + Selective Download** | `engine/relay.ts`, `stores/room.svelte.ts` | Dropping 2+ files defaults to **Queue Mode** with receiver per-file checkboxes and serialized `file_ready` transitions, or toggles to a single-stream **ZIP** archive. |
| **On-the-Fly Folder `.zip` Streaming** | `workers/zip.worker.ts`, `engine/chunker.ts` | Recursively reads dropped folders and streams an encrypted `.zip` chunk-by-chunk using `fflate` without materializing the archive in RAM. |
| **Live 2-Way E2EE Clipboard** | `engine/relay.ts`, `routes/+page.svelte` | `TEXT SYNC` room shares live bidirectional AES-GCM encrypted scratchpad edits (`<= 1 MB`) with one-tap `COPY` and `CLEAR & BURN`. |
| **Pause/Resume & Speed Limiter** | `engine/chunker.ts`, `workers/transfer.worker.ts` | Pauses/resumes mid-stream without tearing down peer channels while keeping `55s` heartbeats alive, and throttles bandwidth across `UNLIMITED`, `25`, `10`, `5`, and `2 MB/s`. |
| **Mobile QR Camera Scanner** | `components/mobile/MobileQrScanner.svelte` | Native `BarcodeDetector` with `jsqr` software fallback (`Permissions-Policy: camera=(self)` in `_headers`) for one-tap PIN + `#hash` capture. |
| **Dead-Man's Switch** | `backend/src/{config,state,signaling}.rs` | Server-enforced expiry presets (`5m`, `15m`, `1h` within `300s–3600s`) and download ceilings (`1`, `5`, `25`, `500` max) broadcasting `room_destroyed` on trigger, plus Burn-After-Read (`max_downloads = 1`). |
| **Live MSE Media Preview** | `engine/preview.ts` | Streams sequential decrypted media chunks directly into `MediaSource` / `SourceBuffer` for instant audio/video preview while downloading. |
| **Local-Only Transfer Receipts** | `stores/history.svelte.ts`, `shared/ReceiptsPanel.svelte` | Persists device-local metadata receipts (filename, byte size, route, BLAKE3 verification state) while strictly excluding PINs, URLs, `#hash` keys, passwords, and contents. |
| **PWA + OS Share Target** | `static/{manifest.json,sw.js}`, `+layout.svelte` | Installable Progressive Web App intercepting `POST /share-target` payloads from the OS native share sheet on Android and Desktop. |

</details>

<details>
<summary><strong>Dual-Shell Editorial UI &amp; Zero-FOUC Light/Dark System</strong></summary>

<br />

- **Strict Shell Separation (`stores/viewport.svelte.ts` at `768px`):** Desktop (`>= 768px`) mounts `DesktopShell.svelte` with a `36px` Signal Orange telemetry utility bar, `56px` hairline navbar, and asymmetric 2-column specification workspace. Mobile (`< 768px`) mounts `MobileShell.svelte` with `MobileHeader.svelte`, full-width `48px` touch targets, and a fixed `MobileBottomBar.svelte` (`SEND`, `RECEIVE`, `NEARBY`, `TEXT`).
- **Nike Editorial Monochrome + `#F86939` Signal Orange:** Built exclusively on `0px` card geometry, `1px` hairlines (`#cacacb` / `#39393b`), `30px–9999px` pill controls, `Bebas Neue` display typography + `Inter` (`400`/`500`) UI copy + `tabular-nums` live metrics, with zero gradients or drop shadows.
- **Zero-FOUC Theme Engine & QR Scannability Guard:** `app.html` resolves `'system' | 'light' | 'dark'` before first paint (`localStorage` `'shareengine-theme'`), while `PinDisplay.svelte` locks QR codes inside a flat `#ffffff` quiet zone with `#111111` modules across both themes so mobile cameras always scan reliably.

</details>

---

## Security & Cryptography Spec Sheet

| Specification | Implementation in ShareEngine `v2.0.0` |
|---|---|
| **Symmetric Cipher** | `AES-256-GCM` with 12-byte unique IV (`[4-byte Uint32BE chunkIndex \|\| 8-byte CSPRNG salt]`) and 4-byte `chunkIndex` AAD binding to block replay and chunk reordering attacks. |
| **PQ Key Exchange** | Optional/default **FIPS 203 `ML-KEM-768`** (`mlkem`) receiver keypair encapsulated by sender and combined with URL `#hash` key material via `HKDF-SHA256` (`salt: shareengine-v2-pq:<pin>`, `info: aes-256-gcm-hybrid-v2`). |
| **Password KDF** | Optional room password derives a 256-bit wrapping key via **`PBKDF2-SHA256`** (`100,000` iterations, 16-byte random salt over `${password}:${urlHashKey}`) before wrapping the 32-byte random master key. |
| **Integrity & Compression** | Incremental **BLAKE3-256** (`hash-wasm`) computed across plaintext stream on both ends (`VERIFIED · BLAKE3` / `MISMATCH`); smart `fflate` level-1 deflate (`0x01` flag) skips already-compressed media/archives (`.mp4`, `.zip`, `.jpg`, `.png`, `.7z`, `.zst`, `.pdf`). |
| **Key Isolation** | 256-bit URL `#hash` master key is generated via `crypto.subtle` and kept exclusively in the client URL fragment — never included in HTTP requests, QR server payloads, or WebSocket JSON messages. |
| **Relay Memory & Cap** | In-memory `DashMap` room registry only (`0` bytes on disk); `bytes::Bytes` zero-copy frame forwarding; `AtomicU64` enforces **9.5 TB** (`9,500,000,000,000` bytes) monthly cap persisted every `60s` + `SIGINT`/`SIGTERM` in `usage.json`. |
| **IP & Rate Protection** | Direct P2P / LAN by default; **HIDE MY IP** masks peer IPs via Rust Stealth Relay; `tower_governor` per-IP token buckets on `/api/room` (`2/s`), `/api/ice` (`2/s`), `/ws/{pin}` (`3/s`), `/ws/nearby` (`2/s`), `/wt/{pin}`, and `/api/stats` (`1/s`). |

---

## Tech Stack & Project Structure

- **Backend:** Rust 2021 (`axum 0.8`, `tokio 1`, `dashmap 6`, `bytes 1`, `tower_governor 0.8`, `tower-http 0.6`, `wtransport 0.7`, `hmac-sha1`, `reqwest`)
- **Frontend:** SvelteKit 3 / Svelte 5 Runes, TypeScript 6, Vite 8, `@sveltejs/adapter-cloudflare`, `mlkem`, `hash-wasm`, `fflate`, `jsqr`, `qrcode`

```text
ShareEngine/
├── .github/assets/                      # Theme-adaptive animated SVG heroes (hero-dark.svg / hero-light.svg)
├── .cursorrules                         # Architectural, security, and Anti-AI-UI design guardrails
├── .gitignore                           # Excludes backend/target/, node_modules/, .svelte-kit/, .env*, *.key, usage.json*
├── backend/                             # Rust signaling + HTTP/3 QUIC / WebSocket zero-copy Stealth Relay
│   ├── Cargo.toml                       # shareengine-backend v2.0.0
│   └── src/
│       ├── config.rs                    # Env config, 9.5 TB cap, WT_PORT, TURN, TTL, grace period
│       ├── state.rs                     # DashMap room & LAN registry, AtomicU64 counter + usage.json persistence
│       ├── middleware.rs                # Env-gated CORS, per-IP tower_governor limiters, forwarded IP parsing
│       ├── signaling.rs                 # POST /api/room, GET /api/ice STUN/TURN, /ws/nearby radar, ControlMessage
│       ├── relay.rs                     # Zero-copy WS /ws/{pin} forwarder, Swarm fanout, grace resume, burn-after-read
│       ├── webtransport.rs              # Optional wtransport HTTP/3 QUIC /wt/{pin} stealth relay session bridge
│       └── main.rs                      # Axum router, 2s room reaper, 60s usage flusher, graceful shutdown, 14 tests
├── frontend/                            # SvelteKit + Cloudflare Pages static/edge bundle (v2.0.0)
│   ├── package.json
│   ├── _headers                         # CSP/nosniff/DENY/Referrer-Policy, camera=(self), sw.js no-store
│   ├── wrangler.jsonc                   # Cloudflare Pages config
│   ├── static/                          # manifest.json (PWA Share Target), sw.js (ReadableStream + PWA), icon.svg
│   └── src/
│       ├── app.html / app.css           # Zero-FOUC theme script, Bebas Neue + Inter, Light/Dark semantic tokens
│       ├── routes/                      # +layout.svelte, +page.svelte, [pin], /privacy, /terms, /security, /faq, /abuse
│       └── lib/
│           ├── config.ts                # Centralized VITE_API_URL / VITE_WS_URL / VITE_WT_URL resolution
│           ├── stores/                  # viewport, room, transfer, nearby, theme, history (Svelte 5 runes)
│           ├── engine/                  # crypto, chunker, webrtc, transport, relay, saver, swarm, keepalive, preview, wakelock
│           ├── workers/                 # transfer.worker.ts, encrypt.worker.ts, opfs.worker.ts, zip.worker.ts
│           └── components/
│               ├── desktop/             # DesktopShell, DesktopNav, DesktopDropZone, DesktopTransferPanel, DesktopFooter
│               ├── mobile/              # MobileShell, MobileHeader, MobileBottomBar, MobileDropSheet, MobileTransferCard, MobileQrScanner, MobileFooter
│               └── shared/              # PinDisplay (QR guard), ProgressBar, PillButton, RouteBadge, UtilityBar, ReceiptsPanel, etc.
├── deploy/                              # Oracle Cloud Ubuntu ARM provisioning (Caddyfile, systemd, setup-oracle.sh, .env)
└── docs/                                # ARCHITECTURE.md, DESIGN_SYSTEM.md, DEPLOYMENT.md, PROGRESS.md
```

---

## Quick Start (Local Development)

### Prerequisites
- **Rust** (`rustup` stable toolchain, 1.75+)
- **Node.js** `20+` and `npm`

### 1. Start the Rust Signaling & Relay Backend (`:8080`)

```bash
cd backend
cargo test
cargo run
```

The backend listens on `http://0.0.0.0:8080` (`/health`, `/api/room`, `/api/ice`, `/ws/{pin}`, `/ws/nearby`). Development CORS allows `localhost` / `127.0.0.1` automatically when `ALLOWED_ORIGIN` is unset or `ENV=development`.

### 2. Start the SvelteKit Frontend (`:5173`)

```bash
cd frontend
cp .env.example .env
npm install
npm run dev
```

Open `http://localhost:5173`. Run typechecking and production build verification anytime with:

```bash
cd frontend
npm run check
npm run build
```

---

## Production Deployment

ShareEngine pairs a **zero-cost Cloudflare Pages edge frontend** with a **single Oracle Cloud Always Free ARM VM** running Rust + Caddy + `vnStat` behind the **9.5 TB/month** egress circuit breaker.

### 1. Backend — Oracle Cloud Ubuntu ARM + Caddy (`api.yourdomain.com`)
- **Point DNS `A` record** for `api.yourdomain.com` to your Oracle public IP with **Cloudflare Proxy OFF (Grey Cloud)** so WebSocket streams, `X-Forwarded-For` client IPs, and HTTP/3 UDP traffic bypass edge buffering and body-size limits.
- Open **TCP `80`, TCP `443`, and UDP `443`** (plus optional **UDP `8443`** if enabling `WT_ENABLED=true`) in OCI VCN Security List.
- Run the automated Ubuntu ARM setup script on your instance:
  ```bash
  sudo git clone https://github.com/ansshul10/ShareEngine.git /opt/shareengine
  cd /opt/shareengine
  sudo bash deploy/setup-oracle.sh
  ```
- Configure `/opt/shareengine/.env` (`ENV=production`, `ALLOWED_ORIGIN`, `ADMIN_TOKEN`, `USAGE_FILE_PATH=/var/lib/shareengine/usage.json`, optional TURN credentials) and `/etc/caddy/Caddyfile` (`flush_interval -1`).
- Monitor live 9.5 TB headroom via `vnstat -m` or `GET /api/stats` (`Authorization: Bearer <ADMIN_TOKEN>`).

### 2. Frontend — Cloudflare Workers (`yourdomain.com`)
- Import the Git repository in **Cloudflare Workers & Pages → Create** (`Project name`: `shareengine`, `Root directory`: `frontend`, `Build command`: `npm run build`, `Deploy command`: `npx wrangler deploy`).
- Configured via [frontend/wrangler.jsonc](frontend/wrangler.jsonc) (`main: .svelte-kit/cloudflare/_worker.js`, `assets.directory: .svelte-kit/cloudflare`, `assets.binding: ASSETS`).
- Set Production Build/Environment Variables:
  - `NODE_VERSION=22`
  - `VITE_API_URL=https://api.yourdomain.com`
  - `VITE_WS_URL=wss://api.yourdomain.com`
  - Optional `VITE_WT_URL=https://api.yourdomain.com:8443` (when HTTP/3 WebTransport is active)
- `frontend/_headers` automatically attaches `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: camera=(self)`, and `sw.js` `no-store` directives.

For complete firewall steps, systemd hardening flags, DuckDNS notes, and OCI budget alerts, read **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**.

---

<div align="center">

**ZERO STORAGE. ZERO ACCOUNTS. ZERO TRACKING.**

Built with Rust, SvelteKit, WebRTC, and Web Crypto.

</div>