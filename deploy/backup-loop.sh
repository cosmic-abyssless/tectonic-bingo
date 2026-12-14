#!/bin/sh
# The uploads backup loop, which deploy/fly-start.sh runs in the background: runs the backup shortly after it starts and
# then every day at BACKUP_AT (UTC, default 03:15). A failed run is logged and retried the next day; the loop keeps going.
set -u

at="${BACKUP_AT:-03:15}"

# A malformed time would make every `date -d` below fail and the loop spin without ever sleeping: refuse to start instead.
if ! date -u -d "$(date -u +%Y-%m-%d) $at:00" >/dev/null 2>&1; then
  echo "BACKUP_AT must be a time of day as HH:MM (UTC), not '$at'" >&2
  exit 1
fi

# The first run comes a little after the loop starts, not at once: the loop and Litestream start together, and
# the run checks that the database is being replicated, which cannot be true before Litestream has written its first
# snapshot. Checking too early would report a failure that isn't one.
sleep "${BACKUP_START_DELAY:-90}"
/deploy/backup-uploads.sh || echo "uploads backup failed (see above); will try again at $at UTC"

while true; do
  now=$(date -u +%s)
  next=$(date -u -d "$(date -u +%Y-%m-%d) $at:00" +%s)
  [ "$next" -le "$now" ] && next=$((next + 86400))
  echo "next uploads backup at $(date -u -d "@$next" '+%Y-%m-%d %H:%M:%S') UTC"
  sleep $((next - now))
  /deploy/backup-uploads.sh || echo "uploads backup failed (see above); will try again at $at UTC"
done
