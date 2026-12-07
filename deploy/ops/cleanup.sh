#!/usr/bin/env bash
# Weekly disk cleanup for the 28 GiB host. Install: /etc/cron.d/veave-cleanup -> 0 4 * * 0 root /var/www/veave/deploy/ops/cleanup.sh
set -u
# Unused Docker images/containers/build cache older than 3 days (never touches running containers or images labelled veave.keep, i.e. the validator).
docker system prune -af --filter "until=72h" --filter "label!=veave.keep=true" >/dev/null 2>&1 || true
# The validator image is only used while a build runs, so a prune made before it carried the label may have removed it: rebuild it if missing.
if ! docker image inspect veave-validator:1 >/dev/null 2>&1; then
  docker build -t veave-validator:1 "$(cd "$(dirname "$0")/../../backend/runner" && pwd)" >/dev/null 2>&1 || echo "WARNING: the veave-validator:1 image is missing and could not be rebuilt"
fi
# Leftover scratch directories from builds older than a day.
find "${TMPDIR:-/tmp}" -maxdepth 1 \( -name 'veave-*' \) -mtime +1 -exec rm -rf {} + 2>/dev/null || true
# Old systemd journal entries.
journalctl --vacuum-time=14d >/dev/null 2>&1 || true
df -h / | tail -1
