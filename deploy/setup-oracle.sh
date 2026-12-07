#!/usr/bin/env bash
# ShareEngine — Idempotent Production Setup Script for Oracle Cloud (OCI) Ubuntu ARM
# Usage: sudo bash deploy/setup-oracle.sh

set -euo pipefail

APP_DIR="/opt/shareengine"
BACKEND_DIR="${APP_DIR}/backend"
STATE_DIR="/var/lib/shareengine"
SERVICE_USER="shareengine"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash deploy/setup-oracle.sh)" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "[1/7] Updating apt packages and installing build + monitoring dependencies..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y \
  build-essential \
  pkg-config \
  libssl-dev \
  curl \
  ca-certificates \
  gnupg \
  debian-keyring \
  debian-archive-keyring \
  apt-transport-https \
  vnstat \
  iptables-persistent

echo "[2/7] Installing Caddy (if missing)..."
if ! command -v caddy >/dev/null 2>&1; then
  if ! apt-get install -y caddy; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    apt-get update -y
    apt-get install -y caddy
  fi
fi

echo "[3/7] Opening firewall ports 80/tcp, 443/tcp, 443/udp (HTTP/3), and 8443/udp (WebTransport)..."
ensure_iptables_accept() {
  local proto="$1"
  local port="$2"
  if ! iptables -C INPUT -p "${proto}" --dport "${port}" -m state --state NEW,ESTABLISHED -j ACCEPT 2>/dev/null; then
    iptables -I INPUT 1 -p "${proto}" --dport "${port}" -m state --state NEW,ESTABLISHED -j ACCEPT
  fi
}

ensure_iptables_accept tcp 80
ensure_iptables_accept tcp 443
ensure_iptables_accept udp 443
ensure_iptables_accept udp 8443
netfilter-persistent save >/dev/null 2>&1 || iptables-save > /etc/iptables/rules.v4 || true

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw allow 443/udp
  ufw allow 8443/udp
fi

echo "[4/7] Creating dedicated service user and state directory..."
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

mkdir -p "${APP_DIR}" "${STATE_DIR}"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${STATE_DIR}"
chmod 750 "${STATE_DIR}"

if [[ "${REPO_ROOT}" != "${APP_DIR}" ]]; then
  echo "[4b] Syncing backend and deploy files to ${APP_DIR}..."
  mkdir -p "${BACKEND_DIR}" "${APP_DIR}/deploy"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete --exclude='target/' --exclude='usage.json*' "${REPO_ROOT}/backend/" "${BACKEND_DIR}/"
  else
    tar --exclude='target' --exclude='usage.json*' -C "${REPO_ROOT}/backend" -cf - . | tar -C "${BACKEND_DIR}" -xf -
  fi
  cp -a "${REPO_ROOT}/deploy/." "${APP_DIR}/deploy/"
fi

# Optional WebTransport TLS cert staging directory (systemd sandboxes shareengine away from /var/lib/caddy)
mkdir -p /etc/shareengine/certs
chown -R root:"${SERVICE_USER}" /etc/shareengine/certs
chmod 750 /etc/shareengine/certs

if [[ ! -f "${APP_DIR}/.env" ]]; then
  cp "${APP_DIR}/deploy/.env.production.example" "${APP_DIR}/.env"
  chmod 640 "${APP_DIR}/.env"
  chown root:"${SERVICE_USER}" "${APP_DIR}/.env"
  echo "Created ${APP_DIR}/.env from template — edit ALLOWED_ORIGIN & ADMIN_TOKEN before public launch!"
fi

echo "[5/7] Installing Rust toolchain (if needed) and compiling release binary..."
if ! command -v cargo >/dev/null 2>&1; then
  curl --proto '=https://' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
fi
# shellcheck disable=SC1091
[[ -f "${HOME}/.cargo/env" ]] && source "${HOME}/.cargo/env"

cd "${BACKEND_DIR}"
cargo build --release
chmod 755 "${APP_DIR}" "${BACKEND_DIR}"
chmod -R a+rX "${APP_DIR}/backend/target/release"

echo "[6/7] Installing systemd service and Caddyfile..."
cp "${APP_DIR}/deploy/shareengine.service" /etc/systemd/system/shareengine.service
if [[ ! -f /etc/caddy/Caddyfile ]] || ! grep -q "127.0.0.1:8080" /etc/caddy/Caddyfile; then
  if [[ -f /etc/caddy/Caddyfile ]]; then
    cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$(date +%Y%m%d%H%M%S)"
  fi
  cp "${APP_DIR}/deploy/Caddyfile" /etc/caddy/Caddyfile
else
  echo "Keeping existing customized /etc/caddy/Caddyfile (already proxies 127.0.0.1:8080)."
fi

echo "[7/7] Enabling and starting vnstat, shareengine, and caddy..."
systemctl daemon-reload
systemctl enable --now vnstat
systemctl enable --now shareengine
systemctl restart shareengine
systemctl enable --now caddy
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy || systemctl restart caddy

echo ""
echo "ShareEngine backend setup complete!"
echo "Next steps:"
echo "  1. Edit /opt/shareengine/.env (set ALLOWED_ORIGIN & generate a strong ADMIN_TOKEN)"
echo "  2. Edit /etc/caddy/Caddyfile (replace api.yourdomain.com) then: sudo systemctl reload caddy"
echo "  3. Optional WebTransport (WT_ENABLED=true): copy Caddy's DuckDNS/ACME cert & key into /etc/shareengine/certs/"
echo "     with chmod 640 + root:shareengine ownership and set WT_CERT_PATH / WT_KEY_PATH in /opt/shareengine/.env"
echo "  4. Verify health: curl -s http://127.0.0.1:8080/health"
