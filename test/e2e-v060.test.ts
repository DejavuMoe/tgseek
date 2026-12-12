import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLoadResult, loadCall, reachableTools } from "./e2e-tool-load";
import { totpCode } from "../src/web-admin/totp";
import { channelPluginV060, INGRESS_KEY } from "./fixtures/loopback-channel";

/**
 * v0.6.0 end to end (exit test of the Foundation milestone): the real
 * entrypoint as a child process on an empty data directory, driven only over
 * HTTP, with a loopback channel plugin for the chat platform and one scripted
 * OpenAI-compatible server for every model.
 *
 *   session transcript: a follow-up is answered from the earlier tool result,
 *     and another member of the same group never receives that result (CV-2)
 *   → context budget: a long backlog is compacted before the turn (CV-3)
 *   → a request the provider refuses as too large is retried on half the budget (CV-3)
 *   → a slow tool: the turn wraps up at 80 % of its time and the rest continues
 *     as a background task (CV-5)
 *   → English prompt layers in a cache-friendly order (PR-1) → SIGTERM.
 *
 * The scripted model reads a `[[e2e:<name>]]` marker in the newest user message
 * that carries one and answers with the matching tool calls, then a final text.
 */

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const PASSWORD = "E2e-v060-passphrase-0042";
const API_KEY = "sk-e2e-v060-mock-key-0123456789";
const OWNER_ID = "9001";
const MEMBER_ID = "9002";
const CODE = "ZX-4471";
/** The chat model's context window: the conversation budget is half of it. */
const CONTEXT_WINDOW = 4_000;
/** One reply may take 60 s (the minimum), so tool rounds stop at 48 s. */
const TURN_TIMEOUT_SEC = 60;
const SLOW_TOOL_MS = 50_000;
const SUMMARY = "Topics:\n- e2e-summary: the group went through its filler notes.";

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function until<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

// ---- the scripted model --------------------------------------------------------

/** The scripted model takes a retry of a request it refused as too large only when its conversation is smaller than this share of the first one. */
const OVERFLOW_ACCEPT_SHARE = 0.85;

interface Step { tool: string; args: Record<string, unknown> }

/** What the model does for each marker: tool calls in order, then a final text. */
const SCRIPTS: Record<string, Step[]> = {
  lookup: [{ tool: "e2e_lookup", args: {} }],
  recall: [],
  after: [],
  overflow: [],
  slow: [{ tool: "e2e_slow", args: { ms: SLOW_TOOL_MS } }],
};

interface ModelRequest {
  kind: "chat" | "compaction" | "background";
  /** Marker the scripted model acted on, or null. */
  marker: string | null;
  /** How many tool results followed the marker's user message. */
  step: number;
  toolNames: string[];
  toolResults: string[];
  /** The system messages, in order. */
  system: string[];
  /** Everything else the request carried: history, digests, tool results. */
  conversation: string;
  /** HTTP status the scripted model answered with. */
  status: number;
}

const textOf = (content: unknown): string => typeof content === "string"
  ? content
  : Array.isArray(content) ? content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : "")).join("") : "";

const MARKER_RE = /\[\[e2e:([a-z0-9-]+)\]\]/g;

function mockModels() {
  const requests: ModelRequest[] = [];
  /** Size of the conversation in the first "overflow" request, which is refused; 0 until one arrived. */
  let refusedChars = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "mock-model", context_length: 128_000, max_output_tokens: 8_192 }] });
      if (!path.endsWith("/chat/completions")) return new Response(null, { status: 404 });

      const raw = await req.text();
      const body = JSON.parse(raw) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
      const toolNames = reachableTools(body.tools);
      const system = body.messages.filter((m) => m.role === "system").map((m) => textOf(m.content));
      const conversation = body.messages.filter((m) => m.role !== "system").map((m) => textOf(m.content)).join("\n");
      // The newest user message that carries a marker, and the tool results after it.
      let at = -1;
      let marker: string | null = null;
      for (let i = body.messages.length - 1; i >= 0 && marker === null; i--) {
        const m = body.messages[i]!;
        if (m.role !== "user") continue;
        const found = [...textOf(m.content).matchAll(MARKER_RE)].at(-1)?.[1];
        if (found) { at = i; marker = found; }
      }
      const toolResults = at < 0 ? [] : body.messages.slice(at + 1).filter((m) => m.role === "tool" && !isLoadResult(m)).map((m) => textOf(m.content));
      const allSystem = system.join("\n\n");
      const kind: ModelRequest["kind"] = allSystem.includes("You maintain the compacted summary") ? "compaction"
        : allSystem.includes("## Background task") ? "background" : "chat";
      const record: ModelRequest = { kind, marker, step: toolResults.length, toolNames, toolResults, system, conversation, status: 200 };
      requests.push(record);

      // A realistic input-token count (about four characters per token) keeps the token calibration honest.
      const reply = (message: Record<string, unknown>, finish: string) => Response.json({
        id: "chatcmpl-e2e", object: "chat.completion", model: "mock-model",
        choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", ...message } }],
        usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 6, total_tokens: Math.ceil(raw.length / 4) + 6 },
      });
      if (kind === "compaction") return reply({ content: SUMMARY }, "stop");
      if (kind === "background") return reply({ content: "e2e-bg-done" }, "stop");
      if (!marker) return reply({ content: "plain-ok" }, "stop");
      if (marker === "overflow" && (refusedChars === 0 || conversation.length >= refusedChars * OVERFLOW_ACCEPT_SHARE)) {
        // The provider refuses by size, the way OpenAI-compatible servers word it: the first attempt, and any
        // retry that did not shed a real part of the conversation.
        if (refusedChars === 0) refusedChars = conversation.length;
        record.status = 400;
        return Response.json({
          error: { message: `This model's maximum context length is ${CONTEXT_WINDOW} tokens. However, your messages resulted in 9999 tokens.`, type: "invalid_request_error", code: "context_length_exceeded" },
        }, { status: 400 });
      }
      // "What was the code?": the model can only answer from what its prompt carries.
      if (marker === "recall") return reply({ content: `e2e-final:recall:${/ZX-\d{4}/.exec(conversation)?.[0] ?? "none"}` }, "stop");
      const script = SCRIPTS[marker];
      if (!script) return reply({ content: `e2e-final:${marker}:unknown-marker` }, "stop");
      const step = script[record.step];
      if (!step) return reply({ content: `e2e-final:${marker}` }, "stop");
      if (!toolNames.includes(step.tool)) return reply({ content: `e2e-final:${marker}:unavailable:${step.tool}` }, "stop");
      // A tool of a deferred group is reached the way a real model reaches it: the group is loaded first.
      const load = loadCall(body.tools, step.tool, `${marker}_${record.step}`);
      if (load) return reply({ content: null, tool_calls: [load] }, "tool_calls");
      return reply({
        content: null,
        tool_calls: [{ id: `call_${marker}_${record.step}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }],
      }, "tool_calls");
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    /** Chat requests that acted on `marker`. */
    of: (marker: string) => requests.filter((r) => r.kind === "chat" && r.marker === marker),
  };
}

// ---- the tgseek process -----------------------------------------------------------

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}

async function startTgseek() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-e2e60-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const port = await freePort();
  const env: Record<string, string> = {};
  for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, { DATA_DIR: dataDir, ADMIN_WEB_BIND: "127.0.0.1", ADMIN_WEB_PORT: String(port), TZ: "UTC" });
  const child = Bun.spawn([process.execPath, "run", ENTRY], { env, stdout: "pipe", stderr: "pipe" });
  cleanups.push(() => child.kill("SIGKILL"));
  let stdout = "";
  const pump = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) stdout += decoder.decode(chunk, { stream: true });
  })();
  let stderr = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr as ReadableStream<Uint8Array>) stderr += decoder.decode(chunk, { stream: true });
  })();
  const base = `http://127.0.0.1:${port}`;
  await until("the Web Admin Console", async () => {
    if (child.exitCode !== null) throw new Error(`tgseek exited (${child.exitCode}):\n${stdout}\n${stderr}`);
    return (await fetch(`${base}/api/healthz`, { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok || undefined;
  }, 30_000);
  await until("tgseek ready", () => stdout.includes('"msg":"tgseek ready"') || undefined, 10_000);
  return {
    base,
    output: () => stdout,
    async stop(): Promise<number> {
      child.kill("SIGTERM");
      const code = await child.exited;
      await pump.catch(() => undefined);
      return code;
    },
  };
}

/** A browser of the Web Admin Console: session cookie plus CSRF token. */
class Console {
  cookie = "";
  csrf = "";
  constructor(readonly base: string) {}

  adopt<T extends Record<string, unknown>>(res: Response, body: T): T {
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => !c.endsWith("="));
    if (cookie) this.cookie = cookie;
    if (typeof body.csrfToken === "string") this.csrf = body.csrfToken;
    return body;
  }

  async login(credentials: Record<string, string>): Promise<number> {
    const res = await fetch(`${this.base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(credentials) });
    this.adopt(res, (await res.json()) as Record<string, unknown>);
    return res.status;
  }

  async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any; res: Response }> {
    const headers: Record<string, string> = { cookie: this.cookie };
    if (method !== "GET") headers["x-csrf-token"] = this.csrf;
    let payload: FormData | string | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.base}${path}`, { method, headers, body: payload });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch { /* not JSON */ }
    return { status: res.status, body: parsed, res };
  }

  async ok(method: string, path: string, body?: unknown): Promise<any> {
    const { status, body: parsed } = await this.call(method, path, body);
    if (status >= 300) throw new Error(`${method} ${path} → ${status}: ${JSON.stringify(parsed)}`);
    return parsed;
  }
}

// ---- the loopback channel ------------------------------------------------------------

interface OutboxEntry { kind: string; chatId: string; text?: string }
interface Speaker { userId: string; name: string }
const OWNER: Speaker = { userId: OWNER_ID, name: "Owner" };
const MEMBER: Speaker = { userId: MEMBER_ID, name: "Mallory" };

function channelClient(base: string, instanceId: string) {
  const url = `${base}/webhooks/channel/${instanceId}`;
  let seq = 1;
  const headers = { "content-type": "application/json", "x-e2e-key": INGRESS_KEY };
  const post = async (event: Record<string, unknown>): Promise<boolean> => {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ seq: seq++, ...event }) });
    const body = (await res.json().catch(() => ({}))) as { accepted?: boolean };
    return res.status === 200 && body.accepted === true;
  };
  return {
    /** A direct message from the owner. */
    dm: (text: string) => post({ ...OWNER, text }),
    /** A group message; `mention` addresses the bot, anything else is only archived. */
    group: (chatId: string, who: Speaker, text: string, mention = false) => post({ ...who, chatId, title: `Group ${chatId}`, text, mention }),
    async outbox(): Promise<OutboxEntry[]> {
      return ((await (await fetch(url, { headers })).json()) as { outbox: OutboxEntry[] }).outbox;
    },
    /** Waits for a text message to `chatId` containing `needle` as a whole word. */
    async sentText(chatId: string, needle: string, timeoutMs = 20_000): Promise<OutboxEntry> {
      const whole = new RegExp(`${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9:_-])`);
      return until(`a message with "${needle}"`, async () => (await this.outbox()).find((e) => e.kind === "text" && e.chatId === chatId && whole.test(e.text ?? "")), timeoutMs);
    },
  };
}

interface SessionTurn { laneKey: string; callerId: string | null; events: Array<{ kind: string; toolName: string | null; content: string }> }

// ---- the walk-through ---------------------------------------------------------------

describe("v0.6.0 end to end", () => {
  test("transcript follow-up and lane privacy → compaction → overflow retry → slow tool handed to a background task → SIGTERM", async () => {
    const models = mockModels();
    const app = await startTgseek();
    const admin = new Console(app.base);

    // ---- first boot, forced setup, signed in -----------------------------------------
    const token = /ADMIN_AUTH_TOKEN: (\S+)/.exec(app.output())?.[1];
    expect(token).toBeDefined();
    expect(await admin.login({ token: token! })).toBe(200);
    const { secret: totpSecret } = await admin.ok("POST", "/api/auth/totp/init", { username: "operator" });
    const setup = await admin.call("POST", "/api/auth/complete-setup", { username: "operator", password: PASSWORD, totpCode: totpCode(totpSecret) });
    expect(setup.status).toBe(200);
    admin.adopt(setup.res, setup.body);

    // The v0.6.0 settings come with their defaults; the test shortens the reply time limit to its minimum.
    expect((await admin.ok("GET", "/api/settings")).settings).toMatchObject({ contextBudget: "balanced", chatTurnTimeoutSec: 180 });
    expect((await admin.call("PUT", "/api/settings", { chatTurnTimeoutSec: 30 })).status).toBe(400);
    await admin.ok("PUT", "/api/settings", {
      rateLimitUserPerMin: 0, rateLimitChatPerMin: 0, autoExtractEnabled: false, reflectionEnabled: false, chatTurnTimeoutSec: TURN_TIMEOUT_SEC,
    });

    // ---- the loopback channel plugin and the model ----------------------------------------
    const upload = (fields: Record<string, string> = {}) => {
      const form = new FormData();
      form.set("manifest", JSON.stringify(channelPluginV060.manifest));
      form.set("bundle", new Blob([channelPluginV060.bundle], { type: "text/javascript" }), "bundle.mjs");
      form.set("bundleSha256", channelPluginV060.sha256);
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      return form;
    };
    const { preview } = await admin.ok("POST", "/api/plugins/upload?preview=1", upload());
    expect(preview.permissions).toMatchObject({ channel: ["e2e"], tools: ["e2e_lookup", "e2e_slow", "e2e_whoami"] });
    await admin.ok("POST", "/api/plugins/upload", upload({ approved: "true", permissionsHash: preview.permissionsHash }));
    await admin.ok("POST", "/api/plugins/e2e-chan/enable");

    await admin.ok("POST", "/api/providers", { id: "mock", protocol: "openai", baseUrl: models.baseUrl, apiKey: API_KEY });
    // The provider's listing carries model limits; a saved model keeps the window the operator gives it.
    const listing = await admin.ok("GET", "/api/providers/mock/models");
    expect(listing.upstream.find((m: { id: string }) => m.id === "mock-model")).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8_192 });
    await admin.ok("POST", "/api/providers/mock/models", { modelId: "mock-model", contextWindow: CONTEXT_WINDOW });
    // Only the chat slot: summaries fall back to it when no digest model is set (FX-3).
    await admin.ok("PUT", "/api/llm/slots/chat", { providerId: "mock", modelId: "mock-model", temperature: 0.2, maxTokens: 512, timeoutMs: 30_000 });

    await admin.ok("POST", "/api/channels", { id: "alpha", platform: "e2e", name: "E2E alpha", config: { nativeTool: true }, proxyMode: "direct" });
    expect((await admin.ok("POST", "/api/channels/alpha/start")).channel).toMatchObject({ id: "alpha", running: true });
    const chat = channelClient(app.base, "alpha");
    const { code } = await admin.ok("POST", "/api/owners/pairing-code");
    expect(await chat.dm(`/pair ${code}`)).toBe(true);
    await until("the owner", async () => (await admin.ok("GET", "/api/owners")).owners.length === 1 || undefined);

    const DM = OWNER_ID;
    const dmScope = `alpha:dm:${OWNER_ID}`;
    const G1 = "g1";
    const g1Scope = "alpha:chat:g1";
    const G2 = "g2";
    const g2Scope = "alpha:chat:g2";
    // A member needs the chat capability to be answered in a group.
    await admin.ok("PUT", "/api/acl", { scopeKey: g1Scope, subject: MEMBER_ID, capabilities: ["chat"] });

    // ---- CV-2: the session transcript ---------------------------------------------------------
    expect(await chat.group(G1, OWNER, "[[e2e:lookup]] look up the access code", true)).toBe(true);
    await chat.sentText(G1, "e2e-final:lookup");
    const lookup = models.of("lookup");
    expect(lookup.at(-1)!.toolResults).toEqual([expect.stringContaining(CODE)]);

    // PR-1: three system layers in English; the time and the wake reason close the final user turn.
    const first = lookup[0]!;
    expect(first.system).toHaveLength(3);
    expect(first.system[0]).toContain("## Output format");
    expect(first.system[0]).toContain("## Security boundaries");
    expect(first.system[0]).toContain("Reply in the language of the user's latest message");
    expect(first.system[1]).toContain(`Where you are: the group "Group ${G1}" (chat_id: ${G1})`);
    expect(first.system[1]).toContain(`Current speaker: Owner (user_id: ${OWNER_ID}), roles: owner`);
    expect(first.system[2]).toContain("## Long-term memory of this conversation");
    expect(first.system.join("\n")).not.toMatch(/\[Now: /);
    expect(first.conversation).toMatch(/\[Now: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \w{3} \(UTC\)\]/);
    expect(first.conversation).toContain("[Why you were woken: the speaker mentioned you in the group]");
    // Nothing the core itself writes into a prompt is Chinese any more.
    expect(first.system.join("\n") + first.conversation).not.toMatch(/[一-鿿]/);

    // Another member asks in the same group: they see the public messages, never the tool result.
    expect(await chat.group(G1, MEMBER, "[[e2e:recall]] what code did they get?", true)).toBe(true);
    await chat.sentText(G1, "e2e-final:recall:none");
    const stranger = models.of("recall").at(-1)!;
    expect(stranger.conversation).toContain("look up the access code");
    expect(stranger.system.join("\n") + stranger.conversation).not.toContain(CODE);
    expect(stranger.system[1]).toContain(`Current speaker: Mallory (user_id: ${MEMBER_ID})`);
    // The stable layer is byte-identical for both callers: a provider's prefix cache is shared.
    expect(stranger.system[0]).toBe(first.system[0]!);

    // The owner's follow-up is answered from the transcript, without calling the tool again.
    const lookupsBefore = models.of("lookup").length;
    expect(await chat.group(G1, OWNER, "[[e2e:recall]] what was the code again?", true)).toBe(true);
    await chat.sentText(G1, `e2e-final:recall:${CODE}`);
    expect(models.of("lookup")).toHaveLength(lookupsBefore);
    expect(models.of("recall").at(-1)!.conversation).toContain("e2e_lookup");

    // The console shows the transcript, one lane per caller.
    const { scopes } = await admin.ok("GET", "/api/sessions");
    expect(scopes.map((s: { scopeKey: string }) => s.scopeKey)).toContain(g1Scope);
    const { turns: g1Turns } = (await admin.ok("GET", `/api/sessions?scope=${encodeURIComponent(g1Scope)}`)) as { turns: SessionTurn[] };
    expect(g1Turns).toHaveLength(3);
    expect(new Set(g1Turns.map((t) => t.laneKey)).size).toBe(2);
    const lookupTurn = g1Turns.find((t) => t.events.some((e) => e.kind === "tool_call"))!;
    expect(lookupTurn.callerId).toBe(OWNER_ID);
    expect(lookupTurn.events.map((e) => e.kind)).toEqual(["user", "tool_call", "tool_result", "assistant"]);
    expect(lookupTurn.events[2]).toMatchObject({ toolName: "e2e_lookup", content: expect.stringContaining(CODE) });

    // ---- CV-3: the context budget and compaction ------------------------------------------------
    // Half of the model's window, whatever the preset asks for.
    expect(await chat.group(G2, OWNER, "filler-00 hello there")).toBe(true);
    await until("the second group", async () => (await admin.call("GET", `/api/chats/${encodeURIComponent(g2Scope)}/context`)).status === 200 || undefined);
    expect(await admin.ok("GET", `/api/chats/${encodeURIComponent(g2Scope)}/context`)).toMatchObject({ contextBudget: null, effective: "balanced", budgetTokens: CONTEXT_WINDOW / 2 });
    expect(await admin.ok("PUT", `/api/chats/${encodeURIComponent(g2Scope)}/context`, { contextBudget: "generous" })).toMatchObject({ contextBudget: "generous", effective: "generous", budgetTokens: CONTEXT_WINDOW / 2 });

    // A backlog far over the budget builds up without waking the bot.
    const filler = (n: number) => `filler-${String(n).padStart(2, "0")} ${"lorem ipsum dolor sit amet ".repeat(36)}`;
    for (let n = 1; n <= 20; n++) expect(await chat.group(G2, OWNER, filler(n))).toBe(true);
    expect(models.requests.filter((r) => r.kind === "compaction")).toHaveLength(0);
    expect(await chat.group(G2, OWNER, "[[e2e:after]] what did we talk about?", true)).toBe(true);
    await chat.sentText(G2, "e2e-final:after");
    // The older part was folded into a summary before the turn, by the chat model (no digest model is set).
    const compactions = models.requests.filter((r) => r.kind === "compaction");
    expect(compactions.length).toBeGreaterThanOrEqual(1);
    expect(compactions[0]!.conversation).toContain("filler-01");
    expect(compactions[0]!.toolNames).toEqual([]);
    const after = models.of("after").at(-1)!;
    expect(after.system[2]).toContain("## Summary of earlier conversation");
    expect(after.system[2]).toContain("e2e-summary: the group went through its filler notes.");
    expect(after.conversation).not.toContain("filler-01");
    expect(after.conversation).toContain("filler-20");
    expect(after.conversation).not.toContain("earlier messages are not shown");
    // What the turn carried fits the budget (four characters per token, as the scripted model counts).
    expect(after.conversation.length / 4).toBeLessThan(CONTEXT_WINDOW / 2);

    // ---- CV-3: a request the provider refuses as too large ------------------------------------------
    // A third group whose backlog fits the budget but not half of it, so the retry has to shed history.
    const G3 = "g3";
    const bulk = (n: number) => `bulk-${n} ${"lorem ipsum dolor sit amet ".repeat(36)}`;
    for (let n = 1; n <= 5; n++) expect(await chat.group(G3, OWNER, bulk(n))).toBe(true);
    expect(await chat.group(G3, OWNER, "[[e2e:overflow]] summarize everything", true)).toBe(true);
    await chat.sentText(G3, "e2e-final:overflow");
    const overflow = models.of("overflow");
    // The scripted model refuses by size: a retry that carried the same conversation would be refused again.
    expect(overflow.map((r) => r.status)).toEqual([400, 200]);
    expect(overflow[0]!.conversation).toContain("bulk-1 ");
    expect(overflow[1]!.conversation).not.toContain("bulk-1 ");
    expect(overflow[1]!.conversation).toContain("bulk-5 ");
    expect(overflow[1]!.conversation.length).toBeLessThan(overflow[0]!.conversation.length * OVERFLOW_ACCEPT_SHARE);
    // The members never saw a failure notice for the refused attempt.
    const g3Texts = (await chat.outbox()).filter((e) => e.chatId === G3 && e.kind === "text").map((e) => e.text ?? "");
    expect(g3Texts.filter((text) => text.includes("⚠️"))).toEqual([]);

    // ---- CV-5: a slow tool, handed to a background task at the soft deadline ---------------------------
    const started = Date.now();
    expect(await chat.dm("[[e2e:slow]] crunch the numbers")).toBe(true);
    await chat.sentText(DM, "e2e-final:slow", 90_000);
    // The reply came after the tool finished, well before the reply time limit.
    expect(Date.now() - started).toBeGreaterThanOrEqual(SLOW_TOOL_MS);
    expect(Date.now() - started).toBeLessThan(TURN_TIMEOUT_SEC * 1_000 + 5_000);
    const wrapUp = models.of("slow").at(-1)!;
    expect(wrapUp.step).toBe(1);
    expect(wrapUp.toolResults[0]).toContain(`"waited":${SLOW_TOOL_MS}`);
    const announced = /continues as background task (bg_[0-9a-f]{8})/.exec(wrapUp.conversation)?.[1];
    expect(announced).toBeDefined();
    // The background task finishes the request and posts its result to the same chat.
    await chat.sentText(DM, "e2e-bg-done", 30_000);
    const background = models.requests.filter((r) => r.kind === "background");
    expect(background).toHaveLength(1);
    expect(background[0]!.conversation).toContain("Continue a request that ran out of time in the chat turn.");
    expect(background[0]!.conversation).toContain("[[e2e:slow]] crunch the numbers");
    expect(background[0]!.conversation).toContain("e2e_slow");
    const { tasks } = await admin.ok("GET", "/api/background-tasks");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: announced, scopeKey: dmScope, status: "done" });
    // The chat turn and the background task are two lanes of the same conversation.
    const { turns: dmTurns } = (await admin.ok("GET", `/api/sessions?scope=${encodeURIComponent(dmScope)}`)) as { turns: SessionTurn[] };
    expect(dmTurns.some((t) => t.laneKey === `bg:${tasks[0].id}`)).toBe(true);
    expect(dmTurns.some((t) => t.laneKey === dmScope && t.events.some((e) => e.toolName === "e2e_slow"))).toBe(true);

    // ---- the provider's key reached the model; logs hold no secrets -------------------------------------
    const { entries } = await admin.ok("GET", "/api/logs/recent?limit=500");
    const serialized = JSON.stringify(entries);
    for (const secret of [API_KEY, PASSWORD, token!, totpSecret, INGRESS_KEY]) expect(serialized).not.toContain(secret);

    // ---- clean shutdown ----------------------------------------------------------------------------------------
    const exit = await app.stop();
    if (process.platform !== "win32") {
      expect(exit).toBe(0);
      expect(app.output()).toContain("shutdown complete");
    }
    for (const secret of [API_KEY, PASSWORD, totpSecret]) expect(app.output()).not.toContain(secret);
  }, 240_000);
});
