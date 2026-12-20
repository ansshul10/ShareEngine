# ShareEngine — Master Specification

> Canonical reference derived from the ShareEngine Master Build Prompt. Whenever `AGENTS.md` and this document are consulted, never invent unmeasured throughput numbers; every reported speed must trace to `bench/results/`.

## 0. How We Work
1. **Plan first, work phase by phase.** At the end of every phase: run all checks, update docs, and report **measured** numbers.
2. **Never invent measurements.** Any MB/s figure in code comments, UI copy, README, or marketing text must come from a benchmark run saved in `/bench/results/`. Until a measurement exists, the UI says "measured live" and shows no number.
3. **Record decisions.** When this spec is silent, pick the simplest option that preserves speed and security, record it in `docs/DECISIONS.md` (context, options, decision, consequence), and continue.
4. **Persist the rules.** Sections 1–3 live in `AGENTS.md` and `.agents/rules/shareengine.md`.
5. **Quality gate for every phase:** `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, Playwright e2e, Lighthouse CI budgets (Section 11). No unexplained TODOs.
6. **Commits:** small, reviewable, Conventional Commits.
7. **Original brand:** Do not copy any third-party brand marks, logos, fonts, copy, or imagery.

## 1. Product Definition
- Website (installable PWA) sending files, folders, text, and links on the **same Wi-Fi / local network**, as fast as physically allows, plus optional native **Turbo** helper apps.
- **Non-goals:** internet transfers, cloud storage, accounts, file hosting, chat, TURN relay for file data.
- **Two modes:** Web mode (browser-to-browser tuned WebRTC data channels) and Turbo mode (native Rust QUIC/TCP helper apps orchestrated via loopback API).

## 2. Non-Negotiables
- Honest speed claims: use ≥ 90% of what the link can carry; show measured speed + Link Efficiency %, never a promised rate.
- LAN-only enforcement: no TURN; STUN off by default (Section 15.3 allows `srflx` only if user explicitly enables "Allow STUN" in Settings, replacing "Verified on your network" with "Router NAT path"); verify `host`/`host` via `getStats()`.
- Server never sees file bytes or stores persistent state/IP logs.
- Privacy & security by default; WCAG 2.2 AA; Phase 0 benchmarks before building on hypotheses.

## 3. Speed Targets
- Web mode loopback (two tabs on one machine): ≥ 150 MB/s, otherwise investigate the engine and document the measured ceiling.
- Web mode on LAN: within 90% of best measured browser-to-browser ceiling for that link.
- Turbo mode loopback: ≥ 1.5 GB/s.
- Turbo mode Gigabit Ethernet: ≥ 112 MB/s sustained (≥ 94% payload line rate).
- Turbo mode Wi-Fi: ≥ 90% of `iperf3` TCP throughput between the same two devices at the same time.
- Time from page open to "device visible" on same LAN: p95 < 1.5 s.

## 4. Architecture & Stack
- **Frontend:** TypeScript, Svelte 5 + Vite, hand-written CSS tokens (Obsidian `#111111` / Arctic `#F5F4EB` / Accent `#F86939`), Web Workers, lazy WASM (BLAKE3, zstd), Cloudflare Pages.
- **Signaling:** Rust (`tokio` + `axum`, `dashmap`, `mimalloc`, HMAC room keys), Oracle Cloud VM behind Cloudflare.
- **Turbo:** Rust (`tokio`, `quinn`, `rustls`, `rcgen`, `mdns-sd`, `axum`, `blake3`, `zstd`, `rfd`, `tray-icon`).
- **Wire types:** `crates/se-proto` (`ts-rs`) and `crates/se-core` (binary framing, block bitmap, hashing helpers).

## 5–15. Protocol, Engine, UX, Design System, Security, Budgets & Clarifications
- **Binary Data Frame (little-endian):** `u8 magic = 0x53`, `u8 version = 1`, `u8 type (0x01 DATA | 0x02 DATA_ZSTD)`, `u8 flags`, `u32 transferId`, `u32 fileIndex`, `u64 offset`, `u32 payloadLen`, followed by payload bytes (24-byte header).
- **Block size:** 4 MiB resume/integrity unit (`BLAKE3(block)` + `BLAKE3(concat(blockHashes))`).
- **Design System:** Neumorphism + 3-color palette (`#111111`, `#F5F4EB`, `#F86939`), minimum 16 px radius everywhere, WCAG 2.2 AA (no orange body/small text on Arctic light theme; `#111111` on orange), Inter + optional Bebas Neue (≤ 30 KB).
- **Budgets:** First-load JS ≤ 50 KB gz/br, CSS ≤ 15 KB, fonts ≤ 60 KB, zero third-party requests, Lighthouse Perf ≥ 95 / A11y ≥ 98 / BP ≥ 98 / SEO ≥ 95.
- **Section 15 Overrides:**
  1. Loopback API responses MUST include `Cross-Origin-Resource-Policy: cross-origin` under COEP `require-corp`.
  2. Call `navigator.storage.estimate()` when the incoming request modal renders, and call `showSaveFilePicker()` / `showDirectoryPicker()` synchronously inside the Accept click handler before any `await`.
  3. STUN toggle allows `srflx` only when explicitly enabled, never TURN, replacing the LAN badge with "Router NAT path".
  4. Phase 0 runs loopback benchmarks automatically and provides `pnpm bench:lan` / `quic-lab` for user hardware LAN testing (`pending-lan-run` in `REPORT.md` if proceeding on loopback baselines first).
  5. Fall back from `ws://127.0.0.1` mixed-content blocks to HTTP SSE `GET /v1/events`.

