# ShareEngine — Production Deployment Runbook

Zero-cost, zero-downtime deployment guide pairing **Oracle Cloud (OCI) Ubuntu ARM (Always Free)** for the Rust signaling + Stealth Relay server with **Cloudflare Pages** for the SvelteKit edge frontend.

---

## 1. Oracle Cloud (OCI) Network Setup

### VCN Security List / NSG Ingress Rules
In **Oracle Cloud Console → Networking → Virtual Cloud Networks → Your VCN → Public Subnet → Default Security List → Add Ingress Rules**, add these stateless/stateful rules (`Source CIDR: 0.0.0.0/0`):

| Protocol | Destination Port | Purpose |
|---|---|---|
| **TCP** | `80` | Let's Encrypt / ACME HTTP-01 challenge + HTTP→HTTPS redirect (Caddy) |
| **TCP** | `443` | Automatic HTTPS (TLS 1.3), `https://` API, and `wss://` Stealth Relay |
| **UDP** | `443` | HTTP/3 (QUIC) transport via Caddy |
| **TCP** | `22` | SSH server administration (restrict source CIDR to your IP recommended) |

> **Note:** Oracle Ubuntu ARM images also enforce strict OS-level `iptables` rules by default. The `deploy/setup-oracle.sh` script automatically inserts `ACCEPT` rules for `80/tcp`, `443/tcp`, and `443/udp` and persists them across reboots.

---

## 2. Backend Provisioning (Oracle Ubuntu ARM + Caddy)

SSH into your Oracle Ubuntu ARM instance (`VM.Standard.A1.Flex`, e.g., 2–4 OCPUs, 12–24 GB RAM):

```bash
sudo mkdir -p /opt/shareengine
sudo chown "$USER":"$USER" /opt/shareengine
git clone https://github.com/<your-org>/shareengine.git /opt/shareengine
cd /opt/shareengine
sudo bash deploy/setup-oracle.sh
```

Then configure your real domain and admin token:

1. **Edit `/opt/shareengine/.env`:**
   ```bash
   sudo nano /opt/shareengine/.env
   ```
   Set:
   - `ENV=production`
   - `ALLOWED_ORIGIN=https://yourdomain.com` (comma-separate if you also want `https://www.yourdomain.com`)
   - `ADMIN_TOKEN=<long-random-hex-token>` (e.g., generate with `openssl rand -hex 32`)

2. **Edit `/etc/caddy/Caddyfile`:**
   ```bash
   sudo nano /etc/caddy/Caddyfile
   ```
   Replace `api.yourdomain.com` with your actual backend hostname, then restart/reload:
   ```bash
   sudo systemctl restart shareengine
   sudo caddy validate --config /etc/caddy/Caddyfile
   sudo systemctl reload caddy
   ```

---

## 3. Cloudflare DNS Configuration

In **Cloudflare Dashboard → DNS → Records**:

| Type | Name | Target / IP | Proxy Status | Why |
|---|---|---|---|---|
| **CNAME** | `@` (or `www`) | `<your-project>.pages.dev` | **Proxied (Orange Cloud)** | Global CDN edge delivery + Cloudflare Pages static/security headers |
| **A** | `api` (`api.yourdomain.com`) | `<ORACLE_PUBLIC_IP>` | **DNS Only (Grey Cloud)** | **CRITICAL:** Bypasses Cloudflare's proxy buffer, 100 MB body limit, and WebSocket edge limits — streams direct high-speed encrypted chunks + native HTTP/3 (UDP 443) straight to Caddy |

> **Why Grey Cloud for `api.yourdomain.com`?**
> ShareEngine streams unlimited file sizes over persistent WebSockets in Stealth Mode and relies on genuine TCP client IP preservation (`X-Forwarded-For`) via Caddy for LAN radar matching and `9.5 TB` outbound accounting. Proxying WebSockets through Orange Cloud introduces buffering overhead and proxy limits.

---

## 4. Cloudflare Workers Build Settings (Frontend)

In **Cloudflare Dashboard → Workers & Pages → Create application → Import a repository**:

- **Project name:** `shareengine` *(must match `"name"` in `frontend/wrangler.jsonc`)*
- **Root directory:** `frontend` *(under Advanced settings)*
- **Build command:** `npm run build`
- **Deploy command:** `npx wrangler deploy`
- **Node version:** `22` (via `NODE_VERSION=22` build env var)

Add **Build / Environment Variables**:

| Variable | Value |
|---|---|
| `NODE_VERSION` | `22` |
| `VITE_API_URL` | `https://api.yourdomain.com` |
| `VITE_WS_URL` | `wss://api.yourdomain.com` |

> Security & PWA headers in `frontend/_headers` (`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy: camera=(self)`, `sw.js` `no-store`) and Workers Static Assets config in `frontend/wrangler.jsonc` are bundled automatically by `@sveltejs/adapter-cloudflare` into `.svelte-kit/cloudflare/`.

---

## 5. Cost Protection & Live Monitoring

### A. $1 / ₹100 OCI Budget Alert (Safety Net)
Oracle Cloud Always Free grants **10 TB/month outbound transfer**. ShareEngine hard-caps Stealth Relay traffic at **9.5 TB** (`9_500_000_000_000` bytes) and persists counters across restarts in `/var/lib/shareengine/usage.json`. As an extra billing guard:

1. Open **Oracle Cloud Console → Billing & Cost Management → Cost Management → Budgets**.
2. Click **Create Budget**:
   - **Name:** `shareengine-always-free-guard`
   - **Target type:** `Compartment` (Root / ShareEngine compartment)
   - **Schedule:** `Monthly`
   - **Budget amount:** `$1.00` (or `₹100` in INR accounts)
   - **Alert threshold:** `100%` of **Actual Spend** AND `100%` of **Forecasted Spend** → enter your alert email.

### B. Checking Live Traffic & Service Health on Server
```bash
# 1. Check systemd service health & recent logs
sudo systemctl status shareengine
sudo journalctl -u shareengine -n 50 --no-pager

# 2. Check Caddy HTTPS/HTTP3 & reverse proxy status
sudo systemctl status caddy

# 3. Inspect OS-level monthly outbound bandwidth (verify stay < 10 TB)
vnstat -m
vnstat -h

# 4. Query ShareEngine internal metrics & persisted 9.5 TB counter
curl -s -H "Authorization: Bearer YOUR_ADMIN_TOKEN" https://api.yourdomain.com/api/stats
# -> {"active_rooms":...,"outbound_bytes_month":...,"cap_bytes":9500000000000}
```

