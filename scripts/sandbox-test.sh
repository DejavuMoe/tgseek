#!/usr/bin/env bash
# In-image sandbox test (docs/roadmap.md §1.4 SB-0): one case per row 1–8 of §1.1, run through the
# real SandboxRunner and launcher inside the hardened container (read-only root, no capabilities,
# no-new-privileges, uid 10001) next to the real service as PID 1. Local fixtures only; no internet
# is needed once the images are built.
#
# Usage: bash scripts/sandbox-test.sh [options]
#   --expect baseline   exit 0 only if every selected row still fails and every guard holds (v0.6.5)
#   --expect fixed      exit 0 only if every selected row passes and every guard holds (the default;
#                       what smoke/CI will require once SB-1 … SB-7 and TB-1/TB-2 have landed)
#   --expect report     never fail on the rows; just report
#   --rows 1,3,5        run only these rows (row 9, not run by default, checks the SB-6 limits:
#                       memory, CPU time, processes and file size stop a command and say why;
#                       row 10 checks tgseek-pkg: signed Debian packages without root, the size cap;
#                       row 12, not run by default, checks the read-only skill scripts of SK-2)
#   --measure           also measure resource use of representative workloads (SB-6 / D18)
#   --probe             also print the kernel probes (Landlock ABI, seccomp user notification,
#                       ptrace supervisor, child subreaper, Landlock TCP rules, rlimits)
#   --no-rows           skip the row cases (with --measure or --probe)
#   --out DIR           also write report.json (and probe.json) into DIR
#   --no-build          reuse images built by an earlier run
# Guards (the service's files, PID 1, a member's limits) must hold in every mode.
set -Eeuo pipefail

IMAGE=tgseek:sb0
CC_IMAGE=tgseek:sb0-cc
BUILDER_IMAGE=tgseek:sb0-builder
NAME=tgseek-sb0-app
VOL=tgseek-sb0-data
FIXVOL=tgseek-sb0-fixtures
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

EXPECT=fixed
ROWS=1,2,3,4,5,6,7,8,10
MEASURE=0
PROBE=0
RUN_ROWS=1
OUT=""
BUILD=1
while [ $# -gt 0 ]; do
  case "$1" in
    --expect) EXPECT=$2; shift 2 ;;
    --expect-baseline-fail) EXPECT=baseline; shift ;;
    --rows) ROWS=$2; shift 2 ;;
    --measure) MEASURE=1; shift ;;
    --probe) PROBE=1; shift ;;
    --no-rows) RUN_ROWS=0; shift ;;
    --out) OUT=$2; shift 2 ;;
    --no-build) BUILD=0; shift ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$EXPECT" in baseline|fixed|report) ;; *) echo "--expect must be baseline, fixed or report" >&2; exit 2 ;; esac

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" "$FIXVOL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "SANDBOX TEST FAIL: $*" >&2
  docker logs "$NAME" 2>&1 | tail -40 >&2 || true
  exit 1
}
healthz_up() { docker exec "$NAME" bun run /app/dist/index.js --healthcheck >/dev/null 2>&1; }
wait_for() { # wait_for <seconds> <command...>
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do (( SECONDS < deadline )) || return 1; sleep 0.3; done
}

cleanup
cd "$ROOT"
if [ "$BUILD" = 1 ]; then
  echo "==> build images (runtime, launcher build stage, bundle build stage)"
  docker build -q --build-arg REVISION=sb0test0000 -t "$IMAGE" . >/dev/null
  docker build -q --target sandbox-exec -t "$CC_IMAGE" . >/dev/null
  docker build -q --target builder -t "$BUILDER_IMAGE" . >/dev/null
fi

echo "==> fixtures and test driver"
docker volume create "$FIXVOL" >/dev/null
docker run --rm --network none -v "$HERE/sandbox-test:/src:ro" -v "$FIXVOL:/out" "$CC_IMAGE" \
  sh /src/build-fixtures.sh /src /out
# The driver imports the real SandboxRunner from src/; the builder stage has the sources and modules.
docker run --rm --network none -v "$HERE/sandbox-test:/build/scripts/sandbox-test:ro" -v "$FIXVOL:/out" -w /build \
  "$BUILDER_IMAGE" bun build scripts/sandbox-test/driver.ts --target=bun --outfile=/out/driver.js >/dev/null

echo "==> start the hardened container"
docker volume create "$VOL" >/dev/null
docker run -d --name "$NAME" \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$VOL:/data" -v "$FIXVOL:/opt/sb0:ro" \
  "$IMAGE" >/dev/null
wait_for 30 healthz_up || fail "the service did not come up"
[ "$(docker exec "$NAME" id -u)" = "10001" ] || fail "the test must run as the service user"
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$NAME")" = "true" ] || fail "the root filesystem is not read-only"
docker inspect -f '{{json .HostConfig.CapDrop}}' "$NAME" | grep -qF '"ALL"' || fail "capabilities were not dropped"
docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$NAME" | grep -qF 'no-new-privileges' || fail "no-new-privileges is not set"
echo "    kernel $(docker exec "$NAME" uname -r)"

[ -z "$OUT" ] || mkdir -p "$OUT"
if [ "$PROBE" = 1 ]; then
  echo "==> kernel probes"
  probe=$(docker exec "$NAME" /opt/sb0/bin/sb0-probe) || fail "the kernel probe failed"
  echo "$probe"
  [ -z "$OUT" ] || printf '%s\n' "$probe" > "$OUT/probe.json"
fi

args=(--expect "$EXPECT" --rows "$ROWS")
[ "$RUN_ROWS" = 1 ] || args+=(--skip-rows)
[ "$MEASURE" = 0 ] || args+=(--measure)
echo "==> sandbox cases (expect: $EXPECT)"
set +e
docker exec "$NAME" bun /opt/sb0/driver.js "${args[@]}" > "${OUT:-/tmp}/sb0-report.$$.json"
status=$?
set -e
report="${OUT:-/tmp}/sb0-report.$$.json"
if [ -n "$OUT" ]; then mv "$report" "$OUT/report.json"; report="$OUT/report.json"; echo "    report: $report"; fi
[ -n "$OUT" ] || rm -f "$report"
docker exec "$NAME" sh -c 'grep -q "^NoNewPrivs:[[:space:]]*1" /proc/1/status' || fail "PID 1 can gain privileges"
[ "$status" = 0 ] || fail "the cases do not match --expect $EXPECT (see the summary above)"
echo "SANDBOX TEST OK (expect: $EXPECT)"
