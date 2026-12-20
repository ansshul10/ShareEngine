#!/usr/bin/env bash
set -euo pipefail

# ShareEngine Turbo Linux socket buffer & BBR tuning helper (Phase 4)
# Requests 16 MiB kernel socket buffer ceiling so Turbo's 8 MiB TCP/UDP buffers apply cleanly.

CONF_PATH="/etc/sysctl.d/99-shareengine-turbo.conf"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run with sudo: sudo bash $0" >&2
  exit 1
fi

cat <<'EOF' > "${CONF_PATH}"
# ShareEngine Turbo high-speed LAN socket tuning
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 131072 16777216
net.ipv4.tcp_wmem = 4096 131072 16777216
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
EOF

sysctl --system >/dev/null
echo "Applied ShareEngine Turbo Linux tuning (${CONF_PATH}):"
sysctl net.core.rmem_max net.core.wmem_max net.ipv4.tcp_congestion_control

