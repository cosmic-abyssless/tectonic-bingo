# Deploying Tectonic Bingo

How the site is packaged, run and backed up. Production and staging are two Fly.io apps, `tectonic-bingo` and
`tectonic-bingo-staging`. How to deploy, roll back, read logs, change a setting, and put the site to sleep between Bingos is
in [`docs/fly.md`](../docs/fly.md), the runbook; why it is built this way is in `docs/fly-and-dormant-plan.md`. This folder
holds the scripts the image and the drills use.

## The image

`Dockerfile` builds one image per commit. It contains the built client, the built server, the migrations and production
dependencies only. It is run unchanged in every environment: nothing environment-specific is baked in at build time.

The entrypoint picks a role from the first argument:

| Command | What the container does |
| --- | --- |
| `api` (default) | Applies pending migrations, then serves the site on port 8080. |
| `migrate` | Applies pending migrations and exits. |
| `ocr` | Serves the local screenshot reader over HTTP (see below). Needs no database and no secrets. |
| `verify-db [path]` | Prints a read-only health report for a database file and exits non-zero if it isn't fit to start on (see Backups and restoring). |
| `fly` | Only in the Dockerfile's `fly` target, which production and staging run: restores the database and uploads from the bucket onto a new volume, migrates, starts the uploads backup and serves under Litestream, in one container (`deploy/fly-start.sh`). `deploy/fly-boot-drill.sh` proves it, in CI. |

Settings and secrets arrive as environment variables: on Fly from `fly/<env>.toml` and the app's secrets (`docs/fly.md`),
locally from `.env.docker` (`.env.docker.example` lists them). The browser gets its own Sentry settings from the server
when it loads the page (`window.__APP_CONFIG__`, see `server/src/runtimeConfig.ts`), which is what lets the same image
report as "staging" in one place and "production" in another.

Build arguments and secrets:

- `SENTRY_RELEASE` (build arg): the commit, used as the Sentry release name for the client's source maps.
- `sentry_auth_token` (BuildKit secret, optional): uploads the client's source maps. Never pass it as a build arg.

```bash
docker build --build-arg SENTRY_RELEASE=$(git rev-parse HEAD) \
  --secret id=sentry_auth_token,env=SENTRY_AUTH_TOKEN -t tectonic-bingo:$(git rev-parse --short HEAD) .
```

`.github/workflows/fly-deploy.yml` builds the `fly` target (`--target fly`) for staging on every merge to `main`, and
production deploys the image staging runs. CI builds both targets on every pull request: it starts the default one on an
empty database (`deploy/smoke-test.sh`), runs the restore drill against it, and runs the Fly boot drill against the `fly`
one.

## Screenshot analysis (Cloud Vision, and the local `ocr` engine)

**Production and staging read screenshots with Google Cloud Vision** (`GOOGLE_VISION_API_KEY`, set by `infra/app-env.tf`;
`server/src/ocrGoogle.ts`). It answers in under a second, about five times faster than the local engine, and misreads
less (issue #485). On Fly, `LOCAL_OCR_DISABLED=true`: there is no local engine to fall back to, so when Cloud Vision is
down, slow (`GOOGLE_VISION_TIMEOUT_MS`, default 8 s), over quota, refuses the key, or won't take an image, that
screenshot's analysis answers `503` and the submission itself is unaffected. A refused key (401, 403, or a 400 naming the
key: the key was deleted, billing stopped, the API was switched off in the Google Cloud project) is logged as an error so
Sentry says so, and again hourly while it lasts.

Elsewhere (`LOCAL_OCR_DISABLED` unset) the local engine reads screenshots: all of them without a key, and as Cloud
Vision's fallback with one. Running the api outside Docker (`npm run dev`) leaves `OCR_URL` unset and reads them in-process. The local container
stack runs the engine in its own `ocr` container instead, so the CPU-heavy reading can't slow the site: the api sends each
image to it (`OCR_URL=http://ocr:8080`) and the service answers with the lines it read. The contract is in
`server/src/ocrProtocol.ts`; the service is `server/src/ocrServer.ts`.

- It uses the same image as the api (one build, so the two can never disagree about the protocol). The models (~30 MB)
  are downloaded into the image at build time, so the container needs no network and is ready about a second after it
  starts.
- Only the Compose network can reach it: no port is published, and it has no authentication.
- **Failure behaviour.** If the service is down, slow (`OCR_TIMEOUT_MS`, default 20 s) or erroring, screenshot analysis
  answers `503` and the submission form carries on without it. The api never falls back to reading in its own process,
  which would put the load back on the site. When the service comes back the next screenshot works, with no restart. An
  outage is logged as a warning and not reported to Sentry as a bug. An image the engine cannot read (truncated, not an
  image) is a `422` for that one upload, not an outage.
- **Backlog.** When the api gives up on a screenshot (its timeout) it hangs up, and the service drops the reading if it
  was still waiting in the queue, so abandoned work never piles up behind live work.
- **Sizing.** `OCR_CPUS` (default 2) caps how much of the machine it can use, `OCR_MEMORY` (default 2g; it uses about
  1 GB) its memory, and `OCR_CONCURRENCY` (default 1) how many screenshots are read at once. The engine sizes its threads
  to the container's CPU limit (`OCR_THREADS` overrides): left to count the host's CPUs it ran 6x slower under a 2-CPU
  limit, so do not remove that. `docker compose logs ocr | grep recognized` logs the milliseconds for every screenshot.
- Sentry: the service reports under the environment `ocr`, using the server's DSN (`SENTRY_DSN`), which Compose
  interpolates from the shell or from `--env-file`; start the stack with `--env-file .env.docker` when Sentry should be on.

## Running the whole stack locally

```bash
cp .env.docker.example .env.docker      # once; the defaults work for a local run
docker compose up --build               # then open http://localhost:8080
```

- `docker-compose.yml` is the **local stack only**: plain HTTP on port 8080 behind Caddy (`Caddyfile`), no certificate,
  no backups.
- The database and uploads live in `.docker-data/` (created on first run, ignored by git). A one-shot `init-data`
  container makes them writable by the app's user, which matters on Linux (the daemon creates missing bind-mount
  directories as root); on Docker Desktop it changes nothing. To try the stack against realistic data, put a copy of a
  database at `.docker-data/sqlite/bingo.db` (use SQLite's `.backup`, not a file copy, if the source is being written to)
  and uploads in `.docker-data/uploads/`, or restore a backup there (see "Restoring").
- With `NODE_ENV=development` and `DEV_LOGIN_ENABLED=true` (the example's defaults) the login page lists accounts to
  sign in as. The image itself defaults to `NODE_ENV=production`, where dev-login is off.
- Stop with `docker compose down`. The data directory is never removed.

## Backups and restoring

What is backed up, where, and how fresh:

| Data | How | Where | How far behind, at worst |
| --- | --- | --- | --- |
| The database (`bingo.db`) | Litestream, inside the app's container, ships every change | Cloudflare R2, `<prefix>/db` | about a second |
| Uploads (screenshots, tile images, wiki icons) | `rclone copy` (`deploy/backup-loop.sh` and `backup-uploads.sh`), a little after each boot and daily at 03:15 UTC while the machine runs | R2, `<prefix>/uploads` | up to a day, longer while dormant (a stopped machine runs no backup). Uploads never change once written, and the copy never deletes; a file modified in the last 2 minutes waits for the next run, and the `wiki-icons/*.miss` cache markers are not backed up |
| The whole volume | Fly's daily volume snapshots | Fly | up to a day; a second layer, mostly for the uploads between runs |

Each app has its own prefix in the bucket (`fly-production`, `fly-staging`, set in `fly/<env>.toml`). **Never let two
apps share a prefix**: they would overwrite each other's history. Litestream keeps a full snapshot every day and every
change for 30 days, so the database can be restored to **any moment in the last 30 days**, not just to "latest". The
bucket is a different provider from the one the site runs on, on purpose.

A new volume restores itself: when `fly-start.sh` finds no database on the volume it restores it from the app's prefix,
and likewise the uploads when there are none, before the app listens. Without the backup settings the `fly` role refuses
to start, since a site nobody can restore is worse than one that is down.

### Settings

`deploy/backup.env.example` lists the backup settings: the R2 endpoint, the bucket, the prefix, an R2 API token limited to
that one bucket (Object Read & Write, never a token for the whole account), and the optional ones. On Fly they are the
app's secrets and `[env]` (`docs/fly.md`). For `restore.sh` on your own machine, copy the example to `deploy/backup.env`
(ignored by git) and fill it in; the master copy belongs in the team's password manager.

A healthchecks.io check, with its URL in `BACKUP_PING_URL`, is what turns "the backup stopped" from a surprise into an
alert. Each run pings only if **both** halves are healthy: the uploads are copied and verified, **and** the database is
still being replicated (the newest object Litestream put in the bucket is not older than the database's last change by
more than `BACKUP_DB_MAX_LAG`, 10 minutes by default). A revoked token or a crashed Litestream therefore stops the pings,
instead of leaving the database unprotected behind a green check. Its period depends on whether the site is dormant
(`docs/fly.md`).

### Checking that it is working

- `fly logs -a <app>` shows Litestream's `snapshot complete` / `compaction complete` lines; `ERROR` lines are not normal.
  Litestream only writes when the database changes, so a quiet database legitimately has no new files.
- Each uploads run ends with `backup: complete` (and a line for the uploads and one for the database replica). A stopped
  replica shows as `database replication: FAILED`.
- To see what is in the bucket:
  `docker run --rm --env-file deploy/backup.env -v "$PWD/deploy:/deploy:ro" --entrypoint sh rclone/rclone:1.75.1 -c '. /deploy/rclone-env.sh && rclone size backup:$BACKUP_BUCKET/$BACKUP_PREFIX'`

### Restoring

`deploy/restore.sh` needs only Docker and the backup env file, so it is the same command on a scratch machine and in the
drill. It restores the database, restores the uploads, and then runs the image's `verify-db` role on the result (SQLite's
integrity and foreign-key checks, that the migration history is one this build can continue, and a row count per table).
It exits non-zero unless the database passes.

```bash
# The latest state, into a scratch directory (safe to try at any time; it touches nothing else):
deploy/restore.sh --into /tmp/restore-check --env-file deploy/backup.env --image tectonic-bingo:local

# The database as it was at a moment (an accident, a bad migration): RFC 3339, in UTC.
deploy/restore.sh --into /tmp/restore-check --env-file deploy/backup.env --at 2026-09-21T14:30:00Z --no-uploads
```

`--into` takes a directory or a Docker volume name, and ends up with `sqlite/bingo.db` and `uploads/`, the layout the
local stack mounts (point `DATA_DIR` at it). The script refuses to overwrite a database that is already there unless given
`--force`, and it hands the files to uid 1000, the user the app runs as.

**A Fly app's volume is lost:** create a new volume for the app and deploy; its first boot restores the database and the
uploads from the app's prefix (`docs/fly.md` describes what that looks like). The site is back with data as of about a
second before the loss, and uploads as of the last copy.

### The restore drills

A backup nobody has restored is a hope, not a backup.

1. **`deploy/restore-drill.sh [IMAGE]`** needs only Docker and takes under a minute. It runs the real containers and
   config against a local S3-compatible server standing in for R2: it seeds a database with the real schema, writes rows
   while Litestream replicates them, backs up some files, **destroys the data**, restores it with `deploy/restore.sh`,
   and checks that every row and every file came back identically. It also restores to a moment in the middle of the
   writes and checks it holds exactly what existed then, and that `restore.sh` refuses to overwrite existing data.
2. **`deploy/fly-boot-drill.sh [IMAGE]`** does the same for the `fly` role: a new volume restores from the bucket, serves,
   backs up to its own prefix, and starts cleanly with no replica at all.
3. **The real-bucket check**, by hand, before each Bingo (it is in "Waking up" in `docs/fly.md`) and after any change to
   the credentials or the bucket: run the first `restore.sh` command above against the real bucket with the app's prefix,
   then compare its row counts with the live database's (`fly ssh console -a tectonic-bingo -C "node server/dist/verifyDb.js"`).
   This is the one that proves the bucket, the token and the replica are still right.

CI runs the first two on every pull request, so a change that breaks the backup tooling can't merge.

### What this does not protect against

- **A compromised app.** Each app holds a token that can write to (and, because Litestream enforces retention, delete
  from) the bucket. Fly's volume snapshots are a second layer; for more, turn on R2's bucket lock or versioning.
- **The secrets.** They are not in R2 or git. Their master copies belong in the team's password manager (and
  `infra/app-env.tf` renders the app's settings from them); without them a rebuild means re-collecting every key.
- **Uploads newer than the last copy** (see above).
- **One bucket, one provider.** Cloudflare being unreachable at the moment of a disaster is a delay, not a loss, but it
  is a delay.

## Windows checkouts

`.gitattributes` keeps shell scripts and container files as LF so they run inside Linux containers. A checkout that
existed before that file landed keeps CRLF copies until it is normalised, and a CRLF `docker-entrypoint.sh` or
`smoke-test.sh` fails with `no such file or directory` or `$'\r': command not found`. Fix an existing clone once with
`git add --renormalize . && git checkout -- .` (commit or stash your work first); a fresh clone is fine.

## Migrations

Every deploy runs migrations as the new machine starts, and a rollback runs the previous image against the newer
database, so **a migration must be additive**: new tables, new nullable or defaulted columns, new indexes. Dropping an
index is fine (it can slow a query but never breaks one).

A change that removes or renames something takes **two deploys**:

1. Add the new shape (a new column or table) and deploy. The code writes to both, or reads the new one with a fallback.
2. Move the data, and switch the code to the new shape only. Deploy.
3. In a later deploy, drop the old shape. Nothing running uses it any more.

Two more rules follow from how drizzle works: never edit a migration that is already on `main` (a database that ran it keeps
the old version, so fresh and live databases would drift apart), and generate migrations after merging `main`, because
drizzle applies them in the order of their journal timestamps and **silently skips** any dated earlier than one already
applied.

CI enforces all three (`server/scripts/checkMigrationSafety.ts`, run by `.github/workflows/migration-safety.yml` on every
pull request that touches `server/drizzle`): it fails a pull request whose new migrations contain `DROP TABLE`,
`DROP COLUMN` or a `RENAME`, that edits or removes an existing migration, or whose journal entry is not dated after the
existing ones. drizzle's own rebuild of a table (create new, copy, drop old, rename) counts as a drop and a rename, and
should be split the same way. If you have thought it through and it is safe (a table nothing has ever read, say), add the
**`allow-unsafe-migration`** label: the check then prints what it found and passes, and the reviewer is asked how the change
runs against the live database. Run it yourself before opening a pull request:
`cd server && npx tsx scripts/checkMigrationSafety.ts --base origin/main`.
