# syntax=docker/dockerfile:1

# Toolchain versions (bun, pnpm) come from mise.toml, shared with development and CI.
ARG MISE_VERSION=2026.12.4

# Stage 1: runs on the build machine's own architecture and cross-compiles the
# single binary for the target one, so multi-arch builds need no emulation.
FROM --platform=$BUILDPLATFORM jdxcode/mise:${MISE_VERSION}-debian AS builder
ARG TARGETARCH
# Git commit embedded in the binary (`tgseek --version`); set by CI.
ARG REVISION=""
WORKDIR /build

COPY mise.toml ./
RUN mise trust ./mise.toml && mise install bun pnpm

COPY package.json pnpm-lock.yaml ./
# Dev dependencies (Svelte/Vite) build the embedded admin UI; they stay in this
# builder stage and never reach the runtime image, which only gets the binary.
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY web-admin ./web-admin
COPY scripts/build-web-admin.ts ./scripts/build-web-admin.ts
COPY src ./src
# Extension plugins compiled into the binary (docs/plugin-sdk.md).
COPY plugins ./plugins
RUN pnpm run build:ui

RUN case "${TARGETARCH:-amd64}" in \
      amd64) target=bun-linux-x64 ;; \
      arm64) target=bun-linux-arm64 ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    mkdir -p /out /data && \
    bun build ./src/index.ts --compile --target="$target" --minify --sourcemap \
      --define "__TGSEEK_REVISION__=\"${REVISION}\"" --outfile /out/tgseek && \
    chown -R 65532:65532 /data

# Stage 2: distroless Debian 13 runtime (glibc + libstdc++ + ca-certificates + tzdata, no shell)
FROM gcr.io/distroless/cc-debian13:nonroot
WORKDIR /app

LABEL org.opencontainers.image.title="tgseek" \
      org.opencontainers.image.description="Telegram agent bot: AI join verification, natural-language moderation, scheduled digests and jobs, scoped RBAC and per-group memory." \
      org.opencontainers.image.source="https://github.com/DejavuMoe/tgseek" \
      org.opencontainers.image.licenses="Apache-2.0"

COPY --from=builder --chown=65532:65532 /data /data
COPY --from=builder /out/tgseek /app/tgseek

ENV NODE_ENV=production \
    DATA_DIR=/data \
    TZ=Asia/Shanghai

USER nonroot:nonroot
VOLUME ["/data"]

# No shell in the image: the binary checks its own heartbeat file.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["/app/tgseek", "--healthcheck"]

# Runs as PID 1; SIGTERM/SIGINT are handled in src/index.ts for a clean WAL checkpoint.
ENTRYPOINT ["/app/tgseek"]
