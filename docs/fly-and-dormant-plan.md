# Plan: dormant mode, and moving the site to Fly.io

Issue #462. Between Bingos the site sits idle but runs, and costs, as if a Bingo were live. The goal is **under $5 a month while
dormant**, with the site still up and read-only, and an easy way to wake it before the next Bingo.

## Decisions (2026-12-11)

- **Fly.io becomes the site's permanent home**, for live Bingos too. Hetzner was chosen to read screenshots with the local OCR
  engine; Google Cloud Vision does that now, so the 4 vCPU / 8 GB box no longer has a job. Even Hetzner's smallest Ashburn
  type (CPX11, about €18/mo) is over budget, and Hetzner can't stop a server when nobody's using it.
- **Dormant** = `SITE_DORMANT=true` plus a small Fly machine that stops when idle and starts on the next request. **Live** =
  `SITE_DORMANT` off plus a bigger machine that stays running. Moving between the two is a settings change and a deploy:
  no rebuild, no restore, no DNS change.
- **While dormant, only Site Admins can write.** Everyone else gets "The site is resting between bingos". Logging in, the
  clan-member gate and the MCP server keep working as they are.
- **Staging** becomes its own Fly app on the same terms: it stops when nobody uses it, keeps its data, and costs cents a
  month.
- **Wake up two weeks before the next Bingo's signups open.**
- **What we give up:** zero-downtime deploys. One SQLite volume attaches to one machine, so a deploy stops the old machine and
  starts the new one: a few seconds of downtime, as on Railway (#75). Open pages reconnect on their own. Deploy during a
  live Bingo only when it matters, as before #75 was fixed.
- **Also given up:** the local OCR engine as Cloud Vision's fallback. When Cloud Vision fails, the screenshot isn't read (the
  submission still saves) instead of loading a model into a 512 MB machine.
- The Hetzner primary IP was going to be kept for a return to Hetzner. With Fly permanent there's no return, so it's
  released at decommissioning (phase 5).

## Costs

| Item | Today | Dormant | Live Bingo |
| --- | --- | --- | --- |
| Hetzner CPX31 (Ashburn) | about €63/mo, every month | deleted | deleted |
| Hetzner primary IPv4 | in the server price | released | released |
| Fly production | none | shared-cpu-1x 512 MB, stopped when idle: cents for running time, plus about $0.15/GB-mo for the volume and the stopped machine's root filesystem. Worst case, a tab left open all month: about $3.69 + volume | a bigger machine kept running for the Bingo's weeks (size from measurements, phase 3) |
| Fly staging | none | the same, used less: cents | the same |
| Fly allowance | none | Fly's pricing page (read 2026-12-11) says the Free plan covers $5 of usage a month once a card is on the account, so dormant may cost $0. **No hard cap**: set a spend alert at $5. Capping the app at one machine is what bounds the bill | over the allowance, billed at standard rates |
| Sentry Team | $26/mo | the free Developer plan (5k errors, 1 seat). Discord alerts stop: fine while read-only | upgrade again when waking, if the alerting (#453) is wanted for the Bingo |
| Cloudflare R2 (backups) | free tier or cents | keep | keep |
| Google Cloud Vision | per screenshot read, first 1,000 a month free | nothing to do: no submissions | per use |
| Domain `tectonic.bingo`, DNS | Mico | keep | keep |
| Wise Old Man, RuneProfile, clan API, Discord | free | off while dormant (below) | on |
| GitHub (private repo, Actions), Bitwarden, healthchecks.io | free | keep. Lengthen the backup check's period while dormant (phase 3) | keep |

Fly's ~2 s cold start is the price of stopping when idle. It's fine for a read-only site; during a Bingo the machine keeps
running (`min_machines_running = 1`).

## Sizes (measured on the box, 2026-12-11, idle between Bingos)

| | Production | Staging |
| --- | --- | --- |
| Uploads | 2.1 GB | 1.4 GB |
| Database directory | 119 MB | 100 MB |
| api memory | 169 MiB | 154 MiB |
| Litestream memory | 85 MiB | 24 MiB |
| OCR service memory (goes away) | 242 MiB | 234 MiB |

- **Volumes:** production 5 GB (room for the next Bingo's screenshots; a volume can grow later, never shrink), staging
  3 GB. About $1.20/mo together.
- **Dormant machine:** shared-cpu-1x, 512 MB, with `swap_size_mb = 512` as the cushion for the nightly uploads copy and the
  MCP replica rebuild, which run next to the api's ~170 MiB and Litestream's ~85 MiB.
- **Live machine:** start at shared-cpu-2x with 2 GB and `min_machines_running = 1`. A live Bingo's peak was never measured
  separately from the old OCR service, so check Fly's memory graph in the first days of the Bingo and resize if needed (a
  restart, a few seconds).

## Phase 1: `SITE_DORMANT` in the app

One switch, off by default. Plain env flag in the repo's convention: `siteDormant(env = process.env)` in
`server/src/dormant.ts`, true only for `"true"`.

**Writes.** A middleware, mounted right after `auditContext`/`requestLog` and before the write limit, refuses every `/api/*`
request whose method isn't GET, HEAD or OPTIONS, unless the user is a Site Admin (`req.user.isAdmin`). The refusal is
**423** `{ error: "The site is resting between bingos. It's read-only until the next one.", code: "site_dormant" }`. Not 403
(the client would refetch the viewer's permissions), not 429 (the Slow down notice), not 5xx (reported as a server error).

Allowed for everyone while dormant, because the site can't be browsed cleanly without them or they only record that someone
looked:

- everything outside `/api` (`/auth` login, logout and the phone link; the MCP server and its OAuth endpoints; `/uploads` and
  `/wiki-icons`, which create image variants and icons on demand);
- `/api/client-errors` (logs only) and `/api/bug-reports` (a Player who finds something broken can still say so);
- page-state writes: `POST /api/bingos/:slug/presence`, `/catch-up/dismiss`, `/achievements/opened`,
  `/achievements/popups-shown`, `/api/me/tutorial-seen` and `/api/me/notifications/*`;
- WebSocket presence messages (not HTTP; left alone).

One exempt list, unit-tested both ways (an exempt path passes for a Player; a write next to it is refused).

**Background work** that calls out or changes Bingos stops while dormant. Each existing gate also returns "off" when
`siteDormant()`:

| Work | Gate today |
| --- | --- |
| Wise Old Man snapshot reads and update requests | `WOM_SNAPSHOT_READS_DISABLED` (`womReadService.ts`) |
| Wise Old Man competition sync | `WOM_COMPETITION_SYNC_DISABLED` (`womCompetitionService.ts`) |
| Wise Old Man competition archive on Finish | none: add the dormant check (`pastWomCompetitionService.ts`) |
| Player stats fetch (Wise Old Man, RuneProfile) | `PLAYER_STATS_FETCH_DISABLED` (`playerStatsService.ts`) |
| Discord team sync | `DISCORD_TEAM_SYNC_DISABLED` (`discordTeamService.ts`) |
| Discord avatar refresh, daily | the bot token (`discordAvatarService.ts`) |
| Discord DMs for notifications | the bot token (`notificationDm.ts`): DMs stay queued, unsent |
| GE price refresh at startup | `GE_PRICES_FETCH_DISABLED` (`gePriceService.ts`) |
| Screenshot reading | `SCREENSHOT_OCR_DISABLED` (`ocr.ts`): no submissions while dormant, except an Admin's |

Left running: Bingo auto-start (touches only a revealed Bingo, and none exists while dormant), the notification inbox (no
calls out), session cleanup, and the MCP SQL replica (the MCP server is how Admins balance the next Bingo, the main thing
anyone does while dormant).

**The client.** The server puts `siteDormant` in `window.__APP_CONFIG__` (`runtimeConfig.ts`), so even the login page knows
without a request, and also in `GET /api/me` (under the Vite dev server there's no injected config). A slim banner across
the top of every page, from design tokens in both themes: "The site is resting between bingos: everything is read-only
until the next one." A Site Admin sees the same banner, with "(you can still make changes)". A refused write (423
`site_dormant`) shows that message as a toast, through an `onDormant` listener next to `onSlowDown`.

**Tests:** the middleware (each exemption, the Admin pass, the 423 shape), each background gate's flag function, the runtime
config. No generator work: dormant mode is a server setting, not something Players do.

## Phase 2: a Fly-ready image and config

- **One container does everything.** A new `fly` role in `docker-entrypoint.sh`:
  1. if `/data/sqlite/bingo.db` is missing, restore it from R2 (`litestream restore -if-replica-exists`), from
     `RESTORE_PREFIX` when set (the cutover's old prefix), otherwise from `BACKUP_PREFIX`;
  2. if `/data/uploads` is empty, copy the uploads down from the same prefix (rclone);
  3. migrate;
  4. start the uploads backup loop (`deploy/backup-loop.sh`) in the background;
  5. `exec litestream replicate -exec "node … server/dist/index.js"`, so Litestream supervises the app and flushes on stop.

  The image gains the `litestream` and `rclone` binaries (copied from their pinned images). A brand-new Fly app therefore
  restores itself on first boot, which is how the cutover moves the data.
- **Backups get new prefixes**: `fly-production` and `fly-staging`. The old `production`/`staging` history stays untouched
  as the way back until it ages out (30 days). Two writers never share a prefix.
- **Cloud Vision only**: `LOCAL_OCR_DISABLED=true` makes the local engine fail cleanly (`OcrUnavailableError`, a 503 for the
  analysis, the submission unaffected) instead of loading the model in-process.
- **Staging's password** moves from Caddy into the app: `BASIC_AUTH="team:<bcrypt hash>"` makes a middleware ask for it on
  everything except `/health`. Off when unset (production).
- **`fly/production.toml` and `fly/staging.toml`**: region `iad` (Ashburn), one volume `data` at `/data`, internal port 8080,
  `force_https`, health check `/health`, `kill_timeout` 20 s, deploy strategy `immediate`, `auto_stop_machines = "stop"`,
  `auto_start_machines = true`. Dormant: `min_machines_running = 0`, shared-cpu-1x 512 MB. Live: `min_machines_running = 1`
  and the live size. The sizes live in the toml, so waking is a reviewed change.
- **Deploy workflow** (`.github/workflows/deploy.yml`) moves to `flyctl`, keeping its shape: every merge to main builds the
  image, pushes it to Fly's registry and deploys staging; production is Run workflow, deploys the exact image staging runs
  (checked with `flyctl`), and waits for CI on main. Rollback = deploy the previous image. The Sentry release step stays.
  Secret: `FLY_API_TOKEN` (a deploy token per app, `fly tokens create deploy`).
- **App settings and secrets** keep their single home in `infra/app-env.tf` (rendered by OpenTofu from Bitwarden); a new
  `infra/push-fly-secrets.ps1` checks then imports them with `fly secrets import --stage`, replacing `push-env`. The R2
  bucket and its token stay in `r2.tf`.

### Phase 2 as built (2026-12-11), and where it differs from the above

- **The Fly image is the Dockerfile's `fly` target**, not the default image. It adds the two binaries, `litestream.yml` and
  the backup scripts, and it **starts as root**: a new Fly volume is mounted root-owned, so the entrypoint hands `/data` to
  `node` (only what isn't `node`'s already, never across a link or off the volume) and then re-runs itself as `node` with
  `setpriv --no-new-privs`. The default target (what the box runs, smoke-tests and restore-drills) is unchanged and still
  starts as `node`; a separate target kept it that way, where flipping the shared image to root would have changed every role
  on the box.
- **The role** is `deploy/fly-start.sh`. RESTORE_PREFIX, when set, wins as planned, so leaving it set after the cutover would
  restore a lost volume from the box's stale prefix: `app-env.tf` marks it for removal and `push-fly-secrets` prints the
  `fly secrets unset` for it. The database restores into a side file moved into place when complete, and the uploads restore
  leaves a marker until it finishes, so a machine stopped partway (Fly stops idle machines) carries on at the next boot
  instead of starting on half the files. A missing replica or uploads prefix is an empty start, not an error.
- **No backup settings, no start.** It refuses unless `BACKUP_DISABLED=true` is set *and* no `BACKUP_*` setting is, for a
  local try; both at once is refused too, so the opt-out can't silently switch a configured app's backups off.
- **The dead-man's switch** now pings with node when there is no `wget` (the Fly image has none), and the replication-lag
  check means the same beside Litestream: a Litestream that runs but can't reach the bucket keeps the app up, and that check is
  what notices. A stopped machine runs no nightly copy, but each boot runs one after `BACKUP_START_DELAY`.
- **`LOCAL_OCR_DISABLED`** switches off the whole local engine (in-process and the `ocr` service), and the model warm-up.
- **`BASIC_AUTH`** also leaves `/api/health` open, and refuses to start on a malformed value. bcrypt runs once per process
  for the right password (then a SHA-256 compared in constant time), since a browser sends the header with every request.
  It reuses the hash OpenTofu already made for Caddy (`$2a$10$`, read by `bcryptjs`, the server's only new dependency).
  **WebSocket upgrades are not asked for it**: they never pass through Express, browsers don't reliably send Basic credentials
  on them, and a socket already needs a logged-in session, which can only be had through pages behind the password.
- **fly.toml**: `kill_signal = "SIGTERM"` (Fly's default is SIGINT; both stop the app cleanly, TERM matches Docker). Both
  apps start with `SITE_DORMANT = "true"`. Staging's `[env]` keeps the box's `NODE_ENV = "staging"`,
  `DEV_LOGIN_ENABLED = "true"` and `COOKIE_SECURE = "true"`. `CLIENT_URL` is each app's real address, so Discord login works
  once DNS points at Fly; before that, check staging on `*.fly.dev` with dev-login.
- **Workflow**: a new `.github/workflows/fly-deploy.yml`; the box's `deploy.yml` is now Run workflow only (no push trigger)
  until phase 5. **Two deploy tokens** (`FLY_API_TOKEN_STAGING`, `FLY_API_TOKEN_PRODUCTION`, each `fly tokens create deploy`
  for its app), not one: production deploys staging's image by **copying it** (pull staging's digest with staging's token,
  check its revision label is the commit, push it into production's repository with production's token, deploy that tag, then
  check production runs the pushed digest). Fly documents cross-app images within an organization but not for app-scoped
  tokens, and an org token would let a leaked secret touch every app; the copy needs neither. Until `FLY_API_TOKEN_STAGING`
  exists, a merge skips the Fly deploy with a notice, so this can merge before the apps do.
- **Secrets**: `infra/push-fly-secrets.ps1` (and `.sh`) sits beside `push-env` until phase 5 rather than replacing it. The keys a
  toml sets in `[env]` are left out of the secrets (a secret would override the toml), as are empty values. The box's
  production can be made dormant for the cutover with one line, `box_site_dormant` in `app-env.tf`; while false its env file
  renders exactly as before.
- **Drill**: `deploy/fly-boot-drill.sh`, run by CI's image job next to the restore drill (about 40 s).

## Phase 3: cutover (the user runs it; Mico changes DNS)

Written as a runbook in `docs/fly.md` ("The cutover from the Hetzner box"), staging first, every step with its check. The
box stays up, read-only, until DNS points at Fly, so production is never down for long. In outline:

1. (Done 2026-12-11: "Sizes" above.) Measure on the box: `docker stats --no-stream`, `du -sh /srv/tectonic/data/*/uploads`, `df -h /`. Sets the volume
   size (it can grow later, never shrink) and the live machine size.
2. Fly account with a card, a $5 spend alert, the two apps, their volumes, secrets pushed.
3. **Staging:** deploy. Its first boot restores from the prefix named by `RESTORE_PREFIX` (the old `staging`; when unset, its
   own `BACKUP_PREFIX`) and replicates to the new `fly-staging`. Check it serves and logs in, and that `verify-db` row counts
   match the box.
4. Turn staging off on Hetzner. Run the dormant/awake cycle on staging once (issue's "done when").
5. **Production:** deploy the box with `SITE_DORMANT=true` (no writes from here on but logins and page visits), run a last
   uploads backup, then deploy Fly production (restores from `production`, replicates to `fly-production`) while the box
   keeps serving read-only. Check it on its `*.fly.dev` address; stop the box once DNS has moved.
6. Mico points `tectonic.bingo` and `www` at Fly (A/AAAA to the app's shared IPv4 and IPv6; `fly certs add` for both names),
   and `staging.tectonic.bingo` at the staging app the same way (its `CLIENT_URL` and Discord callback are that name).
   Check the cert and a login.
6a. Once both run on Fly: remove `fly_restore_prefix` from `app-env.tf`, push, and `fly secrets unset RESTORE_PREFIX` on both
   apps.
7. Lengthen the healthchecks.io backup check's period while dormant: a stopped machine doesn't run the nightly backup.
   (Daily Fly volume snapshots cover uploads in between.)

## Phase 4: the dormant runbook and the cost list

In `docs/fly.md` too ("Going dormant", "Waking up"), rather than a separate `docs/dormant-mode.md`: **going dormant**
(`SITE_DORMANT=true` and the dormant size in both tomls, deploy, Sentry to Developer and no minute-by-minute uptime check,
healthcheck period up, check the bill a week later) and **waking up** (two weeks before signups: the reverse, plus a smoke
test and a restore check from `fly-production` into a scratch directory with `deploy/restore.sh`). The cost list is
"Costs" above.

**Sentry's uptime monitor** (every 60 s on tectonic.bingo) has to go before the cutover: Fly stops a machine only after a few
idle minutes, so a check that often would keep it running around the clock.

## Phase 5: retire Hetzner (after a few days on Fly with nothing wrong)

Done 2026-12-14.

A few days is enough: the site is idle, and the box's backups stay in the bucket for 30 days as the way back. Hetzner bills
by the hour, so deleting the server is what stops the charges.


`tofu destroy` of the server, firewall and SSH key; release the primary IP (remove `prevent_destroy` first); delete the
`DEPLOY_*` GitHub secrets and deploy key. Remove what only served the box: `deploy/deploy.sh`, `stack.yml`, `edge.yml`,
`Caddyfile`, `ssh-entry.sh`, `bootstrap-box.sh`, `init-env.sh`, `refresh-staging.sh`, the zero-downtime tests, `infra/hetzner.tf`,
`keys.tf`, `cloud-init.yaml.tftpl`, the push-env tools and the box's Deploy workflow (`.github/workflows/deploy.yml`). `restore.sh`, the restore drill and `litestream.yml` stay. Rewrite
`deploy/README.md` for Fly, and mark `docs/zero-downtime-deploy-plan.md` and `docs/infrastructure-as-code-plan.md` as
superseded.
