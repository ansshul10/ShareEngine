#!/usr/bin/env bash
set -euo pipefail

# Atomic upload + /healthz check + automatic rollback on failure.
# Usage: ./deploy.sh <ssh-host> <path-to-aarch64-signal-binary>

SSH_HOST="${1:?Usage: deploy.sh <user@host> <signal-binary-path>}"
BIN_PATH="${2:?Usage: deploy.sh <user@host> <signal-binary-path>}"

if [[ ! -f "$BIN_PATH" ]]; then
  echo "Binary not found: $BIN_PATH" >&2
  exit 1
fi

scp "$BIN_PATH" "${SSH_HOST}:/tmp/shareengine-signal.new"

ssh "$SSH_HOST" bash -s <<'EOF'
set -euo pipefail
TARGET="/opt/shareengine/signal"
PREV="/opt/shareengine/signal.prev"

if [[ -f "$TARGET" ]]; then
  cp -f "$TARGET" "$PREV"
fi

install -o shareengine -g shareengine -m 0755 /tmp/shareengine-signal.new "$TARGET"
rm -f /tmp/shareengine-signal.new

systemctl restart shareengine-signal.service
sleep 1

if ! curl -fsS http://127.0.0.1:8787/healthz >/dev/null; then
  echo "Health check failed; rolling back to previous binary..." >&2
  if [[ -f "$PREV" ]]; then
    install -o shareengine -g shareengine -m 0755 "$PREV" "$TARGET"
    systemctl restart shareengine-signal.service
  fi
  exit 1
fi

echo "Deploy verified via /healthz."
EOF

