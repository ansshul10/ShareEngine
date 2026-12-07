# ShareEngine — System Architecture Blueprint

> **Edition:** Version 2.2.0 (World-Record Speed Engine)
> **Core Principle:** Zero-storage, zero-IP-leak option, post-quantum hybrid end-to-end encrypted, zero-copy AAD wire framing, multi-PC WebRTC striping, HTTP/3 BBR WebTransport & multi-lane WebSocket streaming.

---

## 1. Tech Stack

| Layer | Technology | Hosting / Target | Purpose |
|---|---|---|---|
| **Frontend** | SvelteKit + TypeScript (Svelte 5 Runes) | Cloudflare Pages (`@sveltejs/adapter-cloudflare`) | Dual Desktop/Mobile UI shells, Web Crypto E2EE (v2.2 AAD framing), ML-KEM-768 PQ Hybrid, multi-PC WebRTC & Relay engine |
| **Off-Main-Thread Workers** | Web Workers (`transfer.worker.ts`, `encrypt.worker.ts`, `relay-rx.worker.ts`, `zip.worker.ts`, `opfs.worker.ts`) | Browser Client | Multi-core `File.slice` AES-GCM pool, off-main-thread 4-stream WT / 3-lane WS RX & TX sockets, `MessagePort` random-offset OPFS I/O, parallel 4 MB slab BLAKE3, on-the-fly ZIP |
| **Direct-to-Disk Saver** | 4-Tier Adaptive (`showSaveFilePicker` -> `OPFS SyncAccessHandle` out-of-order seek -> `sw.js` ReadableStream -> Blob) | Browser Client | Direct decrypt-worker -> OPFS `at: byteOffset` zero-main-thread disk streaming across Chrome, Edge, Safari/iOS, Firefox & Android |
| **Backend** | Rust + Axum + Tokio + `wtransport` (`quinn` BBR) | Oracle Cloud ARM (Always Free) | Ephemeral 6-digit PIN rooms, Smart TURN (`/api/ice`), LAN radar, `socket2`-tuned zero-copy multi-lane (`?lane=0..4`) WS & BBR WebTransport vectored relay |
| **Concurrency & Protection** | `DashMap`, `arc_swap::ArcSwap`, `AtomicU64`, `bytes::Bytes`, `tower_governor` | Rust Backend | Lock-free rooms & fanout snapshots, coarse `AtomicU64` clock, 9.5 TB monthly egress guard, zero-copy forwarding, per-IP rate limiting |

---

## 2. Three-Mode Smart Routing Engine

ShareEngine automatically selects or falls back across three transport modes based on network topology and user Stealth preference:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                        SMART ROUTING DECISION                           │
├───────────────────┬──────────────────────────┬──────────────────────────┤
│  1. LOCAL LAN     │  2. DIRECT WebRTC P2P    │  3. STEALTH RUST RELAY   │
│  (AirDrop Style)  │  (0 Server Cost)         │  (0% IP Leak / Firewall) │
├───────────────────┼──────────────────────────┼──────────────────────────┤
│ Same subnet /     │ Cross-network peers      │ Stealth toggle ON, or    │
│ local ICE host    │ via STUN + RTCDataChannel│ strict symmetric NAT /   │
│ candidate match   │                          │ corporate firewall       │
│                   │                          │                          │
│ Backend role:     │ Backend role:            │ Backend role:            │
│ LAN peer radar &  │ Ephemeral SDP/ICE        │ Zero-copy bytes::Bytes   │
│ PIN signaling     │ signaling only           │ WS/WebTransport pipe     │
└───────────────────┴──────────────────────────┴──────────────────────────┘
```

1. **Mode 1 — Local LAN (AirDrop Style):** Devices sharing the same public IP / local discovery group register with the backend's in-memory LAN radar (`DashMap`) and connect over local WebRTC host candidates at full Wi-Fi / Gigabit Ethernet speeds.
2. **Mode 2 — Direct WebRTC P2P:** Default internet mode when Stealth Mode is off. Uses `RTCDataChannel` directly between peers. The Rust backend handles only tiny JSON SDP/ICE signaling messages (`0` file bytes touch the server).
3. **Mode 3 — Stealth Rust Relay:** Activated manually ("Stealth Mode" — masks peer IP addresses completely from each other) or automatically as a firewall/symmetric-NAT fallback. Streams encrypted binary chunks over WebSocket / WebTransport through Rust using `bytes::Bytes` zero-copy frame forwarding.

---

## 3. Cryptographic & Integrity Pipeline (E2EE)

- **Key Isolation via URL `#hash`:**
  - Every transfer room generates a fresh **256-bit AES-GCM** key on the sender's device via the Web Crypto API.
  - The base64url key lives **only in the URL `#hash` fragment** (e.g., `https://shareengine.app/482910#<key>`).
  - Browsers never transmit URL `#hash` fragments in HTTP requests, and ShareEngine NEVER sends the key inside WebSocket/signaling messages.
- **Optional Secondary & Post-Quantum Protections:**
  - **Post-Quantum Hybrid (`mlkem`):** Receiver negotiates an ephemeral FIPS 203 **ML-KEM-768** keypair mixed via `HKDF-SHA256` with URL `#hash` (+ PBKDF2 password key if locked) before chunk `0` leaves the sender.
  - **Room Password:** PBKDF2 / HKDF key derivation mixed with the URL key when user sets a passcode.
  - **Dead-Man's Switch TTL & Max Downloads:** Custom server-enforced room expiry (`5m`, `15m`, `1h`) and automatic self-destruct download caps (`1`, `5`, `25`, `∞`).
  - **Burn-After-Read:** Room immediately self-destructs and invalidates on the backend once all connected receivers complete download #1.
- **Off-Main-Thread Worker Pipeline (`wireFrame.ts`, `encrypt.worker.ts`, `transfer.worker.ts`):**
  1. Multi-core `File.slice` dispatch (`chunkIndex`, `byteOffset`, `length`) across `2–4` mobile / `2–8` desktop workers with zero cross-worker plaintext copies.
  2. **Smart Compression:** Level-1 `fflate` deflate on compressible data off-LAN, auto-skipped cleanly for media/archives and all `LOCAL LAN` transfers.
  3. **Zero-Copy v2.2 AAD + AES-256-GCM Framing (`21B` header + ciphertext):** `[0..4]` `chunkIndex`, `[4..12]` `byteOffset` (`BigUint64BE`), `[12]` `flags`, `[13..21]` `ivSalt`, with `13B` AAD (`chunkIndex || byteOffset || flags`) and `12B` IV (`chunkIndex || ivSalt`) — eliminating pre-encrypt flag-prepend copies and post-decrypt raw strip copies.
  4. **Parallel BLAKE3 Integrity:** Dedicated `workers[0]` hashes `4 MB` source slabs concurrently with encryption on send; OPFS direct-seek receives perform a `4 MB` sequential `syncHandle.read()` BLAKE3 sweep in `opfs.worker.ts` before close.

---

## 4. Adaptive Chunking, Backpressure & Disk Streaming

- **Adaptive Chunk Slicing (`chunker.ts`):** Dynamically scales chunk sizes between **64 KB** (low-latency / constrained networks / initial ramp-up) and **512 KB** (high-throughput LAN/fiber pipelines) based on throughput and RTT.
- **DataChannel & Socket Backpressure:** Monitors `RTCDataChannel.bufferedAmount` (e.g., pausing above high-water mark `bufferedAmountLowThreshold`) and WebSocket `bufferedAmount` to prevent browser tab OOM crashes during multi-GB uploads.
- **Direct-to-Disk Receiving (`saver.ts` + `opfs.worker.ts`):**
  - Tier 1 (`fs-access`): **File System Access API** (`showSaveFilePicker()` / `showDirectoryPicker()` for batch queues) writes chunks straight to disk.
  - Tier 2 (`opfs-staging`): **Origin Private File System (OPFS)** via Worker `createSyncAccessHandle()` (or `createWritable()`) streams directly on disk with zero RAM across Safari, iOS, Firefox, and Android Chrome.
  - Tier 3 (`sw-stream`): Service Worker (`static/sw.js`) `ReadableStream` download bridge with `MessageChannel` handshake ACK.
  - Tier 4 (`blob-fallback`): Final compatibility buffer fallback.
- **Background & Mobile Execution (`transfer.worker.ts` + `keepalive.ts`):**
  - Worker-based slicing/encryption loop + `navigator.locks.request('shareengine-active-transfer')` + `visibilitychange` instant auto-recovery prevent minimized/background tab throttling.
  - Opt-in Mobile Keep-Alive engages silent PCM `<audio>` + `MediaSession` metadata when users switch apps on iOS/Android to copy a PIN/link.
- **Multi-File Queue vs Zip (`relay.ts`):**
  - Selecting 2+ files defaults to **Queue Mode** (allowing receivers to selectively check/download individual files over the same E2EE room) or toggles to single-stream **On-the-Fly ZIP**.
- **Pause/Resume & Bandwidth Throttler (`chunker.ts` + `transfer.worker.ts`):**
  - Live `PAUSE` / `RESUME` controls without dropping peer connections plus token-bucket speed caps (`UNLIMITED`, `25`, `10`, `5`, `2 MB/s`).
- **Live 2-Way E2EE Clipboard & Local Transfer Receipts (`history.svelte.ts`):**
  - Real-time bidirectional encrypted scratchpad with `COPY` & `CLEAR & BURN` (`<= 1 MB`), plus privacy-preserving local metadata receipts (never saving PINs, URLs, `#hash` keys, passwords, or contents) and camera QR scanner (`MobileQrScanner.svelte`).

---

## 5. Advanced Client Capabilities (Hybrid V1)

- **On-the-Fly Folder Zip (`zip.worker.ts`):** Dropping a folder recursively reads entries and streams an uncompressed/deflated ZIP archive chunk-by-chunk without buffering the full archive in memory.
- **1-to-Many Swarm Mode (`swarm.ts`):** Broadcasts a single file stream simultaneously to multiple connected receivers with independent peer backpressure queues.
- **Instant Text / Clipboard Sync:** Ephemeral E2EE text channel sharing the same 6-digit PIN room for snippets, URLs, and credentials.
- **Screen Wake Lock (`wakelock.ts`):** Prevents mobile/laptop screens from sleeping mid-transfer via `navigator.wakeLock.request('screen')`.
- **PWA + OS Share Target (`manifest.json` + `sw.js`):** Installable Progressive Web App that registers as a native OS Share Target on Android/Desktop so users can share files directly into ShareEngine from any app.

---

## 6. Rust Backend Architecture & The 9.5 TB Hard Cap

### Zero Storage Guarantee
- No database, no S3, no temporary files on disk.
- All rooms exist solely in an in-memory concurrent `DashMap<String, RoomState>` keyed by 6-digit PIN.
- Inactive or expired rooms are swept automatically via background Tokio TTL tasks.

### 9.5 TB Monthly Outbound Hard Cap (Critical Guardrail)
Oracle Cloud Always Free provides **10 TB/month** outbound data transfer. To guarantee zero overage charges:
- **Hard Cap Constant:** `9_500_000_000_000` bytes (**9.5 TB**, leaving a 500 GB safety margin for signaling, headers, and OS overhead).
- **Atomic Counter:** A global `AtomicU64` (`outbound_bytes`) increments atomically (`fetch_add(..., Ordering::Relaxed)`) on every relayed frame before forwarding.
- **Monthly Reset / Enforcement:** When `outbound_bytes >= MAX_MONTHLY_OUTBOUND_BYTES`, the Stealth Relay refuses new relay streams (`503 Service Unavailable` / relay-cap status code) and cleanly degrades clients to Direct WebRTC P2P / Local LAN signaling only (which incurs near-zero egress).
- Monthly counter resets on a UTC monthly schedule tracked in memory (`config.rs` / `state.rs`).

### Rate Limiting & Abuse Guards
- `tower_governor` per-IP token-bucket rate limiting on HTTP room creation and WebSocket upgrade routes.
- Maximum concurrent rooms, max peers per room, and strict WebSocket frame size limits (`<= 1 MiB` per binary message).

---

## 7. Dedicated Dual-Shell UI Architecture

ShareEngine enforces two completely independent UI shells driven by `src/lib/stores/viewport.svelte.ts` (breakpoint `768px`):
- **Desktop (`>= 768px`) -> `DesktopShell.svelte`:**
  - `36px` `#F86939` Signal Orange utility bar with `#111111` ink text (System status, Stealth Mode toggle/indicator, LAN radar peer count).
  - `56px` `#ffffff` primary nav with `inset 0 -1px 0 #e5e5e5` bottom hairline (`SHAREENGINE` left, `SEND · RECEIVE · TEXT SYNC` center, connection badge right).
  - `1440px` max-width asymmetric 2-column workspace: Drop Zone / Active Room (left) + Live Telemetry & Security Controls (right).
- **Mobile (`< 768px`) -> `MobileShell.svelte`:**
  - Native-app ergonomics: `52px` compact top header (`SHAREENGINE` + Stealth status dot).
  - Full-width stacked workspace with `48px` minimum touch targets.
  - Fixed bottom navigation bar (`SEND`, `RECEIVE`, `NEARBY`, `TEXT`) with `1px solid #cacacb` top hairline and `#111111` active indicator.

---

## 8. Canonical Monorepo File Tree

```text
shareengine/
├── .cursorrules                        # AI hard rules (auto-loaded by IDE)
├── docs/
│   ├── ARCHITECTURE.md                 # Complete system blueprint & constraints
│   ├── DESIGN_SYSTEM.md                # Nike Monochrome + #F86939 Orange tokens
│   └── PROGRESS.md                     # Live phase tracker & changelog
│
├── backend/                            # Rust (Oracle Cloud ARM)
│   ├── Cargo.toml                      # axum, tokio, dashmap, bytes, tower_governor, serde
│   └── src/
│       ├── main.rs                     # Server bootstrap, CORS, routes, WebTransport spawn, graceful shutdown
│       ├── config.rs                   # Env vars, 9.5 TB cap, WT_PORT, TURN/TTL settings
│       ├── state.rs                    # DashMap rooms, WireMessage, AtomicU64 outbound byte counter + usage.json
│       ├── signaling.rs                # 6-digit PIN rooms, /api/ice TURN fallback, WebRTC SDP/ICE, LAN discovery
│       ├── relay.rs                    # Zero-copy WebSocket / WebTransport frame forwarder & bidirectional text sync
│       ├── webtransport.rs             # HTTP/3 QUIC WebTransport /wt/{pin} framed relay server
│       └── middleware.rs               # Per-IP rate limiting & connection guards
│
└── frontend/                           # SvelteKit + TypeScript (Cloudflare Pages)
    ├── package.json
    ├── _headers                        # Security headers + camera=(self) Permission-Policy
    ├── vite.config.ts
    ├── static/
    │   ├── manifest.json               # PWA + OS Share Target API
    │   └── sw.js                       # Service Worker (StreamSaver fallback + PWA)
    └── src/
        ├── app.html                    # Google Fonts (Bebas Neue + Inter) & meta
        ├── app.css                     # Exact CSS variables (Nike + #F86939 Orange)
        ├── lib/
        │   ├── stores/
        │   │   ├── viewport.svelte.ts  # Reactive Desktop vs Mobile detector
        │   │   ├── transfer.svelte.ts  # Global transfer state, pause, speed cap, queue progress
        │   │   ├── history.svelte.ts   # Privacy-preserving local transfer receipts
        │   │   └── room.svelte.ts      # Active PIN, QR, PQ status, TTL/max downloads, queue state
        │   ├── engine/
        │   │   ├── crypto.ts           # Web Crypto AES-GCM + ML-KEM-768 HKDF hybrid key exchange + worker pool ports
        │   │   ├── wireFrame.ts        # v2.2 21-byte zero-copy AAD header & compression-flag framing
        │   │   ├── chunker.ts          # TransferController, throttler, multi-core worker dispatch & micro-batch IPC
        │   │   ├── webrtc.ts           # Striped 2-3x RTCPeerConnection pool (pcIndex) + Local LAN/P2P DataChannels
        │   │   ├── transport.ts        # Dual-stack HTTP/3 WebTransport + WebSocket RelayWireSocket
        │   │   ├── relay.ts            # Unified v2.2 transport/PQ/Queue/Clipboard orchestration
        │   │   ├── saver.ts            # 4-Tier File System Access + OPFS out-of-order + Service Worker + Blob saver
        │   │   ├── keepalive.ts        # Web Locks API + opt-in Mobile MediaSession silent PCM keep-alive
        │   │   ├── swarm.ts            # 1-to-Many Swarm Mesh + 250ms have_chunk bitfield gossip
        │   │   └── wakelock.ts         # Screen Wake Lock API
        │   ├── workers/
        │   │   ├── transfer.worker.ts  # Off-main-thread multi-core slice coordinator, throttler, WT/WS TX lanes
        │   │   ├── encrypt.worker.ts   # Off-main-thread direct-slice AES-GCM, direct OPFS MessagePort & BLAKE3
        │   │   ├── relay-rx.worker.ts  # Off-main-thread 4-stream WT / 3-lane WS receiver data pump
        │   │   ├── opfs.worker.ts      # OPFS SyncAccessHandle random-offset write & 4 MB slab BLAKE3 verifier
        │   │   └── zip.worker.ts       # On-the-fly folder zip streaming
        │   └── components/
        │       ├── shared/             # Core atomic UI (PillButton, HairlineRow, PinInput, QR)
        │       ├── desktop/            # Dedicated Desktop UI
        │       │   ├── DesktopShell.svelte
        │       │   ├── DesktopNav.svelte
        │       │   ├── DesktopDropZone.svelte
        │       │   └── DesktopTransferPanel.svelte
        │       └── mobile/             # Dedicated Mobile UI (Native App Feel)
        │           ├── MobileShell.svelte
        │           ├── MobileHeader.svelte
        │           ├── MobileBottomBar.svelte
        │           ├── MobileDropSheet.svelte
        │           └── MobileTransferCard.svelte
        └── routes/
            ├── +layout.svelte          # Switches between DesktopShell & MobileShell
            ├── +page.svelte            # Home (Send / Receive / Nearby / Text Sync)
            └── [pin]/+page.svelte      # Receiver Download & Live Preview Screen
```

