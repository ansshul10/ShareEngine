# ShareEngine Deployment & Release Runbook

This guide covers end-to-end production deployment (**Cloudflare Pages + Oracle Cloud Always Free ARM VM**), CI/CD secrets, release signing for `apps/turbo`, and local two-device HTTPS LAN verification.

---

## 1. Required Accounts & Secrets (User-Supplied)

| Item | Where Configured | Purpose |
|---|---|---|
| Custom domain (`<DOMAIN>`) | GitHub repo variable `SHAREENGINE_DOMAIN`, [infra/cloudflare/_headers](../infra/cloudflare/_headers), [infra/oracle/Caddyfile](../infra/oracle/Caddyfile) | Serves web origin `https://<DOMAIN>` and WSS signaling `wss://signal.<DOMAIN>/ws` |
| Cloudflare API Token & Account ID | GitHub secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Deploys `apps/web/dist` cleanly via `.github/workflows/deploy-web.yml` |
| Cloudflare Origin CA cert + key & Authenticated Origin Pulls CA | `/etc/cloudflare/origin.crt`, `origin.key`, `authenticated_origin_pull_ca.pem` on Oracle VM | Enforces end-to-end **Full (strict)** mTLS between Cloudflare edge and Oracle Caddy |
| `SE_ROOM_SECRET` | `/etc/shareengine/signal.env` on Oracle VM (`setup.sh` auto-generates 32 random bytes) | HMAC key for ephemeral network rooms (never shared or persisted on clients) |
| Optional code-signing & updater secrets | `WINDOWS_PFX_BASE64`, `APPLE_CERT_BASE64`, `APPLE_NOTARY_*`, `TURBO_UPDATE_SIGNING_KEY_PEM` | Signs Windows/macOS installers and Ed25519 `update-manifest.json` on `v*` tags |

---

## 2. Signaling Server (`apps/signal` on Oracle Cloud Always Free ARM VM)

### 2.1 Provision the VM (`infra/oracle/setup.sh`)
1. Provision an Ubuntu/Debian **Ampere ARM (`aarch64`)** VM in the Oracle Cloud region closest to your users.
2. In the OCI **VCN Security List**, allow **TCP `22` (SSH from your admin IP)** and **TCP `443` (HTTPS/WSS)**. Keep `8787` closed externally; Caddy terminates TLS on `127.0.0.1:8787`.
3. Copy `infra/oracle/*` onto the VM and run as root:
   ```bash
   sudo bash infra/oracle/setup.sh
   ```
   `setup.sh` installs `caddy`, `ufw`, and `unattended-upgrades`; creates unprivileged user `shareengine`; configures `sysctl` (`somaxconn = 65535`, `fs.file-max = 500000`); sets up daily Cloudflare IP UFW firewall refreshes (`refresh-cf-ips.timer`); and generates `/etc/shareengine/signal.env`.
4. Replace `{{DOMAIN}}` in `/etc/shareengine/signal.env` and `/etc/caddy/Caddyfile`, place your Cloudflare Origin CA cert/key and Authenticated Origin Pulls CA in `/etc/cloudflare/`, then reload Caddy:
   ```bash
   sudo systemctl reload caddy
   ```

### 2.2 Cross-Compile & Deploy (`deploy.sh`)
Build the ARM64 release binary (`lto = true`, `codegen-units = 1`, `panic = "abort"`) and deploy atomically with `/healthz` verification and automatic rollback on failure:
```bash
CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
  cargo build --release -p signal --target aarch64-unknown-linux-gnu

bash infra/oracle/deploy.sh ubuntu@<ORACLE_VM_IP> \
  target/aarch64-unknown-linux-gnu/release/signal
```
Internal Prometheus metrics remain restricted to loopback (`127.0.0.1:8787/metrics`) and are blocked `403` at Caddy.

---

## 3. Cloudflare Pages & Edge Rules (`apps/web`)

1. Point `signal.<DOMAIN>` proxied (Orange Cloud) to `<ORACLE_VM_IP>`, enable **WebSockets**, set **SSL/TLS mode = Full (strict)**, turn on **Authenticated Origin Pulls**, enable **HTTP/3 + Brotli + Early Hints**, and disable Rocket Loader / Auto Minify.
2. Add a Cloudflare WAF rate-limit rule matching `signal.<DOMAIN>/ws` to complement in-app `20 msg/s` and `SE_MAX_CONNS_PER_IP` caps.
3. Build and deploy manually (or push to `main` with `SHAREENGINE_DOMAIN` configured for automatic deployment):
   ```bash
   VITE_SIGNAL_URL=wss://signal.<DOMAIN>/ws pnpm --filter @shareengine/web build
   sed "s/{{DOMAIN}}/<DOMAIN>/g" infra/cloudflare/_headers > apps/web/dist/_headers
   cp infra/cloudflare/_redirects apps/web/dist/_redirects
   npx wrangler pages deploy apps/web/dist --project-name=shareengine
   ```

---

## 4. Turbo Helper Releases & Loopback Origin Allowlist

- In release builds of `apps/turbo`, loopback requests check exact `Origin` allowlists (`DEFAULT_PROD_ORIGIN`, `SE_TURBO_PRODUCTION_ORIGIN`, or `SE_TURBO_ALLOWED_ORIGINS` — set `SE_TURBO_PRODUCTION_ORIGIN=https://<DOMAIN>` if deploying on a custom domain outside `shareengine.pages.dev`).
- Tagging `git tag v0.1.0 && git push origin v0.1.0` triggers `.github/workflows/release-turbo.yml`, packaging Windows, macOS, and Linux installers plus `SHA256SUMS.txt` and `update-manifest.json` via [infra/ci/sign-update-manifest.mjs](../infra/ci/sign-update-manifest.mjs).
- On Linux systems running Turbo Mode, run `sudo bash apps/turbo/packaging/tune-linux.sh` to raise `net.core.rmem_max` / `wmem_max` socket buffer ceilings to `8 MiB`.

---

## 5. Local Two-Device LAN Testing (`mkcert` HTTPS)

WebRTC host ICE discovery and File System Access / OPFS require HTTPS when opened from another device via LAN IP:
```bash
mkcert -install
mkcert -cert-file cert.pem -key-file key.pem localhost 127.0.0.1 <YOUR_LAN_IP>
SE_BIND=0.0.0.0:8787 SE_ALLOWED_ORIGINS=https://<YOUR_LAN_IP>:5173 cargo run -p signal
SE_DEV_TLS_CERT=cert.pem SE_DEV_TLS_KEY=key.pem pnpm --filter @shareengine/web dev -- --host 0.0.0.0
```
Open `https://<YOUR_LAN_IP>:5173` on both devices on the same Wi-Fi network, or run the standalone Phase 0/5 hardware benchmark coordinator with `pnpm bench:lan`.

