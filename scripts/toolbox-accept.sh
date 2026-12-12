#!/usr/bin/env bash
# Real-tool acceptance run for the toolbox (docs/roadmap.md §1.4 TB-5). OPT-IN: it needs the internet and
# downloads a few hundred MiB (Debian packages, a Python, PyPI wheels, npm, Chromium). It is not called by
# CI, `scripts/smoke.sh` or `scripts/sandbox-test.sh`.
#
# What it does, inside the real hardened container (read-only root, no capabilities, no-new-privileges,
# uid 10001, the service as PID 1) and through the real SandboxRunner and launcher:
#   1. starts with an EMPTY toolbox and an owner sandbox;
#   2. installs and uses ffmpeg (tgseek-pkg), a Python with packages that carry native code (uv: numpy and
#      Pillow), and headless Chromium (Playwright's download, its system libraries through tgseek-pkg),
#      with a screenshot of a page served on 127.0.0.1;
#   3. recreates the container on the same /data volume with NO network at all, and uses all three again:
#      a tool that needs to download again fails there.
# It ends with one line per tool and writes the report (what ran, what failed, what needed a workaround)
# when --out is given. The findings decide the open half of D7 (a sandbox that is root in its own system).
#
# Usage: bash scripts/toolbox-accept.sh [options]   (Linux / WSL with Docker)
#   --only ffmpeg,python,chromium   run only these tools (default: all three)
#   --out DIR                       write install.json and use.json (the full reports) into DIR
#   --no-build                      reuse the images built by an earlier run
#   --keep                          keep the container and volumes afterwards (for looking around); their
#                                   names carry a per-run suffix and are printed at the end
# Exit code 0 only if every selected tool installed, ran, and ran again offline after the restart.
set -Eeuo pipefail

IMAGE=tgseek:tb5
BUILDER_IMAGE=tgseek:tb5-builder
# Every run names its own container and volumes (PID + random hex), so a run never touches another
# run's resources or a volume that an earlier --keep run left behind.
RUN="$$-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
NAME=tgseek-tb5-app-$RUN
VOL=tgseek-tb5-data-$RUN
DRVVOL=tgseek-tb5-driver-$RUN
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

ONLY=ffmpeg,python,chromium
OUT=""
BUILD=1
KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY=$2; shift 2 ;;
    --out) OUT=$2; shift 2 ;;
    --no-build) BUILD=0; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
# Refuse an empty or unknown tool list now, before anything is built or started.
[ -n "$ONLY" ] || { echo "--only needs at least one of ffmpeg, python, chromium" >&2; exit 2; }
IFS=, read -r -a ONLY_LIST <<< "$ONLY"
for t in "${ONLY_LIST[@]}"; do
  case "$t" in ffmpeg|python|chromium) ;; *) echo "unknown tool in --only: '$t' (ffmpeg, python, chromium)" >&2; exit 2 ;; esac
done

cleanup() { # removes only what THIS run created; --keep leaves the container and volumes
  [ "$KEEP" = 0 ] || { echo "kept: container $NAME, volumes $VOL $DRVVOL" >&2; return 0; }
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" "$DRVVOL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "TOOLBOX ACCEPTANCE FAIL: $*" >&2
  # The first-boot banner carries the one-time ADMIN_AUTH_TOKEN: never print that line.
  docker logs "$NAME" 2>&1 | grep -v 'ADMIN_AUTH_TOKEN' | tail -30 >&2 || true
  exit 1
}
healthz_up() { docker exec "$NAME" bun run /app/dist/index.js --healthcheck >/dev/null 2>&1; }
wait_for() { # wait_for <seconds> <command...>
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do (( SECONDS < deadline )) || return 1; sleep 0.3; done
}

# The same hardening as compose.yaml; the network is the only thing that differs between the two starts.
start_container() { # start_container <docker network>
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --network "$1" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
    -v "$VOL:/data" -v "$DRVVOL:/opt/tb5:ro" \
    "$IMAGE" >/dev/null
  wait_for 40 healthz_up || fail "the service did not come up"
  [ "$(docker exec "$NAME" id -u)" = "10001" ] || fail "the run must be the service user"
  [ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$NAME")" = "true" ] || fail "the root filesystem is not read-only"
  docker inspect -f '{{json .HostConfig.CapDrop}}' "$NAME" | grep -qF '"ALL"' || fail "capabilities were not dropped"
  docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$NAME" | grep -qF 'no-new-privileges' || fail "no-new-privileges is not set"
}

cd "$ROOT"
if [ "$BUILD" = 1 ]; then
  echo "==> build images (runtime, bundle build stage)"
  docker build -q --build-arg REVISION=tb5accept00 -t "$IMAGE" . >/dev/null
  docker build -q --target builder -t "$BUILDER_IMAGE" . >/dev/null
fi

echo "==> bundle the driver"
docker volume create "$DRVVOL" >/dev/null
docker run --rm --network none -v "$HERE/toolbox-accept:/build/scripts/toolbox-accept:ro" -v "$DRVVOL:/out" -w /build \
  "$BUILDER_IMAGE" bun build scripts/toolbox-accept/driver.ts --target=bun --outfile=/out/driver.js >/dev/null

[ -z "$OUT" ] || mkdir -p "$OUT"
report_to() { [ -n "$OUT" ] && printf '%s' "$OUT/$1" || printf '%s' "/dev/null"; }

echo "==> phase 1: start the hardened container with an empty data volume and network"
docker volume create "$VOL" >/dev/null
start_container bridge
echo "    kernel $(docker exec "$NAME" uname -r)"
echo "    toolbox files before: $(docker exec "$NAME" sh -c 'find /data/sandbox/toolbox -type f 2>/dev/null | wc -l')"

echo "==> phase 1: install and use (needs the internet; takes several minutes)"
set +e
docker exec "$NAME" bun /opt/tb5/driver.js --phase install --only "$ONLY" > "$(report_to install.json)"
install_status=$?
set -e
echo "    toolbox on disk: $(docker exec "$NAME" du -sh /data/sandbox/toolbox | cut -f1)"

echo "==> phase 2: recreate the container on the same /data volume with NO network, and use the tools again"
docker stop -t 20 "$NAME" >/dev/null
start_container none
docker exec "$NAME" sh -c 'cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d " " | grep -v "^lo$" | wc -l' | grep -qx 0 || fail "the container still has a network interface"
set +e
docker exec "$NAME" bun /opt/tb5/driver.js --phase use --only "$ONLY" > "$(report_to use.json)"
use_status=$?
set -e

echo
if [ "$install_status" = 0 ] && [ "$use_status" = 0 ]; then
  echo "TOOLBOX ACCEPTANCE OK ($ONLY): installed, used, and used again offline after the restart"
else
  [ -z "$OUT" ] || echo "    reports: $OUT/install.json, $OUT/use.json"
  fail "install phase exit $install_status, offline use phase exit $use_status (see the lines above)"
fi
