#!/usr/bin/env bash
# The Fly boot drill: proves the Fly image's `fly` role (deploy/fly-start.sh) does what a new Fly machine relies on, with
# nothing but Docker and a local S3-compatible server standing in for the bucket (as in deploy/restore-drill.sh).
#
#   deploy/fly-boot-drill.sh [IMAGE]        IMAGE defaults to tectonic-bingo:fly (docker build --target fly)
#
#   1. a brand-new app: an empty, root-owned volume and no replica anywhere. It must start and serve /health.
#   2. "the box": an app on prefix `old` with some uploads replicates its database while rows are written, backs the
#      uploads up (and pings the dead-man's switch), and stops cleanly, Litestream flushing last.
#   3. the cutover: a new app on an empty volume with BACKUP_PREFIX=new and RESTORE_PREFIX=old restores the database and the
#      uploads exactly, serves /health (behind BASIC_AUTH, which leaves /health open), then replicates and backs up to `new`.
#   4. a restart on that volume restores nothing.
#
# CI runs it beside the restore drill (.github/workflows/ci.yml).
set -euo pipefail
export MSYS_NO_PATHCONV=1

here="$(cd "$(dirname "$0")" && pwd)"
image="${1:-tectonic-bingo:fly}"
id="$$"
net="tb-fly-$id"; s3="tb-fly-s3-$id"; pinger="tb-fly-ping-$id"; app="tb-fly-app-$id"
v_s3="tb-fly-s3data-$id"; v_fresh="tb-fly-fresh-$id"; v_old="tb-fly-old-$id"; v_new="tb-fly-new-$id"
tmp="$(cd "$(mktemp -d)" && { pwd -W 2>/dev/null || pwd; })"; env_file="$tmp/fly.env"

cleanup() {
  docker rm -f "$s3" "$pinger" "$app" >/dev/null 2>&1 || true
  docker volume rm -f "$v_s3" "$v_fresh" "$v_old" "$v_new" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "FLY BOOT DRILL FAILED: $*" >&2
  if docker inspect "$app" >/dev/null 2>&1; then echo "--- app log:" >&2; docker logs "$app" 2>&1 | tail -40 >&2; fi
  exit 1
}
rows() { sed -n "s/.*\"$2\": \([0-9][0-9]*\).*/\1/p" <<<"$1" | head -1; }
upload_hash() { docker run --rm -v "$1:/x:ro" alpine:3 sh -c 'cd /x/uploads && find . -type f ! -name "*.miss" ! -path "./wiki-icons/*" | sort | xargs sha256sum | sha256sum'; }
bucket() { docker run --rm --network "$net" --env-file "$env_file" -e BACKUP_PREFIX=any -v "$here:/deploy:ro" --entrypoint sh rclone/rclone:1.75.1 -c ". /deploy/rclone-env.sh && rclone lsf -R --files-only backup:\$BACKUP_BUCKET/$1"; }

# Starts the fly role on a volume and waits for /health. Extra arguments are more `docker run` options.
start() {
  local volume="$1" prefix="$2"; shift 2
  docker rm -f "$app" >/dev/null 2>&1 || true
  docker run -d --name "$app" --network "$net" --env-file "$env_file" -e BACKUP_PREFIX="$prefix" -v "$volume:/data" "$@" "$image" >/dev/null
  for _ in $(seq 1 90); do
    if docker exec "$app" node -e "fetch('http://127.0.0.1:8080/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" >/dev/null 2>&1; then return 0; fi
    [ "$(docker inspect -f '{{.State.Running}}' "$app")" = true ] || fail "the app exited during startup"
    sleep 1
  done
  fail "/health never answered"
}
# Whether a container's log has a line matching $2. Not `grep -q`: it stops reading at the first match, so `docker logs` can
# die of SIGPIPE while still writing, and with pipefail a line that is there reads as missing (it failed CI once).
logged() { docker logs "$1" 2>&1 | grep -- "$2" >/dev/null; }
# Waits for a line in the app's log.
wait_log() {
  for _ in $(seq 1 "${2:-60}"); do
    if logged "$app" "$1"; then return 0; fi
    sleep 1
  done
  fail "the app never logged '$1'"
}

step "Checking the image can verify a real bucket's certificate"
# The local bucket below is plain HTTP, so it can't catch a missing CA bundle; R2 is HTTPS, and rclone has no bundle of its own.
docker run --rm --entrypoint sh "$image" -c 'test -s /etc/ssl/certs/ca-certificates.crt' ||
  fail "the image has no CA bundle (/etc/ssl/certs/ca-certificates.crt): rclone could not reach R2"

step "Setting up a local bucket and a dead-man's switch"
docker network create "$net" >/dev/null
docker volume create "$v_s3" >/dev/null
docker run --rm -v "$v_s3:/s3" rclone/rclone:1.75.1 mkdir /s3/drill-bucket >/dev/null 2>&1
docker run -d --name "$s3" --network "$net" -v "$v_s3:/s3" rclone/rclone:1.75.1 serve s3 /s3 --auth-key drillkey,drillsecret --addr :9000 >/dev/null
docker run -d --name "$pinger" --network "$net" --entrypoint node "$image" \
  -e "require('http').createServer((q, s) => { console.log('ping ' + q.url); s.end('ok'); }).listen(8080)" >/dev/null
# The app's own settings are dummies, as in the smoke test; the backup ones point at the local bucket. A short start delay and
# no minimum age, so the first uploads backup runs within seconds and copies everything.
cat >"$env_file" <<EOF
SESSION_SECRET=fly-drill
DISCORD_CLIENT_ID=drill
DISCORD_CLIENT_SECRET=drill
DISCORD_GUILD_ID=drill
DISCORD_CALLBACK_URL=http://localhost/auth/discord/callback
CLIENT_URL=http://localhost
SENTRY_ENVIRONMENT=fly-drill
LOCAL_OCR_DISABLED=true
BACKUP_ENDPOINT=http://$s3:9000
BACKUP_BUCKET=drill-bucket
BACKUP_ACCESS_KEY_ID=drillkey
BACKUP_SECRET_ACCESS_KEY=drillsecret
BACKUP_S3_PROVIDER=Other
BACKUP_START_DELAY=3
BACKUP_MIN_AGE=0s
BACKUP_PING_URL=http://$pinger:8080/check
EOF
ready=0
for _ in $(seq 1 30); do
  if docker run --rm --network "$net" --env-file "$env_file" -e BACKUP_PREFIX=x -v "$here:/deploy:ro" --entrypoint sh rclone/rclone:1.75.1 -c '. /deploy/rclone-env.sh && rclone lsd backup:' >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[ "$ready" = 1 ] || fail "the local bucket never came up"

step "1. A brand-new app: empty root-owned volume, no replica"
docker volume create "$v_fresh" >/dev/null
[ "$(docker run --rm -v "$v_fresh:/data" alpine:3 stat -c %U /data)" = root ] || fail "a new volume should start root-owned (that is what this proves)"
start "$v_fresh" fresh
logged "$app" "no replica at fresh: starting with an empty database" || fail "it did not say it started empty"
owners="$(docker exec "$app" sh -c 'stat -c %U /data /data/sqlite /data/uploads /data/sqlite/bingo.db | sort -u')"
[ "$owners" = node ] || fail "the volume is not node's: $owners"
procs="$(docker top "$app" -eo pid,uid,comm | awk '$3 == "node" || $3 == "litestream"')"
[ "$(awk '{print $2}' <<<"$procs" | sort -u)" = 1000 ] || fail "the server and Litestream must run as node (uid 1000): $procs"
echo "OK: it starts on an empty database, owns its volume, and runs as node"

step "2. The box's data on prefix 'old': replicate while writing, back up the uploads, stop cleanly"
docker volume create "$v_old" >/dev/null
docker run --rm -v "$v_old:/data" alpine:3 sh -c '
  mkdir -p /data/uploads/wiki-icons
  for i in $(seq 1 12); do head -c $((5000 + i * 7919)) /dev/urandom > "/data/uploads/17718780324$i-drill$i.png"; done
  head -c 900 /dev/urandom > /data/uploads/wiki-icons/icon.png
  chown -R 1000:1000 /data'
start "$v_old" old
docker exec -i -u node "$app" sh -c 'cat > /tmp/w.js' <"$here/drill-writer.js"
written="$(docker exec -u node -e NODE_PATH=/app/node_modules "$app" node /tmp/w.js 20 50 20)"
echo "rows written while it ran: $written"
wait_log "backup: complete"
logged "$pinger" "ping /check$" || fail "the dead-man's switch was not pinged after a good backup (no wget in this image: the node fallback)"
echo "OK: the uploads backup ran beside Litestream and pinged the dead-man's switch"
docker stop -t 30 "$app" >/dev/null
log="$(docker logs "$app" 2>&1)"
grep -q '"msg":"shutdown"' <<<"$log" || fail "the server never got the stop signal through Litestream"
if grep -i -E 'level=(error|warn)' <<<"$log"; then fail "Litestream logged errors or warnings"; fi
[ "$(docker inspect -f '{{.State.ExitCode}}' "$app")" = 0 ] || fail "it exited $(docker inspect -f '{{.State.ExitCode}}' "$app") on a stop"
before="$(docker run --rm -v "$v_old:/data" "$image" verify-db /data/sqlite/bingo.db)"
expected_rows="$(rows "$before" drill_marker)"
expected_hash="$(upload_hash "$v_old")"
[ "${expected_rows:-0}" -gt 0 ] || fail "no rows were written"
echo "OK: it stopped cleanly (exit 0, the server shut down, Litestream made its last sync): $expected_rows rows"

step "3. The cutover: a new app restores from RESTORE_PREFIX=old and backs up to its own prefix"
hash="$(docker run --rm --entrypoint node "$image" -e "console.log(require('bcryptjs').hashSync('drill', 4))")"
docker volume create "$v_new" >/dev/null
# What an earlier boot against an empty bucket leaves: the server's empty folders, no files. The restore must still run.
docker run --rm -v "$v_new:/data" alpine:3 mkdir -p /data/uploads/tiles
start "$v_new" new -e RESTORE_PREFIX=old -e BASIC_AUTH="team:$hash"
log="$(docker logs "$app" 2>&1)"
grep -q "RESTORE_PREFIX=old" <<<"$log" && grep -q "database restored" <<<"$log" && grep -q "uploads restored" <<<"$log" ||
  fail "it did not restore both halves from old"
after="$(docker exec "$app" node server/dist/verifyDb.js /data/sqlite/bingo.db)"
[ "$(rows "$after" drill_marker)" = "$expected_rows" ] || fail "restored $(rows "$after" drill_marker) rows, expected $expected_rows"
[ "$(upload_hash "$v_new")" = "$expected_hash" ] || fail "the restored uploads differ from the originals"
[ "$(docker exec "$app" sh -c 'find /data ! -user node | wc -l')" = 0 ] || fail "restored files are not all node's"
code() { docker exec "$app" node -e "fetch('http://127.0.0.1:8080$1', { headers: { authorization: '$2' } }).then(r => console.log(r.status))"; }
[ "$(code /health '')" = 200 ] || fail "/health is not open behind BASIC_AUTH"
[ "$(code / '')" = 401 ] || fail "/ answered without the password"
[ "$(code / "Basic $(printf team:drill | base64)")" = 200 ] || fail "/ refused the right password"
echo "OK: $expected_rows rows and every upload restored exactly; /health open, the rest behind the password"
wait_log "backup: complete"
[ -n "$(bucket new/db)" ] || fail "nothing was replicated to new/db"
[ "$(bucket new/uploads | grep -c drill)" = 12 ] || fail "the uploads were not backed up to new/uploads"
echo "OK: it replicates and backs up to its own prefix, 'new'"

step "4. A restart on the same volume restores nothing"
docker stop -t 30 "$app" >/dev/null
start "$v_new" new -e RESTORE_PREFIX=old
if logged "$app" "restoring"; then fail "it restored again over existing data"; fi
[ "$(rows "$(docker exec "$app" node server/dist/verifyDb.js /data/sqlite/bingo.db)" drill_marker)" = "$expected_rows" ] || fail "the restart lost rows"
echo "OK: it starts on what the volume holds"

printf '\nFLY BOOT DRILL PASSED\n'
