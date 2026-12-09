# syntax=docker/dockerfile:1

# Toolchain versions (bun, pnpm) come from mise.toml, shared with development and CI.
ARG MISE_VERSION=2026.12.4
ARG BUN_VERSION=1.4.5
ARG NODE_VERSION=22
ARG UV_VERSION=latest

# Runtime tools copied into the final image. Named stages resolve for the target
# platform, so every binary matches the image architecture (amd64 / arm64).
FROM oven/bun:${BUN_VERSION}-slim AS bun
FROM node:${NODE_VERSION}-slim AS node
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv

FROM debian:13-slim AS sandbox-exec
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev
COPY src/sandbox/exec-linux.c /tmp/exec-linux.c
RUN cc -O2 -Wall -Wextra -Werror -o /tgseek-sandbox-exec /tmp/exec-linux.c

# Stage 1: build the JavaScript bundle. The output is plain JS for the Bun runtime
# (no `--compile`), so the builder runs on the build machine's own architecture.
FROM --platform=$BUILDPLATFORM jdxcode/mise:${MISE_VERSION}-debian AS builder
# Git commit embedded in the bundle (`tgseek --version`); set by CI.
ARG REVISION=""
WORKDIR /build

COPY mise.toml ./
RUN mise trust ./mise.toml && mise install bun pnpm

COPY package.json pnpm-lock.yaml ./
# Dev dependencies (Svelte/Vite) build the embedded admin UI and stay in this stage.
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY web-admin ./web-admin
COPY scripts/build-web-admin.ts ./scripts/build-web-admin.ts
COPY src ./src
RUN pnpm run build:ui

# Runtime bundle without AOT compilation: v0.4.0 loads ESM plugins at runtime,
# and they share the host's module singletons from /app/node_modules.
RUN bun build ./src/index.ts --target=bun --outdir=/out/dist --sourcemap \
      --define "__TGSEEK_REVISION__=\"${REVISION}\""

# Production dependencies only (pure JavaScript, architecture independent).
# Run from /build so mise resolves pnpm from mise.toml.
RUN mkdir -p /out/prod && cp package.json pnpm-lock.yaml /out/prod/ && \
    pnpm --dir /out/prod install --prod --frozen-lockfile --ignore-scripts

# Stage 2: Debian 13 slim runtime with bun, node/npx and uv/uvx so stdio MCP
# servers launched through bunx, npx or uvx work out of the box.
FROM debian:13-slim
WORKDIR /app

LABEL org.opencontainers.image.title="tgseek" \
      org.opencontainers.image.description="Security-first multi-channel AI assistant and community bot: Telegram, Discord, Feishu/Lark, Slack and QQ (OneBot v11) through channel plugins, AI join verification, moderation, scoped RBAC, memory, skills, MCP and an embedded Web Admin Console." \
      org.opencontainers.image.source="https://github.com/DejavuMoe/tgseek" \
      org.opencontainers.image.licenses="Apache-2.0"

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates tzdata git curl jq && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 10001 tgseek && \
    useradd --uid 10001 --gid 10001 --home-dir /data --no-create-home --shell /usr/sbin/nologin tgseek && \
    mkdir -p /data/.cache && \
    chown -R 10001:10001 /data

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=uv /uv /uvx /usr/local/bin/
COPY --from=sandbox-exec /tgseek-sandbox-exec /usr/local/bin/tgseek-sandbox-exec
RUN ln -s bun /usr/local/bin/bunx && \
    ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

COPY --from=builder /out/prod/package.json /app/package.json
COPY --from=builder /out/prod/node_modules /app/node_modules
COPY --from=builder /out/dist /app/dist

ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOME=/data \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/data/.cache \
    UV_CACHE_DIR=/data/.cache/uv \
    NPM_CONFIG_CACHE=/data/.cache/npm \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    TZ=Asia/Shanghai

USER tgseek:tgseek
VOLUME ["/data"]
EXPOSE 8787

# Probes the Web Admin Console liveness endpoint (http://127.0.0.1:<ADMIN_WEB_PORT>/api/healthz).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["bun", "run", "/app/dist/index.js", "--healthcheck"]

# Runs as PID 1; SIGTERM/SIGINT are handled in src/index.ts for a clean WAL checkpoint.
ENTRYPOINT ["bun", "run", "/app/dist/index.js"]
