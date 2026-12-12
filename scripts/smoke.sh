#!/usr/bin/env bash
# Container smoke test: a zero-configuration first boot of the Debian slim image.
# Verifies: the Bun bundle runs read-only with no capabilities and no environment
# variables, no channel and no model provider; the master key file is created
# with mode 0600; the one-time ADMIN_AUTH_TOKEN banner is printed exactly once;
# the forced-setup gate (403 ADMIN_SETUP_REQUIRED); completing the setup with
# username + password + TOTP authenticator; signing in with the second factor
# (TOTP code or recovery code); the image health check; a graceful SIGTERM
# shutdown; state kept across restarts; and --reset-admin.
# Then the in-image sandbox test (scripts/sandbox-test.sh --expect fixed, docs/roadmap.md SB-0): every
# sandbox row of §1.1 through the real launcher in the hardened container. SMOKE_SANDBOX=0 skips it.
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
# totp <base32 secret> [stepOffset]: RFC 6238 code, computed with the Bun inside the image.
totp() {
  docker exec -e TOTP_SECRET="$1" -e TOTP_STEP_OFFSET="${2:-0}" "$NAME" bun -e '
    const { createHmac } = require("node:crypto");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const c of process.env.TOTP_SECRET.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
    const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + Number(process.env.TOTP_STEP_OFFSET || 0)));
    const mac = createHmac("sha1", key).update(counter).digest();
    const offset = mac[19] & 15;
    console.log(String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, "0"));'
}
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
[ "$(docker exec "$NAME" id -g)" = "10001" ] || fail "the process must not run with the root group"

echo "==> hardened runtime"
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$NAME")" = "true" ] || fail "the root filesystem is not read-only"
docker inspect -f '{{json .HostConfig.CapDrop}}' "$NAME" | grep -qF '"ALL"' || fail "capabilities were not dropped"
docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$NAME" | grep -qF 'no-new-privileges' || fail "no-new-privileges is not set"
[ "$(docker inspect -f '{{len .Config.Env}}' "$NAME")" = "$(docker image inspect -f '{{len .Config.Env}}' "$IMAGE")" ] || fail "the container got environment variables beyond the image defaults"
! docker exec "$NAME" sh -c 'touch /app/written 2>/dev/null' || fail "the application directory is writable"
[ "$(docker exec "$NAME" sh -c 'grep "^CapEff" /proc/1/status | tr -d "[:space:]"')" = "CapEff:0000000000000000" ] || fail "PID 1 still holds capabilities"
docker exec "$NAME" sh -c 'grep -q "^NoNewPrivs:[[:space:]]*1" /proc/1/status' || fail "PID 1 can gain privileges"
[ "$(docker exec "$NAME" sh -c 'tr "\0" " " < /proc/1/cmdline')" = "bun run /app/dist/index.js " ] || fail "PID 1 is not the tgseek bundle"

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

echo "==> complete the setup with password and authenticator, then sign in with both factors"
[ "$(status POST /api/auth/complete-setup "$COOKIE" "$CSRF" '{"username":"admin","password":"short"}')" = "400" ] || fail "a weak password was accepted"
init=$(curl -s -X POST -H "cookie: ${COOKIE}" -H "x-csrf-token: ${CSRF}" -H "$JSON" --data '{"username":"admin"}' "${BASE}/api/auth/totp/init")
TOTP_SECRET=$(sed -nE 's/.*"secret":"([A-Z2-7]+)".*/\1/p' <<<"$init")
[ -n "$TOTP_SECRET" ] || fail "totp/init returned no secret: $init"
grep -qF '"otpauthUri":"otpauth://totp/tgseek:admin?' <<<"$init" || fail "totp/init returned no otpauth URI: $init"
[ "$(status POST /api/auth/complete-setup "$COOKIE" "$CSRF" "{\"username\":\"admin\",\"password\":\"${PASSWORD}\",\"totpCode\":\"000000\"}")" = "400" ] || fail "a wrong TOTP code was accepted"
SETUP_TOTP=$(totp "$TOTP_SECRET" 0)
setup=$(curl -s -X POST -H "cookie: ${COOKIE}" -H "x-csrf-token: ${CSRF}" -H "$JSON" \
  --data "{\"username\":\"admin\",\"password\":\"${PASSWORD}\",\"totpCode\":\"${SETUP_TOTP}\"}" "${BASE}/api/auth/complete-setup")
grep -qF '"totpEnabled":true' <<<"$setup" || fail "complete-setup did not enable the authenticator: $setup"
mapfile -t RECOVERY < <(sed -nE 's/.*"recoveryCodes":\[([^]]*)\].*/\1/p' <<<"$setup" | tr ',' '\n' | tr -d '"')
[ "${#RECOVERY[@]}" -ge 3 ] || fail "complete-setup returned no recovery codes"
healthz_has '"setupRequired":false' || fail "setup is still required after complete-setup"
[ "$(status GET /api/settings "$COOKIE")" = "401" ] || fail "the setup session survived the setup"
login "{\"token\":\"${TOKEN}\"}"
# Once the account exists, a token-only login is not even a valid request.
[ "$LOGIN_STATUS" = "400" ] || fail "the one-time token still works after setup ($LOGIN_STATUS)"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\"}"
[ "$LOGIN_STATUS" = "401" ] || fail "a password without the second factor was accepted ($LOGIN_STATUS)"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\",\"totp\":\"000000\"}"
[ "$LOGIN_STATUS" = "401" ] || fail "a wrong TOTP code was accepted at sign-in ($LOGIN_STATUS)"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\",\"recoveryCode\":\"${RECOVERY[0]}\"}"
[ "$LOGIN_STATUS" = "200" ] || fail "password + recovery code login failed ($LOGIN_STATUS)"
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
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\",\"recoveryCode\":\"${RECOVERY[0]}\"}"
[ "$LOGIN_STATUS" = "401" ] || fail "a used recovery code was accepted again ($LOGIN_STATUS)"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\",\"totp\":\"${SETUP_TOTP}\"}"
[ "$LOGIN_STATUS" = "401" ] || fail "a TOTP code used before the restart was accepted again ($LOGIN_STATUS)"
login "{\"username\":\"admin\",\"password\":\"${PASSWORD}\",\"totp\":\"$(totp "$TOTP_SECRET" 1)\"}"
[ "$LOGIN_STATUS" = "200" ] || fail "password + TOTP login failed after the restart ($LOGIN_STATUS)"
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

if [ "${SMOKE_SANDBOX:-1}" != 0 ]; then
  echo "==> in-image sandbox test (SB-0: rows 1-10 and 12, --expect fixed)"
  cleanup
  bash "$(dirname "${BASH_SOURCE[0]}")/sandbox-test.sh" --expect fixed --rows 1,2,3,4,5,6,7,8,9,10,12 || fail "the in-image sandbox test failed"
fi
