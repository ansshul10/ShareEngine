#!/usr/bin/env bash
set -euo pipefail

# Refresh UFW rules so port 443 accepts traffic ONLY from Cloudflare IPv4/IPv6 ranges.

TMP_V4="$(mktemp)"
TMP_V6="$(mktemp)"
trap 'rm -f "$TMP_V4" "$TMP_V6"' EXIT

curl -fsSL https://www.cloudflare.com/ips-v4 -o "$TMP_V4"
curl -fsSL https://www.cloudflare.com/ips-v6 -o "$TMP_V6"

if [[ ! -s "$TMP_V4" || ! -s "$TMP_V6" ]]; then
  echo "Failed to fetch valid Cloudflare IP lists; aborting firewall update." >&2
  exit 1
fi

# Remove existing 443 rules tagged shareengine-cf
while IFS= read -r num; do
  ufw --force delete "$num"
done < <(ufw status numbered | grep 'shareengine-cf' | sed -n 's/^\[\s*\([0-9]\+\)\].*/\1/p' | sort -rn)

while IFS= read -r cidr; do
  [[ -n "$cidr" ]] && ufw allow from "$cidr" to any port 443 proto tcp comment 'shareengine-cf'
done < "$TMP_V4"

while IFS= read -r cidr; do
  [[ -n "$cidr" ]] && ufw allow from "$cidr" to any port 443 proto tcp comment 'shareengine-cf'
done < "$TMP_V6"

ufw reload

