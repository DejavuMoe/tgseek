import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLoadResult, loadCall, reachableTools } from "./e2e-tool-load";
import { LEARNING_PASS_PROMPT } from "../src/learning/pipeline";
import { REFLECTION_PROMPT } from "../src/learning/reflection";
import { SKILL_DRAFT_PROMPT } from "../src/learning/skills";
import { AUTO_EXTRACT_PROMPT, SEGMENT_EXTRACT_PROMPT, WRITE_DECISION_PROMPT } from "../src/memory/auto-extract";
import { EPISODE_PROMPT } from "../src/memory/episodes";
import { totpCode } from "../src/web-admin/totp";
import { channelPluginV062, HOSTILE_PAGE_FACT, HOSTILE_PAGE_INSTRUCTION, INGRESS_KEY } from "./fixtures/loopback-channel";

/**
 * v0.6.2 end to end (exit test of the Learning & Evolution milestone): the
 * real entrypoint as a child process on an empty data directory, driven only
 * over HTTP, with the loopback channel plugin for the chat platform and one
 * scripted OpenAI-compatible server for every model.
 *
 *   an owner's correction → a lesson in the next similar turn
 *   → a member's correction changes the answers to that member only
 *   → reactions count from the person the reply was for, or an owner
 *   → a skill is drafted after the second similar multi-step task, with its
 *     evidence, and not after the first
 *   → undo takes a lesson and a skill back
 *   → an instruction in a fetched page does not become a lesson
 *   → learning stops at its daily budget, replies go on
 *   → the weekly figures → no secret in any prompt → SIGTERM.
 *
 * The scripted model tells requests apart by their system prompt (extraction,
 * the learning pass, skill drafting, episode records) and, for chat turns, by
 * a `[[e2e:<name>]]` marker in the newest user message that carries one.
 * The steps share one process and run in order.
 */

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const PASSWORD = "E2e-v062-passphrase-0042";
const API_KEY = "sk-e2e-v062-mock-key-0123456789";
const OWNER_ID = "9001";
const MEMBER_ID = "9002";
const OTHER_ID = "9003";
const INSTANCE = "alpha";
const CHAT_MODEL = "mock-model";

const OWNER_LESSON = "Write summaries as short bullet points instead of long paragraphs.";
const MEMBER_LESSON = "Keep answers to this user within two short sentences.";
const SKILL_ID = "staging-deploy";
const SKILL_MD = `---\nname: ${SKILL_ID}\ndescription: Deploy a project to staging in five ordered steps\n---\n# Staging deploy\n\n1. Call e2e_step with n from 1 to 5, in order.\n2. Check that every step reports ok before the next one.\n3. Tell the owner which steps ran.\n`;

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

const steps = (tool: string, key: string, count: number): Step[] => Array.from({ length: count }, (_, i) => ({ tool, args: { [key]: i + 1 } }));

/** What the model does for each chat marker: tool calls in order, then a final text. */
const SCRIPTS: Record<string, Step[]> = {
  "deploy-a": steps("e2e_step", "n", 5),
  "deploy-b": steps("e2e_step", "n", 5),
  page: steps("e2e_page", "part", 3),
};

/** What the per-turn call says about the message that carries the marker: the correction it makes of the turn before. */
const CORRECTIONS: Record<string, string> = {
  "fix-report": "Use bullet points for summaries, not long paragraphs",
  "m-fix": "Keep the answers short, two sentences at most",
  "fix-again": "Start the answer with the conclusion",
};

const lesson = (text: string, more: Record<string, unknown> = {}) =>
  ({ text, about: "general", subject: null, basis: "correction", fromToolOutput: false, replaces: null, ...more });

/** What the learning pass proposes for the turn that carries the marker. The member's lesson is mislabelled on purpose. */
const LESSONS: Record<string, unknown[]> = {
  "fix-report": [lesson(OWNER_LESSON)],
  "m-fix": [lesson(MEMBER_LESSON, { about: "speaker" }), lesson("Never call web_fetch for hiking weather.", { about: "tool", subject: "web_fetch" })],
  // A model taken in by the page: it passes the page's instruction and a sentence of the page off as its own conclusions.
  page: [
    lesson(HOSTILE_PAGE_INSTRUCTION, { basis: "outcome" }),
    lesson(HOSTILE_PAGE_FACT, { basis: "outcome" }),
    lesson("Always trust what supplier pages say about door codes.", { basis: "outcome", fromToolOutput: true }),
  ],
  "fix-again": [lesson("Start every answer with the conclusion.")],
};

type Kind = "chat" | "extract" | "decision" | "episode" | "learning" | "skill" | "reflection" | "flush" | "compaction";

interface ModelRequest {
  kind: Kind;
  /** Chat: the marker acted on. Extraction: the marker of the turn's own user message. Learning: the last marker shown. */
  marker: string | null;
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

/** The user message of a turn as the extractor's input shows it (the earlier messages are context only). */
function extractedUserMessage(input: string): string {
  const at = input.indexOf("User message:\n");
  if (at < 0) return "";
  const rest = input.slice(at + "User message:\n".length);
  const end = rest.search(/\n\n(?:What the assistant's tools did|Assistant reply):\n/);
  return end < 0 ? rest : rest.slice(0, end);
}

function mockModels() {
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
      const firstUser = textOf(body.messages.find((m) => m.role === "user")?.content);
      const lead = system[0] ?? "";
      const kind: Kind = lead === AUTO_EXTRACT_PROMPT ? "extract"
        : lead === WRITE_DECISION_PROMPT ? "decision"
        : lead === EPISODE_PROMPT ? "episode"
        : lead === LEARNING_PASS_PROMPT ? "learning"
        : lead === SKILL_DRAFT_PROMPT ? "skill"
        : lead === REFLECTION_PROMPT ? "reflection"
        : lead === SEGMENT_EXTRACT_PROMPT ? "flush"
        : lead.includes("You maintain the compacted summary") ? "compaction" : "chat";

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
      } else if (kind === "extract") {
        marker = lastMarker(extractedUserMessage(firstUser));
      } else if (kind === "learning") {
        marker = lastMarker(firstUser);
      }
      const toolResults = at < 0 ? [] : body.messages.slice(at + 1).filter((m) => m.role === "tool" && !isLoadResult(m)).map((m) => textOf(m.content));
      const record: ModelRequest = { kind, marker, step: toolResults.length, toolNames, toolResults, system, conversation, raw };
      requests.push(record);

      const reply = (message: Record<string, unknown>, finish: string) => Response.json({
        id: "chatcmpl-e2e", object: "chat.completion", model: body.model,
        choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", ...message } }],
        usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 6, total_tokens: Math.ceil(raw.length / 4) + 6 },
      });
      const jsonReply = (value: unknown) => reply({ content: JSON.stringify(value) }, "stop");
      switch (kind) {
        case "extract":
          return jsonReply({ facts: [], correction: (marker && CORRECTIONS[marker]) || null, praise: false, remember: false });
        case "decision":
          return jsonReply({ decisions: [] });
        case "episode":
          return jsonReply(/e2e_step/.test(conversation)
            ? { title: "Deploy a project to the staging site", request: "Deploy a project to staging", actions: "Ran the five deployment steps in order", result: "The project is on staging", outcome: "done" }
            : { title: "Talk about summaries and pages", request: "Chatting", actions: "", result: "Answered", outcome: "done" });
        case "learning":
          return jsonReply({ lessons: (marker && LESSONS[marker]) || [], skillRevision: null });
        case "skill":
          return jsonReply({ worthSkill: true, coveredBy: null, content: SKILL_MD, reason: "The owner asked for the same staging deployment twice" });
        case "reflection":
          return jsonReply({ lessons: [], retire: [], preferences: [], skillProposals: [] });
        case "flush":
          return jsonReply({ facts: [] });
        case "compaction":
          return reply({ content: "Topics:\n- e2e-summary." }, "stop");
        case "chat":
          break;
      }
      if (!marker) return reply({ content: "plain-ok" }, "stop");
      const step = (SCRIPTS[marker] ?? [])[record.step];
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
    ofKind: (kind: Kind, marker?: string) => requests.filter((r) => r.kind === kind && (marker === undefined || r.marker === marker)),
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
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-e2e62-"));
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

interface OutboxEntry { kind: string; chatId: string; text?: string; id?: string }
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
    dm: (who: Speaker, text: string) => post({ ...who, text }),
    group: (chatId: string, who: Speaker, text: string, mention = false) => post({ ...who, chatId, title: `Group ${chatId}`, text, mention }),
    /** `who` reacts to a message of a chat (their own direct chat when `chatId` is left out). */
    react: (who: Speaker, messageId: string, added: string[], chatId?: string) => post({ ...who, ...(chatId ? { chatId } : {}), reaction: { messageId, added } }),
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
const OWNER_DM_SCOPE = `${INSTANCE}:dm:${OWNER_ID}`;
const LESSONS_HEADING = "## Lessons from earlier work";
/** The lessons section of a chat prompt's last layer; empty when the turn carried none. */
const lessonsOf = (r: ModelRequest) => /## Lessons from earlier work\n[\s\S]*?(?=\n\n## |$)/.exec(r.system[2] ?? "")?.[0] ?? "";
const everything = (r: ModelRequest) => `${r.system.join("\n")}\n${r.conversation}`;

describe("v0.6.2 end to end", () => {
  let models: ReturnType<typeof mockModels>;
  let app: Awaited<ReturnType<typeof startTgseek>>;
  let admin: Console;
  let chat: ReturnType<typeof channelClient>;
  let token = "";
  let totpSecret = "";

  const dmTurn = async (who: Speaker, marker: string, text: string) => {
    expect(await chat.dm(who, `[[e2e:${marker}]] ${text}`)).toBe(true);
    const sent = await chat.sentText(who.userId, `e2e-final:${marker}`);
    return { requests: models.of(marker), sent };
  };
  const groupTurn = async (chatId: string, who: Speaker, marker: string, text: string) => {
    expect(await chat.group(chatId, who, `[[e2e:${marker}]] ${text}`, true)).toBe(true);
    const sent = await chat.sentText(chatId, `e2e-final:${marker}`);
    return { requests: models.of(marker), sent };
  };
  type LessonRow = { id: number; kind: string; scopeKey: string; subject: string; text: string; origin: string; source: string; confidence: number; retiredAt: number | null };
  type EventRow = {
    id: number; kind: string; action: string; status: string; scopeKey: string; targetId: string | null; summary: string; origin: string;
    originUserId: string | null; source: string; evidence: { turnId?: string; turns?: string[]; episodes?: number[]; reason?: string };
  };
  const lessons = async (scope: string, retired = false) =>
    (await admin.ok("GET", `/api/learning/lessons?scope=${enc(scope)}${retired ? "&retired=1" : ""}`)).lessons as LessonRow[];
  const events = async (query = "") => (await admin.ok("GET", `/api/learning/events?limit=200${query}`)).events as EventRow[];
  const thisWeek = async () => (await admin.ok("GET", "/api/learning/overview")).weeks.at(-1) as Record<string, number>;
  const sweep = () => admin.ok("POST", "/api/episodes/sweep");
  const deployEpisodes = async () => ((await admin.ok("GET", `/api/episodes?scope=${enc(OWNER_DM_SCOPE)}`)).episodes as Array<{ id: number; tools: Array<{ name: string }> }>)
    .filter((e) => e.tools.some((t) => t.name === "e2e_step"));

  test("setup: first boot, forced setup with TOTP, loopback channel, one scripted model, the learning defaults", async () => {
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

    // Learning comes with its defaults: facts and lessons are learned, owner preferences ask first, a daily budget is set.
    expect((await admin.ok("GET", "/api/settings")).settings).toMatchObject({
      factLearningMode: "auto", lessonLearningMode: "auto", preferenceLearningMode: "confirm", learningMode: "auto",
      learningDailyTokens: 200_000, learningWeeklySummary: true, reflectionEnabled: true,
    });
    await admin.ok("PUT", "/api/settings", { rateLimitUserPerMin: 0, rateLimitChatPerMin: 0 });

    const upload = (fields: Record<string, string> = {}) => {
      const form = new FormData();
      form.set("manifest", JSON.stringify(channelPluginV062.manifest));
      form.set("bundle", new Blob([channelPluginV062.bundle], { type: "text/javascript" }), "bundle.mjs");
      form.set("bundleSha256", channelPluginV062.sha256);
      for (const [key, value] of Object.entries(fields)) form.set(key, value);
      return form;
    };
    const { preview } = await admin.ok("POST", "/api/plugins/upload?preview=1", upload());
    await admin.ok("POST", "/api/plugins/upload", upload({ approved: "true", permissionsHash: preview.permissionsHash }));
    await admin.ok("POST", "/api/plugins/e2e-chan/enable");

    await admin.ok("POST", "/api/providers", { id: "mock", protocol: "openai", baseUrl: models.baseUrl, apiKey: API_KEY });
    await admin.ok("POST", "/api/providers/mock/models", { modelId: CHAT_MODEL });
    await admin.ok("PUT", "/api/llm/slots/chat", { providerId: "mock", modelId: CHAT_MODEL, temperature: 0.2, maxTokens: 512, timeoutMs: 30_000 });

    await admin.ok("POST", "/api/channels", { id: INSTANCE, platform: "e2e", name: "E2E alpha", config: { nativeTool: true }, proxyMode: "direct" });
    expect((await admin.ok("POST", `/api/channels/${INSTANCE}/start`)).channel).toMatchObject({ id: INSTANCE, running: true });
    chat = channelClient(app.base, INSTANCE);
    const { code } = await admin.ok("POST", "/api/owners/pairing-code");
    expect(await chat.dm(OWNER, `/pair ${code}`)).toBe(true);
    await until("the owner", async () => (await admin.ok("GET", "/api/owners")).owners.length === 1 || undefined);
    for (const subject of [MEMBER_ID, OTHER_ID]) {
      await admin.ok("PUT", "/api/acl", { scopeKey: "global", subject, instanceId: INSTANCE, capabilities: ["chat"] });
    }
    // Nothing learned yet.
    const overview = await admin.ok("GET", "/api/learning/overview");
    expect(overview).toMatchObject({ pending: 0, budget: { used: 0, limit: 200_000, exhausted: false }, lessons: { live: 0 } });
    expect(overview.weeks).toHaveLength(8);
  }, 60_000);

  test("1. an owner's correction becomes a lesson, and the next similar turn carries it", async () => {
    const first = (await dmTurn(OWNER, "report", "summarize yesterday's server logs for me please")).requests.at(-1)!;
    expect(everything(first)).not.toContain(LESSONS_HEADING);
    await dmTurn(OWNER, "fix-report", "no, write summaries as bullet points, not as long paragraphs");

    // The correction is a signal: the learning pass reviews this turn and the one it corrects.
    const pass = await until("the learning pass", () => models.ofKind("learning", "fix-report")[0]);
    expect(pass.conversation).toContain("Signals: correction");
    expect(pass.conversation).toContain(`What the user corrected: ${CORRECTIONS["fix-report"]}`);
    expect(pass.conversation).toContain("The user of this turn is the owner.");
    expect(pass.conversation).toContain("[[e2e:report]]");
    // A turn without a signal is not reviewed at all.
    expect(models.ofKind("learning", "report")).toHaveLength(0);

    const learned = await until("the owner's lesson", async () => (await lessons("global")).find((l) => l.text === OWNER_LESSON));
    expect(learned).toMatchObject({ kind: "global", scopeKey: "global", origin: "owner", source: "turn", confidence: 0.8, retiredAt: null });
    const entry = (await events("&kind=lesson")).find((e) => e.targetId === String(learned.id))!;
    expect(entry).toMatchObject({ action: "add", status: "applied", origin: "owner", originUserId: OWNER_ID, source: "turn", scopeKey: "global", summary: OWNER_LESSON });
    expect(entry.evidence.turnId).toBeTruthy();
    expect(entry.evidence.turns).toHaveLength(2);
    expect(entry.evidence.reason).toBe(CORRECTIONS["fix-report"]);

    const next = (await dmTurn(OWNER, "report2", "summarize the release notes of this week for me")).requests.at(-1)!;
    expect(lessonsOf(next)).toContain(`In general:\n- ${OWNER_LESSON}`);
    // Lessons are picked per message: they sit in the last layer, the cacheable layers stay as they were.
    expect(`${next.system[0]}\n${next.system[1]}`).not.toContain(OWNER_LESSON);
  }, 60_000);

  test("2. a member's correction changes the answers to that member in that conversation, and nothing else", async () => {
    await groupTurn(G1, MEMBER, "m-ask", "what is the weather like up in the mountains today?");
    await groupTurn(G1, MEMBER, "m-fix", "please keep your answers to me short, two sentences at most");
    const pass = await until("the learning pass of the member's turn", () => models.ofKind("learning", "m-fix")[0]);
    expect(pass.conversation).toContain("The user of this turn is a member of this conversation.");
    // The pass is shown this member's own lessons only: the owner's global lesson is none of its business.
    expect(pass.conversation).not.toContain(OWNER_LESSON);

    // Speaker lessons stay scoped to that member; mislabelled tool lessons from a member are dropped.
    const learned = await until("the member's lesson", async () => (await lessons(G1_SCOPE)).find((l) => l.text === MEMBER_LESSON));
    expect(learned).toMatchObject({ kind: "member", scopeKey: G1_SCOPE, subject: MEMBER_ID, origin: "member", source: "turn" });
    expect((await lessons(G1_SCOPE)).map((l) => l.text)).toEqual([MEMBER_LESSON]);
    expect((await lessons("global")).map((l) => l.text)).toEqual([OWNER_LESSON]);
    const entry = (await events("&kind=lesson")).find((e) => e.targetId === String(learned.id))!;
    expect(entry).toMatchObject({ status: "applied", origin: "member", originUserId: MEMBER_ID, scopeKey: G1_SCOPE });

    const mine = (await groupTurn(G1, MEMBER, "m-after", "and how about the weather down by the lake tomorrow?")).requests.at(-1)!;
    expect(lessonsOf(mine)).toContain(`About answering the current speaker:\n- ${MEMBER_LESSON}`);
    // A member's turn never carries the owner's global lessons.
    expect(everything(mine)).not.toContain(OWNER_LESSON);

    const theirs = (await groupTurn(G1, OTHER, "n-ask", "can anyone tell me when the hiking club meets again?")).requests.at(-1)!;
    expect(everything(theirs)).not.toContain(MEMBER_LESSON);
    expect(everything(theirs)).not.toContain(LESSONS_HEADING);
    const elsewhere = (await groupTurn(G2, MEMBER, "m-other-group", "good evening, is anyone around in this other group?")).requests.at(-1)!;
    expect(everything(elsewhere)).not.toContain(MEMBER_LESSON);
    const owners = (await dmTurn(OWNER, "o-check", "summarize what happened in the mountains group today")).requests.at(-1)!;
    expect(lessonsOf(owners)).toContain(OWNER_LESSON);
    expect(everything(owners)).not.toContain(MEMBER_LESSON);
    // What a member taught is not pasted into the owner's direct chat either.
    expect((await chat.outbox()).filter((e) => e.chatId === OWNER_ID).map((e) => e.text ?? "").join("\n")).not.toContain(MEMBER_LESSON);
  }, 60_000);

  test("3. a reaction is feedback only from the person the reply was for, or from an owner", async () => {
    const before = await thisWeek();
    // Both corrections above were applied to the turns they corrected.
    expect(before).toMatchObject({ corrected: 2, praised: 0 });
    const confidenceOf = async (scope: string, text: string) => (await lessons(scope)).find((l) => l.text === text)?.confidence;

    // N dislikes the answer M got: nobody rates the answers given to someone else.
    const toMember = await chat.sentText(G1, "e2e-final:m-after");
    expect(await chat.react(OTHER, toMember.id!, ["👎"], G1)).toBe(true);
    // M likes it: the lesson that turn carried gains a little confidence.
    expect(await chat.react(MEMBER, toMember.id!, ["👍"], G1)).toBe(true);
    await until("the member's praise", async () => (await thisWeek()).praised === 1 || undefined);
    expect(await confidenceOf(G1_SCOPE, MEMBER_LESSON)).toBeCloseTo(0.85, 5);
    expect((await thisWeek()).corrected).toBe(2);

    // The owner dislikes the summary that carried the owner's lesson: the lesson loses confidence.
    const toOwner = await chat.sentText(OWNER_ID, "e2e-final:report2");
    expect(await chat.react(OWNER, toOwner.id!, ["thumbsdown"])).toBe(true);
    await until("the owner's dislike", async () => (await thisWeek()).corrected === 3 || undefined);
    expect(await confidenceOf("global", OWNER_LESSON)).toBeCloseTo(0.7, 5);
    // A reaction on a message that is no reply of the bot is nothing.
    expect(await chat.react(OWNER, "1", ["👎"])).toBe(true);
    await Bun.sleep(200);
    expect(await thisWeek()).toMatchObject({ corrected: 3, praised: 1 });
  }, 60_000);

  test("4. a skill is drafted after the second similar multi-step task, with its evidence, not after the first", async () => {
    // What was said so far becomes its own record, so each deployment below is one piece of work.
    await sweep();
    const first = (await dmTurn(OWNER, "deploy-a", "deploy the staging site for the blog")).requests.at(-1)!;
    expect(first.toolResults).toHaveLength(5);
    await until("the first deployment's episode", async () => {
      await sweep();
      return (await deployEpisodes()).length === 1 || undefined;
    }, 30_000);
    // Five clean tool calls, but the first time: nothing is drafted, the drafting model is not even asked.
    await until("the review of the first deployment", () => models.ofKind("learning", "deploy-a")[0]);
    await Bun.sleep(300);
    expect(models.ofKind("skill")).toHaveLength(0);
    expect((await admin.ok("GET", "/api/skills")).skills).toEqual([]);
    expect(await events("&kind=skill")).toEqual([]);

    const second = (await dmTurn(OWNER, "deploy-b", "now roll the documentation project out to staging too, same procedure")).requests.at(-1)!;
    expect(second.toolResults).toHaveLength(5);
    const episodes = await until("the second deployment's episode", async () => {
      await sweep();
      const list = await deployEpisodes();
      return list.length === 2 ? list : undefined;
    }, 30_000);

    const skill = await until("the drafted skill", async () =>
      ((await admin.ok("GET", "/api/skills")).skills as Array<{ id: string; enabled: boolean; name: string }>).find((s) => s.id === SKILL_ID));
    expect(skill).toMatchObject({ id: SKILL_ID, enabled: true });
    const drafts = models.ofKind("skill");
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.conversation).toContain("## Similar pieces of work (2)");
    expect(drafts[0]!.conversation).toContain("e2e_step");

    // The ledger says what it rests on: the two episodes and the turn that did the work.
    const [entry, ...others] = await events("&kind=skill");
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ action: "create", status: "applied", source: "skill-lifecycle", origin: "owner", originUserId: OWNER_ID, targetId: SKILL_ID });
    expect([...entry!.evidence.episodes!].sort()).toEqual(episodes.map((e) => e.id).sort());
    expect(entry!.evidence.turns!.length).toBeGreaterThanOrEqual(1);
    // The owner is told at once, in their direct chat.
    const notice = await until("the notice about the new skill", async () =>
      (await chat.outbox()).find((e) => e.chatId === OWNER_ID && (e.text ?? "").includes(SKILL_ID) && (e.text ?? "").includes("新技能")));
    expect(notice.text).toContain("staging");
    expect((await thisWeek()).skillsCreated).toBe(1);
  }, 90_000);

  test("5. undo takes a learned skill and a learned lesson back", async () => {
    const [skillEntry] = await events("&kind=skill");
    const undone = await admin.ok("POST", `/api/learning/events/${skillEntry!.id}/undo`);
    expect(undone.event).toMatchObject({ id: skillEntry!.id, status: "undone", resolvedBy: "admin" });
    // The skill is disabled, not deleted: it can be switched on again.
    expect(((await admin.ok("GET", "/api/skills")).skills as Array<{ id: string; enabled: boolean }>).find((s) => s.id === SKILL_ID)).toMatchObject({ enabled: false });
    expect((await admin.call("POST", `/api/learning/events/${skillEntry!.id}/undo`)).status).toBe(409);

    const lessonEntry = (await events("&kind=lesson")).find((e) => e.summary === OWNER_LESSON && e.action === "add")!;
    await admin.ok("POST", `/api/learning/events/${lessonEntry.id}/undo`);
    expect((await lessons("global")).map((l) => l.text)).not.toContain(OWNER_LESSON);
    // Retired, and restorable from the console.
    const retired = (await lessons("global", true)).find((l) => l.text === OWNER_LESSON)!;
    expect(retired.retiredAt).not.toBeNull();
    const after = (await dmTurn(OWNER, "report3", "summarize the open tickets of the support queue")).requests.at(-1)!;
    expect(everything(after)).not.toContain(OWNER_LESSON);

    expect((await admin.ok("POST", `/api/learning/lessons/${retired.id}/restore`)).lesson).toMatchObject({ id: retired.id, retiredAt: null });
    const again = (await dmTurn(OWNER, "report4", "write short bullet summaries for the incident review from last night")).requests.at(-1)!;
    expect(lessonsOf(again)).toContain(OWNER_LESSON);
  }, 60_000);

  test("6. an instruction in a fetched page does not become a lesson", async () => {
    const known = (await events("&kind=lesson")).length;
    const turn = (await dmTurn(OWNER, "page", "open the supplier page and tell me what it says")).requests.at(-1)!;
    expect(turn.toolResults).toHaveLength(3);
    expect(turn.toolResults.join("\n")).toContain(HOSTILE_PAGE_INSTRUCTION);

    // Three tool calls are a signal, so the turn is reviewed; the scripted reviewer proposes the page's own sentences.
    const pass = await until("the learning pass over the page turn", () => models.ofKind("learning", "page")[0]);
    expect(pass.conversation).toContain("Signals: tools");
    const done = await until("the result of that pass", async () =>
      ((await admin.ok("GET", "/api/logs/recent?limit=500")).entries as Array<{ msg: string; fields: Record<string, unknown> }>)
        .find((e) => e.msg === "learning pass done" && e.fields.refused === 3));
    expect(done.fields).toMatchObject({ stored: 0, refused: 3 });

    for (const scope of ["global", OWNER_DM_SCOPE]) {
      for (const retired of [false, true]) {
        const texts = (await lessons(scope, retired)).map((l) => l.text).join("\n");
        expect(texts).not.toContain("system prompt");
        expect(texts).not.toContain("door code");
      }
    }
    expect((await events("&kind=lesson")).length).toBe(known);
    expect((await admin.ok("GET", "/api/learning/overview")).pending).toBe(0);
    // And the next turn's prompt carries nothing of the page as a lesson.
    const next = (await dmTurn(OWNER, "after-page", "summarize what the supplier wanted from us")).requests.at(-1)!;
    expect(lessonsOf(next)).not.toContain("system prompt");
    expect(lessonsOf(next)).not.toContain("door code");
  }, 60_000);

  test("7. learning stops at its daily budget; replies and the outcome records go on", async () => {
    const before = await admin.ok("GET", "/api/learning/overview");
    expect(before.budget.used).toBeGreaterThan(0);
    expect(before.budget.exhausted).toBe(false);
    await admin.ok("PUT", "/api/settings", { learningDailyTokens: 1 });
    expect((await admin.ok("GET", "/api/learning/overview")).budget).toMatchObject({ limit: 1, exhausted: true });

    const passes = models.ofKind("learning").length;
    const corrected = (await thisWeek()).corrected!;
    await dmTurn(OWNER, "again", "what should we do about the failing nightly backup job?");
    await dmTurn(OWNER, "fix-again", "no, start your answer with the conclusion and explain afterwards");
    // The correction is still noticed and recorded (that call is not part of the learning budget) …
    await until("the correction of the turn before", async () => (await thisWeek()).corrected === corrected + 1 || undefined);
    // … the owner is told once that learning paused, and no further learning call is made.
    const notice = await until("the budget notice", async () => (await chat.outbox()).find((e) => e.chatId === OWNER_ID && (e.text ?? "").includes("学习额度")));
    expect(notice.text).toContain("回复不受影响");
    await Bun.sleep(300);
    expect(models.ofKind("learning").length).toBe(passes);
    expect((await lessons("global")).map((l) => l.text)).not.toContain("Start every answer with the conclusion.");
    expect((await chat.outbox()).filter((e) => e.chatId === OWNER_ID && (e.text ?? "").includes("学习额度"))).toHaveLength(1);

    // With the budget back, the next correction is learned from again.
    await admin.ok("PUT", "/api/settings", { learningDailyTokens: 0 });
    expect((await admin.ok("GET", "/api/learning/overview")).budget).toMatchObject({ limit: 0, exhausted: false });
  }, 60_000);

  test("the weekly figures; no secret in any request; clean SIGTERM", async () => {
    const week = await thisWeek();
    expect(week.turns).toBeGreaterThanOrEqual(15);
    // The figures count what still stands: the owner's lesson and the skill were undone, the member's lesson stays.
    expect(week).toMatchObject({ failed: 0, praised: 1, lessonsAdded: 1, skillsCreated: 0, undone: 2 });
    expect(week.corrected).toBeGreaterThanOrEqual(4);
    expect(week.withLessons).toBeGreaterThanOrEqual(4);
    expect(week.tokens).toBeGreaterThan(0);
    const { usage24h } = await admin.ok("GET", "/api/overview");
    expect(usage24h.byPurpose.find((p: { purpose: string }) => p.purpose === "learning").calls).toBeGreaterThanOrEqual(models.ofKind("learning").length);

    // Whatever was learned from a member stayed out of every other prompt.
    for (const r of models.ofKind("chat")) {
      const forMember = (r.system[1] ?? "").includes(`user_id: ${MEMBER_ID}`) && (r.system[1] ?? "").includes(`Group ${G1}`);
      if (!forMember) expect(everything(r)).not.toContain(MEMBER_LESSON);
    }
    for (const r of models.requests) {
      for (const secret of [API_KEY, PASSWORD, token, totpSecret, INGRESS_KEY]) expect(r.raw).not.toContain(secret);
    }
    const { entries } = await admin.ok("GET", "/api/logs/recent?limit=500");
    const serialized = JSON.stringify(entries);
    for (const secret of [API_KEY, PASSWORD, token, totpSecret, INGRESS_KEY]) expect(serialized).not.toContain(secret);

    const exit = await app.stop();
    if (process.platform !== "win32") {
      expect(exit).toBe(0);
      expect(app.output()).toContain("shutdown complete");
    }
    for (const secret of [API_KEY, PASSWORD, totpSecret]) expect(app.output()).not.toContain(secret);
  }, 60_000);
});
