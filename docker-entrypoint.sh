#!/bin/sh
# Picks what this container does from its first argument. `exec` everywhere, so node (not this shell) is the process that
# receives the stop signal and can finish in-flight work before it exits.
set -e

# Only the Fly image starts as root (Dockerfile, `fly` target): a new Fly volume is mounted root-owned, so /data is handed to
# `node` here, then this script runs again as `node`, with no way back to root (no-new-privs). The default image starts as
# `node` and skips this. Only what isn't node's already is changed, so a boot over thousands of uploads is a directory walk,
# not a rewrite of every file. -xdev and -h: nothing outside the volume, and never through a link.
# The app's own roles always run as `node`; any other command keeps the user it was started as (docker-compose.yml's
# init-data runs `sh` as root on purpose).
if [ "$(id -u)" = 0 ]; then
  case "$1" in
    api | migrate | ocr | verify-db | fly)
      if [ "$1" = fly ]; then
        mkdir -p /data/sqlite /data/uploads
        find /data -xdev -path /data/lost+found -prune -o ! -user node -exec chown -h node:node {} +
      fi
      exec setpriv --reuid=node --regid=node --init-groups --no-new-privs env HOME=/home/node /usr/local/bin/docker-entrypoint.sh "$@"
      ;;
  esac
fi

case "$1" in
  api)
    node server/dist/migrate.js
    exec node --enable-source-maps server/dist/index.js
    ;;
  migrate)
    exec node server/dist/migrate.js
    ;;
  ocr)
    exec node --enable-source-maps server/dist/ocrServer.js
    ;;
  verify-db)
    # Read-only health report for a database file (a restored backup, say); exits non-zero if it isn't fit to start on.
    shift
    exec node server/dist/verifyDb.js "$@"
    ;;
  fly)
    # Restore if the volume is new, migrate, back up and serve, all in one container (deploy/fly-start.sh).
    [ -x /deploy/fly-start.sh ] || { echo "the fly role needs the Fly image (docker build --target fly)" >&2; exit 1; }
    exec /deploy/fly-start.sh
    ;;
  *)
    exec "$@"
    ;;
esac
