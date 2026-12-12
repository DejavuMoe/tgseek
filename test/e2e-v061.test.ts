import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLoadResult, loadCall, reachableTools } from "./e2e-tool-load";
import { KB_STRICT_RULE } from "../src/agent/conversation";
import { PDF_CONVERT_PROMPT } from "../src/kb/pdf";
import { AUTO_EXTRACT_PROMPT, SEGMENT_EXTRACT_PROMPT, WRITE_DECISION_PROMPT } from "../src/memory/auto-extract";
import { EPISODE_PROMPT } from "../src/memory/episodes";
import { totpCode } from "../src/web-admin/totp";
import { channelPluginV060, INGRESS_KEY } from "./fixtures/loopback-channel";

/**
 * v0.6.1 end to end (exit test of the Layered Memory & Knowledge milestone):
 * the real entrypoint as a child process on an empty data directory, driven
 * only over HTTP, with the loopback channel plugin for the chat platform and
 * one scripted OpenAI-compatible server for every model.
 *
 *   `fast` answered by its stand-in, then by its own model (MG)
 *   → a profile preference follows its owner into a group, a private fact does not (ME-2)
 *   → a superseded fact is retired, recall has a relevance floor (ME-3, ME-4)
 *   → an episode is found by `session_search` for its caller only (ME-10)
 *   → Markdown and scripted PDF import, cited answers, strict mode, bindings (KB)
 *   → no secret in any prompt → SIGTERM.
 *
 * The scripted model tells requests apart by their system prompt (extraction,
 * write decisions, episode records, PDF transcription, compaction) and, for chat
 * turns, by a `[[e2e:<name>]]` marker in the newest user message that carries one.
 * The steps share one process and run in order; each is named after its criterion.
 */

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const PASSWORD = "E2e-v061-passphrase-0042";
const API_KEY = "sk-e2e-v061-mock-key-0123456789";
const OWNER_ID = "9001";
const MEMBER_ID = "9002";
const OTHER_ID = "9003";
const INSTANCE = "alpha";
/** The chat slot's model; `fast` later gets a model of its own, a document-reading model arrives for the PDF. */
const CHAT_MODEL = "mock-model";
const FAST_MODEL = "mock-fast";
const DOCUMENT_MODEL = "gpt-4o";

/** What the scripted extractor finds in the turns that carry these markers. */
const PREFERENCE = "Mallory wants to be called Captain Mo";
const PRIVATE_FACT = "Mallory works night shifts as a nurse at the harbor clinic";
const OLD_FACT = "The team standup is on Fridays at nine";
const NEW_FACT = "The team standup is on Mondays at ten";
const EPISODE_TITLE = "Vault access code lookup";

const BEACON_MD = "# Beacon Handbook\n\n## Lamp\n\nThe beacon lamp gives 4200 lumens and runs on brass cells.\n\n## Storage\n\nSpare brass cells are kept in the north cabinet.\n";
const BEACON_PATH = "handbook/beacon.md";
/** A tiny PDF: only the magic bytes matter, the scripted model "reads" it. */
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n% e2e tiny pdf\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const LANTERN_MD = "# Lantern Manual\n\n## Quartz lantern\n\nThe quartz lantern is refilled with lamp oil every 12 days by the night warden.\n";
const LANTERN_PATH = "handbook/lantern.md";
const LANTERN_TEXT = "every 12 days";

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

/** What the model does for each chat marker: tool calls in order, then a final text. */
const SCRIPTS: Record<string, Step[]> = {
  vault: [{ tool: "e2e_lookup", args: {} }],
  "my-work": [{ tool: "session_search", args: { query: "vault" } }],
  "their-work": [{ tool: "session_search", args: { query: "vault" } }, { tool: "session_search", args: {} }],
  "kb-unbound": [{ tool: "kb_search", args: { query: "quartz lantern" } }, { tool: "kb_read", args: { scope: "global", path: LANTERN_PATH } }],
  "kb-owner": [{ tool: "kb_read", args: { scope: "global", path: LANTERN_PATH } }, { tool: "kb_search", args: { query: "quartz lantern" } }],
  "kb-bound": [{ tool: "kb_search", args: { query: "quartz lantern" } }, { tool: "kb_read", args: { scope: "global", path: LANTERN_PATH } }],
};

const fact = (text: string, category: string, self: { aboutCaller: boolean; selfStated: boolean; interaction: boolean }) =>
  ({ fact: text, category, ...self, expiresInDays: null });

/** What the extractor returns for the turn whose user message carries the marker; anything else yields no fact. */
const EXTRACTED: Record<string, unknown[]> = {
  "call-me": [fact(PREFERENCE, "preference", { aboutCaller: true, selfStated: true, interaction: true })],
  job: [fact(PRIVATE_FACT, "fact", { aboutCaller: true, selfStated: true, interaction: false })],
  standup: [fact(OLD_FACT, "fact", { aboutCaller: false, selfStated: false, interaction: false })],
  "standup-move": [fact(NEW_FACT, "fact", { aboutCaller: false, selfStated: false, interaction: false })],
};

type Kind = "chat" | "extract" | "decision" | "episode" | "pdf" | "flush" | "compaction" | "background";

interface ModelRequest {
  kind: Kind;
  /** The model id the request named. */
  model: string;
  /** Chat: the marker acted on. Extraction: the marker of the turn's own user message. */
  marker: string | null;
  /** How many tool results followed the marker's user message. */
  step: number;
  toolNames: string[];
  toolResults: string[];
  /** The system messages, in order. */
  system: string[];
  /** Everything else the request carried: history, tool results, structured input. */
  conversation: string;
  /** The base64 data of a document part, when the request carried one. */
  file: string | null;
  /** What the scripted model answered (text or tool call). */
  answer: string;
  /** The raw request body. */
  raw: string;
}

const textOf = (content: unknown): string => typeof content === "string"
  ? content
  : Array.isArray(content) ? content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : "")).join("") : "";

const MARKER_RE = /\[\[e2e:([a-z0-9-]+)\]\]/g;
/** A retrieved passage in the prompt: `[K1] document › heading` at the start of a line (the section's own help text also says "[K1]"). */
const PASSAGE_LINE = /^\[K\d+\] /m;

/** The user message of a turn as the extractor's input shows it (the earlier messages are context only). */
function extractedUserMessage(input: string): string {
  const at = input.indexOf("User message:\n");
  if (at < 0) return "";
  const rest = input.slice(at + "User message:\n".length);
  const end = rest.search(/\n\n(?:What the assistant's tools did|Assistant reply):\n/);
  return end < 0 ? rest : rest.slice(0, end);
}

/** Write decisions: the newer standup fact supersedes the older one, read from the ids the request lists; the rest is new. */
function decide(input: string): { decisions: Array<Record<string, unknown>> } {
  const decisions: Array<Record<string, unknown>> = [];
  for (const block of input.split(/\n\n(?=New fact \d+: )/)) {
    const head = /^New fact (\d+): (.*)$/m.exec(block);
    if (!head) continue;
    const index = Number(head[1]);
    if (head[2]!.includes(NEW_FACT)) {
      const old = [...block.matchAll(/^ {2}#(\d+)(?: \[pinned\])? (.*)$/gm)].find((m) => m[2]!.includes(OLD_FACT));
      if (old) {
        decisions.push({ index, action: "SUPERSEDE", target: Number(old[1]) });
        continue;
      }
    }
    decisions.push({ index, action: "ADD" });
  }
  return { decisions };
}

function mockModels() {
  const requests: ModelRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/models")) {
        return Response.json({ data: [CHAT_MODEL, FAST_MODEL, DOCUMENT_MODEL].map((id) => ({ id, context_length: 128_000, max_output_tokens: 8_192 })) });
      }
      if (!path.endsWith("/chat/completions")) return new Response(null, { status: 404 });

      const raw = await req.text();
      const body = JSON.parse(raw) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const toolNames = reachableTools(body.tools);
      const system = body.messages.filter((m) => m.role === "system").map((m) => textOf(m.content));
      const conversation = body.messages.filter((m) => m.role !== "system").map((m) => textOf(m.content)).join("\n");
      const firstUser = body.messages.find((m) => m.role === "user");
      const filePart = Array.isArray(firstUser?.content)
        ? (firstUser.content as Array<{ type?: string; file?: { file_data?: string } }>).find((part) => part.type === "file")
        : undefined;
      const lead = system[0] ?? "";
      const kind: Kind = lead === AUTO_EXTRACT_PROMPT ? "extract"
        : lead === WRITE_DECISION_PROMPT ? "decision"
        : lead === EPISODE_PROMPT ? "episode"
        : lead === PDF_CONVERT_PROMPT ? "pdf"
        : lead === SEGMENT_EXTRACT_PROMPT ? "flush"
        : lead.includes("You maintain the compacted summary") ? "compaction"
        : system.join("\n").includes("## Background task") ? "background" : "chat";

      // Chat: the newest user message that carries a marker, and the tool results after it.
      let at = -1;
      let marker: string | null = null;
      if (kind === "chat") {
        for (let i = body.messages.length - 1; i >= 0 && marker === null; i--) {
          const m = body.messages[i]!;
          if (m.role !== "user") continue;
          const found = [...textOf(m.content).matchAll(MARKER_RE)].at(-1)?.[1];
          if (found) {
            at = i;
            marker = found;
          }
        }
      } else if (kind === "extract") {
        marker = [...extractedUserMessage(textOf(firstUser?.content)).matchAll(MARKER_RE)].at(-1)?.[1] ?? null;
      }
      const toolResults = at < 0 ? [] : body.messages.slice(at + 1).filter((m) => m.role === "tool" && !isLoadResult(m)).map((m) => textOf(m.content));
      const record: ModelRequest = {
        kind, model: body.model, marker, step: toolResults.length, toolNames, toolResults, system, conversation,
        file: filePart?.file?.file_data ?? null, answer: "", raw,
      };
      requests.push(record);

      // A realistic input-token count (about four characters per token) keeps the token calibration honest.
      const reply = (message: Record<string, unknown>, finish: string) => {
        record.answer = typeof message.content === "string" ? message.content : JSON.stringify(message.tool_calls ?? null);
        return Response.json({
          id: "chatcmpl-e2e", object: "chat.completion", model: body.model,
          choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", ...message } }],
          usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 6, total_tokens: Math.ceil(raw.length / 4) + 6 },
        });
      };
      const input = conversation;
      switch (kind) {
        case "extract":
          return reply({ content: JSON.stringify({ facts: (marker && EXTRACTED[marker]) || [], correction: null }) }, "stop");
        case "decision":
          return reply({ content: JSON.stringify(decide(input)) }, "stop");
        case "episode": {
          const vault = /vault/i.test(input);
          return reply({
            content: JSON.stringify(vault
              ? { title: EPISODE_TITLE, request: "Look up the vault access code", actions: "Looked the code up with one tool call", result: "Reported the access code", outcome: "done" }
              : { title: "Small talk with the assistant", request: "Chatting", actions: "", result: "Answered", outcome: "done" }),
          }, "stop");
        }
        case "pdf":
          return reply({ content: filePart ? LANTERN_MD : "" }, "stop");
        case "flush":
          return reply({ content: JSON.stringify({ facts: [] }) }, "stop");
        case "compaction":
          return reply({ content: "Topics:\n- e2e-summary." }, "stop");
        case "background":
          return reply({ content: "e2e-bg-done" }, "stop");
        case "chat":
          break;
      }
      if (!marker) return reply({ content: "plain-ok" }, "stop");
      const allSystem = system.join("\n");
      // A cited answer: the model uses the mark of the passage its prompt carries.
      if (marker === "kb-cite") {
        return reply({ content: PASSAGE_LINE.test(allSystem) ? "e2e-final:kb-cite The beacon lamp gives 4200 lumens [K1]." : "e2e-final:kb-cite:no-passage" }, "stop");
      }
      if (marker === "kb-strict") {
        return reply({ content: allSystem.includes(KB_STRICT_RULE) ? "e2e-final:kb-strict The knowledge base does not cover that." : "e2e-final:kb-strict:not-strict" }, "stop");
      }
      const script = SCRIPTS[marker] ?? [];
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
    /** Extraction requests for the turn that carried `marker`. */
    extractionOf: (marker: string) => requests.filter((r) => r.kind === "extract" && r.marker === marker),
    ofKind: (kind: Kind) => requests.filter((r) => r.kind === kind),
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
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-e2e61-"));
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
    return { status: res.status, body: await Console.parse(res), res };
  }

  /** A raw file upload (the knowledge-base import takes the file itself as the body). */
  async upload(path: string, bytes: Uint8Array<ArrayBuffer>, contentType: string): Promise<{ status: number; body: any }> {
    const res = await fetch(`${this.base}${path}`, {
      method: "POST",
      headers: { cookie: this.cookie, "x-csrf-token": this.csrf, "content-type": contentType },
      body: bytes,
    });
    return { status: res.status, body: await Console.parse(res) };
  }

  private static async parse(res: Response): Promise<unknown> {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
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
const OTHER: Speaker = { userId: OTHER_ID, name: "Nadia" };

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
    /** A direct message from `who` (the chat id of a direct chat is the person's user id). */
    dm: (who: Speaker, text: string) => post({ ...who, text }),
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

// ---- the walk-through ---------------------------------------------------------------

const enc = encodeURIComponent;
const G1 = "g1";
const G1_SCOPE = `${INSTANCE}:chat:${G1}`;
const G2 = "g2";
const G2_SCOPE = `${INSTANCE}:chat:${G2}`;
const PROFILE_SCOPE = `${INSTANCE}:user:${MEMBER_ID}`;
const slotBody = (modelId: string) => ({ providerId: "mock", modelId, temperature: 0.2, maxTokens: 512, timeoutMs: 30_000 });
/** The `## Long-term memory of this conversation` section of a chat prompt's volatile layer. */
const memorySection = (r: ModelRequest) => /## Long-term memory of this conversation\n[\s\S]*?(?=\n\n## |$)/.exec(r.system[2] ?? "")?.[0] ?? "";
const inGroup = (r: ModelRequest) => (r.system[1] ?? "").includes("- Where you are: the group");

describe("v0.6.1 end to end", () => {
  let models: ReturnType<typeof mockModels>;
  let app: Awaited<ReturnType<typeof startTgseek>>;
  let admin: Console;
  let chat: ReturnType<typeof channelClient>;
  let token = "";
  let totpSecret = "";

  /** A direct-chat turn of `who`: sends the marked text, waits for the scripted final answer, returns the chat requests. */
  const dmTurn = async (who: Speaker, marker: string, text: string) => {
    expect(await chat.dm(who, `[[e2e:${marker}]] ${text}`)).toBe(true);
    await chat.sentText(who.userId, `e2e-final:${marker}`);
    return models.of(marker);
  };
  /** A group turn of `who` that mentions the bot. */
  const groupTurn = async (chatId: string, who: Speaker, marker: string, text: string) => {
    expect(await chat.group(chatId, who, `[[e2e:${marker}]] ${text}`, true)).toBe(true);
    const sent = await chat.sentText(chatId, `e2e-final:${marker}`);
    return { requests: models.of(marker), sent };
  };
  const profile = async () => (await admin.ok("GET", `/api/memories/profile?scope=${enc(PROFILE_SCOPE)}`)).memories as Array<Record<string, any>>;
  const groupMemories = async () => (await admin.ok("GET", `/api/memories?scope=${enc(G1_SCOPE)}`)).memories as Array<Record<string, any>>;

  test("setup: first boot, forced setup with TOTP, loopback channel, one scripted model behind the chat slot", async () => {
    models = mockModels();
    app = await startTgseek();
    admin = new Console(app.base);

    token = /ADMIN_AUTH_TOKEN: (\S+)/.exec(app.output())?.[1] ?? "";
    expect(token).not.toBe("");
    expect(await admin.login({ token })).toBe(200);
    totpSecret = (await admin.ok("POST", "/api/auth/totp/init", { username: "operator" })).secret;
    const setup = await admin.call("POST", "/api/auth/complete-setup", { username: "operator", password: PASSWORD, totpCode: totpCode(totpSecret) });
    expect(setup.status).toBe(200);
    admin.adopt(setup.res, setup.body);

    // The v0.6.1 settings come with their defaults: extraction on, episode records summarized by the fast model.
    expect((await admin.ok("GET", "/api/settings")).settings).toMatchObject({ autoExtractEnabled: true, episodeMode: "summary", kbAutoRetrieve: true });
    await admin.ok("PUT", "/api/settings", { rateLimitUserPerMin: 0, rateLimitChatPerMin: 0, reflectionEnabled: false });

    const upload = (fields: Record<string, string> = {}) => {
      const form = new FormData();
      form.set("manifest", JSON.stringify(channelPluginV060.manifest));
      form.set("bundle", new Blob([channelPluginV060.bundle], { type: "text/javascript" }), "bundle.mjs");
      form.set("bundleSha256", channelPluginV060.sha256);
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      return form;
    };
    const { preview } = await admin.ok("POST", "/api/plugins/upload?preview=1", upload());
    await admin.ok("POST", "/api/plugins/upload", upload({ approved: "true", permissionsHash: preview.permissionsHash }));
    await admin.ok("POST", "/api/plugins/e2e-chan/enable");

    await admin.ok("POST", "/api/providers", { id: "mock", protocol: "openai", baseUrl: models.baseUrl, apiKey: API_KEY });
    await admin.ok("POST", "/api/providers/mock/models", { modelId: CHAT_MODEL });
    // Only the chat slot, as in the older tests: every other text slot is answered by a stand-in.
    await admin.ok("PUT", "/api/llm/slots/chat", slotBody(CHAT_MODEL));

    await admin.ok("POST", "/api/channels", { id: INSTANCE, platform: "e2e", name: "E2E alpha", config: { nativeTool: true }, proxyMode: "direct" });
    expect((await admin.ok("POST", `/api/channels/${INSTANCE}/start`)).channel).toMatchObject({ id: INSTANCE, running: true });
    chat = channelClient(app.base, INSTANCE);
    const { code } = await admin.ok("POST", "/api/owners/pairing-code");
    expect(await chat.dm(OWNER, `/pair ${code}`)).toBe(true);
    await until("the owner", async () => (await admin.ok("GET", "/api/owners")).owners.length === 1 || undefined);
    // Two members may talk to the bot anywhere on this instance (their own direct chats included).
    for (const subject of [MEMBER_ID, OTHER_ID]) {
      await admin.ok("PUT", "/api/acl", { scopeKey: "global", subject, instanceId: INSTANCE, capabilities: ["chat"] });
    }
  }, 60_000);

  test("1. fallback when fast is unset: extraction runs on the chat model, then on the fast model once it is assigned", async () => {
    const before = await admin.ok("GET", "/api/providers");
    expect(before.slots.map((s: { slot: string }) => s.slot)).toEqual(["chat"]);
    expect(before.serving).toMatchObject({ chat: "chat", fast: "chat", digest: "chat", agent: "chat", guard: null });

    // M's first direct message: the turn is answered, then the extraction request reaches the scripted server.
    await dmTurn(MEMBER, "call-me", "please call me Captain Mo from now on, thanks!");
    const first = await until("the extraction of the first turn", () => models.extractionOf("call-me")[0]);
    expect(first.model).toBe(CHAT_MODEL);
    expect(first.conversation).toContain("User message:\n[[e2e:call-me]] please call me Captain Mo");
    // Once the fact is written the call is over and its usage row recorded.
    await until("the profile entry", async () => (await profile()).find((m) => m.fact === PREFERENCE));
    const extractions = models.ofKind("extract").length;
    const { usage24h } = await admin.ok("GET", "/api/overview");
    expect(usage24h.byPurpose.find((p: { purpose: string }) => p.purpose === "extract")).toMatchObject({ calls: extractions, failures: 0 });
    expect(usage24h.bySlot.find((s: { slot: string }) => s.slot === "fast")).toMatchObject({ calls: extractions });
    expect(usage24h.byModel.map((m: { modelId: string }) => m.modelId)).toEqual([CHAT_MODEL]);

    // The fast slot gets its own model on the same provider: later extraction requests use it.
    await admin.ok("PUT", "/api/llm/slots/fast", slotBody(FAST_MODEL));
    expect((await admin.ok("GET", "/api/providers")).serving).toMatchObject({ fast: "fast", digest: "chat" });
    const assignedAt = models.requests.length;
    await dmTurn(OWNER, "fast-check", "what a quiet evening it has been so far");
    const next = await until("the extraction on the fast model", () => models.extractionOf("fast-check")[0]);
    expect(next.model).toBe(FAST_MODEL);
    expect(models.of("fast-check").every((r) => r.model === CHAT_MODEL)).toBe(true);
    await until("the usage row of the fast model", async () =>
      (await admin.ok("GET", "/api/overview")).usage24h.byModel.find((m: { modelId: string; calls: number }) => m.modelId === FAST_MODEL && m.calls >= 1));
    // From here on every structured memory call names the fast model.
    expect(models.requests.slice(assignedAt).filter((r) => r.kind === "extract").every((r) => r.model === FAST_MODEL)).toBe(true);
  }, 60_000);

  test("2. a profile preference crosses from a private chat to a group, for its owner only", async () => {
    const entry = (await profile()).find((m) => m.fact === PREFERENCE)!;
    expect(entry).toMatchObject({ scopeKey: PROFILE_SCOPE, targetUserId: MEMBER_ID, category: "preference", visibility: "everywhere", source: "auto" });

    const { requests: mine } = await groupTurn(G1, MEMBER, "hello-m", "good morning everyone, what is new around here?");
    const m = mine.at(-1)!;
    expect(m.system[1]).toContain(`Current speaker: Mallory (user_id: ${MEMBER_ID})`);
    expect(m.system[1]).toContain("## About the speaker");
    expect(m.system[1]).toContain(`- ${PREFERENCE}`);

    const { requests: theirs } = await groupTurn(G1, OTHER, "hello-n", "hi all, glad to join this group chat");
    const n = theirs.at(-1)!;
    expect(n.system[1]).toContain(`Current speaker: Nadia (user_id: ${OTHER_ID})`);
    expect(n.system.join("\n")).not.toContain("## About the speaker");
    expect(n.system.join("\n") + n.conversation).not.toContain("Captain Mo");
  }, 60_000);

  test("3. a private fact stays in the person's own direct chat", async () => {
    await dmTurn(MEMBER, "job", "I work night shifts as a nurse at the harbor clinic, just so you know.");
    const saved = await until("the private profile entry", async () => (await profile()).find((m) => m.fact === PRIVATE_FACT));
    expect(saved).toMatchObject({ scopeKey: PROFILE_SCOPE, targetUserId: MEMBER_ID, visibility: "private" });

    // In M's direct chat the whole profile is shown, whatever the question.
    const dm = (await dmTurn(MEMBER, "dm-check", "can you suggest a good breakfast after a long shift?")).at(-1)!;
    expect(dm.system[1]).toContain(`- ${PRIVATE_FACT}`);
    expect(dm.system[1]).toContain(`- ${PREFERENCE}`);

    // In the group M keeps the interaction preference and nothing else; N sees neither.
    const m = (await groupTurn(G1, MEMBER, "g-check-m", "any plans for the weekend, folks?")).requests.at(-1)!;
    expect(m.system[1]).toContain(`- ${PREFERENCE}`);
    expect(m.system.join("\n") + m.conversation).not.toContain("harbor clinic");
    const n = (await groupTurn(G1, OTHER, "g-check-n", "anyone up for a board game evening?")).requests.at(-1)!;
    expect(n.system.join("\n") + n.conversation).not.toContain("harbor clinic");
    expect(n.system.join("\n") + n.conversation).not.toContain("Captain Mo");
  }, 60_000);

  test("4. a superseded fact is retired, not deleted, and only the new one is recalled", async () => {
    await groupTurn(G1, OWNER, "standup", "heads up everyone: the team standup is on Fridays at nine");
    const old = await until("the group fact", async () => (await groupMemories()).find((m) => m.fact === OLD_FACT));
    expect(old).toMatchObject({ scopeKey: G1_SCOPE, targetUserId: null, category: "fact", visibility: "scope" });

    await groupTurn(G1, OWNER, "standup-move", "update: the team standup moved to Mondays at ten");
    const retired = await until("the retired fact", async () => {
      const list = await admin.ok("GET", `/api/memories/retired?scope=${enc(G1_SCOPE)}`);
      return list.memories.find((m: { id: number }) => m.id === old.id) && list;
    });
    // The decision request listed the old memory under the new fact; the scripted model named it by its id.
    const decision = models.ofKind("decision").find((r) => r.conversation.includes(NEW_FACT))!;
    expect(decision.conversation).toContain(`#${old.id} ${OLD_FACT}`);
    expect(decision.answer).toContain(`"target":${old.id}`);
    const live = (await groupMemories()).filter((m) => m.supersededAt === null);
    const replacement = live.find((m) => m.fact === NEW_FACT);
    expect(replacement).toBeDefined();
    expect(live.map((m) => m.fact)).not.toContain(OLD_FACT);
    expect(retired.total).toBe(1);
    expect(retired.memories[0]).toMatchObject({ id: old.id, fact: OLD_FACT, supersededReason: "superseded", supersededBy: replacement!.id });

    // A related question recalls the new fact only (the old one is still in the chat history, never in memory).
    const ask = (await groupTurn(G1, OWNER, "standup-ask", "when is our team standup again?")).requests.at(-1)!;
    expect(memorySection(ask)).toContain(`#${replacement!.id} ${NEW_FACT}`);
    expect(ask.system.join("\n")).not.toContain(OLD_FACT);
  }, 60_000);

  test("5. an unrelated question recalls nothing", async () => {
    const n = (await groupTurn(G1, OTHER, "tomatoes", "any tips for growing tomatoes on a small balcony?")).requests.at(-1)!;
    expect(memorySection(n)).toContain("(nothing related to this message)");
    expect(memorySection(n)).not.toMatch(/^#\d+ /m);
    expect(n.system.join("\n")).not.toContain(NEW_FACT);
    expect(n.system.join("\n")).not.toContain("standup");
  }, 60_000);

  test("6. an episode is found by session_search for its caller and hidden from another", async () => {
    const { requests } = await groupTurn(G1, MEMBER, "vault", "please look up the vault access code for me");
    expect(requests.at(-1)!.toolResults).toEqual([expect.stringContaining("ZX-4471")]);

    // "Record now" writes the episodes of every lane at rest (a lane still finishing its turn waits for the next pass).
    const episode = await until("M's episode", async () => {
      const report = await admin.ok("POST", "/api/episodes/sweep");
      expect(report).toMatchObject({ lanes: expect.any(Number), written: expect.any(Number), summarized: expect.any(Number) });
      const { episodes } = await admin.ok("GET", `/api/episodes?scope=${enc(G1_SCOPE)}`);
      return episodes.find((e: { callerId: string; tools: Array<{ name: string }> }) => e.callerId === MEMBER_ID && e.tools.some((t) => t.name === "e2e_lookup"));
    }, 30_000);
    expect(episode).toMatchObject({ scopeKey: G1_SCOPE, title: EPISODE_TITLE, outcome: "done" });
    expect(episode.actions).toContain("e2e_lookup");
    // `episodeMode: "summary"`: the record was written by the fast model.
    const summaries = models.ofKind("episode");
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    expect(summaries.every((r) => r.model === FAST_MODEL)).toBe(true);
    const { episodes } = await admin.ok("GET", `/api/episodes?scope=${enc(G1_SCOPE)}`);
    const othersOwn = episodes.filter((e: { callerId: string }) => e.callerId === OTHER_ID);

    const mine = (await groupTurn(G1, MEMBER, "my-work", "what did you look up for me earlier?")).requests.at(-1)!;
    expect(mine.toolResults).toHaveLength(1);
    expect(mine.toolResults[0]).toContain(`"episodeId":${episode.id}`);
    expect(mine.toolResults[0]).toContain(EPISODE_TITLE);

    const theirs = (await groupTurn(G1, OTHER, "their-work", "what did you look up earlier?")).requests.at(-1)!;
    expect(theirs.toolResults).toHaveLength(2);
    const [searched, listed] = theirs.toolResults;
    expect(searched).toContain('"count":0');
    for (const result of [searched!, listed!]) {
      expect(result).not.toContain(`"episodeId":${episode.id}`);
      expect(result).not.toContain(EPISODE_TITLE);
    }
    // N still gets their own records.
    for (const own of othersOwn) expect(listed).toContain(`"episodeId":${own.id}`);
  }, 90_000);

  test("7. Markdown and scripted PDF import (PDF_NO_MODEL until a document model is assigned)", async () => {
    // The second group exists once it has a message (archived only; the bot is not addressed).
    expect(await chat.group(G2, OWNER, "this group keeps the beacon handbook")).toBe(true);
    await until("the second group", async () => (await admin.call("GET", `/api/kb/chat?scope=${enc(G2_SCOPE)}`)).status === 200 || undefined);

    const markdown = await admin.upload(`/api/kb/import?scope=${enc(G2_SCOPE)}&filename=beacon.md&path=${enc(BEACON_PATH)}`, new TextEncoder().encode(BEACON_MD), "text/markdown");
    expect(markdown.status).toBe(201);
    expect(markdown.body).toMatchObject({ kind: "markdown", document: { path: BEACON_PATH, status: "ready", title: "Beacon Handbook" } });

    // No assigned model reads documents yet (the chat model is not one), so a PDF cannot be transcribed.
    const pdfPath = `/api/kb/import?scope=global&filename=lantern.pdf&path=${enc(LANTERN_PATH)}`;
    const refused = await admin.upload(pdfPath, PDF_BYTES, "application/pdf");
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "PDF_NO_MODEL" });
    expect(models.ofKind("pdf")).toHaveLength(0);

    // A document-reading model behind the agent slot (same provider) makes it possible.
    await admin.ok("PUT", "/api/llm/slots/agent", slotBody(DOCUMENT_MODEL));
    const pdf = await admin.upload(pdfPath, PDF_BYTES, "application/pdf");
    expect(pdf.status).toBe(201);
    expect(pdf.body).toMatchObject({ kind: "pdf", document: { path: LANTERN_PATH, status: "ready", title: "Lantern Manual" } });
    const [transcription] = models.ofKind("pdf");
    expect(transcription!.model).toBe(DOCUMENT_MODEL);
    expect(transcription!.file).toBe(`data:application/pdf;base64,${Buffer.from(PDF_BYTES).toString("base64")}`);

    const local = await admin.ok("GET", `/api/kb/documents?scope=${enc(G2_SCOPE)}`);
    expect(local.documents).toEqual([expect.objectContaining({ path: BEACON_PATH, status: "ready", sourceKind: "upload" })]);
    expect(local.documents[0].chunkCount).toBeGreaterThan(0);
    const shared = await admin.ok("GET", "/api/kb/documents?scope=global");
    expect(shared.documents).toEqual([expect.objectContaining({ path: LANTERN_PATH, status: "ready", sourceKind: "upload" })]);
    expect(shared.bindings).toEqual([]);
    expect((await admin.ok("GET", `/api/kb/file?scope=global&path=${enc(LANTERN_PATH)}`)).content).toContain(LANTERN_TEXT);
  }, 60_000);

  test("8. a cited group answer ends with the source list", async () => {
    const { requests, sent } = await groupTurn(G2, MEMBER, "kb-cite", "how many lumens does the beacon lamp give?");
    const prompt = requests.at(-1)!;
    expect(prompt.system[2]).toContain("## Reference from the knowledge base");
    expect(prompt.system[2]).toMatch(/^\[K1\] Beacon Handbook/m);
    expect(prompt.system[2]).toContain("4200 lumens");
    expect(prompt.answer).toContain("[K1]");
    // The delivered message is the reply followed by the source list naming the document.
    expect(sent.text).toBe("e2e-final:kb-cite The beacon lamp gives 4200 lumens [K1].\n\n[K1] Beacon Handbook");
  }, 60_000);

  test("9. strict mode puts the strict rule and no passage into the prompt", async () => {
    expect(await admin.ok("PUT", `/api/kb/chat?scope=${enc(G2_SCOPE)}`, { kbAnswerMode: "strict" })).toMatchObject({ kbAnswerMode: "strict", documents: 1 });
    // N has said nothing here before, so only the question itself is searched.
    const prompt = (await groupTurn(G2, OTHER, "kb-strict", "what is the capital city of Mongolia?")).requests.at(-1)!;
    expect(prompt.system[2]).toContain("## Reference from the knowledge base");
    expect(prompt.system[2]).toContain(KB_STRICT_RULE);
    expect(prompt.system[2]).toContain("(no passage relates to this message)");
    expect(prompt.system[2]).not.toMatch(PASSAGE_LINE);
    expect(prompt.system[2]).not.toContain("4200 lumens");
    expect(prompt.answer).toContain("does not cover");
    expect((await admin.ok("PUT", `/api/kb/chat?scope=${enc(G2_SCOPE)}`, { kbAnswerMode: "assist" })).kbAnswerMode).toBe("assist");
  }, 60_000);

  test("10. an unbound global document stays unreadable in a group until it is bound; the owner's direct chat reads it", async () => {
    const unbound = (await groupTurn(G2, MEMBER, "kb-unbound", "what do the docs say about refilling the quartz lantern?")).requests;
    const [searched, read] = unbound.at(-1)!.toolResults;
    expect(searched).toContain('"count":0');
    expect(read).toContain("Markdown note not found.");
    // Neither the automatic retrieval nor a tool brought the document into any request of that turn.
    for (const r of unbound) {
      expect(r.system.join("\n") + r.conversation).not.toContain(LANTERN_TEXT);
      expect(r.system.join("\n")).not.toContain("Lantern Manual");
      // Not even its name: the runtime snapshot lists only the files `kb_read` would open here.
      expect(r.system.join("\n")).not.toContain(LANTERN_PATH);
    }

    // The owner reads all of `global` in their own direct chat, without any binding.
    expect((await admin.ok("GET", "/api/kb/bindings")).bindings).toEqual([]);
    const owner = (await dmTurn(OWNER, "kb-owner", "what does the lantern manual say about refilling?")).at(-1)!;
    const [ownerRead, ownerSearch] = owner.toolResults;
    expect(ownerRead).toContain(LANTERN_TEXT);
    expect(ownerSearch).toContain(LANTERN_TEXT);

    const bound = await admin.call("POST", "/api/kb/bindings", { path: LANTERN_PATH, scope: G2_SCOPE });
    expect(bound.status).toBe(201);
    expect(bound.body).toMatchObject({ created: true, bindings: [expect.objectContaining({ path: LANTERN_PATH, scopeKey: G2_SCOPE })] });
    const after = (await groupTurn(G2, MEMBER, "kb-bound", "what do the docs say about refilling the quartz lantern?")).requests.at(-1)!;
    expect(after.system[2]).toMatch(/^\[K\d+\] Lantern Manual/m);
    expect(after.system[2]).toContain(LANTERN_TEXT);
    const [found, opened] = after.toolResults;
    expect(found).toContain(LANTERN_PATH);
    expect(found).toContain(LANTERN_TEXT);
    expect(opened).toContain(LANTERN_TEXT);
  }, 60_000);

  test("no private fact or retired fact in any group prompt, no secret in any request; clean SIGTERM", async () => {
    // Criterion 1, over the whole run: only the first extraction ran on the stand-in; every later memory call named the fast model.
    const memoryCalls = models.requests.filter((r) => r.kind === "extract" || r.kind === "decision" || r.kind === "episode");
    expect(memoryCalls.map((r) => r.model)).toEqual([CHAT_MODEL, ...memoryCalls.slice(1).map(() => FAST_MODEL)]);

    const chats = models.ofKind("chat");
    for (const r of chats.filter(inGroup)) expect(r.system.join("\n") + r.conversation).not.toContain("harbor clinic");
    // After it was replaced, the old fact never came back as a memory.
    const replacedAt = chats.findIndex((r) => r.marker === "standup-ask");
    expect(replacedAt).toBeGreaterThan(0);
    for (const r of chats.slice(replacedAt)) expect(r.system.join("\n")).not.toContain(OLD_FACT);

    // The provider's key travels in the authorization header only; nothing the operator typed reaches a prompt.
    for (const r of models.requests) {
      for (const secret of [API_KEY, PASSWORD, token, totpSecret, INGRESS_KEY]) expect(r.raw).not.toContain(secret);
    }
    const { entries } = await admin.ok("GET", "/api/logs/recent?limit=500");
    const serialized = JSON.stringify(entries);
    for (const secret of [API_KEY, PASSWORD, token, totpSecret, INGRESS_KEY]) expect(serialized).not.toContain(secret);

    const exit = await app.stop();
    // PID 1 behaviour: SIGTERM stops the channels, drains the work and closes the database (Windows has no SIGTERM).
    if (process.platform !== "win32") {
      expect(exit).toBe(0);
      expect(app.output()).toContain("shutdown complete");
    }
    for (const secret of [API_KEY, PASSWORD, totpSecret]) expect(app.output()).not.toContain(secret);
  }, 60_000);
});
