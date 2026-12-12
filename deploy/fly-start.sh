#!/bin/sh
# The `fly` role (docker-entrypoint.sh, Fly image only): what the box's stack did in four containers, in one, as `node`.
#
#   1. a new volume (no database) gets the database back from the bucket, from RESTORE_PREFIX when set (the cutover: the
#      box's old prefix), otherwise from this app's own BACKUP_PREFIX. No replica there (a brand-new app) is an empty start.
#   2. an empty uploads directory gets the uploads back the same way;
#   3. migrate;
#   4. the uploads backup loop (backup-loop.sh) in the background;
#   5. Litestream replicates the database and runs the server as its child, so it makes a last sync when the machine stops.
#
# The data is ONE Fly volume at /data: /data/sqlite/bingo.db and /data/uploads, the paths the image's DB_PATH and
# UPLOADS_DIR already name and /etc/litestream.yml expects.
#
# Without the BACKUP_* settings (deploy/backup.env.example) it refuses to start: a site nobody can restore is worse than one
# that is down. BACKUP_DISABLED=true (and no BACKUP_* settings at all) runs it without restore or backups, for a local try.
set -eu

db=/data/sqlite/bingo.db
uploads=/data/uploads
# Left by a restore of the uploads that hasn't finished (the machine stopped partway), so the next boot carries on.
pending=/data/.uploads-restore-pending

say() { echo "fly: $*"; }
die() { echo "fly: $*" >&2; exit 1; }

[ "${DB_PATH:-}" = "$db" ] && [ "${UPLOADS_DIR:-}" = "$uploads" ] ||
  die "DB_PATH and UPLOADS_DIR must be $db and $uploads (where the volume and litestream.yml put them)"

serve() { exec node --enable-source-maps server/dist/index.js; }

missing=""
for name in BACKUP_ENDPOINT BACKUP_BUCKET BACKUP_PREFIX BACKUP_ACCESS_KEY_ID BACKUP_SECRET_ACCESS_KEY; do
  eval "value=\${$name:-}"
  [ -n "$value" ] || missing="$missing $name"
done

if [ "${BACKUP_DISABLED:-}" = true ]; then
  [ "$missing" = " BACKUP_ENDPOINT BACKUP_BUCKET BACKUP_PREFIX BACKUP_ACCESS_KEY_ID BACKUP_SECRET_ACCESS_KEY" ] ||
    die "BACKUP_DISABLED=true but backup settings are set too: remove one or the other"
  say "BACKUP_DISABLED=true: no restore and NO BACKUPS. For a local try only."
  node server/dist/migrate.js
  serve
fi
[ -z "$missing" ] || die "refusing to start without backups:$missing not set (or BACKUP_DISABLED=true for a local try)"

for prefix in "$BACKUP_PREFIX" "${RESTORE_PREFIX:-$BACKUP_PREFIX}"; do
  case "$prefix" in *[!A-Za-z0-9._-]*) die "a backup prefix is one folder name, not '$prefix'" ;; esac
done
from="${RESTORE_PREFIX:-$BACKUP_PREFIX}"
if [ -n "${RESTORE_PREFIX:-}" ]; then
  say "RESTORE_PREFIX=$RESTORE_PREFIX: a new volume is restored from there, not from $BACKUP_PREFIX. Unset it once the cutover is done."
fi

# shellcheck source=deploy/rclone-env.sh
. /deploy/rclone-env.sh

if [ ! -e "$db" ]; then
  say "no database on the volume: restoring from $BACKUP_BUCKET/$from/db"
  # Into a side file, moved into place only once complete, so a restore cut short is redone rather than started on.
  rm -f "$db.restoring" "$db.restoring-wal" "$db.restoring-shm"
  # litestream.yml names the replica ${BACKUP_PREFIX}/db, so the prefix to read is given that way.
  BACKUP_PREFIX="$from" litestream restore -config /etc/litestream.yml -if-replica-exists -o "$db.restoring" "$db"
  if [ -e "$db.restoring" ]; then
    mv "$db.restoring" "$db"
    say "database restored"
  else
    say "no replica at $from: starting with an empty database"
  fi
fi

# No FILES, not no entries: the server makes empty folders (tiles/) at its first start, so a restore that found nothing
# (an empty bucket) would otherwise never run again.
if [ -e "$pending" ] || [ -z "$(find "$uploads" -type f -print -quit)" ]; then
  touch "$pending"
  say "restoring the uploads from $BACKUP_BUCKET/$from/uploads"
  # Copies only what is missing, so carrying on after a stop costs only what is left. Nothing there is not an error.
  rclone copy "backup:$BACKUP_BUCKET/$from/uploads" "$uploads" --transfers 8 --stats-one-line -v
  rm -f "$pending"
  say "uploads restored: $(find "$uploads" -type f | wc -l) file(s)"
fi

node server/dist/migrate.js

# Its first run waits BACKUP_START_DELAY (90 s) for Litestream's first snapshot; it then backs up daily at BACKUP_AT, when
# the machine is running then. A stopped machine is woken by the next request, and each boot runs it again.
sh /deploy/backup-loop.sh &

exec litestream replicate -config /etc/litestream.yml -exec "node --enable-source-maps server/dist/index.js"
