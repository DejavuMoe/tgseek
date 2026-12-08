FROM oven/bun:1.4.5 AS bun

FROM python:3.13-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY sandbox/isolate.c /src/isolate.c
RUN gcc -O2 -Wall -Wextra -Werror /src/isolate.c -lseccomp -o /isolate

FROM python:3.13-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends libseccomp2 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 65532 sandbox \
    && useradd --uid 65532 --gid 65532 --no-create-home sandbox
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /isolate /app/isolate
COPY sandbox/server.ts /app/server.ts
USER sandbox
EXPOSE 8788
ENTRYPOINT ["/usr/local/bin/bun", "/app/server.ts"]
