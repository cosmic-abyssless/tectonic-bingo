# syntax=docker/dockerfile:1.7

# One image, several roles. The entrypoint (docker-entrypoint.sh) picks what a container does from its first argument:
#   api      apply pending migrations, then serve the site
#   migrate  apply pending migrations and exit (what a zero-downtime deploy runs before switching over)
#   ocr      the screenshot-reading service the api calls over HTTP (OCR_URL), with its own CPU reservation
#   verify-db  read-only health report on a database file (used to prove a restored backup is real)
#   fly      everything in one container on Fly.io: restore from the backups if the volume is new, migrate, back up, serve
#            (deploy/fly-start.sh). Only in the `fly` target (`--target fly`); the default target is the one the box runs.
# Built once per commit and run unchanged in staging and production: everything that differs (the Sentry environment,
# DSNs, secrets, data directories) arrives at runtime, never at build time.

ARG NODE_VERSION=24

# The backup tools the `fly` target carries, from their own pinned images (the same versions deploy/stack.yml runs). Both
# binaries are static, so they run on this Debian base unchanged.
FROM litestream/litestream:0.5.17 AS litestream
FROM rclone/rclone:1.75.1 AS rclone

FROM node:${NODE_VERSION}-bookworm-slim AS base
WORKDIR /app
# onnxruntime-node's install step would otherwise download its CUDA/TensorRT GPU providers from NuGet: large, unused
# (the OCR runs on the CPU runtime the npm package already ships), and a network call that can fail the build.
ENV ONNXRUNTIME_NODE_INSTALL=skip

# ---- every dependency, for building -------------------------------------------------------------------------------
FROM base AS deps
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
RUN --mount=type=cache,target=/root/.npm npm ci

# ---- build the server (tsc) and the client (tsc + vite) -------------------------------------------------------------
FROM deps AS build
# sentry-cli (the source-map upload) checks Sentry's certificate against the system's CA bundle, which the slim image
# lacks: Node carries its own, so npm works without it. Only the build needs it; the image that runs is unchanged.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
# The commit being built: the Sentry release the client's source maps are uploaded under.
ARG SENTRY_RELEASE=""
ENV SENTRY_RELEASE=${SENTRY_RELEASE}
COPY shared shared
COPY server server
COPY client client
# The Sentry auth token is a build secret, never a build arg (which would end up in the image's history). When it is
# absent no source maps are made or uploaded (see client/vite.config.ts).
RUN --mount=type=secret,id=sentry_auth_token \
    if [ -s /run/secrets/sentry_auth_token ]; then export SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token)"; fi; \
    npm run build

# ---- only what the server needs to run ---------------------------------------------------------------------------
FROM base AS prod-deps
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace=server --workspace=shared

# ---- the OCR models, downloaded once at build time --------------------------------------------------------------------
# The engine fetches ~30 MB of models on first use and caches them under the user's home. Fetching them here means a
# container never depends on the network to become ready, and a deploy never re-downloads them. This stage depends only
# on the production dependencies, so it is rebuilt when those change, not on every commit.
FROM prod-deps AS ocr-models
RUN node -e "import('ppu-paddle-ocr').then(async ({ PaddleOcrService, V6_SMALL_MODEL }) => { await new PaddleOcrService({ model: V6_SMALL_MODEL }).initialize(); })" \
    && test -n "$(find /root/.cache/ppu-paddle-ocr -type f)"

# ---- what every role runs on ------------------------------------------------------------------------------------------
FROM base AS app
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules node_modules
COPY package.json ./
# @bingo/shared is consumed as TypeScript source (its package.json points at src/index.ts); Node strips the types.
COPY shared/package.json shared/
COPY shared/src shared/src
COPY server/package.json server/
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/server/drizzle server/drizzle
COPY --from=build /app/client/dist client/dist
COPY --from=ocr-models --chown=node:node /root/.cache/ppu-paddle-ocr /home/node/.cache/ppu-paddle-ocr
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# The data directories are bind-mounted from the host; created here so an unmounted container still starts.
RUN mkdir -p /data/sqlite /data/uploads && chown -R node:node /data && chmod +x /usr/local/bin/docker-entrypoint.sh
USER node
ENV PORT=8080 DB_PATH=/data/sqlite/bingo.db UPLOADS_DIR=/data/uploads
EXPOSE 8080

# The release is a property of the build, not of where it runs: the server reports it as its Sentry release and injects
# it into the page, matching the release the client's source maps were uploaded under.
ARG SENTRY_RELEASE=""
ENV SENTRY_RELEASE=${SENTRY_RELEASE}
LABEL org.opencontainers.image.revision=${SENTRY_RELEASE}

# `init: true` in Compose reaps zombies and forwards signals; the entrypoint then execs node, so node is what receives
# SIGTERM and can shut down cleanly.
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["api"]

# ---- Fly.io: one container does everything (docs/fly-and-dormant-plan.md) -----------------------------------------------
# Starts as root only because a new Fly volume is mounted root-owned: the entrypoint hands /data to `node` and then drops
# to `node` (setpriv) before anything else runs. The box's image below is unchanged.
FROM app AS fly
USER root
# The slim base has no CA bundle. Node carries its own, but rclone doesn't: without this it can't verify R2's certificate and
# retries quietly forever (found on the first real deploy; the boot drill's stand-in for R2 is plain HTTP).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY deploy/litestream.yml /etc/litestream.yml
# At /deploy, where the scripts expect each other (as in the box's backup container).
COPY --chmod=755 deploy/fly-start.sh deploy/backup-loop.sh deploy/backup-uploads.sh deploy/rclone-env.sh /deploy/
CMD ["fly"]

# ---- the default target: what the box runs, and what CI's smoke test and restore drill use --------------------------------
FROM app AS runtime
