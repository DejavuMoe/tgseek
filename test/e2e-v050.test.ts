import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { totpCode } from "../src/web-admin/totp";
import { pluginPackage } from "./plugin-bundles";

/**
 * v0.5.x end to end: the real entrypoint as a child process on an empty data
 * directory, driven only over HTTP. A small loopback channel plugin (uploaded
 * and approved like any other bundle) stands in for a chat platform, and one
 * scripted OpenAI-compatible server stands in for every model, so each part of
 * the v0.5 line runs through its real wiring:
 *
 *   setup → channel plugin with a native tool → three instances (tool isolation)
 *   → multimodal slots (stt / tts / image / embedding) → Memory v4 + Markdown
 *   knowledge base → skill evolution (auto / confirm) → persistent goals (chat
 *   tool, manual run, event trigger) → background tasks (spawn, finish, cancel)
 *   → voice transcription, image and speech tools → SIGTERM.
 *
 * The scripted model reads a `[[e2e:<name>]]` marker in the newest user
 * message and answers with the matching list of tool calls, then a final text.
 */

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const PASSWORD = "E2e-v050-passphrase-0042";
const API_KEY = "sk-e2e-v050-mock-key-0123456789";
const INGRESS_KEY = "e2e-ingress-key";
const OWNER_ID = "9001";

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

interface Step { tool: string; args: Record<string, unknown> }

const SKILL_AUTO = "---\nname: E2E Auto Skill\ndescription: Applied at once in auto mode.\n---\n1. Check the tank.\n2. Report.";
const SKILL_DRAFT = "---\nname: E2E Draft Skill\ndescription: Waits for approval in confirm mode.\n---\n1. Feed the fish.\n2. Log it.";

/** What the model does for each marker: tool calls in order, then a final text. */
const SCRIPTS: Record<string, Step[]> = {
  whoami: [{ tool: "e2e_whoami", args: {} }],
  kb: [
    { tool: "memory_save", args: { fact: "The zebrafish colony lives in tank seven" } },
    { tool: "memory_search", args: { keyword: "zebrafish" } },
    { tool: "kb_write", args: { scope: "current", path: "e2e/tanks.md", content: "# Tanks\n\nTank seven holds the zebrafish colony.\n" } },
  ],
  recall: [{ tool: "memory_search", args: { keyword: "zebrafish" } }],
  "kb-read": [
    { tool: "kb_search", args: { query: "zebrafish" } },
    { tool: "kb_read", args: { path: "e2e/tanks.md" } },
  ],
  "skill-auto": [{ tool: "skill_create", args: { content: SKILL_AUTO, reason: "e2e auto mode" } }],
  "skill-confirm": [{ tool: "skill_create", args: { content: SKILL_DRAFT, reason: "e2e confirm mode" } }],
  "goal-create": [{
    tool: "goal_manage",
    args: {
      action: "create", title: "[[e2e:goal-run]] Watch the zebrafish tanks", objective: "Check tank seven and report anything odd.",
      success_criteria: "The colony is healthy.", cadence_minutes: 0, keywords: ["tank-alarm"],
    },
  }],
  "goal-run": [{ tool: "goal_manage", args: { action: "update_state", state_md: "e2e: checked tank seven, all fine" } }],
  bg: [{ tool: "spawn_background_task", args: { title: "E2E background research", instruction: "[[e2e:bg-work]] collect the tank report" } }],
  "bg-work": [{ tool: "kb_list", args: {} }],
  "bg-slow-start": [{ tool: "spawn_background_task", args: { title: "E2E slow task", instruction: "[[e2e:bg-slow]] take your time" } }],
  image: [{ tool: "media_generate_image", args: { prompt: "a blue circle", caption: "e2e image caption" } }],
  speech: [{ tool: "media_generate_speech", args: { text: "hello from the e2e bot" } }],
  voice: [],
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const AUDIO = new Uint8Array([1, 2, 3, 4]);
const TRANSCRIPT = "[[e2e:voice]] the zebrafish tank needs water";

interface ModelRequest {
  /** Marker the scripted model acted on, or null. */
  marker: string | null;
  /** How many tool results followed the marker's user message. */
  step: number;
  toolNames: string[];
  /** Contents of the tool messages after the marker's user message. */
  toolResults: string[];
  /** Everything the newest marker's user message said. */
  userText: string;
  auth: string | null;
}

const textOf = (content: unknown): string => typeof content === "string"
  ? content
  : Array.isArray(content) ? content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : "")).join("") : "";

function mockModels() {
  const chat: ModelRequest[] = [];
  const hits = { stt: 0, tts: 0, image: 0, embedding: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "mock-model" }] });
      if (path.endsWith("/audio/transcriptions")) { hits.stt++; await req.formData(); return Response.json({ text: TRANSCRIPT }); }
      if (path.endsWith("/audio/speech")) { hits.tts++; await req.text(); return new Response(AUDIO, { headers: { "content-type": "audio/ogg" } }); }
      if (path.endsWith("/images/generations")) {
        hits.image++;
        await req.text();
        return Response.json({ data: [{ b64_json: Buffer.from(PNG).toString("base64") }] });
      }
      if (path.endsWith("/embeddings")) { hits.embedding++; await req.text(); return Response.json({ data: [{ embedding: [1, 0, 0.5] }], usage: { prompt_tokens: 3 } }); }
      if (!path.endsWith("/chat/completions")) return new Response(null, { status: 404 });

      const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
      const toolNames = (body.tools ?? []).map((tool) => tool.function.name);
      // The newest user message (the trigger of this turn, with its annotations) and the last marker in it.
      const at = body.messages.findLastIndex((m) => m.role === "user");
      const userText = at < 0 ? "" : textOf(body.messages[at]!.content);
      const marker = [...userText.matchAll(/\[\[e2e:([a-z0-9-]+)\]\]/g)].at(-1)?.[1] ?? null;
      const toolResults = at < 0 ? [] : body.messages.slice(at + 1).filter((m) => m.role === "tool").map((m) => textOf(m.content));
      const record: ModelRequest = { marker, step: toolResults.length, toolNames, toolResults, userText, auth: req.headers.get("authorization") };
      chat.push(record);

      const reply = (message: Record<string, unknown>, finish: string) => Response.json({
        id: "chatcmpl-e2e", object: "chat.completion", model: "mock-model",
        choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", ...message } }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      });
      // Requests without tools (summaries, extraction) and without a marker only get a plain answer.
      if (!marker || toolNames.length === 0) return reply({ content: "plain-ok" }, "stop");
      if (marker === "bg-slow") {
        // A task that never finishes on its own: it ends when the console cancels it.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25_000);
          req.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); });
        });
        return reply({ content: "too late" }, "stop");
      }
      const script = SCRIPTS[marker];
      if (!script) return reply({ content: `e2e-final:${marker}:unknown-marker` }, "stop");
      const step = script[record.step];
      if (!step) return reply({ content: `e2e-final:${marker}` }, "stop");
      // A tool the conversation does not offer cannot be called.
      if (!toolNames.includes(step.tool)) return reply({ content: `e2e-final:${marker}:unavailable:${step.tool}` }, "stop");
      return reply({
        content: null,
        tool_calls: [{ id: `call_${marker}_${record.step}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }],
      }, "tool_calls");
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    chat,
    hits,
    /** Requests that acted on `marker`. */
    of: (marker: string) => chat.filter((r) => r.marker === marker),
  };
}

// ---- the loopback channel plugin --------------------------------------------------

const DRIVER = `
    api.channel(defineChannelDriver({
      platform: "e2e",
      name: "E2E loopback",
      description: "Loopback channel of the v0.5 end-to-end test.",
      capabilities: {
        richFormat: "plain", maxMessageLength: 4000, supportsThreads: false, supportsEdit: false, supportsDelete: false,
        supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
      },
      instanceConfigSchema: z.object({ nativeTool: z.boolean().default(true) }),
      createInstance(ctx) {
        const outbox = [];
        let nextId = 100;
        const tools = ctx.config.nativeTool ? [defineChannelTool({
          name: "e2e_whoami",
          description: "Reports which channel instance the conversation runs on.",
          schema: z.object({}),
          anyOf: ["chat"],
          scopes: ["dm", "chat"],
          async execute(_args, tool) { return { instance: ctx.instanceId, conversation: tool.chat.instanceId }; },
        })] : [];
        return {
          async start() {},
          async stop() {},
          async handleWebhook(req) {
            if (req.headers.get("x-e2e-key") !== ${JSON.stringify(INGRESS_KEY)}) return new Response("denied", { status: 401 });
            if (req.method === "GET") return Response.json({ outbox });
            const event = await req.json();
            const attachments = event.voice ? [{
              kind: "voice", mime: "audio/ogg", filename: "memo.ogg", size: 4, durationSec: 2,
              load: async () => Uint8Array.from(atob(event.voice), (c) => c.charCodeAt(0)),
            }] : undefined;
            const accepted = await ctx.inbound.dispatch({
              type: "message",
              message: {
                instanceId: ctx.instanceId, platform: "e2e", chatId: event.userId, chatType: "private", chatTitle: "DM " + event.userId,
                messageId: String(event.seq), sender: { id: event.userId, name: "Owner", isBot: false },
                kind: attachments ? "media" : "text", text: event.text ?? "", attachments, timestampMs: Date.now(),
              },
            });
            return Response.json({ accepted });
          },
          port: {
            identity: { platform: "e2e", id: "bot-" + ctx.instanceId, name: "E2E bot" },
            async send(chatId, message) { outbox.push({ kind: "text", chatId, text: message.text }); return String(nextId++); },
            async sendMedia(chatId, media) {
              outbox.push({ kind: media.kind, chatId, filename: media.filename, size: media.bytes.byteLength, caption: media.caption ?? "" });
              return String(nextId++);
            },
          },
          tools,
        };
      },
    }));`;

const channelPlugin = pluginPackage({
  id: "e2e-chan",
  risk: "elevated",
  category: "channel",
  permissions: { channel: ["e2e"], tools: ["e2e_whoami"] },
  head: 'import { defineChannelTool } from "@tgseek/sdk";',
  setup: DRIVER,
});

// ---- the tgseek process -----------------------------------------------------------

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}

async function startTgseek() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-e2e50-"));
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

// ---- helpers for the loopback channel ---------------------------------------------

interface OutboxEntry { kind: string; chatId: string; text?: string; filename?: string; size?: number; caption?: string }

function channelClient(base: string, instanceId: string) {
  const url = `${base}/webhooks/channel/${instanceId}`;
  let seq = 1;
  const headers = { "content-type": "application/json", "x-e2e-key": INGRESS_KEY };
  return {
    /** A direct message from the owner (optionally a voice note); resolves the ingress answer. */
    async say(text: string, voice?: Uint8Array): Promise<{ status: number; accepted: boolean }> {
      const res = await fetch(url, {
        method: "POST", headers,
        body: JSON.stringify({ seq: seq++, userId: OWNER_ID, text, ...(voice ? { voice: Buffer.from(voice).toString("base64") } : {}) }),
      });
      const body = (await res.json().catch(() => ({}))) as { accepted?: boolean };
      return { status: res.status, accepted: body.accepted === true };
    },
    async outbox(): Promise<OutboxEntry[]> {
      return ((await (await fetch(url, { headers })).json()) as { outbox: OutboxEntry[] }).outbox;
    },
    /** Waits for an outgoing message that satisfies `match`. */
    async sent(what: string, match: (entry: OutboxEntry) => boolean, timeoutMs = 20_000): Promise<OutboxEntry> {
      return until(what, async () => (await this.outbox()).find(match), timeoutMs);
    },
    /** Waits for a text message containing `needle` as a whole word (`kb` does not match `kb-read`). */
    async sentText(needle: string, timeoutMs?: number): Promise<OutboxEntry> {
      const whole = new RegExp(`${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9:_-])`);
      return this.sent(`a message with "${needle}"`, (e) => e.kind === "text" && whole.test(e.text ?? ""), timeoutMs);
    },
  };
}

type Channel = ReturnType<typeof channelClient>;
const dmScope = (instanceId: string) => `${instanceId}:dm:${OWNER_ID}`;

// ---- the walk-through ---------------------------------------------------------------

describe("v0.5.x end to end", () => {
  test("channel tool isolation → multimodal slots → memory and knowledge base → skills → goals → background tasks → media → SIGTERM", async () => {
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

    // Deterministic turns: no throttling, and no extra model calls after a turn.
    await admin.ok("PUT", "/api/settings", { rateLimitUserPerMin: 0, rateLimitChatPerMin: 0, autoExtractEnabled: false, reflectionEnabled: false });
    expect((await admin.ok("GET", "/api/settings")).settings).toMatchObject({ learningMode: "auto", autoExtractEnabled: false });

    // ---- the loopback channel plugin: upload, approve, enable ---------------------------
    const upload = (fields: Record<string, string> = {}) => {
      const form = new FormData();
      form.set("manifest", JSON.stringify(channelPlugin.manifest));
      form.set("bundle", new Blob([channelPlugin.bundle], { type: "text/javascript" }), "bundle.mjs");
      form.set("bundleSha256", channelPlugin.sha256);
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      return form;
    };
    const { preview } = await admin.ok("POST", "/api/plugins/upload?preview=1", upload());
    expect(preview).toMatchObject({ action: "install", id: "e2e-chan", risk: "elevated", requiresApproval: true });
    expect(preview.permissions).toMatchObject({ channel: ["e2e"], tools: ["e2e_whoami"] });
    expect((await admin.call("POST", "/api/plugins/upload", upload())).status).toBe(409);
    await admin.ok("POST", "/api/plugins/upload", upload({ approved: "true", permissionsHash: preview.permissionsHash }));
    await admin.ok("POST", "/api/plugins/e2e-chan/enable");

    // ---- models: one provider behind every slot, including the four multimodal ones --------
    await admin.ok("POST", "/api/providers", { id: "mock", protocol: "openai", baseUrl: models.baseUrl, apiKey: API_KEY });
    await admin.ok("POST", "/api/providers/mock/models", { modelId: "mock-model" });
    for (const slot of ["chat", "planner"]) {
      await admin.ok("PUT", `/api/llm/slots/${slot}`, { providerId: "mock", modelId: "mock-model", temperature: 0.2, maxTokens: 512, timeoutMs: 30_000 });
    }
    const multimodalIds = { stt: "stt-model", tts: "tts-model", image: "image-model", embedding: "embedding-model" } as const;
    for (const [slot, modelId] of Object.entries(multimodalIds)) {
      await admin.ok("PUT", `/api/llm/slots/${slot}`, { providerId: "mock", modelId });
    }
    const { slots } = await admin.ok("GET", "/api/llm/slots");
    for (const [slot, modelId] of Object.entries(multimodalIds)) {
      expect(slots.find((s: { slot: string }) => s.slot === slot)).toMatchObject({ providerId: "mock", modelId });
    }
    // The console's "test" button runs a real probe against each endpoint.
    for (const slot of Object.keys(multimodalIds)) expect((await admin.call("POST", `/api/llm/slots/${slot}/test`)).status).toBe(200);
    expect(models.hits).toEqual({ stt: 1, tts: 1, image: 1, embedding: 1 });

    // ---- three instances of the driver; only two offer the native tool ----------------------
    const configs = { alpha: { nativeTool: true }, beta: { nativeTool: true }, gamma: { nativeTool: false } };
    for (const [id, config] of Object.entries(configs)) {
      await admin.ok("POST", "/api/channels", { id, platform: "e2e", name: `E2E ${id}`, config, proxyMode: "direct" });
      expect((await admin.ok("POST", `/api/channels/${id}/start`)).channel).toMatchObject({ id, running: true });
    }
    const alpha = channelClient(app.base, "alpha");
    const beta = channelClient(app.base, "beta");
    const gamma = channelClient(app.base, "gamma");
    // The ingress belongs to the driver: a request without its key is refused.
    expect((await fetch(`${app.base}/webhooks/channel/alpha`, { method: "POST", body: "{}" })).status).toBe(401);

    // The owner pairs with every instance by a one-time code; a user id means nothing across instances.
    let paired = 0;
    for (const [id, client] of [["alpha", alpha], ["beta", beta], ["gamma", gamma]] as const) {
      const { code } = await admin.ok("POST", "/api/owners/pairing-code");
      expect(await client.say(`/pair ${code}`)).toMatchObject({ status: 200, accepted: true });
      await until(`the owner of ${id}`, async () => (await admin.ok("GET", "/api/owners")).owners.length > paired || undefined);
      paired++;
    }
    expect((await admin.ok("GET", "/api/owners")).owners.map((o: { channelInstanceId: string }) => o.channelInstanceId).sort()).toEqual(["alpha", "beta", "gamma"]);

    // ---- channel-scoped native tool: offered and routed per instance --------------------------
    await alpha.say("[[e2e:whoami]] who am I talking to?");
    await beta.say("[[e2e:whoami]] who am I talking to?");
    await gamma.say("[[e2e:whoami]] who am I talking to?");
    await alpha.sentText("e2e-final:whoami");
    await beta.sentText("e2e-final:whoami");
    await gamma.sentText("e2e-final:whoami:unavailable:e2e_whoami");
    const whoami = models.of("whoami");
    const offered = whoami.filter((r) => r.step === 0).map((r) => r.toolNames.includes("e2e_whoami"));
    expect(offered.sort()).toEqual([false, true, true]);
    const answers = whoami.flatMap((r) => r.toolResults).join("\n");
    expect(answers).toContain('"instance":"alpha"');
    expect(answers).toContain('"instance":"beta"');
    expect(answers).not.toContain("gamma");
    // The provider's credential reached the model server, as configured.
    expect(whoami.every((r) => r.auth === `Bearer ${API_KEY}`)).toBe(true);

    // ---- Memory v4 (FTS5 + embeddings) and the Markdown knowledge base --------------------------
    const scope = dmScope("alpha");
    await alpha.say("[[e2e:kb]] remember where the fish live");
    await alpha.sentText("e2e-final:kb");
    const [saved, found, wrote] = models.of("kb").at(-1)!.toolResults;
    expect(saved).toContain("zebrafish");
    expect(found).toContain('"count":1');
    expect(found).toContain("tank seven");
    expect(wrote).toContain('"ok":true');
    await alpha.say("[[e2e:kb-read]] what do my notes say about the fish?");
    await alpha.sentText("e2e-final:kb-read");
    const [kbFound, read] = models.of("kb-read").at(-1)!.toolResults;
    expect(kbFound).toContain("e2e/tanks.md");
    expect(read).toContain("Tank seven holds the zebrafish colony.");
    // The background indexer (every 30 s) embeds the new memory through the embedding slot; from then on a recall
    // embeds its query too and merges both rankings.
    const probes = models.hits.embedding;
    await until("the memory embedding", () => models.hits.embedding > probes || undefined, 45_000);
    const queries = models.hits.embedding;
    await alpha.say("[[e2e:recall]] where do the fish live?");
    await alpha.sentText("e2e-final:recall");
    expect(models.hits.embedding).toBeGreaterThan(queries);
    expect(models.of("recall").at(-1)!.toolResults[0]).toContain("tank seven");
    // The same data through the console.
    const { memories } = await admin.ok("GET", `/api/memories?scope=${encodeURIComponent(scope)}`);
    expect(memories.map((m: { fact: string }) => m.fact)).toContain("The zebrafish colony lives in tank seven");
    expect((await admin.ok("GET", `/api/kb?scope=${encodeURIComponent(scope)}`)).notes.map((n: { path: string }) => n.path)).toContain("e2e/tanks.md");
    await admin.ok("PUT", "/api/kb/file", { scope, path: "e2e/ops.md", content: "# Ops\n\nWritten from the console.\n" });
    const file = await admin.ok("GET", `/api/kb/file?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent("e2e/ops.md")}`);
    expect(file.content).toContain("Written from the console.");
    // Another conversation never sees them.
    expect((await admin.ok("GET", `/api/kb?scope=${encodeURIComponent(dmScope("beta"))}`)).notes).toEqual([]);

    // ---- skill evolution: auto applies, confirm drafts until approved -----------------------------
    await alpha.say("[[e2e:skill-auto]] remember this routine");
    await alpha.sentText("e2e-final:skill-auto");
    const skillsAuto = (await admin.ok("GET", "/api/skills")).skills as Array<{ id: string; enabled: boolean }>;
    expect(skillsAuto).toContainEqual(expect.objectContaining({ id: "e2e-auto-skill", enabled: true }));

    await admin.ok("PUT", "/api/settings", { learningMode: "confirm" });
    await alpha.say("[[e2e:skill-confirm]] remember this other routine");
    await alpha.sentText("e2e-final:skill-confirm");
    const { drafts } = await admin.ok("GET", "/api/skill-drafts");
    const draft = drafts.find((d: { skillId: string }) => d.skillId === "e2e-draft-skill");
    expect(draft).toMatchObject({ action: "create", status: "pending", reason: "e2e confirm mode" });
    expect((await admin.ok("GET", "/api/skills")).skills.map((s: { id: string }) => s.id)).not.toContain("e2e-draft-skill");
    await admin.ok("POST", `/api/skill-drafts/${draft.id}/approve`);
    expect((await admin.ok("GET", "/api/skills")).skills.map((s: { id: string }) => s.id)).toContain("e2e-draft-skill");
    expect((await admin.ok("GET", "/api/skill-drafts?status=pending")).drafts).toEqual([]);

    // ---- persistent goals: created by the agent, run by hand, woken by an event -------------------
    await alpha.say("[[e2e:goal-create]] keep an eye on the tanks");
    await alpha.sentText("e2e-final:goal-create");
    const { goals } = await admin.ok("GET", "/api/goals");
    expect(goals).toHaveLength(1);
    const goal = goals[0];
    expect(goal).toMatchObject({
      scopeKey: scope, status: "active", cadenceMin: 0, ownerId: OWNER_ID, byOwner: true,
      eventTrigger: { keywords: ["tank-alarm"] }, latestRun: null,
    });
    expect((await admin.ok("GET", `/api/goals?scope=${encodeURIComponent(dmScope("beta"))}`)).goals).toEqual([]);

    // Run it now, as the console's button does.
    expect((await admin.call("POST", `/api/goals/${goal.id}/run`)).status).toBe(202);
    const manual = await until("the manual goal run", async () => {
      const { runs } = await admin.ok("GET", `/api/goals/${goal.id}/runs`);
      return runs.find((r: { trigger: string }) => r.trigger === "manual");
    });
    expect(manual).toMatchObject({ trigger: "manual", status: "acted" });
    await alpha.sentText("e2e-final:goal-run");
    expect((await admin.ok("GET", `/api/goals/${goal.id}`)).goal).toMatchObject({
      stateMd: "e2e: checked tank seven, all fine", running: false, latestRun: { trigger: "manual", status: "acted" },
    });

    // A chat message with the goal's keyword wakes it without blocking the normal turn.
    await alpha.say("tank-alarm: the water looks cloudy");
    await until("the event goal run", async () => {
      const { runs } = await admin.ok("GET", `/api/goals/${goal.id}/runs`);
      return runs.some((r: { trigger: string }) => r.trigger === "event") || undefined;
    });

    // Pause and resume, as the console does; a paused goal still runs on request, a finished one does not.
    expect((await admin.ok("PATCH", `/api/goals/${goal.id}`, { status: "paused" })).goal).toMatchObject({ status: "paused", nextWakeAt: null });
    expect((await admin.ok("PATCH", `/api/goals/${goal.id}`, { status: "active" })).goal.status).toBe("active");
    expect((await admin.ok("PATCH", `/api/goals/${goal.id}`, { status: "completed" })).goal.status).toBe("completed");
    expect((await admin.call("POST", `/api/goals/${goal.id}/run`)).status).toBe(409);
    expect((await admin.call("DELETE", `/api/goals/${goal.id}`)).status).toBe(200);
    expect((await admin.call("GET", `/api/goals/${goal.id}`)).status).toBe(404);

    // A goal made in the console acts on owner authority and needs a real conversation.
    const created = await admin.call("POST", "/api/goals", { scopeKey: dmScope("beta"), title: "Console goal", objective: "Written in the console.", cadenceMin: 30 });
    expect(created.status).toBe(201);
    expect(created.body.goal).toMatchObject({ status: "active", cadenceMin: 30, scopeKey: dmScope("beta") });
    expect(created.body.goal.nextWakeAt).toBeGreaterThan(Date.now());
    expect((await admin.call("POST", "/api/goals", { scopeKey: "not-a-scope", title: "x", objective: "y" })).status).toBe(400);
    await admin.ok("DELETE", `/api/goals/${created.body.goal.id}`);

    // ---- background tasks: spawn from chat, finish and report, cancel from the console ----------------
    await alpha.say("[[e2e:bg]] research the tanks in the background");
    await alpha.sentText("e2e-final:bg");
    const done = await until("the background task to finish", async () => {
      const { tasks } = await admin.ok("GET", "/api/background-tasks");
      return tasks.find((t: { title: string; status: string }) => t.title === "E2E background research" && t.status === "done");
    });
    expect(done).toMatchObject({ scopeKey: scope, status: "done", error: null });
    expect(done.resultSummary).toBe("e2e-final:bg-work");
    expect(done.steps).toEqual(expect.arrayContaining(["开始执行", "执行 kb_list", "kb_list 完成"]));
    await alpha.sentText("e2e-final:bg-work");
    expect((await alpha.outbox()).some((e) => (e.text ?? "").includes(done.id))).toBe(true);
    expect((await admin.call("POST", `/api/background-tasks/${done.id}/cancel`)).status).toBe(409);
    expect((await admin.call("POST", "/api/background-tasks/bg_00000000/cancel")).status).toBe(404);

    await alpha.say("[[e2e:bg-slow-start]] start something long");
    await alpha.sentText("e2e-final:bg-slow-start");
    const running = await until("the slow task to start", async () => {
      const { tasks } = await admin.ok("GET", "/api/background-tasks");
      return tasks.find((t: { title: string; status: string }) => t.title === "E2E slow task" && t.status === "running");
    });
    expect(running.steps).toContain("开始执行");
    expect((await admin.call("POST", `/api/background-tasks/${running.id}/cancel`)).status).toBe(200);
    expect((await admin.ok("GET", "/api/background-tasks")).tasks.find((t: { id: string }) => t.id === running.id)).toMatchObject({ status: "cancelled" });
    // The chat was never blocked while it ran: a normal turn is answered in between.
    await alpha.say("[[e2e:whoami]] still there?");
    await until("a turn after the cancel", async () => (await alpha.outbox()).filter((e) => (e.text ?? "").includes("e2e-final:whoami")).length >= 2 || undefined);

    // ---- multimodal: voice in, image and speech out ----------------------------------------------------
    const sttBefore = models.hits.stt;
    expect(await alpha.say("", AUDIO)).toMatchObject({ status: 200, accepted: true });
    await alpha.sentText("e2e-final:voice");
    expect(models.hits.stt).toBe(sttBefore + 1);
    const voiceTurn = models.of("voice")[0]!;
    expect(voiceTurn.userText).toContain("[语音转写]");
    expect(voiceTurn.userText).toContain("the zebrafish tank needs water");

    const imagesBefore = models.hits.image;
    await alpha.say("[[e2e:image]] draw it");
    await alpha.sentText("e2e-final:image");
    expect(models.hits.image).toBe(imagesBefore + 1);
    expect(await alpha.sent("the generated photo", (e) => e.kind === "photo")).toMatchObject({ filename: "image.png", size: PNG.byteLength, caption: "e2e image caption" });

    const speechBefore = models.hits.tts;
    await alpha.say("[[e2e:speech]] say it");
    await alpha.sentText("e2e-final:speech");
    expect(models.hits.tts).toBe(speechBefore + 1);
    expect(await alpha.sent("the voice note", (e) => e.kind === "voice")).toMatchObject({ filename: "voice.ogg", size: AUDIO.byteLength });

    // A slot can be cleared again; the tools that need it disappear from the conversation.
    expect((await admin.ok("DELETE", "/api/llm/slots/image")).cleared).toBe(true);
    await alpha.say("[[e2e:image]] draw it again");
    await alpha.sentText("e2e-final:image:unavailable:media_generate_image");

    // ---- logs hold no secrets ------------------------------------------------------------------------------
    const { entries } = await admin.ok("GET", "/api/logs/recent?limit=500");
    const serialized = JSON.stringify(entries);
    for (const secret of [API_KEY, PASSWORD, token!, totpSecret, INGRESS_KEY]) expect(serialized).not.toContain(secret);

    // ---- clean shutdown ----------------------------------------------------------------------------------------
    const exit = await app.stop();
    // PID 1 behaviour: SIGTERM stops the channels, drains the work and closes the database (Windows has no SIGTERM).
    if (process.platform !== "win32") {
      expect(exit).toBe(0);
      expect(app.output()).toContain("shutdown complete");
    }
    for (const secret of [API_KEY, PASSWORD, totpSecret]) expect(app.output()).not.toContain(secret);
  }, 180_000);
});
