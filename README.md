# ShareEngine

**LAN-only file, folder, text, and link transfer — built to saturate your local network.**

> **Phase 0 Status:** Benchmark labs and measurement harness only. Product UI (`apps/web`), signaling server (`apps/signal`), and Turbo tray app (`apps/turbo`) begin in Phase 1 after Phase 0 benchmark review. No unmeasured speed numbers appear anywhere in this repository.

---

## Repository Layout

```text
shareengine/
  AGENTS.md                # Non-negotiables, product definition, speed targets
  docs/                    # SPEC.md, DECISIONS.md, BENCHMARKS.md
  crates/
    se-core/               # Binary framing header, block size constants, BLAKE3 helpers
  bench/
    webrtc-lab/            # Browser WebRTC DataChannel matrix lab (loopback + LAN HTTPS)
    quic-lab/              # Rust QUIC (quinn) vs Multi-TCP+TLS (rustls) benchmark
    disk-lab/              # Native Rust + Browser OPFS/FSA disk & hashing benchmarks
    scripts/               # Single-command LAN coordinator & SVG/REPORT.md generator
    results/               # Saved CSV/JSON benchmark outputs, charts/, and REPORT.md
```

---

## Prerequisites

- **Rust toolchain:** stable `rustc` / `cargo` with `rustfmt` and `clippy`
- **Node.js & pnpm:** Node 22+ and `pnpm` 9+
- **Browser automation:** Chromium / Google Chrome (for Playwright loopback tests)
- **Optional LAN baseline tool:** `iperf3` on `PATH` for native LAN TCP reference comparisons

Install JS workspace dependencies:

```bash
pnpm install
```

---

## Phase 0 Commands

```bash
# Run automated loopback benchmarks across all three labs and rebuild REPORT.md
pnpm bench:loopback

# Start the single-command LAN coordinator for two-device Wi-Fi / Ethernet testing
pnpm bench:lan

# Regenerate SVG charts and bench/results/REPORT.md from saved CSV/JSON results
pnpm bench:report
```

---

## Quality Gates

```bash
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm lint
pnpm typecheck
pnpm test
```

---

## Evidence & Findings

See [bench/results/REPORT.md](bench/results/REPORT.md) for all measured loopback numbers, LAN status, and the Phase 0 evidence behind our Phase 1–4 engine defaults.

