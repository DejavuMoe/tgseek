#!/usr/bin/env bash
# Container smoke test: a zero-configuration first boot of the Debian slim image.
# Verifies: the Bun bundle runs read-only with no capabilities and no environment
# variables, no channel and no model provider; the master key file is created
# with mode 0600; the one-time ADMIN_AUTH_TOKEN banner is printed exactly once;
# the forced-setup gate (403 ADMIN_SETUP_REQUIRED); completing the setup and
# signing in with username + password; the image health check; a graceful
# SIGTERM shutdown; state kept across restarts; and --reset-admin.
set -Eeuo pipefail

IMAGE=tgseek:smoke
NAME=tgseek-smoke-app
VOL=tgseek-smoke-data
PORT=18787
BASE="http://127.0.0.1:${PORT}"
PASSWORD='Smoke-test-passphrase-42'
JSON='content-type: application/json'

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "SMOKE FAIL: $*" >&2
  docker logs "$NAME" 2>&1 | tail -40 >&2 || true
  exit 1
}
wait_for() { # wait_for <seconds> <command...>
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do (( SECONDS < deadline )) || return 1; sleep 0.3; done
}
# Capture first: with pipefail, `docker logs | grep -q` can fail on SIGPIPE when grep exits early.
logs_have() { local out; out=$(docker logs "$NAME" 2>&1) && grep -qF -- "$1" <<<"$out"; }
banner_count() { docker logs "$NAME" 2>&1 | grep -cF 'ADMIN_AUTH_TOKEN: ' || true; }
tgseek() { docker exec "$NAME" bun run /app/dist/index.js "$@"; }
healthz() { curl -fsS "${BASE}/api/healthz"; }
healthz_has() { local out; out=$(healthz 2>/dev/null) && grep -qF -- "$1" <<<"$out"; }
# status <method> <path> [cookie] [csrf] [json body] -> HTTP status code
status() {
  local args=(-s -o /dev/null -w '%{http_code}' -X "$1")
  [ -z "${3:-}" ] || args+=(-H "cookie: $3")
  [ -z "${4:-}" ] || args+=(-H "x-csrf-token: $4")
  [ -z "${5:-}" ] || args+=(-H "$JSON" --data "$5")
  curl "${args[@]}" "${BASE}$2"
}
# login <json credentials>: sets COOKIE, CSRF and LOGIN_STATUS.
login() {
  local headers body
  headers=$(mktemp)
  body=$(curl -s -D "$headers" -H "$JSON" --data "$1" "${BASE}/api/auth/login") || true
  LOGIN_STATUS=$(awk 'NR==1 {print $2}' "$headers")
  COOKIE=$(grep -i '^set-cookie:' "$headers" | head -1 | sed -E 's/^[^:]+: *([^;]+).*/\1/' | tr -d '\r' || true)
  CSRF=$(sed -nE 's/.*"csrfToken":"([^"]+)".*/\1/p' <<<"$body")
  rm -f "$headers"
}

run_app() {
  # No -e flags: the image defaults are the whole configuration.
  docker run -d --name "$NAME" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
    -v "$VOL:/data" -p "127.0.0.1:${PORT}:8787" \
    "$IMAGE" >/dev/null
}

cleanup
echo "==> build image"
docker build -q --build-arg REVISION=smoke0000000 -t "$IMAGE" . >/dev/null
docker volume create "$VOL" >/dev/null

echo "==> first boot with no configuration"
run_app
wait_for 30 healthz_has '"ok":true' || fail "the Web Admin Console did not come up"
wait_for 15 logs_have '"msg":"tgseek ready"' || fail "startup did not finish"
version=$(tgseek --version) || fail "--version failed"
[[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+ ]] || fail "unexpected version string: $version"
echo "    version ${version}"
logs_have '"channels":0' || fail "expected a start with zero channels"
logs_have '"providers":0' || fail "expected a start with zero model providers"
healthz_has '"setupRequired":true' || fail "a fresh install must require the admin setup"
wait_for 10 tgseek --healthcheck || fail "healthcheck failed"
[ "$(docker exec "$NAME" id -u)" = "10001" ] || fail "the process must not run as root"

echo "==> master key file is private"
[ "$(docker exec "$NAME" stat -c '%a' /data/.secret_key)" = "600" ] || fail "/data/.secret_key is not mode 0600"
[ "$(docker exec "$NAME" sh -c 'tr -d "\n" < /data/.secret_key | wc -c')" = "64" ] || fail "the key file is not 32 bytes of hex"
docker exec "$NAME" test -f /data/tgseek.sqlite || fail "the database was not created in /data"

echo "==> one-time token banner"
[ "$(banner_count)" = "1" ] || fail "expected exactly one ADMIN_AUTH_TOKEN banner, got $(banner_count)"
TOKEN=$(docker logs "$NAME" 2>&1 | sed -nE 's/^ *ADMIN_AUTH_TOKEN: ([^ ]+) *$/\1/p' | tr -d '\r' | head -1)
[ -n "$TOKEN" ] || fail "could not read the token from the banner"
json_lines=$(docker logs "$NAME" 2>&1 | grep '^{' || true)
! grep -qF -- "$TOKEN" <<<"$json_lines" || fail "the token leaked into a log line"

echo "==> forced setup gate"
[ "$(status GET /api/settings)" = "401" ] || fail "an anonymous request must get 401"
login '{"token":"not-the-token"}'
[ "$LOGIN_STATUS" = "401" ] || fail "a wrong token was accepted ($LOGIN_STATUS)"
login "{\"token\":\"${TOKEN}\"}"
[ "$LOGIN_STATUS" = "200" ] || fail "token login failed ($LOGIN_STATUS)"
[ -n "$COOKIE" ] && [ -n "$CSRF" ] || fail "token login returned no session"
for path in /api/settings /api/providers /api/secrets /api/channels; do
  [ "$(status GET "$path" "$COOKIE")" = "403" ] || fail "a setup-only session reached ${path}"
done
gate=$(curl -s -H "cookie: ${COOKIE}" "${BASE}/api/settings")
grep -qF '"code":"ADMIN_SETUP_REQUIRED"' <<<"$gate" || fail "the gate did not answer ADMIN_SETUP_REQUIRED: $gate"
[ "$(status PUT /api/settings "$COOKIE" "$CSRF" '{"logLevel":"debug"}')" = "403" ] || fail "a setup-only session changed settings"
[ "$(status GET /api/auth/me "$COOKIE")" = "200" ] || fail "/api/auth/me must stay reachable during setup"

echo "==> complete the setup, then sign in with username and password"
[ "$(status POST /api/auth/complete-setup "$COOKIE" "$CSRF" '{"username":"admin","password":"short"}')" = "400" ] || fail "a weak password was accepted"
[ "$(status POST /api/auth/complete-setup "$COOKIE" "$CSRF" "{\"username\":\"admin\",\"password\":\"${PASSWORD}\"}")" = "200" ] || fail "complete-setup failed"
healthz_has '"setupRequired":false' || fail "setup is still required after complete-setup"
[ "$(status GET /api/settings "$COOKIE")" = "401" ] || fail "the setup session survived the setup"
login "{\"token\":\"${TOKEN}\"}"
# Once the account exists, a token-only login is not even a valid request.
[ "$LOGIN_STATUS" = "400" ] || fail "the one-time token still works after setup ($LOGIN_STATUS)"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\"}"
[ "$LOGIN_STATUS" = "200" ] || fail "password login failed ($LOGIN_STATUS)"
[ "$(status GET /api/settings "$COOKIE")" = "200" ] || fail "an admin session cannot read settings"
[ "$(status PUT /api/settings "$COOKIE" "" '{"logLevel":"debug"}')" = "403" ] || fail "a write without the CSRF token was accepted"
[ "$(status PUT /api/settings "$COOKIE" "$CSRF" '{"logLevel":"debug"}')" = "200" ] || fail "saving a runtime setting failed"

echo "==> graceful stop"
start_ns=$(date +%s%N)
docker stop -t 15 "$NAME" >/dev/null
stop_ms=$(( ($(date +%s%N) - start_ns) / 1000000 ))
logs_have '"shutdown complete"' || fail "no clean shutdown log"
exit_code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
[ "$exit_code" = "0" ] || fail "exit code $exit_code"
echo "    stopped in ${stop_ms} ms"
[ "$stop_ms" -lt 5000 ] || fail "shutdown took ${stop_ms} ms"

echo "==> restart keeps state and prints no token"
docker rm "$NAME" >/dev/null
run_app
wait_for 30 healthz_has '"setupRequired":false' || fail "the restart lost the admin account"
wait_for 15 logs_have '"msg":"tgseek ready"' || fail "the restart did not finish"
[ "$(banner_count)" = "0" ] || fail "the token banner was printed again on restart"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\"}"
[ "$LOGIN_STATUS" = "200" ] || fail "password login failed after the restart ($LOGIN_STATUS)"
settings=$(curl -s -H "cookie: ${COOKIE}" "${BASE}/api/settings")
grep -qF '"logLevel":"debug"' <<<"$settings" || fail "the runtime setting was not persisted: $settings"

echo "==> --reset-admin issues a new token and forces the setup again"
reset=$(tgseek --reset-admin) || fail "--reset-admin failed"
NEW_TOKEN=$(sed -nE 's/^ *ADMIN_AUTH_TOKEN: ([^ ]+) *$/\1/p' <<<"$reset" | tr -d '\r' | head -1)
[ -n "$NEW_TOKEN" ] && [ "$NEW_TOKEN" != "$TOKEN" ] || fail "--reset-admin did not print a new token"
healthz_has '"setupRequired":true' || fail "the running instance did not pick the reset up"
[ "$(status GET /api/settings "$COOKIE")" = "401" ] || fail "the old admin session survived the reset"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\"}"
# During setup only the token signs in.
[ "$LOGIN_STATUS" = "400" ] || fail "the old password still works after the reset ($LOGIN_STATUS)"
login "{\"token\":\"${NEW_TOKEN}\"}"
[ "$LOGIN_STATUS" = "200" ] || fail "the new token was refused ($LOGIN_STATUS)"
[ "$(status GET /api/settings "$COOKIE")" = "403" ] || fail "the reset session is not setup-only"

echo "SMOKE OK (stop ${stop_ms} ms)"
