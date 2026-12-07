/**
 * Mock Telegram Bot API + OpenAI-compatible endpoint for the container smoke
 * test (scripts/smoke.sh). Not used by unit tests.
 *
 *   POST /_enqueue        push a Telegram update served by getUpdates
 *   POST /_fail           {"model":"mock-model","status":429} makes that model fail; status 0 clears
 *   GET  /_docs                 documents sent with sendDocument (name, caption, text)
 *   GET  /_count?method=sendRichMessage&chat_id=1000   count recorded calls (any extra
 *                         query parameter must match the recorded body field)
 *   GET  /_calls          dump recorded calls
 *   GET  /_texts?chat_id=-100555   texts of the rich messages sent to one chat
 *   GET  /v1/models       OpenCode-style listing: a paid primary and a free fallback
 *   TCP  :1080            SOCKS5 proxy that records CONNECT targets and refuses them
 */
import net from "node:net";

type Call = { method: string; body: Record<string, unknown> };

const calls: Call[] = [];

/** Readable text of a sent `rich_message`: its HTML, or its paragraph blocks joined. */
function richText(rich: unknown): string {
  const r = (typeof rich === "string" ? JSON.parse(rich) : rich) as { html?: string; blocks?: Array<{ text?: unknown }> } | null;
  if (typeof r?.html === "string") return r.html.replace(/<br>/g, "\n");
  return (r?.blocks ?? []).map((b) => String(b.text ?? "")).join("\n\n");
}
const updates: Array<Record<string, unknown>> = [];
const failing = new Map<string, number>();

const price = (n: number) => ({ text: { input: { price: n }, output: { price: n } } });
const MODELS = {
  object: "list",
  data: [
    { id: "mock-model", object: "model", type: "chat", capabilities: { tools: { supported: true } }, cost: price(1), api: { "chat-completions": {} } },
    { id: "mock-embed", object: "model", type: "embedding", cost: price(0), api: { embeddings: {} } },
    {
      id: "mock-free",
      object: "model",
      type: "chat",
      capabilities: { tools: { supported: true } },
      cost: price(0),
      api: { "chat-completions": {} },
      go: { training: false, zdr: true, limited_regions: false },
    },
  ],
};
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
    case "sendRichMessage":
      return ok({ message_id: nextMessageId++, date: Math.floor(Date.now() / 1000), chat: { id: body.chat_id, type: "private" }, rich_message: { blocks: [] } });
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
    case "sendDocument":
      return ok({
        message_id: nextMessageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: Number(body.chat_id), type: "private" },
        document: { file_id: "doc", file_unique_id: "doc", file_name: body.file_name },
      });
    default:
      return ok(true);
  }
}

type ChatMessage = { role?: string; content?: unknown };

function llm(body: Record<string, unknown>): Response {
  const model = String(body.model);
  const status = failing.get(model);
  calls.push({ method: "llm", body: { json: (body.response_format as { type?: string } | undefined)?.type === "json_object", model, failed: status ?? 0 } });
  if (status) return Response.json({ error: { message: "mock quota exceeded" } }, { status });

  const usage = { prompt_tokens: 1, completion_tokens: 1 };
  const messages = (body.messages as ChatMessage[] | undefined) ?? [];
  const probing = ((body.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).some((t) => t.function?.name === "ping_probe");
  if (probing && !messages.some((m) => m.role === "tool")) {
    // Connectivity probe, step 2: call the tool with the nonce from the prompt.
    const last = messages.at(-1)?.content;
    const nonce = /nonce "([^"]+)"/.exec(typeof last === "string" ? last : "")?.[1] ?? "";
    const call = { id: "call_probe", type: "function", function: { name: "ping_probe", arguments: JSON.stringify({ nonce }) } };
    return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }], usage });
  }
  // "导出记录" in the owner's DM: call the history export tool once, then confirm.
  const toolNames = ((body.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((t) => t.function?.name);
  const lastUser = String([...messages].reverse().find((m) => m.role === "user")?.content ?? "");
  // The trigger is named by the trailing "[请回复 msg_id=N 这条消息]"; its line may sit earlier in the history.
  const trigger = /\[请回复 msg_id=(\d+) 这条消息\]/.exec(lastUser)?.[1];
  const userText = messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");
  const asksExport = trigger !== undefined && userText.includes(`[msg_id=${trigger} | Owner(tg_id:1000)]: 导出记录`);
  console.log(JSON.stringify({ llm: model, tools: toolNames.length, trigger, roles: messages.map((m) => m.role).join(",") }));
  if (toolNames.includes("chat_history_export") && asksExport) {
    if (!messages.some((m) => m.role === "tool")) {
      const call = { id: "call_export", type: "function", function: { name: "chat_history_export", arguments: JSON.stringify({ format: "md", hours: 1 }) } };
      return Response.json({ choices: [{ message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }], usage });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: "导出好了" }, finish_reason: "stop" }], usage });
  }
  const content =
    (body.response_format as { type?: string } | undefined)?.type === "json_object"
      ? JSON.stringify({ question: "如果明天是星期三，那么今天是星期几？", options: ["星期二", "星期四", "星期一", "星期五"], answerIndex: 0 })
      : probing
        ? "DONE"
        : `<b>pong</b> 来自 mock 模型 ${model}，机房 IP 198.51.100.23`;
  return Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage });
}

/** JSON bodies, or multipart uploads (sendDocument): file parts become file_name / file_text. */
async function readBody(req: Request): Promise<Record<string, unknown>> {
  if (req.method !== "POST") return {};
  if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of await req.formData()) {
      if (typeof value === "string") out[key] = value;
      else {
        out.file_name = value.name;
        out.file_text = await value.text();
      }
    }
    return out;
  }
  return (await req.json().catch(() => ({}))) as Record<string, unknown>;
}

Bun.serve({
  port: 8080,
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url);
    const body = await readBody(req);
    if (url.pathname === "/_enqueue") {
      updates.push(body);
      return Response.json({ queued: updates.length });
    }
    if (url.pathname === "/_fail") {
      const status = Number(body.status ?? 0);
      if (status) failing.set(String(body.model), status);
      else failing.delete(String(body.model));
      return Response.json({ failing: Object.fromEntries(failing) });
    }
    if (url.pathname === "/_calls") return Response.json(calls);
    if (url.pathname === "/_docs") {
      return Response.json(
        calls.filter((c) => c.method === "sendDocument").map((c) => ({ chatId: c.body.chat_id, name: c.body.file_name, caption: c.body.caption, text: c.body.file_text })),
      );
    }
    if (url.pathname === "/_texts") {
      const chatId = url.searchParams.get("chat_id");
      return Response.json(
        calls
          .filter((c) => (c.method === "sendRichMessage" || c.method === "editMessageText") && String(c.body.chat_id) === chatId)
          .map((c) => richText(c.body.rich_message)),
      );
    }
    if (url.pathname === "/_count") {
      const method = url.searchParams.get("method");
      const fields = [...url.searchParams].filter(([k]) => k !== "method");
      const n = calls.filter((c) => c.method === method && fields.every(([k, v]) => String(c.body[k]) === v)).length;
      return new Response(String(n));
    }
    if (url.pathname.endsWith("/chat/completions")) return llm(body);
    if (req.method === "GET" && url.pathname.endsWith("/v1/models")) return Response.json(MODELS);
    const m = /^\/bot[^/]+\/(\w+)$/.exec(url.pathname);
    if (m?.[1]) return telegram(m[1], body);
    return new Response("not found", { status: 404 });
  },
});
// SOCKS5: record the CONNECT target, then refuse it (code 2, "not allowed by ruleset"),
// so the bot's web proxy path is exercised without reaching the internet.
net
  .createServer((c) => {
    c.on("error", () => c.destroy());
    let stage = 0;
    let buf = Buffer.alloc(0);
    c.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + (buf[1] ?? 0)) {
        buf = buf.subarray(2 + (buf[1] ?? 0));
        c.write(Buffer.from([5, 0]));
        stage = 1;
      }
      if (stage === 1 && buf.length >= 5) {
        const atyp = buf[3] ?? 0;
        const len = atyp === 1 ? 10 : atyp === 4 ? 22 : 7 + (buf[4] ?? 0);
        if (buf.length < len) return;
        const host = atyp === 3 ? buf.subarray(5, 5 + (buf[4] ?? 0)).toString() : atyp === 1 ? [...buf.subarray(4, 8)].join(".") : "ipv6";
        calls.push({ method: "socks", body: { atyp, host, port: buf.readUInt16BE(len - 2) } });
        stage = 2;
        c.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
    });
  })
  .listen(1080);
console.log("mock upstream listening on :8080, SOCKS5 on :1080");
