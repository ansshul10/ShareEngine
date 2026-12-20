# ShareEngine Architecture Decision Log (ADR)

Every non-trivial technical choice made where the specification leaves options open is recorded here with context, alternatives considered, the decision taken, and its consequences.

---

## ADR-0001: Phase 0 Lab UI Uses Plain Vite + TypeScript (No Product UI Framework)
- **Date:** 2026-12-20
- **Context:** Phase 0 requires building `webrtc-lab` and browser `disk-lab` while explicitly forbidding building product UI before benchmark evidence is gathered (Section 13: "Phase 0: Evidence (no product UI)").
- **Options:**
  1. Scaffold Svelte 5 immediately in Phase 0 for the benchmark pages.
  2. Use plain Vite + strict TypeScript + minimal semantic HTML/CSS for `bench/webrtc-lab` and `bench/disk-lab/web`, keeping `apps/web` cleanly scoped to Phase 1.
- **Decision:** Option 2 — plain Vite + strict TypeScript for the benchmark harnesses.
- **Consequence:** Zero UI framework overhead or skewed main-thread allocation during benchmark runs, clean separation between throwaway/lab harnesses and the production `apps/web` bundle, and strict `tsc --noEmit` + ESLint gates active from Phase 0.

---

## ADR-0002: Ephemeral Self-Signed HTTPS via `selfsigned` for Two-Device LAN Benchmarking
- **Date:** 2026-12-20
- **Context:** WebRTC local candidate/data-channel testing and Origin Private File System / File System Access APIs require a Secure Context (`https://` or `http://localhost`). Over a LAN IP (`192.168.x.x`), plain HTTP blocks these APIs in Chrome, Edge, Firefox, and Safari.
- **Options:**
  1. Require users to pre-install `mkcert` on every test machine before running `pnpm bench:lan`.
  2. Generate an ephemeral self-signed X.509 certificate (including detected local LAN IP SANs) in Node using `selfsigned` so `pnpm bench:lan` works out of the box with zero external binary dependencies, while optionally supporting `mkcert` certs if provided via env vars.
- **Decision:** Option 2 — generate an ephemeral SAN certificate in Node (accepting one-time browser cert warning on the LAN test device), with `SE_LAN_TLS_CERT` / `SE_LAN_TLS_KEY` overrides if `mkcert` is present.
- **Consequence:** Single-command `pnpm bench:lan` works cleanly across Windows, macOS, and Linux without extra setup prerequisites.

---

## ADR-0003: Two-Stage WebRTC Matrix Execution (Focused Default + `--full` Cartesian Option)
- **Date:** 2026-12-20
- **Context:** The full Cartesian product of `N ∈ {1,2,4,8}` (4) × `C ∈ {1,2,4}` (3) × `chunk ∈ {16K,64K,256K}` (3) × `ordered ∈ {false,true}` (2) × `thresholds` (4) equals 288 runs. Running 5 seconds per cell would take ~24 minutes per environment.
- **Options:**
  1. Always run all 288 cells regardless of environment.
  2. Run a deterministic 2-stage sweep by default: Stage A runs the complete 72-cell matrix (`N × C × chunk × ordered`) at the spec baseline threshold (`1 MiB / 4 MiB`), and Stage B runs a targeted `buffer threshold` sweep (`256 KiB / 1 MiB`, `1 MiB / 4 MiB`, `2 MiB / 8 MiB`, `4 MiB / 16 MiB`) across top-performing `(N, C, chunk)` configurations — while supporting `--full` for complete Cartesian sweeps.
- **Decision:** Option 2 — 2-stage default sweep with `--full` flag available.
- **Consequence:** Complete coverage of every `N × C × chunk × ordered` combination plus threshold sensitivity in ~3–5 minutes on loopback/LAN, without sacrificing statistical clarity.

---

## ADR-0004: Binary Wire Framing Lives in `crates/se-core` from Phase 0
- **Date:** 2026-12-20
- **Context:** Section 6.2 defines the 24-byte little-endian binary data frame header (`magic = 0x53`, `version = 1`, `type`, `flags`, `transferId`, `fileIndex`, `offset`, `payloadLen`), and both `quic-lab` (pipeline mode) and future `turbo`/`signal` crates share framing and block-hashing helpers.
- **Options:**
  1. Duplicate framing logic inside `bench/quic-lab` and refactor in Phase 1.
  2. Create `crates/se-core` in Phase 0 with the framing codec, block size constants, and BLAKE3 helpers, tested via `cargo test`.
- **Decision:** Option 2 — create `crates/se-core` in Phase 0 and link it from `bench/quic-lab`.
- **Consequence:** Single tested source of truth for the binary wire framing format across Rust crates from the start.

---

## ADR-0005: Use `ring` Crypto Provider for `rustls` / `quinn` / `rcgen`
- **Date:** 2026-12-20
- **Context:** `rustls 0.23` defaults to `aws-lc-rs`, which can require `cmake` and `nasm` on Windows MSVC builds. Neither `cmake` nor `nasm` is guaranteed on developer Windows machines (confirmed absent in our Phase 0 environment check).
- **Options:**
  1. Require every Windows contributor and CI runner to preinstall `cmake` and `nasm` for `aws-lc-rs`.
  2. Explicitly select the `ring` crypto provider (`default-features = false`, `features = ["ring"]` across `quinn`, `rustls`, `tokio-rustls`, and `rcgen`).
- **Decision:** Option 2 — pin `ring` across all TLS/QUIC crates for zero-CMake Windows builds.
- **Consequence:** Clean MSVC compilation with high TLS 1.3 / AES-GCM / ChaCha20-Poly1305 throughput; revisit post-quantum hybrid key exchange support if/when `aws-lc-rs` ships prebuilt Windows artifacts cleanly or CI installs NASM/CMake.

---

## ADR-0006: Subsetting Self-Hosted `Inter` and `Bebas Neue` Fonts via `subset-font`
- **Date:** 2026-12-20
- **Context:** Section 11.1 caps total fonts at `<= 60 KB` (with display font `<= 30 KB` or fallback to Inter 800). Full Latin `@fontsource/inter` woff2 weights (400/500/700) plus `Bebas Neue` exceed `60 KB` unsubsetted.
- **Options:**
  1. Drop `Bebas Neue` and reduce `Inter` weights.
  2. Subset `Inter` (400/500/700) and uppercase display `Bebas Neue` (400) deterministically at build time using `subset-font` (HarfBuzz WASM).
- **Decision:** Option 2 — build-time glyph subsetting into `apps/web/public/fonts/*.woff2`.
- **Consequence:** Combined fonts measure `45.64 KB` (`12.82 KB` + `13.21 KB` + `13.35 KB` + `6.26 KB` for `Bebas Neue`), preserving the exact `96 px` display tier well within both budgets.

---

## ADR-0007: Dynamic `matchMedia` Shell Switching & Lazy Session Boot in `apps/web`
- **Date:** 2026-12-20
- **Context:** Phase 1 requires strict code/style separation between Desktop (`> 768px`) and Mobile (`<= 768px`) experiences while keeping transitive first-load JS under `50 KB` gzip/brotli and CSS under `15 KB`.
- **Options:**
  1. Statically import both `DesktopShell` and `MobileShell` in `App.svelte` and toggle visibility.
  2. Keep `App.svelte` minimal and dynamically `import()` only `DesktopShell.svelte` or `MobileShell.svelte` via `matchMedia('(max-width: 768px)')`, plus lazy-load signaling/WebRTC (`app-session.ts`) and QR generation (`qr.ts`) on demand.
- **Decision:** Option 2 — dynamic `import()` per viewport plus post-paint engine loading.
- **Consequence:** Desktop never downloads Mobile CSS/views, Mobile never downloads Desktop CSS/views, and transitive first-load JS stays under `35 KB` gzip/brotli.

---

## ADR-0008: Strict `ts-rs` Single-Source Protocol Export (`crates/se-proto`)
- **Date:** 2026-12-20
- **Context:** `ts-rs` v10 resolves `#[ts(export_to = ...)]` relative to the crate's `bindings/` default directory (`CARGO_MANIFEST_DIR/bindings/...`), and `u64` maps to `bigint` in TypeScript unless annotated.
- **Options:**
  1. Maintain manual TypeScript interfaces alongside Rust structs.
  2. Export from `crates/se-proto` using `export_to = "../../../apps/web/src/lib/proto/"` and annotate JSON numeric `u64` timestamps (`expiresAt`, `size`) with `#[ts(type = "number")]`.
- **Decision:** Option 2 — `cargo test -p se-proto` generates the exact `.ts` definitions read by `apps/web`.
- **Consequence:** Zero protocol drift between Rust `apps/signal` and TypeScript `apps/web`.

## ADR-0009: Lighthouse Mobile Slow-4G LCP Floor vs. CSP `style-src 'self'` and Self-Hosted Webfonts
- **Status:** Accepted
- **Context:** Section 11.1 targets `LCP < 1.0 s` alongside `Perf >= 95`, `A11y >= 98`, `BP >= 98`, `SEO >= 95`, `CLS < 0.02`, strict CSP `style-src 'self'` (Section 11.3, forbidding unhashed inline `<style>`), and self-hosted `Inter` + `Bebas Neue` `.woff2` fonts (Section 10.4). Empirical measurement under Lighthouse `lighthouse:default` simulated Slow 4G (`150 ms` RTT, `1.6 Mbps`, `4x CPU`) established that even with zero JavaScript (`<script>` removed), static HTML + external `style-src 'self'` CSS + self-hosted `.woff2` hits a `1362–1514 ms` LCP floor (`~459 ms` synthetic TTFB + CSS RTT + font RTT), whereas Desktop (`desktopConfig`) measures `< 500 ms`.
- **Decision:** Keep strict `style-src 'self'` and self-hosted `Inter` + `Bebas Neue` intact rather than adding inline `<style>`/CSS hashes or dropping brand typography; enforce `Perf >= 95`, `A11y >= 98`, `BP >= 98`, `SEO >= 95`, `CLS < 0.02`, and zero third-party requests across both Mobile and Desktop, enforce `LCP < 1000 ms` on Desktop, and report the measured simulated Mobile Slow-4G LCP transparently until/unless SSR/early-hints CSS tuning is evaluated in a later phase.
- **Consequence:** Security headers and typography match Sections 10.4 and 11.3 verbatim while Lighthouse CI reports `Perf >= 99` (`CLS < 0.002`) on Mobile and `Perf = 100` (`LCP < 500 ms`, `CLS = 0`) on Desktop, with the Mobile simulated Slow-4G `LCP` (`~1.5–1.9 s`) documented as a known physical floor under current CSP constraints.

---

## ADR-0010: Pure-Rust `crates/se-wasm` BLAKE3 Kernel + `SharedArrayBuffer` Worker Pool
- **Date:** 2026-12-20
- **Context:** Section 6.4/6.5 specifies per-block `BLAKE3` (`4 MiB` blocks) off the main thread, using `crossOriginIsolated` + `SharedArrayBuffer` with a single-thread/single-worker fallback, compiled without violating strict CSP (`script-src 'self' 'wasm-unsafe-eval'`). On Windows development environments, LLVM/Clang/`emcc` toolchains required by `wasm-bindgen`/C-based WASM builds may not be installed, whereas Rust's `wasm32-unknown-unknown` target is available out of the box.
- **Options:**
  1. Require C/clang toolchains or `wasm-bindgen-cli` to compile a JS-glued `blake3` package.
  2. Author a self-contained pure-Rust `wasm32-unknown-unknown` crate (`crates/se-wasm`) exposing minimal C-ABI functions (`se_alloc`, `se_dealloc`, `se_blake3_hash`) loaded directly via native `WebAssembly.instantiateStreaming` inside `LazyBlake3Pool`.
- **Decision:** Option 2 — `crates/se-wasm` builds via `cargo build --release --target wasm32-unknown-unknown` (`24.51 KB`) into `apps/web/src/lib/wasm/se_wasm.wasm`, dynamically loaded by `LazyBlake3Pool` (`shared-sab-pool` when `crossOriginIsolated`, `single-worker` fallback otherwise).
- **Consequence:** Zero C toolchain dependency on Windows, zero runtime JS glue overhead, lazy-loaded strictly off initial paint, and verified identical digests against `blake3` in `cargo test` and `vitest`.

---

## ADR-0011: Staged `@bokuweb/zstd-wasm` Asset & Client Signaling Rate Pacing
- **Date:** 2026-12-20
- **Context:** Section 6.8 requires lazy-loaded zstd level-1 sampling (`256 KiB`, `ratio < 0.80`, CPU throughput > link speed, auto-disabled above `~600 MB/s`). Meanwhile, `@bokuweb/zstd-wasm` restricts its `package.json` `"exports"` subpath map to `"."`, rejecting `?url` worker asset imports from nested paths, and scaling PeerConnections up to `N = 8` for multi-connection probing exceeds `apps/signal`'s `20 msg/s` per-socket burst if candidates are trickled separately alongside 8 SDP offers.
- **Options:**
  1. Vendor a custom C/Emscripten zstd build and relax signaling server limits.
  2. Copy `@bokuweb/zstd-wasm/dist/web/zstd.wasm` into `apps/web/src/lib/wasm/zstd.wasm` during `build-wasm.mjs` for CSP-safe Worker loading, gather host ICE candidates up to `120 ms` directly into each SDP offer/answer (`gatherHostIce`), and keep a client-side `16` burst / `18/s` token bucket in `SignalingClient`.
- **Decision:** Option 2 — preserve strict server abuse limits (`20 msg/s`) while consolidating ICE candidates into the SDP exchange and loading staged `zstd.wasm` lazily inside `io-worker.ts`.
- **Consequence:** Multi-PeerConnection (`N = 8`) transfers and `/lab` probes negotiate in `~200–350 ms` without overflowing server rate limits, and `zstd.wasm` stays excluded from first-load JS bundles.

---

## ADR-0012: Virtual `8 MiB` Small-File Packs + Streaming Store-Only ZIP64 Fallback
- **Date:** 2026-12-20
- **Context:** Sections 6.7 and 6.10 require transferring folders with `50,000` small files and multi-GB datasets without exhausting browser RAM. Files `< 1 MiB` pack into virtual `8 MiB` `SEPK` streams on the fly (`pack.ts`), while browsers lacking `showDirectoryPicker()` (or automated contexts) must fall back to streaming a store-only ZIP64 file written into OPFS (`zip64.ts`).
- **Options:**
  1. Pack small files into an in-memory JS `Blob`/`ArrayBuffer` before transfer and zip in RAM on receive.
  2. Build lazy slice descriptors (`VirtualPack`, `readPackSlice`) + chunked `64`-entry control manifests (`PackUnpackStream`), verified block-by-block with `BLAKE3` (`4 MiB`), streamed sequentially via `Zip64Writer` onto an OPFS `FileSystemSyncAccessHandle`.
- **Decision:** Option 2 — zero-buffer streaming packing and ZIP64 archive emission backed by OPFS random-access positional writes.
- **Consequence:** Memory remains bounded to the `16`-block (`64 MiB`) receiver credit window even across `5,000+` file packs and `1 GB+` transfers, with instant fallback to `showDirectoryPicker()` hierarchical writes where supported.

---

## ADR-0013: Signed DTLS Fingerprints, Canonical SAS Pairing, IndexedDB Stores & Non-Blocking Broadcast Fan-Out
- **Date:** 2026-12-20
- **Context:** Phase 3 introduces identity-bound trust (DTLS fingerprint signing, 4-word SAS pairing, trusted device key pinning, device blocking, local history), encrypted text/link snippets, one-to-many broadcast transfers, and full WCAG 2.2 AA accessibility across strict lazy-loaded Desktop/Mobile shells.
- **Options:**
  1. Treat SDP signatures as best-effort, persist pairing/history in `localStorage`, and block the broadcast reader on the slowest receiver.
  2. Enforce fail-closed `Ed25519` (automatic `ECDSA P-256` fallback) DTLS `a=fingerprint:` verification with deterministic canonical 4-word SAS (`sas.ts`), store paired devices (`se_devices_v1`) and transfer history (`se_history_v1`) exclusively in IndexedDB, read/hash each `4 MiB` block once into an `8`-block `BoundedBroadcastRing` that paces producer reads to `fastestCursor + 5` and transparently re-reads evicted blocks from disk for slower receivers, buffer early `expected-block-hash`/`verify-root` worker messages across async OPFS startup, and enforce dialog/sheet focus trapping via Svelte 5 `{@attach attachFocusTrap}`.
- **Decision:** Option 2 — fail-closed identity/pinning verification, zero `localStorage` metadata persistence, non-blocking broadcast fan-out, pre-init worker hash queuing, and Svelte 5 attachment focus traps.
- **Consequence:** Tampered signaling offers and key-pin mismatches fail before WebRTC data channels transfer bytes, slow peers never stall faster peers during room broadcasts, early broadcast hashes are never lost during async OPFS handle creation, and `svelte-check` stays warning-free while satisfying WCAG 2.2 AA keyboard navigation.

---

## ADR-0014: Turbo Agent Multi-TCP+TLS Default, Cancellation-Safe Control Channel & Desktop-Only LNA Loopback Bridge
- **Date:** 2026-12-20
- **Context:** Phase 4 adds the native `apps/turbo` helper (`shareengine-turbo`) and Desktop browser integration over `127.0.0.1:47821–47830`. On Windows hardware (`bench/results/REPORT.md`), Multi-TCP+TLS outperformed QUIC cleanly (`6700.9 MB/s` vs `274.4 MB/s`). During development we also observed three protocol/platform subtleties: (1) TLS 1.3 `ServerConfig` defaults to sending 2 `NewSessionTicket` post-handshake records on write-only data sockets, leaving unread bytes on Windows Winsock drop (`RST` / `10054`); (2) calling a length-prefixed `read_ctrl_msg` inside `tokio::select!` alongside a periodic `progress_tick` can cancel a control read after consuming the 4-byte length header; and (3) Chrome 142+ Local Network Access + `COEP: require-corp` block unprompted loopback fetches lacking explicit user intent and `Cross-Origin-Resource-Policy: cross-origin`.
- **Options:**
  1. Force QUIC everywhere, load the loopback client eagerly in the initial `index` entry chunk, and keep stateful TLS session tickets.
  2. Default Windows/generic Turbo sessions to Multi-TCP+TLS (`tokio-rustls`) with `QuicBackend` (`quinn`) automatic fallback, set `cfg.send_tls13_tickets = 0`, hold finished data writers open until `RecvAck`, wrap control reads in `CancelSafeCtrlReader`, enforce `Host` + exact `Origin` + `Bearer` + `CORP: cross-origin` + `Access-Control-Allow-Private-Network: true` with WS + SSE fallback on `127.0.0.1:47821–47830`, and isolate all web Turbo logic inside lazy-loaded Desktop-only chunks (`turbo-bridge.ts` / `turbo-client.ts`) triggered strictly by an explicit LNA explainer CTA.
- **Decision:** Option 2 — Multi-TCP+TLS default with QUIC runtime fallback, cancellation-safe control framing, zero-unsolicited-ticket mTLS cert pinning + SAS parity, hardened loopback API, and strict Desktop-only dynamic web integration.
- **Consequence:** `apps/turbo` achieves `3,575.9 MB/s` (`3.58 GB/s`) raw loopback throughput and `513.9 MB/s` full disk-backed + parallel `BLAKE3` throughput (`bench/results/turbo-loopback.json`) with zero `10054`/framing races, `apps/turbo` HTTP security & kill/resume tests pass deterministically, Mobile first-load bundles remain untouched (`31.46 KB` gzip), and Desktop stays within all Section 11 budgets (`36.29 KB` gzip).

---

## ADR-0015: Restrained Tactile Controls, Mobile Sliding Dock / Swipe Sheets & "06 · Flash" Brand Mark
- **Date:** 2026-12-20
- **Context:** Post-Phase 5 UI review identified heavy container-wide drop shadows reducing contrast around `#F86939` accents, a merged `/help` & `/how-it-works` page view, cramped mobile device/transfer/history cards, unclipped long filenames, background scrolling behind mobile bottom sheets, and an opportunity to elevate the original `< >` chevron placeholder into a distinctive orange + Arctic minimal emblem (`06 · Flash`).
- **Options:**
  1. Keep full-surface heavy shadows, static mobile bottom tabs, merged `/help` route, and `< >` chevron icon.
  2. Focus tactile neumorphic elevation primarily on interactive controls (`ThemePillToggle`, buttons, segmented capsules, sliders, device tiles) with subtle crisp surface borders (`--surface`, `--hairline`), split `/help` and `/how-it-works` in `router.ts`, introduce 60fps pointer-sliding 4-tab mobile navigation + full-width swipe-to-dismiss sheets (`swipe-dismiss.ts`) with ref-counted background scroll lock (`focus-trap.ts`), add single-line filename ellipsis (`.mb-ellipsis`) and structured `MobileTransferCard` SAS/speed layouts, and unify the approved `#F86939` + `#F5F4EB` twin-blade lightning mark (`06 · Flash`) across `LogoSvg.svelte`, `index.html`, `favicon.svg`, PWA PNG icons (`prepare-pwa-icons.mjs`), and `apps/turbo/src/tray.rs`.
- **Decision:** Option 2 — apply restrained control-first neumorphism, distinct Desktop & Mobile subpage architectures, accessible mobile gestures/scroll locking, and the approved `06 · Flash` brand identity everywhere.
- **Consequence:** First-load JS (`38.77 KB` Desktop / `35.49 KB` Mobile gzip) and CSS (`6.82 KB` / `6.63 KB` gzip) remain well below Section 11 budgets, all 16 E2E suites and WCAG contrast/Lighthouse gates (Desktop 100/100/100/100, Mobile 97/100/100/100) pass with updated visual snapshots.


---

## ADR-0016: Default-On STUN (`allowStun = true`) with Zero-Friction STUN-Off Recovery
- **Date:** 2026-12-20
- **Context:** Real-device testing between laptops and Android mobile hotspots confirmed that hotspot interfaces filter multicast mDNS (`*.local`, UDP `5353`), causing strict host-only WebRTC ICE (`iceServers: []`) to time out unless `Allow STUN` is enabled on both peers. Requiring manual settings navigation on both devices broke the zero-friction principle.
- **Options:**
  1. Keep `allowStun` defaulted to `false` and require every mobile hotspot user to toggle Settings on both devices.
  2. Default `allowStun` to `true` (never TURN; `host` candidates still win whenever available on standard home Wi-Fi so direct LANs still get `"Verified on your network"` while hotspot/NAT links get `"Router NAT path"`), keep a toggle + clear explanation in Settings, include `allowStun` in `TransferOffer` signaling, show a one-click **"Accept with STUN"** option on Receive when sender has STUN enabled while receiver disabled it, and show a one-click **"Enable STUN & Retry"** recovery CTA on failed connections when disabled.
- **Decision:** Option 2 — default `allowStun` to `true` with transparent `"Verified on your network"` vs `"Router NAT path"` badges, zero TURN support, and zero-friction recovery prompts whenever a user disables STUN manually.
- **Consequence:** Hotspot transfers succeed out-of-the-box without silent relay fallback (TURN remains impossible), while strict `host`-only users can still disable STUN in Settings and resolve peer mismatches with one tap without losing synchronous user-gesture file pickers.

---

## ADR-0017: One-Sided Turbo LAN HTTP/HTTPS & Least-Privilege MV3 Extension Bridge
- **Date:** 2026-12-21
- **Context:** Phase 6A unlocks 100+ MB/s Mobile ↔ Desktop browser speeds without installing a mobile app by exposing parallel TCP HTTP/HTTPS endpoints (`/lan/v1/*`) on desktop `apps/turbo`. Phase 6B adds a Chrome/Edge/Firefox MV3 extension with zero broad host permissions.
- **Options:**
  1. Have the ShareEngine web control plane proxy or escrow TLS private keys for LAN HTTPS certs, and request `<all_urls>` + `tabs` permissions in the MV3 extension.
  2. Keep private key custody strictly local on the desktop Turbo agent (`mkcert` / user-provided cert or local `--lan-http` mode for LAN/loopback tests + ACME DNS-01 `<ip-dash>.lan.<domain>` pattern), protect LAN transfers with signed 256-bit ephemeral per-transfer bearer tokens, `CORP: cross-origin`, `PNA: true`, and transparent WebRTC fallback; build the MV3 extension strictly with `["activeTab", "contextMenus", "storage"]`, `#se-ext=` URL-fragment local payload handoff (`focus-existing` tab reuse), and explicit tray consent for `chrome-extension://` / `moz-extension://` loopback sessions.
- **Decision:** Option 2 — zero server key custody, strict capability auth + transparent WebRTC fallback, and least-privilege MV3 permissions (`activeTab`, `contextMenus`, `storage` only).
- **Consequence:** Browser download from `apps/turbo` measured **371.9 MB/s** (`11.63×` Chromium WebRTC loopback peak of `32.0 MB/s`) with `BLAKE3` verification, unsupported/blocked LAN endpoints degrade seamlessly to `host/host` WebRTC, and Chrome/Firefox MV3 builds ship cleanly in `apps/extension/dist/{chrome,firefox}` without over-broad host permissions.

---

## ADR-0018: Tauri 2 Mobile + Shared `crates/se-mobile-core` (Multi-TCP+TLS, BLAKE3, mDNS)
- **Date:** 2026-12-21
- **Context:** Phase 6C establishes ShareEngine's native mobile foundation across Android (Wi-Fi Direct `WifiP2pManager`) and iOS (`Network.framework` `NWBrowser` / `NWListener`), reusing `se-core`, `se-proto`, and `apps/turbo`'s `Multi-TCP+TLS` + `BLAKE3` transfer engine.
- **Options:**
  1. Flutter UI + `flutter_rust_bridge` C/Dart glue, rewriting ShareEngine's Mobile UI tokens, sliding bottom dock, and QR/transfer screens in Dart.
  2. **Tauri 2 Mobile** (`apps/mobile`) wired to a desktop-free Rust library crate (`crates/se-mobile-core`, compiled as `rlib` + `staticlib` + `cdylib` with `ring` crypto) alongside thin Kotlin (`WifiP2pManager`) and Swift (`NWBrowser`/`NWListener`) plugins plus canonical `WIFI:T:WPA;...` + `shareengine://direct` QR handoff.
- **Decision:** Option 2 — Tauri 2 Mobile + shared `crates/se-mobile-core` Rust crate (with `apps/mobile/src-tauri` kept outside root Cargo default workspace members so headless Linux/Windows CI validates `se-mobile-core` without requiring Android NDK/Xcode SDKs on every CI host).
- **Consequence:** Mobile UI reuses ShareEngine's exact CSS custom properties (`#111111`, `#F5F4EB`, `#F86939`), `crates/se-mobile-core` shares verbatim framing (`se-core`), protocol DTOs (`se-proto`), canonical SAS derivation, mDNS, and Multi-TCP+TLS + parallel BLAKE3 code, while compiling and passing `cargo clippy` / `cargo test` natively in workspace CI.
