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
