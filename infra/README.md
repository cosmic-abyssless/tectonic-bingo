# infra/: the backup bucket and the app's settings, as code (OpenTofu)

The site runs on Fly.io (`docs/fly.md`). What this folder manages is small:
- the R2 backup bucket, with a token that can reach only it;
- the app's settings and secrets, which become each Fly app's secrets.

The Hetzner server it used to build was retired on 2026-12-14 (phase 5 of `docs/fly-and-dormant-plan.md`). Some things stay
manual on purpose:
- DNS stays with Mico;
- Discord's redirect URIs;
- the Fly apps, volumes and deploy tokens (`docs/fly.md`, "Set up Fly");
- the state bucket (below).

| File | What it holds |
| --- | --- |
| `versions.tf` | OpenTofu and provider versions, pinned |
| `backend.tf`, `backend.hcl` | state in a private R2 bucket, encrypted by OpenTofu with a passphrase |
| `variables.tf`, `terraform.tfvars.example` | what varies and isn't secret (the Cloudflare account, the bucket, the app's Discord and clan ids) |
| `r2.tf` | the backup bucket, a token that can reach only it, the derived S3 credentials |
| `app-env.tf` | the app's settings and secrets for staging and production, and the Fly secrets made from them |
| `outputs.tf` | each app's name and its secrets as `fly secrets import` reads them (sensitive) |
| `env.ps1` | sets the credentials and app secrets for one PowerShell window, from Bitwarden (or asks, hidden) |
| `push-fly-secrets.ps1`, `push-fly-secrets.sh` | check, then stage, each Fly app's secrets from tofu's outputs (PowerShell for Windows; bash + `jq` elsewhere) |

## What you need once

Nothing here is ever written to a file or pasted into chat. Keep every value in Bitwarden, as an item `env.ps1` can read.

1. **Cloudflare user token.** Profile > API Tokens > Create Token > Custom: **Account: Workers R2 Storage: Edit** and **User:
   API Tokens: Edit** (tofu makes the bucket-scoped backup token itself). (`CLOUDFLARE_API_TOKEN`)
2. **The state bucket, by hand**: state can't create the place it's stored in. In R2, create the bucket
   `tectonic-tofu-state`, then an R2 API token with **Object Read & Write** limited to that bucket only. Its key pair is
   `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. These are the S3 names, because the backend speaks S3.
3. **A state passphrase**, 16+ characters, from the password manager. It encrypts the state. Without it the state can't be
   read, but nothing in it is unrecoverable: the bucket's token can be made again. (`TF_VAR_state_passphrase`)
4. **Fly's org token** for the Tectonic account (Fly dashboard > Tokens), so `push-fly-secrets` acts on its apps from this
   window. (`FLY_API_TOKEN`)
5. **`terraform.tfvars`** (ignored by git): copy `terraform.tfvars.example` and fill in the app's settings at the end.
6. **The app's secrets** in Bitwarden, and the Bitwarden CLI (below).

Then, in PowerShell from the repository root:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass   # Windows blocks scripts by default; this window only
. .\infra\env.ps1                     # reads the secrets above from Bitwarden (-Prompt to type them); this window only
cd infra
tofu init "-backend-config=backend.hcl" # connects to the encrypted state
tofu plan                             # what would change: read it
```

`tofu fmt -recursive` before committing. CI runs `tofu fmt -check` and `tofu validate`, which need no credentials.

## App settings and secrets

Every value has one home:

| Value | Its home |
| --- | --- |
| Secrets (Discord client secret, both `SESSION_SECRET`s and `FEEDBACK_SECRET`s, the staging password, the clan, WOM, RuneProfile and Google Cloud Vision API keys, the Discord bot token) | Bitwarden, one item each, read by `env.ps1` as `TF_VAR_*` |
| Settings that aren't secret but stay out of this public repository (Discord ids, the clan API's address and guild, the User-Agent contact) | `terraform.tfvars` |
| Settings that differ between dormant and live (`SITE_DORMANT`, the machine size) and the rest of each app's `[env]` | `fly/<environment>.toml`, reviewed like code |
| Everything else (addresses, which integrations each environment switches on, Sentry) | `app-env.tf`, reviewed like code |

Tofu keeps a copy in its state, which is encrypted (`backend.tf`). `tofu plan` shows *that* a secret changed, never its value.

**Changing a value, or rotating a secret:**

```powershell
. .\infra\env.ps1                    # after changing the item in Bitwarden (or terraform.tfvars, or app-env.tf)
cd infra
tofu plan                            # names what changes, never a value
tofu apply
cd ..
.\infra\push-fly-secrets.ps1         # check: lists, by name only, what differs from each app
.\infra\push-fly-secrets.ps1 -Write  # stage them: they reach each app with its next deploy
```

Then deploy (Actions > Deploy (Fly)). A few things to know:
- Changing a `SESSION_SECRET` signs everyone out of that environment.
- Never change a `FEEDBACK_SECRET` once a Feedback form has responses: that form takes no answers until the original is
  restored (docs/adr/0002-anonymous-feedback.md).
- `push-fly-secrets` never removes a secret that exists only on Fly. To remove one: `fly secrets unset NAME -a <app>`.
- On Linux or macOS: `bash infra/push-fly-secrets.sh [--write]`, with `jq`.

**Adding a secret,** in the same pull request as the code that needs it:

1. Add a `sensitive` variable with no default to `app-env.tf`, and its line in the environments that use it. Leave it as `""`
   in the other one, the way Wise Old Man's and RuneProfile's keys are on staging.
2. Add it to the list in `env.ps1`.
3. Create the Bitwarden item `tectonic-bingo/TF_VAR_<name>`.

Then apply, push and deploy. A forgotten value fails loudly: `tofu plan` stops with "No value for required variable" before
anything reaches Fly. A setting that isn't secret is a line in `app-env.tf`, or in the toml if it changes between dormant and
live.

**Bitwarden, once per machine:**
- Install the CLI (`winget install Bitwarden.CLI`, or `npm i -g @bitwarden/cli`) and run `bw login`.
- Each value is an item named `tectonic-bingo/<NAME>`, holding the value as its password, for every name in `env.ps1`'s
  list.
- `env.ps1` asks for the master password once (`bw unlock`). It asks by hand for any item it can't find, and says which.
- Run `bw lock` when you're done.

## If something goes wrong

- **A token was pasted somewhere it should not have been.** Revoke it in its dashboard and make a new one. Nothing else needs
  to change; state doesn't contain the API tokens, only what tofu created.
- **The backup token leaked.** `tofu apply -replace=cloudflare_api_token.backups`, then `push-fly-secrets -Write` and deploy
  both apps: the new credentials reach them with the deploy.
- **Provider upgrades.** Versions are pinned (`versions.tf`). Bump one at a time and require an empty `tofu plan` afterwards; the
  Cloudflare provider's v5 rewrite changed resource names and schemas.
