#!/usr/bin/env bash
# Gives each Fly app the settings and secrets OpenTofu renders (app-env.tf, output fly_secrets), staged for its next deploy.
# The bash twin of push-fly-secrets.ps1. By default it only CHECKS: for each app it lists, by name and never by value, the secrets
# OpenTofu would set (new, or already on Fly) and those only on Fly, which are kept (it says how to remove RESTORE_PREFIX once the
# cutover is over). --write then runs `fly secrets import --stage`: saved, and applied by the app's next deploy.
#
#   infra/push-fly-secrets.sh [--write] [--only staging|production]
#
# Run where infra/env.ps1's credentials are set (it reads `tofu output`, and flyctl uses FLY_API_TOKEN). Needs jq. The secrets
# reach flyctl on its standard input, never on a command line.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
write=0
only=""
while [ $# -gt 0 ]; do
  case "$1" in
    --write) write=1; shift ;;
    --only) only="${2:?--only needs staging or production}"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done
case "$only" in "" | staging | production) ;; *) echo "--only is staging or production" >&2; exit 1 ;; esac

fly="$(command -v flyctl || command -v fly || true)"
[ -n "$fly" ] || { echo "flyctl is not installed (https://fly.io/docs/flyctl/install/)" >&2; exit 1; }
command -v jq >/dev/null || { echo "jq is required (it reads tofu's output)" >&2; exit 1; }
command -v tofu >/dev/null || { echo "tofu is not installed" >&2; exit 1; }
[ -n "${FLY_API_TOKEN:-}" ] || { echo "FLY_API_TOKEN is not set, so flyctl would act as whoever is logged in: set Tectonic's (infra/env.ps1)" >&2; exit 1; }

outputs="$(cd "$here" && tofu output -json)"
[ -n "$(jq -r '.fly_secrets.value.staging // empty' <<<"$outputs")" ] || { echo "tofu has no fly_secrets output: run tofu apply first" >&2; exit 1; }

for environment in staging production; do
  [ -z "$only" ] || [ "$only" = "$environment" ] || continue
  app="$(jq -r --arg e "$environment" '.fly_apps.value[$e] // empty' <<<"$outputs")"
  contents="$(jq -r --arg e "$environment" '.fly_secrets.value[$e] // empty' <<<"$outputs")"
  [ -n "$app" ] && [ -n "$contents" ] || { echo "tofu has no fly app or secrets for $environment: run tofu apply first" >&2; exit 1; }

  echo "== $app ($environment)"
  listed="$("$fly" secrets list -a "$app" --json)" || { echo "could not list $app's secrets (does the app exist, and is FLY_API_TOKEN for its organization?)" >&2; exit 1; }
  on_fly="$(jq -r '.[] | (.name // .Name)' <<<"$listed")"
  desired="$(sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' <<<"$contents")"
  while read -r name; do
    if grep -qx "$name" <<<"$on_fly"; then echo "  on Fly   $name"; else echo "  new      $name"; fi
  done <<<"$desired"
  while read -r name; do
    [ -n "$name" ] || continue
    grep -qx "$name" <<<"$desired" && continue
    hint=""
    [ "$name" != RESTORE_PREFIX ] || hint=" (the cutover is over: remove it with fly secrets unset RESTORE_PREFIX -a $app)"
    echo "  kept     $name, only on Fly$hint"
  done <<<"$on_fly"

  if [ "$write" = 1 ]; then
    printf '%s\n' "$contents" | "$fly" secrets import --stage -a "$app"
    echo "  staged: $app picks them up at its next deploy"
  fi
done

echo
[ "$write" = 1 ] || echo "Nothing was changed. Run again with --write to import them."
