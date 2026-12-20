# ShareEngine

**LAN-only file, folder, text, and link transfer — built to saturate your local network.**

> **Phase 4 Status:** Turbo Mode complete (`apps/turbo`, `apps/web`, `apps/signal`, `crates/se-core`, `crates/se-proto`, `crates/se-wasm`, `infra/`). Adds the cross-platform Rust Turbo agent (`shareengine-turbo`: system tray + `--headless`, Multi-TCP+TLS default + QUIC fallback, `4 MiB` aligned disk pipeline + `rayon` BLAKE3 + adaptive `zstd` + kill/restart resume, mDNS `_shareengine._tcp` discovery, mutual TLS 1.3 cert pinning + 4-word SAS, and hardened `127.0.0.1:47821–47830` loopback HTTP/WS/SSE API with unsigned Windows/macOS/Linux installers & Linux `sysctl` tuning script) plus Desktop-only lazy-loaded Web UI LNA consent integration (`targetAddressSpace: 'loopback'`). All speed claims come strictly from saved benchmark outputs in [bench/results/](bench/results/) (`turbo-loopback.json` + Phase 0 baselines in [bench/results/REPORT.md](bench/results/REPORT.md)); two-device LAN runs remain `pending-lan-run` via `pnpm bench:lan`.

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
    turbo/                 # Rust Turbo agent (Multi-TCP+TLS/QUIC, mDNS, tray + loopback API, packaging/)
    web/                   # Svelte 5 + Vite + TS PWA (strict Desktop/Mobile split, /lab, SW, Desktop Turbo bridge)
  bench/
    webrtc-lab/            # Browser WebRTC DataChannel matrix lab (loopback + LAN HTTPS)
    quic-lab/              # Rust QUIC (quinn) vs Multi-TCP+TLS (rustls) benchmark
    disk-lab/              # Native Rust + Browser OPFS/FSA disk & hashing benchmarks
    scripts/               # Single-command LAN coordinator & SVG/REPORT.md generator
    results/               # Saved CSV/JSON benchmark outputs, charts/, REPORT.md, and turbo-loopback.json
  e2e/                     # Playwright E2E tests (phase1–phase4: 1 GB Web & Turbo BLAKE3, resume, folder, 5k files, SAS/LNA)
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
5. *(Optional — Desktop Turbo mode)* Start the native Turbo agent (`apps/turbo`) and click **Connect Turbo** inside the Desktop UI (never auto-probed on initial page load):
   ```bash
   cargo run -p turbo -- --port 47821
   # Loopback speed gate benchmark:
   cargo run --release -p turbo -- bench-loopback --bytes-mib 1024 --streams 8 --out bench/results/turbo-loopback.json
   ```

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
