#!/usr/bin/env bash
set -euo pipefail

: "${RENEWED_LINEAGE:?Certbot must provide RENEWED_LINEAGE}"

# Global Certbot hooks run for every renewed certificate. Ignore other services.
expected_lineage_file=/etc/agent-rooms/hub-certbot-lineage
if [[ ! -r "$expected_lineage_file" ]]; then
  echo "Skipping Hub certificate hook: $expected_lineage_file is missing." >&2
  exit 0
fi
read -r expected_lineage < "$expected_lineage_file"
if [[ -z "$expected_lineage" ]]; then
  echo "Skipping Hub certificate hook: $expected_lineage_file is empty." >&2
  exit 0
fi
if [[ "$RENEWED_LINEAGE" != "$expected_lineage" ]]; then
  exit 0
fi

install -d -o root -g agent-rooms -m 0750 /etc/agent-rooms/tls
install -o root -g agent-rooms -m 0640 "$RENEWED_LINEAGE/fullchain.pem" /etc/agent-rooms/tls/fullchain.pem
install -o root -g agent-rooms -m 0640 "$RENEWED_LINEAGE/privkey.pem" /etc/agent-rooms/tls/privkey.pem
if systemctl is-active --quiet agent-rooms-hub.service; then
  systemctl restart agent-rooms-hub.service
fi
