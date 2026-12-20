# ShareEngine

**LAN-only file, folder, text, and link transfer — built to saturate your local network.**

> **Phase 5 Status (Launch Ready):** Security hardening, fuzzing, load verification, CI/CD, and documentation complete (`docs/THREAT_MODEL.md`, `docs/DEPLOY.md`, `docs/THIRD_PARTY.md`, `fuzz/`, `apps/signal/tools/loadtest`, `.github/workflows/`, `infra/ci/`). Every UI/documentation figure comes directly from verified benchmark outputs in [bench/results/](bench/results/) (`REPORT.md`, `turbo-loopback.json`, `signal-loadtest.json`); two-device LAN runs remain `pending-lan-run` via `pnpm bench:lan`.

---

## Repository Layout

```text
shareengine/
  AGENTS.md                # Non-negotiables, product definition, speed targets
  docs/                    # SPEC.md, DECISIONS.md, THREAT_MODEL.md, DEPLOY.md, BENCHMARKS.md, THIRD_PARTY.md
  .github/workflows/       # CI, Cloudflare Pages deploy, and tagged cross-OS Turbo release signing
  crates/
    se-core/               # Binary framing header, block size constants, BLAKE3 helpers
    se-proto/              # Wire protocol types (serde + ts-rs -> apps/web/src/lib/proto)
    se-wasm/               # Pure-Rust BLAKE3 wasm32-unknown-unknown kernel (no C glue)
    se-mobile-core/        # Shared Android/iOS Rust transfer core (Multi-TCP+TLS, BLAKE3, mDNS, C FFI)
  apps/
    signal/                # Rust axum/tokio WebSocket signaling server + tools/loadtest
    turbo/                 # Rust Turbo agent (Multi-TCP+TLS/QUIC, mDNS, tray + loopback API, LAN HTTP/HTTPS)
    web/                   # Svelte 5 + Vite + TS PWA (strict Desktop/Mobile split, /lab, /how-it-works, SW)
    extension/             # Manifest V3 browser extension (dist/chrome + dist/firefox)
    mobile/                # Tauri 2 Mobile + Android Wi-Fi Direct / iOS Network scaffold (see apps/mobile/README.md)
  fuzz/                    # libFuzzer targets + adversarial seed corpus (cargo +nightly fuzz)
  bench/
    webrtc-lab/            # Browser WebRTC DataChannel matrix lab (loopback + LAN HTTPS)
    quic-lab/              # Rust QUIC (quinn) vs Multi-TCP+TLS (rustls) benchmark
    disk-lab/              # Native Rust + Browser OPFS/FSA disk & hashing benchmarks
    scripts/               # Single-command LAN coordinator & SVG/REPORT.md generator
    results/               # Saved CSV/JSON benchmark outputs, charts/, REPORT.md, turbo-loopback.json, signal-loadtest.json
  e2e/                     # Playwright E2E tests (phase1–phase5 + Lighthouse CI)
  infra/
    cloudflare/            # Cloudflare Pages _headers, _redirects, wrangler.toml
    oracle/                # Oracle Cloud VM setup.sh, systemd unit, Caddyfile, CF firewall refresh, deploy.sh
    ci/                    # Release checksum + Ed25519 manifest signer (sign-update-manifest.mjs)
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
5. *(Optional — Desktop Turbo mode & One-Sided Turbo)* Start the native Turbo agent (`apps/turbo`) and click **Connect Turbo** inside the Desktop UI (never auto-probed on initial page load):
   ```bash
   cargo run -p turbo -- --port 47821
   # Opt-in One-Sided Turbo (allows Mobile/Desktop browsers with no app to transfer at parallel TCP speed):
   cargo run -p turbo -- --port 47821 --lan-http
   # With trusted mkcert / LAN HTTPS TLS cert (required when web origin is HTTPS):
   cargo run -p turbo -- --port 47821 --lan-cert cert.pem --lan-key key.pem --lan-host 192-168-1-42.lan.<DOMAIN>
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

## Browser Extension (`apps/extension` — Chrome, Edge & Firefox)

Build both Manifest V3 bundles (`dist/chrome` and `dist/firefox`) using only minimal permissions (`activeTab`, `contextMenus`, `storage` — zero broad host permissions):

```bash
pnpm --filter @shareengine/extension build
```

- **Chrome / Microsoft Edge:** Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select `apps/extension/dist/chrome`.
- **Firefox:** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `apps/extension/dist/firefox/manifest.json`.
- **Usage:** Right-click selected text, links, images, or pages (`Send to ShareEngine`) or click the toolbar icon to beam via the open ShareEngine tab (`#se-ext=` fragment, `focus-existing`) or directly through the local Turbo agent (`127.0.0.1:47821–47830` with tray approval).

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

## Security, Deployment & Evidence

- **Security Threat Model & Fuzzing:** [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md)
- **Production Deployment Runbook (Cloudflare + Oracle VM):** [docs/DEPLOY.md](docs/DEPLOY.md)
- **Third-Party Licenses & Audit Status:** [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md)
- **Measured Benchmarks & Method:** [bench/results/REPORT.md](bench/results/REPORT.md) and [docs/BENCHMARKS.md](docs/BENCHMARKS.md)
