# Running the site on Fly.io

The site runs on Fly.io as two apps, `tectonic-bingo` (production) and `tectonic-bingo-staging`, each one machine and one
volume, from the image `.github/workflows/fly-deploy.yml` builds. Why and how it was designed: `docs/fly-and-dormant-plan.md`.

Every command here runs in a PowerShell window from the repository root that has the credentials set:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
. .\infra\env.ps1        # sets FLY_API_TOKEN (Tectonic's Fly account) and the tofu credentials, for this window only
fly orgs list            # "Cosmic / Abyssless": the right account
```

## Everyday

| To | Do |
| --- | --- |
| Deploy staging | merge to main (automatic), or Actions > Deploy (Fly) > Run workflow, environment staging |
| Deploy production | Actions > Deploy (Fly) > Run workflow, environment production: it deploys the image staging runs, once CI on main passed |
| Roll back | the same, action rollback, with the commit to go back to (`fly releases -a <app> --image` lists them) |
| See logs | `fly logs -a tectonic-bingo` |
| Get a shell | `fly ssh console -a tectonic-bingo` (open the site first if the machine is stopped) |
| Check the database | `fly ssh console -a tectonic-bingo -C "node server/dist/verifyDb.js"` |
| Change a setting or secret | non-secret: the app's `fly/<env>.toml` `[env]`, then deploy. Secret: Bitwarden or `infra/app-env.tf`, then `tofu apply` and `.\infra\push-fly-secrets.ps1 -Write` (staged: it reaches the app with the next deploy) |

A deploy stops the machine and starts the new one: a few seconds of downtime, and open pages reconnect by themselves. While
dormant the machine also stops when nobody's using it; the next request starts it again: about 12 seconds (measured on
staging, 2026-12-12), of which the machine itself is under one and the rest is the server starting on one small CPU with a
cold disk. Fly stops it only once no connection is open, so while dormant pages open no live-update socket (and the server
turns away one from a page opened before): without that, one tab left open anywhere kept staging running for good. Nothing
updates live then (the bell, an Admin's edits); pages show the latest on their next load.

## Going dormant (after a Bingo is Finished)

1. In both `fly/production.toml` and `fly/staging.toml`: `[env] SITE_DORMANT = "true"`, `[[vm]] size = "shared-cpu-1x"`,
   `memory = "512mb"`, and `[http_service] min_machines_running = 0`. Merge (staging deploys), then deploy production.
2. Check: the banner shows on tectonic.bingo, and a Player's write is refused ("The site is resting between bingos").
3. Sentry: downgrade to the free Developer plan. Make sure nothing outside pings the site often: an uptime check every minute
   keeps the machine running around the clock (hourly is fine).
4. healthchecks.io (if `BACKUP_PING_URL` is set): raise the backup check's period to about a week, since a stopped machine
   doesn't run the nightly backup. Fly's daily volume snapshots cover the uploads in between.
5. A week later, look at Fly's Billing page: dormant should come to a few dollars at most (inside the Free plan's allowance).

## Waking up (two weeks before the next Bingo's signups)

1. In both tomls: `SITE_DORMANT = "false"`. In `fly/production.toml` the live size: `size = "shared-cpu-2x"`,
   `memory = "2gb"`, `min_machines_running = 1` (staging can stay small). Merge, then deploy production.
2. Sentry: back to Team if the Discord alerts are wanted for the Bingo (#453); the uptime check can come back too, since the
   machine runs all the time now.
3. healthchecks.io: the backup check's period back to 36 hours.
4. **Restore check:** restore production's backup into a scratch directory and check it, which proves the bucket, the token
   and the replica are still right:
   from Git Bash, `deploy/restore.sh --into /tmp/restore-check --env-file deploy/backup.env --image <the image>` with
   `BACKUP_PREFIX=fly-production` in that env file (deploy/README.md, "Restoring").
5. **Smoke test:** log in on tectonic.bingo, open a Finished Bingo, then create the next Bingo as an Admin; on staging, try a
   submission with a screenshot (Cloud Vision reads it).
6. In the Bingo's first days, watch the machine's memory in Fly's dashboard (Metrics) and resize in the toml if it's tight.

## The cutover from the Hetzner box (once)

Done: staging moved 2026-12-12, production 2026-12-13 (every table's row count matched, 7,546 uploads). Kept as the record.
The box was retired 2026-12-14: its Deploy workflow, `push-env` and the `ssh deploy@...` commands below no longer work.

The box keeps serving, read-only, until DNS points at Fly, so the site is never down for long. Mico changes DNS
(Cloudflare, DNS only, not proxied): staging first, production later.

### 1. Set up Fly

1. Fly dashboard > Billing: a spend alert at $5.
2. The apps and their volumes:
   ```powershell
   fly apps create tectonic-bingo-staging
   fly apps create tectonic-bingo
   fly volumes create data -a tectonic-bingo-staging -r iad -s 3
   fly volumes create data -a tectonic-bingo -r iad -s 5
   ```
3. Addresses: `fly ips list -a <app>`; if empty, `fly ips allocate-v4 --shared -a <app>` and `fly ips allocate-v6 -a <app>`,
   for both apps.
4. Settings and secrets: `cd infra; tofu plan` (only locals and outputs change), `tofu apply`, `cd ..`, then
   `.\infra\push-fly-secrets.ps1` (shows what it would set, by name) and `.\infra\push-fly-secrets.ps1 -Write`. Optionally
   `fly secrets set BACKUP_PING_URL=<a healthchecks.io URL> -a <app> --stage`.
5. Deploy tokens for GitHub, made in the Fly dashboard (the org token `env.ps1` sets can't create tokens: Fly lets only a
   signed-in user do that): each app > Tokens > Create deploy token. Paste each straight into GitHub, repository Settings >
   Secrets and variables > Actions, as `FLY_API_TOKEN_STAGING` and `FLY_API_TOKEN_PRODUCTION`. No copy needs keeping: a new
   one can be made any time.

### 2. Staging

1. Actions > Deploy (Fly) > Run workflow, environment staging. Its first boot restores the box's `staging` backup (database
   and uploads, about 1.5 GB, a few minutes) and then backs up to `fly-staging`. `fly logs -a tectonic-bingo-staging` shows
   "database restored" and "uploads restored". The app only listens once the restore is done, so:
   - the workflow's "Check the site from outside" can fail on this first deploy; that doesn't undo it;
   - Fly sees no traffic and may stop the machine partway ("autostopping machine" in the logs). Open the health URL below to
     wake it: the restore carries on where it stopped, it doesn't start over.
2. Check `https://tectonic-bingo-staging.fly.dev/health`, and that the page asks for the staging password.
3. `fly certs add staging.tectonic.bingo -a tectonic-bingo-staging`. It prints the records: ask Mico to add the
   `_acme-challenge` one first (the certificate is issued before any traffic moves), then to point `staging.tectonic.bingo`
   at the app's IPv4 and IPv6. `fly certs check staging.tectonic.bingo -a tectonic-bingo-staging` until it's issued.
4. On `https://staging.tectonic.bingo`: log in (dev-login), see the banner, check a Player's write is refused and an Admin's
   isn't, open a Finished Bingo's board and Wrapped (the screenshots load from the restored uploads).
5. **The dormant and awake cycle, once:** on a branch, set staging's toml to awake (`SITE_DORMANT = "false"`, the live size
   and `min_machines_running = 1`), and from this window `fly deploy -c fly/staging.toml --image <the image staging runs>`
   (`fly releases -a tectonic-bingo-staging --image`). Check the banner is gone and a Player can write. Then deploy again
   with main's toml: dormant, banner back. Check the machine stops by itself a few minutes after you close the tab
   (`fly machines list -a tectonic-bingo-staging` says stopped) and starts on the next visit.
6. Turn the box's staging off: `ssh deploy@5.161.101.213 'docker stop $(docker ps -q --filter label=com.docker.compose.project=tectonic-staging)'`.
   Its backups stay in the bucket under `staging`.

### 3. Production

1. **The box goes read-only:** in `infra/app-env.tf` set `box_site_dormant.production = true`, then `tofu apply` and
   `.\infra\push-env.ps1 -Only production -Write`. Then Actions > Deploy (the box's workflow) > Run workflow, production, with
   `skip_staging_check` (the box's staging is off). Check tectonic.bingo shows the banner.
2. **A last uploads copy** from the box, so the bucket has every screenshot. Not through the box's own `backup` container: it
   mounts `/srv/tectonic/deploy`, which every deploy replaces, so after the first deploy it could no longer find its script
   and no uploads backup ever ran (found 2026-12-11; the database backups were fine). A fresh container sees the current
   scripts. It ends with "backup: complete" (the first full copy took about 15 minutes; later ones copy only what's new):
   ```
   ssh deploy@5.161.101.213 "docker run --rm --env-file /srv/tectonic/env/production.backup.env -v /srv/tectonic/data/production/uploads:/data/uploads:ro -v /srv/tectonic/data/production/sqlite:/data/sqlite:ro -v /srv/tectonic/deploy:/deploy:ro --entrypoint sh rclone/rclone:1.75.1 /deploy/backup-uploads.sh 2>&1 | tail -8"
   ```
3. **Fly production:** Actions > Deploy (Fly) > Run workflow, production. Its first boot restores the box's `production`
   backup (about 2.2 GB) and backs up to `fly-production`. Then compare the two databases' row counts:
   `fly ssh console -a tectonic-bingo -C "node server/dist/verifyDb.js"` and, on the box,
   `ssh deploy@5.161.101.213 'docker exec tectonic-production-api-blue-1 node server/dist/verifyDb.js'` (or `-green-1`,
   whichever runs). They match, except for logins and page visits made since step 2 (sessions, presence).
4. `https://tectonic-bingo.fly.dev/health` answers. (Logging in only works on tectonic.bingo, where Discord sends people back.)
5. `fly certs add tectonic.bingo -a tectonic-bingo` and `fly certs add www.tectonic.bingo -a tectonic-bingo`. Mico adds both
   `_acme-challenge` records first, then, once `fly certs check` says issued, points `tectonic.bingo` and `www` at the
   app's IPv4 and IPv6.
6. Check on tectonic.bingo: a login, the banner, a Finished Bingo with its screenshots, and that `fly logs` shows the
   requests (not the box).
7. A few hours later (DNS caches), stop the box's production:
   `ssh deploy@5.161.101.213 'docker stop $(docker ps -q --filter label=com.docker.compose.project=tectonic-production)'`.

### 4. Afterwards

1. Remove `fly_restore_prefix` from `infra/app-env.tf` (a pull request), `tofu apply`, push, and
   `fly secrets unset RESTORE_PREFIX -a tectonic-bingo` and `-a tectonic-bingo-staging`. Left set, a lost volume would come
   back with the box's old data instead of Fly's.
2. Sentry: delete the uptime monitor on tectonic.bingo (every minute, it would keep the machine running), and downgrade to
   the Developer plan.
3. healthchecks.io: the dormant period (Going dormant, step 4).
4. Retire the box (phase 5 of the plan): done 2026-12-14. The box's backups stay in the bucket (prefixes `production` and
   `staging`) for 30 days as the way back.
