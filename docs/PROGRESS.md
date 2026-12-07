# ShareEngine — Build Progress Tracker

> **Session Resume Protocol:** At the start of every new session, read:
> 1. `docs/ARCHITECTURE.md`
> 2. `docs/DESIGN_SYSTEM.md`
> 3. `docs/PROGRESS.md`
> Then execute the next pending phase cleanly without skipping deliverables.

---

## Phase Overview

- [x] **Phase 0: Foundation & Context Lock**
- [x] **Phase 1: Rust Relay Backend + Live E2EE File Transfer**
- [x] **Phase 2: WebRTC P2P, Local LAN Radar, Web Workers & Auto-Resume**
- [x] **Phase 3: Smart Compression, BLAKE3 Integrity, Folder Zip & Optional Password**
- [x] **Phase 3.5: Complete Light & Dark Mode System (Semantic Tokens, Zero-FOUC, QR Guard, PWA Sync)**
- [x] **Phase 3.6: Legal, Security, FAQ Pages & Editorial Footer (`privacy`, `terms`, `security`, `faq`, `abuse`)**
- [x] **Phase 4: Power & Viral Capabilities (1-to-Many Swarm, Text Sync, Live Media Preview, PWA Share Target)**
- [x] **Phase 4 (Infrastructure) & Phase 5: Production Deployment, Hardening & Release Builds (`deploy/`, `docs/DEPLOYMENT.md`)**
- [x] **Phase 4.5: Pre-Launch Hardening (`v1.0.0-rc1` → `v1.0.0` Ready)**
- [x] **Version 2.0.0: Ultimate Global Engine Upgrade**
- [x] **Version 2.0.0 Production Hardening**
- [x] **Enterprise PWA Support (iOS, Android & Desktop)**
- [x] **Version 2.1.0: 10x Speed & Throughput Engine Upgrade**
- [x] **Version 2.2.0: World-Record Speed Engine**

---

## Phase 0: Foundation & Context Lock — `[x] Complete`

### Deliverables
- [x] Create `.cursorrules` with anti-AI-UI rules, architecture constraints, and mandatory `docs/` read protocol
- [x] Create `docs/ARCHITECTURE.md` locking tech stack, 3-mode routing, E2EE, chunking, and 9.5 TB cap
- [x] Create `docs/DESIGN_SYSTEM.md` locking Nike Monochrome + `#F86939` Signal Orange design system
- [x] Create `docs/PROGRESS.md` live phase tracker
- [x] Initialize `backend/` Rust crate (`axum` with `ws`, `tokio`, `dashmap`, `bytes`, `serde`, `serde_json`, `tower-http`, `tower_governor`, `tracing`, `tracing-subscriber`)
- [x] Implement compiling Rust `/health` endpoint returning `{ "status": "ok", "service": "shareengine" }`
- [x] Initialize `frontend/` SvelteKit + TypeScript project with Cloudflare adapter config
- [x] Configure `app.html` (`Bebas Neue` & `Inter`) and `app.css` exact CSS variables & utility classes
- [x] Build reactive `viewport.svelte.ts` (`< 768px` Mobile / `>= 768px` Desktop)
- [x] Build `DesktopShell.svelte`, `MobileShell.svelte`, and `+layout.svelte` switching cleanly
- [x] Build verification placeholder `+page.svelte` inside both shells (editorial `SHAREENGINE` hero, `#f5f5f5` drop zone, `#111111` primary pill CTA, `#F86939` signal status indicator)
- [x] Verify `cargo check` passes cleanly in `backend/` and `npm run dev` / `svelte-check` runs cleanly in `frontend/`

---

## Phase 1: Rust Relay Backend + Live E2EE File Transfer — `[x] Complete`
- [x] `backend/src/config.rs`: `PORT` (`8080`), `MAX_MONTHLY_BYTES` (`9_500_000_000_000` = 9.5 TB), `IDLE_TIMEOUT_SECS` (`600`), `ALLOWED_ORIGINS`
- [x] `backend/src/state.rs`: `AppState` with `DashMap<String, Arc<Room>>`, 6-digit numeric PIN generator, `AtomicU64` monthly outbound byte counter with UTC month rollover & idle room sweeper
- [x] `backend/src/middleware.rs`: Local + Cloudflare Pages CORS predicate & `tower_governor` per-IP rate limiting on `/api/room`
- [x] `backend/src/signaling.rs`: `POST /api/room` endpoint, `ControlMessage` protocol (metadata, peer_joined, ready_to_receive, eof, transfer_complete, WebRTC SDP/ICE placeholders)
- [x] `backend/src/relay.rs`: `GET /ws/{pin}?role=sender|receiver` zero-copy (`bytes::Bytes`) WebSocket forwarder, 9.5 TB cap enforcement (`MONTHLY_CAP_REACHED`), metadata replay for late-joining receivers, burn-after-read & disconnect cleanup
- [x] `backend/src/main.rs`: Router, background idle reaper, graceful shutdown, and integration tests (`cargo test` 2/2 passed)
- [x] `frontend/src/lib/engine/crypto.ts`: Web Crypto `AES-GCM 256` URL `#hash` key gen/import, `[4B chunkIndex][8B salt]` IV + AAD frame encryption/decryption
- [x] `frontend/src/lib/engine/chunker.ts`: Adaptive `128KB–256KB` `file.slice()` streaming with `ws.bufferedAmount` backpressure (2 MB high / 512 KB low water marks)
- [x] `frontend/src/lib/engine/saver.ts`: `window.showSaveFilePicker()` direct-to-disk `FileSystemWritableFileStream` + `Blob` fallback (`>500 MB` RAM warning)
- [x] `frontend/src/lib/engine/relay.ts`: WebSocket client with FIFO receiver decrypt/write queue, live `MB/s` speed & ETA tracking, and `checkBackendHealth()`
- [x] `frontend/src/lib/stores/room.svelte.ts` & `transfer.svelte.ts`: Reactive Svelte 5 runes stores
- [x] Shared atomic components (`PillButton.svelte` with `danger` variant, `PinDisplay.svelte` with 64px `Bebas Neue` PIN + Copy Link + SVG QR code, `ProgressBar.svelte`), Desktop (`DesktopDropZone.svelte`, `DesktopTransferPanel.svelte`), Mobile (`MobileDropSheet.svelte`, `MobileTransferCard.svelte`), and routes (`+page.svelte`, `[pin]/+page.svelte`)
- [x] Verified `cargo check`, `cargo test`, `svelte-check`, `npm run build`, and live `8080` + `5173` smoke checks

## Phase 2: WebRTC P2P, Local LAN Radar, Web Workers & Auto-Resume — `[x] Complete`
- [x] `backend/src/config.rs` & `state.rs`: Added `DEFAULT_RECONNECT_GRACE_SECS` (`30`), `Room` slot generation tracking (`sender_gen` / `receiver_gen`), `grace_deadline`, `completed` flag, and `nearby_groups` `DashMap`
- [x] `backend/src/signaling.rs` & `relay.rs`: WebRTC SDP/ICE signaling relay, `resume_from` forwarding, `/ws/nearby` endpoint (extracting `CF-Connecting-IP` / `X-Forwarded-For` / `X-Real-IP` / `ConnectInfo<SocketAddr>`, anonymous User-Agent device IDs, and `invite` routing), and 30-second transient disconnect grace window
- [x] `backend/src/main.rs`: Wired `/ws/nearby`, 2s expired/grace room reaper, and 4/4 passing `cargo test` integration tests
- [x] `frontend/src/lib/workers/encrypt.worker.ts` & `crypto.ts`: Multi-core `CryptoWorkerPool` offloading `AES-GCM 256` encryption/decryption using zero-copy `Transferable Objects`
- [x] `frontend/src/lib/engine/webrtc.ts`: `RTCPeerConnection` (Google + Cloudflare STUN), 4 parallel `RTCDataChannel`s, `getStats()` `host` (`LOCAL LAN`) vs `srflx`/`prflx` (`P2P DIRECT`) detection, and 5-second timeout fallback
- [x] `frontend/src/lib/engine/chunker.ts`: Adaptive `64 KB → 256 KB / 512 KB` sizing every 1s based on throughput (`>10 MB/s`) and buffer health, plus byte-exact `startChunkIndex`/`startOffset` Auto-Resume
- [x] `frontend/src/lib/engine/wakelock.ts`: Screen Wake Lock API with `visibilitychange` auto-reacquire
- [x] `frontend/static/sw.js` & `saver.ts`: Service Worker `ReadableStream` virtual download fallback (`sw-stream`) for Firefox/Safari/iOS alongside `showSaveFilePicker()` (`fs-access`) and `Blob` fallback
- [x] `frontend/src/lib/engine/relay.ts` & `stores/nearby.svelte.ts`: 3-mode smart routing (`Stealth OFF` -> LAN/P2P -> 5s Stealth Relay fallback; `Stealth ON` -> forced Rust Relay), parallel chunk reorder buffer (`Map`), and 30s Auto-Resume reconnect recovery
- [x] UI (`RouteBadge.svelte`, `NearbyInviteBanner.svelte`, `DesktopDropZone.svelte`, `DesktopTransferPanel.svelte`, `DesktopNav.svelte`, `MobileDropSheet.svelte`, `MobileTransferCard.svelte`, `MobileBottomBar.svelte`, `+layout.svelte`, `+page.svelte`, `[pin]/+page.svelte`): Route badge, `HIDE MY IP (STEALTH RELAY)` toggle (default OFF), Nearby Devices Radar + `#111111` incoming invite top bar, and inline `#F86939` Auto-Resume status banner

## Phase 3: Smart Compression, BLAKE3 Integrity, Folder Zip & Optional Password — `[x] Complete`
- [x] `frontend/src/lib/workers/encrypt.worker.ts` & `crypto.ts`: Upgraded with `fflate` level-1 deflate smart compression (1-byte header flag `0x00`/`0x01`, auto-skipping media/archives `.zip`, `.mp4`, `.jpg`, `.png`, `.zst`, etc.) & streaming `hash-wasm` BLAKE3-256 verification (`VERIFIED · BLAKE3` / `MISMATCH · BLAKE3`)
- [x] `frontend/src/lib/workers/zip.worker.ts` & `chunker.ts`: On-the-fly streaming folder `.zip` via `fflate` (`Zip`/`ZipPassThrough`/`ZipDeflate`) with pause/resume backpressure and recursive drag-and-drop directory traversal
- [x] `frontend/src/lib/engine/crypto.ts`: Custom Password Lock via `PBKDF2` SHA-256 (`100_000` iterations) over `${password}:${urlHashKey}` wrapping a random 32-byte master key (`INVALID PASSWORD` error enforcement)

## Phase 3.5: Complete Light & Dark Mode System — `[x] Complete`
- [x] `frontend/src/app.css` & components: Refactored full UI token system to semantic `:root` / `[data-theme="light"]` and `[data-theme="dark"]` (`#111111` True Nike Black canvas, `#1c1c1e` flat surface, `#9e9ea0` stone muted text, inverted `#ffffff`/`#111111` primary pill CTAs, `#1eaa52`/`#ff3b30` dark-surface semantics, instant `0ms` surface transitions)
- [x] `frontend/src/app.html` & `lib/stores/theme.svelte.ts`: Added zero-FOUC blocking `<script>` in `<head>`, reactive Svelte 5 `themeStore` (`'system' | 'light' | 'dark'`, `resolvedTheme`, `localStorage` key `'shareengine-theme'`, `prefers-color-scheme` + `storage` listeners), and dynamic `<meta name="theme-color">` PWA status-bar sync (`#111111` / `#ffffff`)
- [x] `ThemeToggle.svelte`, `DesktopNav.svelte` & `MobileHeader.svelte`: Added flat circular Sun/Moon toggle (`40px` desktop, `44px` mobile touch target) to both Desktop and Mobile headers
- [x] `PinDisplay.svelte` QR Scannability Guard & component audit: Enforced `0px`-radius `#ffffff` quiet-zone container (`padding: 12px`) with `#111111` QR modules across both modes, and migrated all components (`DesktopDropZone`, `DesktopTransferPanel`, `MobileDropSheet`, `MobileTransferCard`, `MobileBottomBar`, `NearbyInviteBanner`, `RouteBadge`, `HairlineRow`, `+page.svelte`, `[pin]/+page.svelte`) to semantic tokens

## Phase 3.6: Legal, Security, FAQ Pages & Editorial Footer — `[x] Complete`
- [x] `EditorialPageLayout.svelte` & `AccordionRow.svelte`: Built clean centered Desktop (`780px` reading column, `64px` `Bebas Neue` titles, `← BACK TO TRANSFER` header action) and Mobile (`48px` titles, full-width reading flow) editorial components with semantic Light/Dark tokens
- [x] Trust, Legal & Info Routes: Built `/privacy` (Zero-Storage banner, Direct P2P vs Stealth IP comparison), `/terms` (ephemeral streaming rules & 9.5 TB fair usage), `/security` (`AES-256-GCM`, `PBKDF2-SHA256`, `BLAKE3`, URL `#hash`, 3-mode routing spec sheet), `/faq` (Nike-style expandable FAQ rows), and `/abuse` (ephemeral DMCA policy & contact rows)
- [x] Editorial Footers & Mobile Navigation (`UtilityBar.svelte`, `DesktopFooter.svelte`, `MobileFooter.svelte`, `MobileHeader.svelte`, `DesktopNav.svelte`, `MobileBottomBar.svelte`): Built 4-column Desktop editorial footer (`PLATFORM`, `SECURITY`, `LEGAL`, `STATUS`), compact collapsible Mobile footer above `MobileBottomBar`, shared Signal Orange utility bar (Desktop: `SIGNALING ONLINE | 9.5 TB EGRESS GUARD` + `LAN RADAR` + `HIDE MY IP`; Mobile: compact 1-row `LAN RADAR` + `HIDE MY IP`), bare 3-line menu trigger with soft-blur overlay inside `MobileHeader`, and cross-route workspace tab navigation

## Phase 4: Power & Viral Capabilities — `[x] Complete`
- [x] `backend/src/{state,signaling,relay,main}.rs` & `frontend/src/lib/engine/swarm.ts`: 1-to-Many Swarm Mode (`receivers: HashMap<String, ReceiverSlot>`, `Welcome`/`SwarmPeerJoined`/`SwarmPeerLeft`, targeted WebRTC signaling, binary fanout, `ChunkBitfield`, bounded peer cache)
- [x] `frontend/src/lib/engine/relay.ts` & UI (`DesktopDropZone`, `DesktopTransferPanel`, `MobileDropSheet`, `MobileTransferCard`, `+page.svelte`, `[pin]/+page.svelte`): Instant E2EE Text & Clipboard Sync (`TEXT SYNC` tab + `room_type: "text"` + one-tap `COPY TEXT` / `BURN AFTER READ`)
- [x] `frontend/src/lib/engine/preview.ts`: Live Media Preview (`MediaSource`/`SourceBuffer` sequential chunk playback with safe fallback)
- [x] `frontend/static/{manifest.json,icon.svg,sw.js}`, `app.html` & `+layout.svelte`: Installable PWA manifest & OS Share Target API (`POST /share-target` interception and shared file/text payload claiming)

## Phase 4 (Deployment): Production Deployment & Infrastructure — `[x] Complete`
- [x] `backend/src/{config,state,middleware,signaling,main}.rs`: Added persistent monthly byte counter (`USAGE_FILE_PATH`, saved every 60s and flushed on `SIGINT`/`SIGTERM`, auto-restored per UTC `YYYY-MM` or reset on month rollover), production `ALLOWED_ORIGIN` + `ENV=development` localhost CORS gating, Caddy `X-Forwarded-For` / `X-Real-IP` extraction, and optional `ADMIN_TOKEN`-protected `GET /api/stats` endpoint (`7/7 cargo test` passed, `cargo build --release` zero warnings)
- [x] `frontend/src/lib/config.ts`, `.env.example` & `_headers`: Centralized `VITE_API_URL` / `VITE_WS_URL` environment config with zero hardcoded `localhost:8080` across `frontend/src/`, configured `@sveltejs/adapter-cloudflare` in `vite.config.ts` / `wrangler.jsonc`, and added strict Cloudflare Pages security + PWA `_headers` (`svelte-check` `0 errors, 0 warnings`; `npm run build` merged `.svelte-kit/cloudflare/_headers` cleanly)
- [x] `deploy/{Caddyfile,shareengine.service,setup-oracle.sh,.env.production.example}`: Created Caddy reverse proxy (`flush_interval -1`, HTTP/3 + auto HTTPS), `systemd` service (`LimitNOFILE=65536`, strict sandboxing), idempotent Ubuntu ARM setup script (`vnstat`, `iptables`/`ufw` 80/443 TCP+UDP, `rustup`, release build), and production env template
- [x] `docs/DEPLOYMENT.md`: Documented Oracle Cloud VCN/firewall rules, Cloudflare Grey Cloud API vs Orange Cloud Pages DNS split, Cloudflare Pages build/env settings, `$1`/`₹100` OCI budget guard, and `vnstat -m` / `/api/stats` monitoring

## Phase 4.5: Pre-Launch Hardening — `[x] Complete (v1.0.0 Ready)`
- [x] `frontend/src/lib/engine/{relay,chunker}.ts`: Added Receiver `WebRtcTransport.onDisconnect` + bidirectional `STEALTH RELAY` fallback triggering immediate `resume_from` (`chunkIndex`, `byteOffset`), and enforced explicit `byteOffset` requirement on adaptive mid-stream resumes
- [x] `backend/src/{middleware,main}.rs`: Generalized `apply_ip_rate_limiter` across `POST /api/room` (`2/s`, burst `10`), `GET /ws/{pin}` (`3/s`, burst `15`), and `GET /api/stats` (`1/s`, burst `5`) with verified HTTP `429` test coverage
- [x] `frontend/src/lib/engine/saver.ts` & `static/sw.js`: Added `MessageChannel` `ack` (`ok: true`, 2s fallback) before `<iframe src>` mount in `REGISTER_STREAM`, plus 60-second automatic `streamRegistry` cleanup for unclaimed streams
- [x] `backend/src/{state,signaling,relay}.rs` & `frontend/src/lib/engine/relay.ts`: Blocked late-joining Swarm receivers once streaming starts (`SWARM_IN_PROGRESS`), added client overflow guard, and tracked `completed_peers` / `completedPeerIds` so Swarm rooms only complete & execute Burn-After-Read once every active receiver finishes or disconnects
- [x] `frontend/src/{routes/+page.svelte,lib/components/shared/ui-context.ts}`: Enforced `1 MB` Text Sync payload limit with live byte counter/inline error, added `tabular-nums` to Nearby header, and removed unused `favicon.svg` + dead `routeMode` / `lanPeersCount` fields
- [x] `backend/Cargo.toml`, `frontend/package.json` & verification: Tagged **`v1.0.0`**, confirmed `cargo test` (`9/9` passed), `cargo build --release` (`0 warnings`), `npm run check` (`0 errors, 0 warnings`), and `npm run build` (`@sveltejs/adapter-cloudflare`)

## Phase 5: Final Production Readiness — `[x] Complete`
- [x] Backend production release verification: `cargo test` (`9/9` passed) & `cargo build --release` compiled cleanly with zero warnings
- [x] Frontend production build verification: `npm run check` (`0 errors, 0 warnings`) & `npm run build` (`@sveltejs/adapter-cloudflare` output verified in `.svelte-kit/cloudflare`)
- [x] Deployment configs, systemd sandboxing, and monitoring runbook committed and verified ready for Oracle Cloud ARM + Cloudflare Pages rollout

## Version 2.0.0: Ultimate Global Engine Upgrade — `[x] Complete`
- [x] `backend/src/{webtransport,config,state,signaling,relay,main}.rs`: Added HTTP/3 QUIC WebTransport relay (`wtransport` `/wt/{pin}` framed protocol sharing `AppState` & 9.5 TB cap), `GET /api/ice` Smart TURN fallback (STUN + HMAC-SHA1 coturn & Cloudflare Calls TURN), server-enforced Dead-Man's Switch TTL (`ttl_secs`) + download caps (`max_downloads` -> `room_destroyed`), late-joiner Swarm P2P mesh signaling (`have_chunk`/`request_chunk`/`existing_peers`/`sender_peer_id`), and persistent bidirectional E2EE Text Sync updates (`12/12 cargo test` passing)
- [x] `frontend/src/lib/workers/{transfer.worker,opfs.worker}.ts` & `engine/{keepalive,saver,crypto,chunker}.ts`: Implemented off-main-thread `transfer.worker.ts` loop + Web Locks + opt-in silent PCM `MediaSession` mobile keep-alive + `visibilitychange` instant recovery, 4-tier `DiskSaver` (`fs-access` -> OPFS `createSyncAccessHandle` -> `sw-stream` -> `blob-fallback`), FIPS 203 **ML-KEM-768 + HKDF-SHA256 + AES-256-GCM** post-quantum hybrid key exchange (`mlkem`), and `TransferController` live Pause/Resume + token-bucket speed caps (`UNLIMITED`, `25`, `10`, `5`, `2 MB/s`)
- [x] `frontend/src/lib/engine/{transport,webrtc,swarm,relay}.ts`: Built dual-stack `RelayWireSocket` (`WebTransport` with `wss://` auto-fallback), dynamic `/api/ice` STUN/TURN loader, true receiver-to-receiver `SwarmManager` WebRTC P2P mesh (`SWARM MESH` with 250ms `have_chunk` gossip & gap recovery), multi-file individual `QUEUE` vs `.zip` streaming + selective receiver downloads, and live 2-way E2EE Clipboard (`updateLiveText` + `CLEAR & BURN`)
- [x] `frontend/src/lib/{stores/history.svelte.ts,components/**,routes/**}` & `frontend/_headers`: Added device-only privacy-safe Transfer Receipts (`shareengine-receipts`, zero PINs/keys/contents), `MobileQrScanner.svelte` (`BarcodeDetector` + `jsqr` with `camera=(self)` permission header), and Desktop + Mobile v2.0 UI controls (`TTL`, `Max Downloads`, `QUEUE/ZIP`, `PAUSE/RESUME`, speed caps, PQ badges, keep-alive switch, `ReceiptsPanel`, live 2-way clipboard, interactive file checklist)
- [x] Tagged **`v2.0.0`** across `backend/Cargo.toml` and `frontend/package.json`

## Version 2.0.0 Production Hardening — `[x] Complete`
- [x] Created root `.gitignore` (`backend/target/`, `**/usage.json*`, `.env*`, `*.pem`/`*.key`/`*.crt`, `frontend/node_modules/`, `.svelte-kit/`, `build/`) and removed tracked runtime `backend/usage.json`
- [x] `deploy/shareengine.service` & `deploy/setup-oracle.sh`: Fixed `ExecStart` binary (`shareengine-backend`), opened UDP `8443`, excluded `target/` & `usage.json*` from backend sync, and provisioned `/etc/shareengine/certs` permissions for Caddy TLS certs
- [x] `backend/src/{config,state,middleware,signaling,relay,webtransport,main}.rs`: Changed `WT_ENABLED` default to `false`, added per-IP token-bucket rate limiting (`15` burst / `3/s`) + `Origin` checks + QUIC `send_stream.finish()` flush on `/wt/{pin}`, added `/ws/nearby` rate limiting, and preserved active streaming/heartbeat transfers past waiting TTL while firing `heartbeat` touch
- [x] `frontend/src/lib/engine/relay.ts`: Serialized Multi-File Queue transitions via `rxWriteChain` + `{ type: 'file_ready' }` ACK + mid-queue `resume_from` state recovery, eliminated the PQ handshake timeout race with deterministic `pq_active` confirmation, capped `pendingRxChunks` at `256` chunks with `PAUSE/RESUME` backpressure & 3s Swarm gap retries, wrapped `isStreaming` inside `try/finally`, sent 55s idle heartbeats while paused/active, and preserved pre-transfer mobile Keep-Alive across `startSenderSession`
- [x] `frontend/src/lib/components/**`: Normalized `.seg-pill`/`.cap-pill`/`.qr-close-btn`/`.accent-kicker` to `font-weight: 500`, masked `(PORT 8080)` outside dev mode in `UtilityBar.svelte`, and enabled backdrop click-to-close on `MobileQrScanner.svelte`

## Enterprise PWA Support (iOS, Android & Desktop) — `[x] Complete`
- [x] `frontend/scripts/generate-icons.mjs` & `frontend/static/`: Generated exact ShareEngine logo PNG suite via `@resvg/resvg-js` (`icon-192.png`, `icon-512.png`, `icon-maskable-192.png` & `icon-maskable-512.png` with 80% safe-zone `#111111` padding, `apple-touch-icon.png` `180x180`, `favicon-32x32.png`) while preserving `icon.svg`
- [x] `frontend/static/manifest.json` & `frontend/_headers`: Upgraded manifest (`id`, `start_url: "/?source=pwa"`, `display_override`, separated `"any"` vs `"maskable"` icons, `shortcuts` for Send/Receive/Text Sync, `share_target`, `file_handlers`) and ensured `/sw.js` `no-store` + `/manifest.json` `no-cache` headers
- [x] `frontend/src/app.html`, `app.css`, `MobileShell.svelte`, `MobileHeader.svelte`, `MobileBottomBar.svelte` & `MobileFooter.svelte`: Added iOS/Android PWA meta tags, `viewport-fit=cover`, standalone `overscroll-behavior-y: none`, and `env(safe-area-inset-top/bottom)` padding
- [x] `frontend/static/sw.js` & `offline.html`: Added versioned App Shell cache (`shareengine-app-v2.0.0`) with Network-First navigation fallback to Nike Monochrome `offline.html`, Cache-First `/_app/immutable/*`, Stale-While-Revalidate icons/manifest, excluded `/api/*`, `/ws/*`, `/wt/*`, `/__shareengine_stream/*`, graceful `SKIP_WAITING` update lifecycle, and preserved `REGISTER_STREAM` + `POST /share-target`
- [x] `frontend/src/lib/stores/pwa.svelte.ts`, `PwaUpdateBanner.svelte`, `MobileInstallStrip.svelte`, `DesktopNav.svelte`, `DesktopShell.svelte`, `MobileHeader.svelte`, `MobileShell.svelte` & `+layout.svelte`: Added reactive PWA store, non-intrusive `NEW VERSION READY` update banner (suppressed mid-transfer), Desktop `INSTALL APP` nav pill, Mobile drawer `"Install App"` + dismissible strip + iOS Safari instruction sheet, `?tab=` shortcut handling, and `launchQueue` OS file-handler support

## Version 2.1.0 — 10x Speed & Throughput Engine Upgrade — `[x] Complete`
- [x] `frontend/src/lib/engine/{relay,saver,crypto}.ts` & `encrypt.worker.ts`: Decoupled parallel receiver decryption from serialized `rxWriteChain` ordering (`rxFileGeneration` guard + `triggerRxDrain`), added `2–4 MB` internal `DiskSaver` write accumulator (`4 MB` on `LOCAL LAN`) for `fs-access` and `opfs-staging`, and dedicated `workers[0]` exclusively to serial `BLAKE3` hashing while routing AES-GCM jobs across `workers[1..n-1]`
- [x] `frontend/src/lib/workers/transfer.worker.ts`, `engine/{chunker,webrtc,relay}.ts`: Added automatic `LOCAL LAN` compression bypass (`FLAG_RAW`), instant max chunk start (`240 KB` WebRTC / `512 KB` Relay) on `LOCAL LAN`, double-buffered batch `N+1` disk read-ahead overlapping encryption, `8 MB / 4 MB` sliding watermarks, `512 KB` native `onbufferedamountlow` backpressure (removing `8ms` main-thread WebRTC polling), and `60ms` throttled UI store reactivity
- [x] `backend/src/{state,relay,webtransport,main}.rs`: Replaced `RwLock<Instant>` `room.touch()` with lock-free `AtomicU64`, added zero-alloc `Arc<Vec<...>>` receiver fanout snapshot, moved `roll_month_if_needed()` to the 60s tick (pure CAS `try_record_outbound`), implemented batched WebSocket `feed()` + `flush()` (`<= 32` burst), enabled `TCP_NODELAY` via `axum::serve::ListenerExt::tap_io`, and unified WebTransport single-write `BytesMut` framing + zero-init `read_buf`
- [x] Bumped `backend/Cargo.toml` and `frontend/package.json` to **`2.1.0`**

## Version 2.2.0 — World-Record Speed Engine — `[x] Complete`
- [x] `frontend/src/lib/engine/{wireFrame,crypto}.ts` & `workers/{transfer.worker,encrypt.worker}.ts`: Upgraded to **v2.2 21-byte Header-AAD & Byte-Offset Wire Framing** (`[0..4] chunkIndex`, `[4..12] BigUint64BE byteOffset`, `[12] flags`, `[13..21] ivSalt`, `13B` AAD + `12B` IV), eliminating pre-encrypt flag-prepend copies and post-decrypt `FLAG_RAW` strip copies (live-verified via Node WebCrypto round-trip + tamper test)
- [x] `backend/Cargo.toml` & `src/{webtransport,relay,state,main}.rs`: Enabled `wtransport` `"quinn"` feature, added `socket2 = "0.5"` (`4 MB` `SO_SNDBUF`/`SO_RCVBUF` + `TCP_NODELAY`) and `arc-swap = "1"` (`ArcSwap` lock-free receiver snapshot + `ArcSwapOption` 1:1 data lanes), configured `quinn::congestion::BbrConfig` with `32 MB` stream / `64 MB` connection windows, added up to `4` parallel WebTransport streams with zero-copy `write_all_chunks` vectored forwarding, added `1 MB` / `16 MB` `WebSocketUpgrade` buffers + `?lane=0..4` 1:1 multi-lane WS routing, and replaced per-chunk `created_at.elapsed()` syscalls with a coarse `AtomicU64` reaper clock
- [x] `deploy/Caddyfile`: Configured `transport http { read_buffer 1MB; write_buffer 1MB }` alongside `flush_interval -1`, documented optional `ws.yourdomain.com` HTTP/1.1 multi-TCP WS host (`protocols h1`), and updated `:8443` QUIC BBR WebTransport configuration
- [x] `frontend/src/lib/engine/{webrtc,chunker,relay}.ts` & `workers/{transfer.worker,encrypt.worker}.ts`: Upgraded `WebRtcTransport` to striped parallel `RTCPeerConnection` pools (`3` PCs Desktop / `2` Mobile & Safari, `pcIndex`-tagged signaling, `1` PC in Swarm), wired multi-core direct `File.slice` pool (`2–8` Desktop / `2–4` Mobile workers) + parallel `4 MB` slab `workers[0]` BLAKE3 + micro-batched `chunks_batch` WebRTC IPC, and moved Stealth Relay (`4`-stream WebTransport / `lane=1..3` WebSockets) off the main thread inside `transfer.worker.ts`
- [x] `frontend/src/lib/workers/{opfs.worker,relay-rx.worker}.ts` & `engine/{saver,relay,crypto}.ts`: Added random-offset `SyncAccessHandle.write(buf, { at: offset })` + direct decrypt-worker -> OPFS `MessageChannel` ports with barrier flushing and `4 MB` sequential `verifyBlake3` sweep (`opfs.worker.ts`), plus `relay-rx.worker.ts` 4-stream WT / 3-lane WS direct-to-worker frame ingestion (`0` main-thread file bytes on Stealth Relay OPFS downloads), preserving `fs-access`, `sw-stream`, `blob-fallback`, MSE live preview, Swarm, and ZIP fallbacks
- [x] Version bump & verification: Bumped `backend/Cargo.toml` and `frontend/package.json` to **`2.2.0`**; verified `cargo test` (**18/18 passed**, zero warnings), `cargo build --release` (zero warnings), `npm run check` (`0 errors and 0 warnings`), and `npm run build` (`@sveltejs/adapter-cloudflare`)

---

## Changelog
- **2026-12-07 (`v2.2.0` Post-Audit Fixes & 50 MB E2E Verification):** Enabled immediate `512 KB` chunk sizing on unlimited `STEALTH RELAY` / `WEBTRANSPORT QUIC` (`chunker.ts`, `transfer.worker.ts`), eliminated `SpeedTracker` tail slivers and forced `etaSeconds = 0` on completion (`relay.ts`), added cross-tab `localStorage` merging and `storage` sync for `shareengine-receipts` (`history.svelte.ts`), replaced wildcard `*/*` MIME entries in `manifest.json` with explicit W3C MIME types, and added form `id`/`name` accessibility attributes plus dynamic backend port detection in `UtilityBar.svelte`. Re-verified via `npm run check` (`0 errors and 0 warnings`), `npm run build`, `cargo test` (`18/18 passed`), and a live 50 MB (`52,428,800` B) Chrome Stealth Relay OPFS retest (`2.105 s` sender / `2.059 s` receiver, `3,700` B wire overhead across `100` x `512 KB` frames, BLAKE3 verified, dual-tab receipts preserved, zero console/manifest/form warnings).
- **2026-12-07 (`v2.2.0` World-Record Speed Engine):** Shipped zero-copy 21-byte Header-AAD + `BigUint64BE` byteOffset framing (`wireFrame.ts`), `quinn` BBR + `32 MB`/`64 MB` QUIC windows + `write_all_chunks` vectored WebTransport forwarding + `4` parallel streams, `1 MB` WS buffers + `?lane=0..4` multi-lane routing, `socket2` `4 MB` TCP buffers + `ArcSwap` + coarse atomic clock (`18/18 cargo test`, `cargo build --release` clean), Caddy `1 MB` HTTP transport buffers + HTTP/1.1 WS lane option, `2–3x` striped `RTCPeerConnection` pools, multi-core `File.slice` sender + in-worker Relay sockets, and direct `MessagePort` out-of-order OPFS `SyncAccessHandle.write(..., { at })` + `4 MB` `verifyBlake3` sweep (`npm run check` & `npm run build` clean).
- **2026-12-07 (`v2.1.0` 10x Speed & Throughput Engine):** Shipped decoupled parallel receiver decryption + `2–4 MB` `DiskSaver` coalescing, dedicated `workers[0]` BLAKE3 pipeline, `LOCAL LAN` compression bypass, double-buffered sender read-ahead + instant LAN chunk sizing, `8 MB / 4 MB` window + zero-8ms-polling `onbufferedamountlow` (`512 KB`) + `60ms` UI throttling, lock-free Rust hot path (`AtomicU64` `touch()`, cached `Arc<Vec>` receiver snapshot, pure CAS egress cap, batched WS `feed`+`flush`, `TCP_NODELAY`, WebTransport single-write `BytesMut`), and bumped release version to `2.1.0`.
- **2026-12-07 (Enterprise PWA Support):** Added complete iOS, Android & Desktop PWA support: exact logo icon pipeline (`@resvg/resvg-js`), upgraded `manifest.json` (`shortcuts`, `file_handlers`, `share_target`, separate maskable icons), safe-area/standalone iOS styling, `shareengine-app-v2.0.0` Service Worker with `offline.html` & `SKIP_WAITING` update lifecycle preserving stream downloads and Share Target, reactive `pwaStore`, `PwaUpdateBanner`, and platform-native install prompts/guides.
- **2026-12-07 (`v2.0.0` Production Hardening):** Applied all pre-launch P0/P1/P2 audit fixes across `.gitignore`, systemd/Oracle deploy scripts, WebTransport rate limiting & origin/flush hardening, active-transfer heartbeat/TTL protection, deterministic Multi-File Queue & PQ handshakes, bounded `pendingRxChunks` & Swarm retries, Keep-Alive preservation, and UI polish (`14/14 cargo test`, `cargo build --release` zero warnings, `npm run check` & `npm run build` clean).
- **2026-12-07 (`v2.0.0` Global Engine Upgrade):** Shipped HTTP/3 WebTransport QUIC relay (`webtransport.rs`), `/api/ice` Smart TURN fallback, Dead-Man's Switch room TTL & max downloads, background `transfer.worker.ts` + Web Locks + opt-in Mobile Keep-Alive, 4-tier OPFS zero-RAM `DiskSaver` (`opfs.worker.ts`), Post-Quantum Hybrid ML-KEM-768 + AES-256 encryption, true receiver-to-receiver Swarm P2P Mesh, live Pause/Resume & token-bucket bandwidth throttler, Multi-File Queue w/ selective download checkboxes, live 2-way E2EE Clipboard, device-only Transfer Receipts (`history.svelte.ts`), and native/jsQR Mobile QR Scanner (`camera=(self)`). Bumped versions to `2.0.0`.
- **2026-12-06 (Phase 4 Production Deployment):** Hardened Rust backend (`usage.json` 60s + `SIGTERM`/`SIGINT` persistence, `ALLOWED_ORIGIN` strict CORS gating, `GET /api/stats` with optional `ADMIN_TOKEN`, Caddy `X-Forwarded-For` IP extraction), centralized frontend `VITE_API_URL`/`VITE_WS_URL` in `config.ts`, added `.env.example` and Cloudflare `_headers`, created `deploy/` infrastructure (`Caddyfile`, `shareengine.service`, `setup-oracle.sh`, `.env.production.example`), and wrote `docs/DEPLOYMENT.md`. Verified `cargo test` (7/7), `cargo build --release` (0 warnings), `npm run check`, and `npm run build`.
- **2026-12-06 (Phase 3.6):** Built editorial layout (`EditorialPageLayout.svelte`), expandable `AccordionRow.svelte`, trust/legal/help routes (`/privacy`, `/terms`, `/security`, `/faq`, `/abuse`), 4-column `DesktopFooter.svelte`, `MobileFooter.svelte`, and `"INFO"` slide-down mobile legal drawer in `MobileHeader.svelte`.
- **2026-12-06 (Phase 3.5):** Added zero-FOUC Light & Dark Mode system (`app.html` pre-paint script, `theme.svelte.ts` runes store with `'system'|'light'|'dark'`, dynamic `<meta name="theme-color">` sync), refactored `app.css` and all Desktop/Mobile/shared Svelte components to semantic Light & Dark tokens (`#111111`/`#1c1c1e` dark theme), added `ThemeToggle.svelte` to `DesktopNav` and `MobileHeader`, and enforced `#ffffff` quiet-zone QR scannability in `PinDisplay.svelte`.
- **2026-12-06 (Phase 3–4):** Implemented streaming folder `.zip` worker (`zip.worker.ts`), smart deflate compression + sequential BLAKE3 integrity verification (`encrypt.worker.ts`), PBKDF2 custom password lock (`crypto.ts`), 1-to-Many Swarm backend fanout + peer mesh (`swarm.ts`), instant E2EE `TEXT SYNC` mode, live MSE media preview (`preview.ts`), and installable PWA + OS Share Target (`manifest.json`, `sw.js`).
- **2026-12-06 (Phase 2):** Implemented 3-mode smart routing (Local LAN / Direct WebRTC P2P with 4 parallel DataChannels & 5s fallback / Stealth Relay), `/ws/nearby` same-network device radar + 1-click invite banner, multi-core `encrypt.worker.ts` (`Transferable` zero-copy), adaptive `64KB–512KB` chunking + 30s Auto-Resume, Screen Wake Lock (`wakelock.ts`), and `sw.js` `ReadableStream` download fallback.
- **2026-12-06 (Phase 1):** Built full Rust signaling & zero-copy Stealth Relay backend (`POST /api/room`, `GET /ws/{pin}`, `AtomicU64` 9.5 TB cap, `tower_governor` rate limiting, idle reaper) and full SvelteKit E2EE client engine (`AES-GCM 256`, adaptive chunker with `bufferedAmount` backpressure, direct-to-disk `FileSystemWritableFileStream`, QR code + 6-digit PIN UI for Desktop/Mobile, and `[pin]` receiver route).
- **2026-12-06 (Phase 0):** Initialized repository context lock (`.cursorrules`, `docs/ARCHITECTURE.md`, `docs/DESIGN_SYSTEM.md`, `docs/PROGRESS.md`), Rust backend skeleton (`/health`), and SvelteKit TypeScript frontend with strict Nike Monochrome + `#F86939` Signal Orange tokens and dedicated Desktop/Mobile shells.

