import { expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachedTools, isLoadResult, loadCall, reachableTools } from "./e2e-tool-load";
import { AUTONOMOUS_PASS_PROMPT } from "../src/learning/autonomous";
import { LEARNING_PASS_PROMPT } from "../src/learning/pipeline";
import { REFLECTION_PROMPT } from "../src/learning/reflection";
import { SKILL_DRAFT_PROMPT } from "../src/learning/skills";
import { AUTO_EXTRACT_PROMPT, SEGMENT_EXTRACT_PROMPT, WRITE_DECISION_PROMPT } from "../src/memory/auto-extract";
import { EPISODE_PROMPT } from "../src/memory/episodes";
import { removeTree } from "../src/sandbox/skill-scripts";
import { totpCode } from "../src/web-admin/totp";
import { channelPluginV063, INGRESS_KEY } from "./fixtures/loopback-channel";

/** Shared loopback server, scripted model and real child process for the release tests. */
const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
export const PASSWORD = "E2e-v064-passphrase-0042";
export const API_KEY = "sk-e2e-v064-mock-key-0123456789";
const OWNER_ID = "9001";
const MEMBER_ID = "9002";
export const INSTANCE = "alpha";
export const CHAT_MODEL = "mock-model";
const RECAP_SUMMARY = "- e2e-recap-summary: shipping on Friday";
export async function until<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

// ---- the scripted model --------------------------------------------------------

export interface Step { tool: string; args: Record<string, unknown> }
type Kind = "chat" | "plugin" | "extract" | "decision" | "episode" | "learning" | "autonomous" | "skill" | "reflection" | "flush" | "compaction";

export interface ModelRequest {
  kind: Kind;
  marker: string | null;
  model: string;
  attached: string[];
  key: "primary" | "alternate" | "unknown";
  step: number;
  toolNames: string[];
  toolResults: string[];
  system: string[];
  conversation: string;
  raw: string;
}

const textOf = (content: unknown): string => typeof content === "string"
  ? content
  : Array.isArray(content) ? content.map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : "")).join("") : "";

const MARKER_RE = /\[\[e2e:([a-z0-9-]+)\]\]/g;
const lastMarker = (text: string) => [...text.matchAll(MARKER_RE)].at(-1)?.[1] ?? null;

type Cleanups = Array<() => unknown>;
const SECOND_KEY = "sk-e2e-v065-alternate-fixture";

interface LoopbackOptions {
  alternate?: string;
  rotateOn?: string;
  preload?: string;
  respond?: (request: ModelRequest) => unknown;
}

function mockModels(cleanups: Cleanups, scripts: Record<string, Step[]>, options: LoopbackOptions) {
  const requests: ModelRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/models")) return Response.json({ data: [{ id: CHAT_MODEL, context_length: 128_000, max_output_tokens: 8_192 }] });
      if (!path.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      const raw = await req.text();
      const body = JSON.parse(raw) as { model: string; messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
      const toolNames = reachableTools(body.tools);
      const system = body.messages.filter((m) => m.role === "system").map((m) => textOf(m.content));
      const conversation = body.messages.filter((m) => m.role !== "system").map((m) => textOf(m.content)).join("\n");
      const lead = system[0] ?? "";
      const kind: Kind = lead === AUTO_EXTRACT_PROMPT ? "extract"
        : lead === WRITE_DECISION_PROMPT ? "decision"
        : lead === EPISODE_PROMPT ? "episode"
        : lead === LEARNING_PASS_PROMPT ? "learning"
        : lead === AUTONOMOUS_PASS_PROMPT ? "autonomous"
        : lead === SKILL_DRAFT_PROMPT ? "skill"
        : lead === REFLECTION_PROMPT ? "reflection"
        : lead === SEGMENT_EXTRACT_PROMPT ? "flush"
        : lead.includes("You maintain the compacted summary") ? "compaction"
        // The system text of the scaffolded recap plugin.
        : lead.startsWith("You summarize a group chat for its members.") ? "plugin" : "chat";

      let at = -1;
      let marker: string | null = null;
      if (kind === "chat") {
        for (let i = body.messages.length - 1; i >= 0 && marker === null; i--) {
          const m = body.messages[i]!;
          if (m.role !== "user") continue;
          const found = lastMarker(textOf(m.content));
          if (found) {
            at = i;
            marker = found;
          }
        }
      }
      const toolResults = at < 0 ? [] : body.messages.slice(at + 1).filter((m) => m.role === "tool" && !isLoadResult(m)).map((m) => textOf(m.content));
      const auth = req.headers.get("authorization");
      const key = auth === "Bearer " + API_KEY ? "primary" : auth === "Bearer " + SECOND_KEY ? "alternate" : "unknown";
      const record: ModelRequest = {
        kind, marker, step: toolResults.length, toolNames, toolResults, system, conversation, raw,
        model: body.model, attached: attachedTools(body.tools), key,
      };
      requests.push(record);
      if (options.rotateOn && marker === options.rotateOn && key === "primary") return new Response(null, { status: 429 });

      const usage = { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 6, total_tokens: Math.ceil(raw.length / 4) + 6 };
      const reply = (message: Record<string, unknown>, finish: string) => Response.json({
        id: "chatcmpl-e2e", object: "chat.completion", model: body.model,
        choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", ...message } }],
        usage,
      });
      const jsonReply = (value: unknown) => reply({ content: JSON.stringify(value) }, "stop");
      const override = await options.respond?.(record);
      if (override !== undefined) return jsonReply(override);
      switch (kind) {
        case "plugin": return reply({ content: RECAP_SUMMARY }, "stop");
        case "extract": return jsonReply({ facts: [], correction: null, praise: false, remember: false });
        case "decision": return jsonReply({ decisions: [] });
        case "episode": return jsonReply({ title: "Talk about plugins", request: "Chatting", actions: "", result: "Answered", outcome: "done" });
        case "autonomous":
        case "learning": return jsonReply({ lessons: [], skillRevision: null });
        case "skill": return jsonReply({ worthSkill: false, coveredBy: null, content: "", reason: "nothing repeated" });
        case "reflection": return jsonReply({ lessons: [], retire: [], preferences: [], skillProposals: [] });
        case "flush": return jsonReply({ facts: [] });
        case "compaction": return reply({ content: "Topics:\n- e2e-summary." }, "stop");
        case "chat": break;
      }
      if (!marker) return reply({ content: "plain-ok" }, "stop");
      // A step whose tool is not offered is skipped: the test reads which tools the turn had.
      const steps = (scripts[marker] ?? []).filter((step) => toolNames.includes(step.tool));
      const step = steps[record.step];
      if (step) {
        // A tool of a deferred group is reached the way a real model reaches it: the group is loaded first.
        const load = loadCall(body.tools, step.tool, `${marker}_${record.step}`);
        if (load) return reply({ content: null, tool_calls: [load] }, "tool_calls");
        return reply({
          content: null,
          tool_calls: [{ id: `call_${marker}_${record.step}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }],
        }, "tool_calls");
      }
      return reply({ content: `e2e-final:${marker}` }, "stop");
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    of: (marker: string) => requests.filter((r) => r.kind === "chat" && r.marker === marker),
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

async function startTgseek(cleanups: Cleanups, dataDir: string, port: number, preload?: string) {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, { DATA_DIR: dataDir, ADMIN_WEB_BIND: "127.0.0.1", ADMIN_WEB_PORT: String(port), TZ: "UTC" });
  const child = Bun.spawn([process.execPath, "run", ...(preload ? ["--preload", preload] : []), ENTRY], { env, stdout: "pipe", stderr: "pipe" });
  cleanups.push(async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  });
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
    if (child.exitCode !== null) throw new Error(`tgseek exited (${child.exitCode}) before startup`);
    return (await fetch(`${base}/api/healthz`, { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok || undefined;
  }, 30_000);
  await until("tgseek ready", () => stdout.includes('"msg":"tgseek ready"') || undefined, 10_000);
  return {
    base,
    output: () => `${stdout}\n${stderr}`,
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
    } catch {
      // not JSON: the text is the body
    }
    return { status: res.status, body: parsed, res };
  }

  async ok(method: string, path: string, body?: unknown): Promise<any> {
    const { status, body: parsed } = await this.call(method, path, body);
    if (status >= 300) throw new Error(`${method} ${path} → ${status}: ${JSON.stringify(parsed)}`);
    return parsed;
  }
}

// ---- the loopback channel ------------------------------------------------------------

interface OutboxEntry {
  kind: "text" | "draft" | "edit" | "delete" | "answer";
  chatId: string; text?: string; id?: string; replyTo?: string;
  buttons?: Array<Array<{ text: string; data: string }>>;
}
interface Speaker { userId: string; name: string }
export const OWNER: Speaker = { userId: OWNER_ID, name: "Owner" };
export const MEMBER: Speaker = { userId: MEMBER_ID, name: "Mallory" };

function channelClient(base: string, instanceId: string) {
  const url = `${base}/webhooks/channel/${instanceId}`;
  let seq = 1;
  const headers = { "content-type": "application/json", "x-e2e-key": INGRESS_KEY };
  const post = async (event: Record<string, unknown>): Promise<{ accepted: boolean; seq: string }> => {
    const mine = seq++;
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ seq: mine, ...event }) });
    const body = (await res.json().catch(() => ({}))) as { accepted?: boolean };
    return { accepted: res.status === 200 && body.accepted === true, seq: String(mine) };
  };
  const outbox = async (): Promise<OutboxEntry[]> => ((await (await fetch(url, { headers })).json()) as { outbox: OutboxEntry[] }).outbox;
  const texts = async (chatId: string) => (await outbox()).filter((e) => (e.kind === "text" || e.kind === "edit") && e.chatId === chatId).map((e) => e.text ?? "");
  return {
    dm: (who: Speaker, text: string) => post({ ...who, text }),
    press: (who: Speaker, data: string) => post({ ...who, action: { data } }),
    group: (chatId: string, who: Speaker, text: string, mention = false) => post({ ...who, chatId, title: `Group ${chatId}`, text, mention }),
    outbox,
    texts,
    /** Waits for a message to `chatId` that carries `needle`. */
    async delivered(chatId: string, needle: string, timeoutMs = 25_000): Promise<string> {
      return until(`a message with "${needle}"`, async () => (await texts(chatId)).find((text) => text.includes(needle)), timeoutMs);
    },
  };
}

// ---- the walk-through ---------------------------------------------------------------

export const enc = encodeURIComponent;
export const G1 = "g1";
export const G1_SCOPE = `${INSTANCE}:chat:${G1}`;
export const G2 = "g2";
export const G2_SCOPE = `${INSTANCE}:chat:${G2}`;
export const upload = (pkg: { manifest: Record<string, unknown>; bundle: Uint8Array<ArrayBuffer> }, fields: Record<string, string> = {}) => {
  const form = new FormData();
  form.set("manifest", JSON.stringify(pkg.manifest));
  form.set("bundle", new Blob([pkg.bundle], { type: "text/javascript" }), "bundle.mjs");
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
};
export async function setupLoopback(cleanups: Cleanups, scripts: Record<string, Step[]>, options: LoopbackOptions = {}) {
  const models = mockModels(cleanups, scripts, options);
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-e2e-loopback-"));
  cleanups.push(() => removeTree(dataDir));
  const port = await freePort();
  const start = () => startTgseek(cleanups, dataDir, port, options.preload);
  const app = await start();
  const admin = new Console(app.base);
  const token = /ADMIN_AUTH_TOKEN: (\S+)/.exec(app.output())?.[1] ?? "";
  expect(await admin.login({ token })).toBe(200);
  const totpSecret = (await admin.ok("POST", "/api/auth/totp/init", { username: "operator" })).secret;
  const setup = await admin.call("POST", "/api/auth/complete-setup", { username: "operator", password: PASSWORD, totpCode: totpCode(totpSecret) });
  expect(setup.status).toBe(200);
  admin.adopt(setup.res, setup.body);
  expect((await admin.ok("GET", "/api/settings")).settings).toMatchObject({ pluginDevMode: false });
  await admin.ok("PUT", "/api/settings", { rateLimitUserPerMin: 0, rateLimitChatPerMin: 0 });

  const channel = { manifest: channelPluginV063.manifest, bundle: channelPluginV063.bundle };
  const { preview } = await admin.ok("POST", "/api/plugins/upload?preview=1", upload(channel));
  await admin.ok("POST", "/api/plugins/upload", upload(channel, { approved: "true", permissionsHash: preview.permissionsHash }));
  await admin.ok("POST", "/api/plugins/e2e-chan/enable");
  await admin.ok("POST", "/api/providers", { id: "mock", protocol: "openai", baseUrl: models.baseUrl, apiKey: API_KEY, apiKeys: options.rotateOn ? [SECOND_KEY] : [] });
  await admin.ok("POST", "/api/providers/mock/models", { modelId: CHAT_MODEL });
  if (options.alternate) await admin.ok("POST", "/api/providers/mock/models", { modelId: options.alternate });
  await admin.ok("PUT", "/api/llm/slots/chat", { providerId: "mock", modelId: CHAT_MODEL, temperature: 0.2, maxTokens: 512, timeoutMs: 30_000 });
  await admin.ok("POST", "/api/channels", { id: INSTANCE, platform: "e2e", name: "E2E alpha", config: {}, proxyMode: "direct" });
  expect((await admin.ok("POST", `/api/channels/${INSTANCE}/start`)).channel).toMatchObject({ id: INSTANCE, running: true });
  const chat = channelClient(app.base, INSTANCE);
  const { code } = await admin.ok("POST", "/api/owners/pairing-code");
  expect((await chat.dm(OWNER, `/pair ${code}`)).accepted).toBe(true);
  await until("the owner", async () => (await admin.ok("GET", "/api/owners")).owners.length === 1 || undefined);

  // Both groups exist and are open to their members; streaming is not what this test is about.
  for (const [group, scope] of [[G1, G1_SCOPE], [G2, G2_SCOPE]] as const) {
    await chat.group(group, OWNER, "hello everyone");
    await until(`group ${group}`, async () => ((await admin.ok("GET", "/api/onboarding")).access as Array<{ scopeKey: string }>).some((entry) => entry.scopeKey === scope) || undefined);
    await admin.ok("PUT", "/api/onboarding/access", { scopeKey: scope, access: "everyone" });
    await admin.ok("PUT", `/api/chats/${enc(scope)}/conversation`, { streaming: "off", locale: "en" });
  }
  return { models, app, admin, chat, start };
}
