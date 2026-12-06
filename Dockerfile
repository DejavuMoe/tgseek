# syntax=docker/dockerfile:1

# Stage 1: build a single static-ish binary on Debian 13 (Trixie)
FROM oven/bun:1-debian AS builder
WORKDIR /build

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src ./src

RUN mkdir -p /out /data && \
    bun build ./src/index.ts --compile --minify --sourcemap --outfile /out/tgseek && \
    chown -R 65532:65532 /data

# Stage 2: distroless Debian 13 runtime (glibc + libstdc++ + ca-certificates + tzdata, no shell)
FROM gcr.io/distroless/cc-debian13:nonroot
WORKDIR /app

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
