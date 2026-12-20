# ShareEngine

**LAN-only file, folder, text, and link transfer — built to saturate your local network.**

> **Phase 3 Status:** Trust & Daily Use complete (`apps/web`, `apps/signal`, `crates/se-core`, `crates/se-proto`, `crates/se-wasm`, `infra/`). Builds on Phase 1–2 with fail-closed `Ed25519`/`ECDSA P-256` DTLS `a=fingerprint:` signatures, deterministic 4-word SAS pairing, `/devices` trust/auto-accept/pinning/blocking/rate-limiting (`se_devices_v1`), local-only searchable `/history` (`se_history_v1`), 2-tap E2E encrypted text/link/clipboard transfers, non-blocking one-to-many `BoundedBroadcastRing` fan-out, `/settings` live Capability Matrix & storage controls, and WCAG 2.2 AA dialog focus traps. All speed claims and defaults remain backed by Phase 0 loopback measurements in [bench/results/REPORT.md](bench/results/REPORT.md); LAN hardware tests remain `pending-lan-run` via `pnpm bench:lan`.

---

## Repository Layout

```text
shareengine/
  AGENTS.md                # Non-negotiables, product definition, speed targets
  docs/                    # SPEC.md, DECISIONS.md, BENCHMARKS.md
  crates/
    se-core/               # Binary framing header, block size constants, BLAKE3 helpers
    se-proto/              # Wire protocol types (serde + ts-rs -> apps/web/src/lib/proto)
    se-wasm/               # Pure-Rust BLAKE3 wasm32-unknown-unknown kernel (no C glue)
  apps/
    signal/                # Rust axum/tokio WebSocket signaling server (HMAC rooms)
    web/                   # Svelte 5 + Vite + TS PWA (strict Desktop/Mobile split, /lab, SW)
  bench/
    webrtc-lab/            # Browser WebRTC DataChannel matrix lab (loopback + LAN HTTPS)
    quic-lab/              # Rust QUIC (quinn) vs Multi-TCP+TLS (rustls) benchmark
    disk-lab/              # Native Rust + Browser OPFS/FSA disk & hashing benchmarks
    scripts/               # Single-command LAN coordinator & SVG/REPORT.md generator
    results/               # Saved CSV/JSON benchmark outputs, charts/, and REPORT.md
  e2e/                     # Playwright E2E tests (phase1 + phase2 + phase3: 1 GB BLAKE3, resume, folder, 5k files, SAS/pairing, text, broadcast, /history)
  infra/
    cloudflare/            # Cloudflare Pages _headers, _redirects, wrangler.toml
    oracle/                # Oracle Cloud VM setup.sh, systemd unit, Caddyfile, CF firewall refresh, deploy.sh
```

---

## Local Development (Single Machine)

1. Install JS dependencies and generate subsetted fonts:
   ```bash
   pnpm install
   ```
2. Start the Rust signaling server (`apps/signal`):
   ```bash
   cargo run -p signal
   ```
3. Start the Svelte web app (`apps/web`) in another terminal:
   ```bash
   pnpm --filter @shareengine/web dev
   ```
4. Open `http://localhost:5173` in two browser tabs or two browser contexts.

---

## Testing Across Two Real Devices on LAN (HTTPS Required)

WebRTC host candidate discovery and File System Access / OPFS APIs require a **Secure Context (`https://`)** when accessed over a LAN IP (e.g., `https://192.168.1.42:5173`).

1. Install [`mkcert`](https://github.com/FiloSottile/mkcert) and trust a local CA on your machine:
   ```bash
   mkcert -install
   mkcert -cert-file cert.pem -key-file key.pem localhost 127.0.0.1 <YOUR_LAN_IP>
   ```
2. Start `apps/signal` bound to all interfaces (`0.0.0.0`) with your LAN origin allowed:
   ```bash
   SE_BIND=0.0.0.0:8787 SE_ALLOWED_ORIGINS=https://<YOUR_LAN_IP>:5173 cargo run -p signal
   ```
   *(For WSS behind TLS on LAN, terminate TLS with Caddy/mkcert in front of `127.0.0.1:8787`, or pass `?signal=ws://<YOUR_LAN_IP>:8787/ws` only during local testing.)*
3. Start Vite with your `mkcert` certificate:
   ```bash
   SE_DEV_TLS_CERT=cert.pem SE_DEV_TLS_KEY=key.pem pnpm --filter @shareengine/web dev -- --host 0.0.0.0
   ```
4. Open `https://<YOUR_LAN_IP>:5173` on both devices on the same Wi-Fi network.

---

## Quality Gates & E2E Tests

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

---

## Evidence & Findings

See [bench/results/REPORT.md](bench/results/REPORT.md) for all measured Phase 0 loopback numbers and the evidence behind our Phase 1 defaults (`N = 2`, `64 KiB` chunking, `1 MiB / 4 MiB` watermarks, `4 MiB` aligned disk writes).
