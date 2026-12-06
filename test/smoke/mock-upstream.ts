/**
 * Mock Telegram Bot API + OpenAI-compatible endpoint for the container smoke
 * test (scripts/smoke.sh). Not used by unit tests.
 *
 *   POST /_enqueue        push a Telegram update served by getUpdates
 *   GET  /_count?method=sendMessage&chat_id=1000   count recorded calls
 *   GET  /_calls          dump recorded calls
 */
type Call = { method: string; body: Record<string, unknown> };

const calls: Call[] = [];
const updates: Array<Record<string, unknown>> = [];
let nextMessageId = 1000;

const BOT = { id: 999, is_bot: true, first_name: "tgseek", username: "tgseek_smoke_bot", can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };

function ok(result: unknown): Response {
  return Response.json({ ok: true, result });
}

async function telegram(method: string, body: Record<string, unknown>): Promise<Response> {
  if (method !== "getUpdates") calls.push({ method, body });
  switch (method) {
    case "getMe":
      return ok(BOT);
    case "getUpdates": {
      const offset = Number(body.offset ?? 0);
      // Like Telegram: an offset confirms (and forgets) every earlier update.
      if (offset > 0) updates.splice(0, updates.length, ...updates.filter((u) => Number(u.update_id) >= offset));
      const timeout = Math.min(Number(body.timeout ?? 0), 1);
      const deadline = Date.now() + timeout * 1000;
      while (Date.now() < deadline && !updates.some((u) => Number(u.update_id) >= offset)) await Bun.sleep(50);
      return ok(updates.filter((u) => Number(u.update_id) >= offset));
    }
    case "sendMessage":
      return ok({ message_id: nextMessageId++, date: Math.floor(Date.now() / 1000), chat: { id: body.chat_id, type: "private" }, text: body.text });
    case "getChat":
      return ok({ id: body.chat_id, type: "supergroup", title: "Smoke", permissions: { can_send_messages: true } });
    case "getChatAdministrators":
      return ok([]);
    case "getStickerSet":
      return ok({
        name: body.name,
        title: "Smoke Whale",
        sticker_type: "regular",
        stickers: [1, 2].map((i) => ({
          file_id: `smoke-file-${i}`,
          file_unique_id: `smoke-uid-${i}`,
          type: "regular",
          width: 512,
          height: 512,
          is_animated: false,
          is_video: false,
          emoji: i === 1 ? "🍚" : "💢",
          set_name: body.name,
        })),
      });
    case "sendSticker":
      return ok({
        message_id: nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: body.chat_id, type: "supergroup" },
        sticker: { file_id: body.sticker, file_unique_id: "sent", type: "regular", width: 512, height: 512, is_animated: false, is_video: false },
      });
    case "getChatMember":
      return ok({ status: "member", user: { id: body.user_id, is_bot: false, first_name: "u" } });
    default:
      return ok(true);
  }
}

function llm(body: Record<string, unknown>): Response {
  const json = (body.response_format as { type?: string } | undefined)?.type === "json_object";
  const content = json
    ? JSON.stringify({ question: "如果明天是星期三，那么今天是星期几？", options: ["星期二", "星期四", "星期一", "星期五"], answerIndex: 0 })
    : "<b>pong</b> 来自 mock 模型";
  calls.push({ method: "llm", body: { json, model: body.model } });
  return Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
}

Bun.serve({
  port: 8080,
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
    if (url.pathname === "/_enqueue") {
      updates.push(body);
      return Response.json({ queued: updates.length });
    }
    if (url.pathname === "/_calls") return Response.json(calls);
    if (url.pathname === "/_count") {
      const method = url.searchParams.get("method");
      const chatId = url.searchParams.get("chat_id");
      const n = calls.filter((c) => c.method === method && (chatId === null || String(c.body.chat_id) === chatId)).length;
      return new Response(String(n));
    }
    if (url.pathname.endsWith("/chat/completions")) return llm(body);
    const m = /^\/bot[^/]+\/(\w+)$/.exec(url.pathname);
    if (m?.[1]) return telegram(m[1], body);
    return new Response("not found", { status: 404 });
  },
});
console.log("mock upstream listening on :8080");
