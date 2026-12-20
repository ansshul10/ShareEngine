#!/usr/bin/env bash
set -euo pipefail

# Idempotent setup for Oracle Cloud Ubuntu/Debian VM hosting apps/signal behind Caddy + Cloudflare.
# Run as root (sudo bash setup.sh).

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Run as root" >&2
  exit 1
fi

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  ca-certificates curl ufw unattended-upgrades caddy

if ! id -u shareengine >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin shareengine
fi

install -d -o shareengine -g shareengine -m 0755 /opt/shareengine
install -d -o root -g shareengine -m 0750 /etc/shareengine
install -d -o root -g caddy -m 0750 /etc/cloudflare

if [[ ! -f /etc/shareengine/signal.env ]]; then
  SECRET="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
  cat >/etc/shareengine/signal.env <<EOF
SE_BIND=127.0.0.1:8787
SE_ALLOWED_ORIGINS=https://{{DOMAIN}}
SE_ROOM_SECRET=${SECRET}
SE_TRUST_CF=true
SE_LOG=signal=info
SE_MAX_CONNS_PER_IP=32
SE_METRICS_LOOPBACK_ONLY=true
EOF
  chown root:shareengine /etc/shareengine/signal.env
  chmod 0640 /etc/shareengine/signal.env
  echo "Created /etc/shareengine/signal.env (replace {{DOMAIN}} with your domain)"
fi

cat >/etc/sysctl.d/99-shareengine.conf <<'EOF'
net.core.somaxconn = 65535
net.ipv4.tcp_keepalive_time = 60
net.ipv4.tcp_keepalive_intvl = 10
net.ipv4.tcp_keepalive_probes = 6
fs.file-max = 500000
EOF
sysctl --system

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
install -m 0755 "${SCRIPT_DIR}/refresh-cf-ips.sh" /usr/local/sbin/refresh-cf-ips.sh
install -m 0644 "${SCRIPT_DIR}/refresh-cf-ips.service" /etc/systemd/system/refresh-cf-ips.service
install -m 0644 "${SCRIPT_DIR}/refresh-cf-ips.timer" /etc/systemd/system/refresh-cf-ips.timer
install -m 0644 "${SCRIPT_DIR}/shareengine-signal.service" /etc/systemd/system/shareengine-signal.service
install -m 0644 "${SCRIPT_DIR}/Caddyfile" /etc/caddy/Caddyfile

ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw --force enable
/usr/local/sbin/refresh-cf-ips.sh

systemctl daemon-reload
systemctl enable --now refresh-cf-ips.timer
systemctl enable shareengine-signal.service
systemctl restart caddy || true

echo "Setup complete. Place Cloudflare Origin CA certs in /etc/cloudflare/ and deploy the binary with deploy.sh."

