#!/usr/bin/env bash
# Container smoke test against a mock Telegram Bot API + mock LLM.
# Verifies: the Bun bundle runs in the Debian slim image (read-only, no caps), owner DM
# round trip, silent drop of stranger DMs, join verification, web proxy over
# SOCKS5 (never direct), server-detail scrubbing in public chats, free
# fallback model discovery and failover, graceful SIGTERM shutdown and state
# persistence across restarts.
set -Eeuo pipefail

IMAGE=tgseek:smoke
NET=tgseek-smoke
VOL=tgseek-smoke-data
MOCK_PORT=18080
MOCK="http://127.0.0.1:${MOCK_PORT}"

cleanup() {
  docker rm -f tgseek-smoke-bot tgseek-smoke-mock >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
  echo "SMOKE FAIL: $*" >&2
  docker logs tgseek-smoke-bot 2>&1 | tail -40 >&2 || true
  echo "--- mock upstream" >&2
  docker logs tgseek-smoke-mock 2>&1 | tail -15 >&2 || true
  exit 1
}
count() { curl -fsS "${MOCK}/_count?method=$1${2:+&chat_id=$2}"; }
enqueue() { curl -fsS -X POST -H 'content-type: application/json' --data "$1" "${MOCK}/_enqueue" >/dev/null; }
wait_for() { # wait_for <seconds> <command...>
  local deadline=$((SECONDS + $1)); shift
  until "$@"; do (( SECONDS < deadline )) || return 1; sleep 0.3; done
}
# Capture first: with pipefail, `docker logs | grep -q` can fail on SIGPIPE when grep exits early.
logs_have() { local out; out=$(docker logs tgseek-smoke-bot 2>&1) && grep -qF -- "$1" <<<"$out"; }
has_calls() { [ "$(count "$1" "$2")" -ge "${3:-1}" ]; }
calls_have() { local out; out=$(curl -fsS "${MOCK}/_calls") && grep -qF -- "$1" <<<"$out"; }
texts_of() { curl -fsS "${MOCK}/_texts?chat_id=$1"; }
group_reply_seen() { local out; out=$(texts_of -100555) && grep -qF '来自 mock 模型' <<<"$out"; }
fallback_selected() { local out; out=$(docker logs tgseek-smoke-bot 2>&1) && grep -qE '"msg":"fallback model selected".*"model":"mock-free"' <<<"$out"; }
fail_model() { curl -fsS -X POST -H 'content-type: application/json' --data "{\"model\":\"$1\",\"status\":$2}" "${MOCK}/_fail" >/dev/null; }

cleanup
echo "==> build image"
docker build -q --build-arg REVISION=smoke0000000 -t "$IMAGE" . >/dev/null
docker network create "$NET" >/dev/null
docker volume create "$VOL" >/dev/null

echo "==> start mock upstream"
docker run -d --name tgseek-smoke-mock --network "$NET" -p "127.0.0.1:${MOCK_PORT}:8080" \
  -v "$PWD/test/smoke:/smoke:ro" oven/bun:1-debian bun /smoke/mock-upstream.ts >/dev/null
wait_for 30 curl -fsS "${MOCK}/_calls" -o /dev/null || fail "mock did not start"

run_bot() {
  docker run -d --name tgseek-smoke-bot --network "$NET" \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
    -v "$VOL:/data" \
    -e TG_BOT_TOKEN="123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" \
    -e OWNER_TG_ID=1000 \
    -e OPENCODE_GO_API_KEY=mock-key-123456 \
    -e OPENCODE_GO_DEFAULT_MODEL=mock-model \
    -e OPENCODE_GO_BASE_URL=http://tgseek-smoke-mock:8080/v1 \
    -e TG_API_ROOT=http://tgseek-smoke-mock:8080 \
    -e LOG_LEVEL=debug \
    -e WEB_PROXY=socks5h://tgseek-smoke-mock:1080 \
    -e DETECT_PUBLIC_IP=false \
    -e SENSITIVE_VALUES=198.51.100.23 \
    "$IMAGE" >/dev/null
}

echo "==> start bot"
run_bot
wait_for 30 logs_have '"polling started"' || fail "bot did not start polling"
version=$(docker exec tgseek-smoke-bot bun run /app/dist/index.js --version) || fail "--version failed"
[[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+ ]] || fail "unexpected version string: $version"
echo "    version ${version}"
wait_for 10 logs_have '"job scheduler started"' || fail "job scheduler did not start"
wait_for 10 logs_have '"sticker pack synced"' || fail "sticker pack was not synced at startup"

now=$(date +%s)
echo "==> web requests go through the SOCKS5 proxy, never direct"
# The mock proxy refuses everything: the self-check keeps retrying (a real proxy may still be starting).
wait_for 20 logs_have '"msg":"web proxy not reachable yet' || fail "no web proxy self-check"
logs_have '代理规则不允许该连接' || fail "the proxy's refusal reason was not reported"
[ "$(curl -fsS "${MOCK}/_count?method=socks&host=www.cloudflare.com&port=443&atyp=3")" -ge 1 ] || fail "self-check did not reach the SOCKS5 proxy with an unresolved host name"

echo "==> owner DM gets a reply"
enqueue "{\"update_id\":1,\"message\":{\"message_id\":1,\"date\":$now,\"chat\":{\"id\":1000,\"type\":\"private\",\"first_name\":\"Owner\"},\"from\":{\"id\":1000,\"is_bot\":false,\"first_name\":\"Owner\"},\"text\":\"你好\"}}"
wait_for 20 has_calls sendRichMessage 1000 || fail "no reply to owner"

echo "==> stranger DM is silently dropped"
enqueue "{\"update_id\":2,\"message\":{\"message_id\":2,\"date\":$now,\"chat\":{\"id\":2000,\"type\":\"private\",\"first_name\":\"X\"},\"from\":{\"id\":2000,\"is_bot\":false,\"first_name\":\"X\"},\"text\":\"hi\"}}"
sleep 2
[ "$(count sendRichMessage 2000)" -eq 0 ] || fail "stranger got a reply"

echo "==> new member is restricted and quizzed"
enqueue "{\"update_id\":3,\"chat_member\":{\"chat\":{\"id\":-100555,\"type\":\"supergroup\",\"title\":\"Smoke\"},\"from\":{\"id\":3000,\"is_bot\":false,\"first_name\":\"New\"},\"date\":$now,\"old_chat_member\":{\"status\":\"left\",\"user\":{\"id\":3000,\"is_bot\":false,\"first_name\":\"New\"}},\"new_chat_member\":{\"status\":\"member\",\"user\":{\"id\":3000,\"is_bot\":false,\"first_name\":\"New\"}}}}"
wait_for 20 has_calls sendRichMessage -100555 || fail "no verification prompt"
[ "$(count restrictChatMember -100555)" -ge 1 ] || fail "member was not restricted"
wait_for 10 docker exec tgseek-smoke-bot bun run /app/dist/index.js --healthcheck || fail "healthcheck failed"

echo "==> server details are hidden in public chats, not from the owner"
enqueue "{\"update_id\":4,\"message\":{\"message_id\":50,\"date\":$now,\"chat\":{\"id\":-100555,\"type\":\"supergroup\",\"title\":\"Smoke\"},\"from\":{\"id\":1000,\"is_bot\":false,\"first_name\":\"Owner\"},\"text\":\"本鲸 机房在哪\"}}"
wait_for 20 group_reply_seen || fail "no reply in the group"
group_texts=$(texts_of -100555)
grep -qF '[已隐藏]' <<<"$group_texts" || fail "the group reply was not scrubbed"
! grep -qF '198.51.100.23' <<<"$group_texts" || fail "a sensitive value reached the group"
grep -qF '198.51.100.23' <<<"$(texts_of 1000)" || fail "the owner's private chat should keep server details"

echo "==> free fallback model is discovered and takes over on quota errors"
wait_for 40 fallback_selected || fail "mock-free was not selected as the fallback model"
before=$(count sendRichMessage 1000)
fail_model mock-model 429
enqueue "{\"update_id\":5,\"message\":{\"message_id\":5,\"date\":$now,\"chat\":{\"id\":1000,\"type\":\"private\",\"first_name\":\"Owner\"},\"from\":{\"id\":1000,\"is_bot\":false,\"first_name\":\"Owner\"},\"text\":\"还在吗\"}}"
wait_for 20 has_calls sendRichMessage 1000 $((before + 2)) || fail "owner did not get both the fallback reply and the failover notice"
logs_have '"llm request failing over to the fallback model"' || fail "no failover log"
calls_have '来自 mock 模型 mock-free' || fail "the reply was not generated by the fallback model"
calls_have '🛟' || fail "no failover notice for the owner"
fail_model mock-model 0

echo "==> forwards keep their source; chat history exports as an in-memory file"
# A pure forward (photo, no caption) from a channel the bot is not in, then an export request.
now=$(date +%s)
enqueue "{\"update_id\":6,\"message\":{\"message_id\":6,\"date\":$now,\"chat\":{\"id\":1000,\"type\":\"private\",\"first_name\":\"Owner\"},\"from\":{\"id\":1000,\"is_bot\":false,\"first_name\":\"Owner\"},\"forward_origin\":{\"type\":\"channel\",\"chat\":{\"id\":-100777,\"type\":\"channel\",\"title\":\"Smoke Blog\",\"username\":\"smokeblog\"},\"message_id\":3,\"date\":$now},\"photo\":[{\"file_id\":\"p\",\"file_unique_id\":\"p\",\"width\":1,\"height\":1}]}}"
enqueue "{\"update_id\":7,\"message\":{\"message_id\":7,\"date\":$now,\"chat\":{\"id\":1000,\"type\":\"private\",\"first_name\":\"Owner\"},\"from\":{\"id\":1000,\"is_bot\":false,\"first_name\":\"Owner\"},\"text\":\"导出记录\"}}"
wait_for 30 has_calls sendDocument 1000 || fail "no history export file"
docs=$(curl -fsS "${MOCK}/_docs")
grep -qF '[转发自频道: Smoke Blog | chat_id=-100777 | @smokeblog]' <<<"$docs" || fail "the export lacks the forward source"
grep -qF '**[主人]**' <<<"$docs" || fail "the export lacks the [主人] label"
grep -qF '**[本鲸]**' <<<"$docs" || fail "the export lacks the [本鲸] label"
grep -qE '"name":"chat-Owner-[0-9]{8}-[0-9]{4}\.md"' <<<"$docs" || fail "unexpected export file name"
wait_for 20 calls_have '导出好了' || fail "no confirmation after the export"

echo "==> Telegram and model API traffic never uses WEB_PROXY"
[ "$(curl -fsS "${MOCK}/_count?method=socks&host=tgseek-smoke-mock")" -eq 0 ] || fail "Telegram or model API requests went through the web proxy"

echo "==> graceful stop"
start_ns=$(date +%s%N)
docker stop -t 15 tgseek-smoke-bot >/dev/null
stop_ms=$(( ($(date +%s%N) - start_ns) / 1000000 ))
logs_have '"shutdown complete"' || fail "no clean shutdown log"
exit_code=$(docker inspect -f '{{.State.ExitCode}}' tgseek-smoke-bot)
[ "$exit_code" = "0" ] || fail "exit code $exit_code"
echo "    stopped in ${stop_ms} ms"
[ "$stop_ms" -lt 3000 ] || fail "shutdown took ${stop_ms} ms"

echo "==> restart keeps state"
docker rm tgseek-smoke-bot >/dev/null
run_bot
wait_for 30 logs_have '"polling started"' || fail "bot did not restart"
logs_have '"pendingVerifications":1' || fail "pending verification was not persisted"

echo "SMOKE OK (stop ${stop_ms} ms)"
