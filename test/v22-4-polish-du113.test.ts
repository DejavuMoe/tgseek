/**
 * v0.6.22 V22-4: the denial correction for the core group (DU-113) and the v0.6.21 reviewer nits: `context_inspect`
 * reads the host's active plugins, a plugin media backend needs a trusted conversation, and a failed background task
 * never reports back an empty message.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { z } from "zod";
import { BackgroundTaskManager } from "../src/agent/background";
import { InboundPipeline } from "../src/agent/inbound";
import { createSnapshotFor } from "../src/agent/wiring";
import { AuthService, OwnerDirectory } from "../src/auth";
import { setDefaultLocale } from "../src/i18n";
import { LlmRegistry } from "../src/llm/registry";
import { MultimodalClient } from "../src/llm/multimodal";
import { PluginMediaProviders } from "../src/llm/plugin-media";
import type { LlmClient } from "../src/llm/types";
import { PrivacyGuard } from "../src/privacy";
import { SLOT_DEFAULTS } from "../src/config";
import { scopeFromKey, type Capability } from "../src/scope";
import { RuntimeSettings } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import { ToolExecutor } from "../src/tools/executor";
import { JOB_FINISH_TOOL } from "../src/tools/job-finish";
import { createContextInspectTool } from "../src/tools/inspect";
import { mediaGenerateSpeech } from "../src/tools/media";
import { defineTool, ToolError, type ToolContext, type ToolServices } from "../src/tools/types";
import { runAgentLoop, type ToolRunner } from "../src/llm/agent-loop";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, inbound, makePort, makeServices, OWNER_ID, silentLog, toolCtx } from "./helpers";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  setDefaultLocale("zh-CN");
});

// ---------------------------------------------------------------------------
// DU-113: the core group
// ---------------------------------------------------------------------------

const stub = (name: string, anyOf: readonly Capability[] = ["chat"]) =>
  defineTool({ name, description: name, schema: z.object({}), anyOf, scopes: ["dm", "chat", "channel"], readOnly: true, execute: async () => ({}) });

const CORE_TOOLS = ["web_search", "memory_search", "memory_save", "context_inspect", "kb_search", "chat_history_search"];

function denialWorld(names: readonly string[] = CORE_TOOLS, withheld: readonly string[] = []) {
  const executor = new ToolExecutor([...names.map((name) => stub(name)), ...withheld.map((name) => stub(name, ["mod"]))], silentLog);
  const ctx = {
    caller: { id: "7", displayName: "u7", caps: new Set<Capability>(["chat"]), isOwner: false },
    scope: scopeFromKey(GROUP_SCOPE),
    chatTitle: "",
    isOwnerDm: false,
    services: {} as ToolServices,
    log: silentLog,
  } satisfies ToolContext;
  return { executor, ctx };
}

/** The correction both runner shapes give: with and without a lane (a lane defers large tool sets; these are small). */
function corrections(w: ReturnType<typeof denialWorld>, reply: string, request: string, called: string[] = []) {
  const plain = w.executor.runner(w.ctx).correctDenial!(reply, request, new Set(called));
  const lane = w.executor.runner(w.ctx, undefined, { lane: `du113-${Math.random()}` }).correctDenial!(reply, request, new Set(called));
  expect(lane?.tools ?? null).toEqual(plain?.tools ?? null);
  return plain;
}

describe("DU-113: a reply that denies a core tool the caller is offered goes back once", () => {
  test("web search: English and Chinese claims name web_search", () => {
    const w = denialWorld();
    for (const reply of [
      "I don't have web search, so I can't look that up.",
      "Sorry, I can't search the web from here.",
      "I'm unable to browse the internet in this conversation.",
      "我无法联网搜索，所以没法告诉你今天的新闻。",
      "抱歉，我没有搜索工具可以用。",
    ]) {
      const fix = corrections(w, reply, "what happened in the news today?");
      expect([reply, fix?.tools]).toEqual([reply, ["web_search"]]);
      expect(fix!.groups).toEqual(["core"]);
      expect(fix!.notice).toContain("web_search");
    }
  });

  test("memory: a claim of having no memory tools or no way to remember names both memory tools", () => {
    const w = denialWorld();
    for (const reply of [
      "I don't have memory tools, so I can't keep that.",
      "I cannot remember things between conversations.",
      "I have no persistent memory here.",
      "我没有记忆功能，无法记住这些。",
      "我无法记住对话内容。",
    ]) {
      const fix = corrections(w, reply, "remember that I like tea");
      expect([reply, fix?.tools]).toEqual([reply, ["memory_search", "memory_save"]]);
    }
  });

  test("self-inspection, the knowledge base and the chat history have their own claims", () => {
    const w = denialWorld();
    expect(corrections(w, "I can't check my own capabilities.", "what can you do?")?.tools).toEqual(["context_inspect"]);
    expect(corrections(w, "I don't know what tools I have available.", "what can you do?")?.tools).toEqual(["context_inspect"]);
    expect(corrections(w, "我无法检查自己的工具和权限。", "你能做什么？")?.tools).toEqual(["context_inspect"]);
    expect(corrections(w, "I can't search the knowledge base.", "find the onboarding doc")?.tools).toEqual(["kb_search"]);
    expect(corrections(w, "我没办法搜索知识库。", "找一下入职文档")?.tools).toEqual(["kb_search"]);
    expect(corrections(w, "I can't see earlier messages in this chat.", "what did Bob say yesterday?")?.tools).toEqual(["chat_history_search"]);
    expect(corrections(w, "我没有权限查看聊天记录。", "昨天 Bob 说了什么？")?.tools).toEqual(["chat_history_search"]);
  });

  test("a claim about a tool the caller is not offered grants nothing and triggers nothing", () => {
    // web_search is not registered for this caller's lane (unconfigured), and a moderator-only one is withheld.
    const unconfigured = denialWorld(CORE_TOOLS.filter((name) => name !== "web_search"));
    expect(corrections(unconfigured, "I don't have web search, so I can't look that up.", "news?")).toBeNull();
    expect(corrections(unconfigured, "我无法联网搜索。", "新闻？")).toBeNull();
    const withheld = denialWorld(CORE_TOOLS.filter((name) => name !== "web_search"), ["web_search"]);
    expect(withheld.executor.visibleNames(withheld.ctx)).not.toContain("web_search");
    expect(corrections(withheld, "I can't search the web.", "news?")).toBeNull();
    // A job's frozen tool list is respected too: a tool outside it is not named.
    const full = denialWorld();
    const frozen = full.executor.runner(full.ctx, new Set(["memory_save", "memory_search"]));
    expect(frozen.correctDenial!("I can't search the web.", "news?", new Set())).toBeNull();
    expect(frozen.correctDenial!("I don't have memory tools.", "remember", new Set())?.tools).toEqual(["memory_search", "memory_save"]);
  });

  test("a turn that already used a tool of that kind is not corrected for it", () => {
    const w = denialWorld();
    expect(corrections(w, "I don't have web search, so I can't look that up.", "news?", ["web_search"])).toBeNull();
    // Another tool of the kind counts as well: fetching a page showed the model it had the web.
    const withFetch = denialWorld([...CORE_TOOLS, "web_fetch_clean"]);
    expect(corrections(withFetch, "I can't search the web.", "news?", ["web_fetch_clean"])).toBeNull();
    // Only the kind that was used is skipped; another denied kind in the same reply still goes back.
    const both = corrections(w, "I don't have web search. I also cannot remember things between conversations.", "news?", ["memory_save"]);
    expect(both?.tools).toEqual(["web_search"]);
  });

  test("a statement about a result, or an ordinary sentence, is not a denial", () => {
    const w = denialWorld();
    for (const reply of [
      "I searched the web and found no results for that.",
      "The web search returned nothing useful.",
      "I searched the knowledge base and found nothing about it.",
      "I don't have any documents about that in the knowledge base.",
      "I don't have any memories about that.",
      "I don't have a memory of that conversation.",
      "I can't remember the exact date of that event.",
      "I can't check the permissions of your server from here.",
      "我搜索了网络，但没有找到结果。",
      "我没有找到相关的聊天记录。",
      "Here is the summary you asked for.",
    ]) {
      expect([reply, corrections(w, reply, "anything")]).toEqual([reply, null]);
    }
  });
});

// A caller with more than DEFER_ABOVE tools: the memory, knowledge and history groups start deferred behind tool_load.
const DEFERRED_GROUP_TOOLS: Record<string, string[]> = {
  memory: ["memory_list", "memory_update", "memory_delete", "session_forget"],
  knowledge: ["kb_list", "kb_read", "kb_write", "kb_import", "kb_share"],
  history: ["chat_lookup", "chat_history_query", "chat_history_export"],
};

function deferredWorld() {
  const fillers = Array.from({ length: 20 }, (_, i) => `filler_tool_${i}`);
  const names = [...CORE_TOOLS, ...fillers, ...Object.values(DEFERRED_GROUP_TOOLS).flat()];
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const { port } = makePort(repos);
  const executor = new ToolExecutor(names.map((name) => stub(name)), silentLog);
  const services = makeServices(repos, port, { tools: executor });
  const ctx = toolCtx(services, { callerId: "7", scopeKey: GROUP_SCOPE, caps: ["chat"], isOwner: false });
  let lane = 0;
  const runner = () => executor.runner(ctx, undefined, { lane: `du113-deferred-${lane++}` });
  return { executor, ctx, runner };
}

const toolCall = (name: string) => ({ id: `c-${name}`, name, argumentsJson: "{}" });

describe("DU-113: one kind is corrected once, across its core tools and its deferred group", () => {
  const cases: Array<{ used: string; reply: string; request: string; group: string; sibling: string }> = [
    { used: "memory_search", reply: "I don't have memory tools.", request: "do you remember my memory settings?", group: "memory", sibling: "memory_list" },
    { used: "kb_search", reply: "I don't have a tool to search the knowledge base.", request: "look in the knowledge base", group: "knowledge", sibling: "kb_list" },
    { used: "chat_history_search", reply: "I don't have tools to read the chat history.", request: "what is in the chat history?", group: "history", sibling: "chat_history_query" },
  ];

  for (const c of cases) {
    test(`${c.used} ran, then the reply denies the kind: no correction and the ${c.group} group stays deferred`, async () => {
      const w = deferredWorld();
      const runner = w.runner();
      // The group really starts deferred: its tools are not in the first request.
      expect(runner.definitions().map((d) => d.name)).not.toContain(c.sibling);
      const llm = new FakeLlm((_p, n) => (n === 0 ? { toolCalls: [toolCall(c.used)] } : { text: c.reply }));
      const res = await runAgentLoop(llm, {
        purpose: "chat", slot: "chat", sessionKey: `s-${c.used}`, request: c.request,
        messages: [{ role: "user", content: c.request }], tools: runner,
      });
      expect(res.denialCorrected).toBeUndefined();
      expect(res.llmCalls).toBe(2);
      expect(runner.definitions().map((d) => d.name)).not.toContain(c.sibling);
    });

    test(`${c.used} not used: the same denial is corrected once and may attach the ${c.group} group`, async () => {
      const w = deferredWorld();
      const runner = w.runner();
      const llm = new FakeLlm((_p, n) => (n === 0 ? { text: c.reply } : { text: "Done." }));
      const res = await runAgentLoop(llm, {
        purpose: "chat", slot: "chat", sessionKey: `s2-${c.used}`, request: c.request,
        messages: [{ role: "user", content: c.request }], tools: runner,
      });
      expect(res.denialCorrected).toBe(true);
      expect(res.llmCalls).toBe(2);
    });
  }

  test("a tool of the deferred group that ran silences both its core kind and the group", () => {
    const w = deferredWorld();
    const denial = (reply: string, request: string, called: string[]) => w.runner().correctDenial!(reply, request, new Set(called));
    // The knowledge group: kb_write, kb_import and kb_share each silence the kb_search denial.
    for (const used of ["kb_write", "kb_import", "kb_share", "kb_list", "kb_read"]) {
      expect([used, denial("I can't search the knowledge base.", "look in the knowledge base", [used])]).toEqual([used, null]);
    }
    expect(denial("I can't search the knowledge base.", "look in the knowledge base", [])?.tools).toContain("kb_search");
    // The history group: an export silences the chat history denial.
    for (const used of ["chat_history_export", "chat_history_query", "chat_lookup"]) {
      expect([used, denial("I can't see earlier messages in this chat.", "what did Bob say in the chat history?", [used])]).toEqual([used, null]);
    }
    // The memory group: session_forget (and the rest) silence the memory denial.
    for (const used of ["session_forget", "memory_list", "memory_update", "memory_delete", "memory_profile", "session_search"]) {
      expect([used, denial("I don't have memory tools.", "do you remember my memory settings?", [used])]).toEqual([used, null]);
    }
    // Another kind's tool does not silence this one.
    expect(denial("I can't search the knowledge base.", "look in the knowledge base", ["memory_search"])?.tools).toContain("kb_search");
  });
});

// A real owner in a group, with every registered tool (admin, moderation, sandbox, memory, knowledge, history, ...).
function ownerWorld() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const { port } = makePort(repos);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { tools: executor });
  const ctx = toolCtx(services, { callerId: OWNER_ID, scopeKey: GROUP_SCOPE });
  expect(ctx.caller.isOwner).toBe(true);
  let n = 0;
  const lane = () => `du113-owner-${n++}`;
  const offered = executor.explain(ctx, undefined, { lane: lane() });
  const deferredTools = (group: string) => offered.deferred.find((item) => item.group === group)?.tools ?? [];
  // The groups the scenarios rely on start deferred behind tool_load.
  expect(executor.visibleSpecs(ctx).length).toBeGreaterThan(24);
  expect(deferredTools("memory").length).toBeGreaterThan(0);
  expect(deferredTools("admin").length).toBeGreaterThan(0);

  /** One turn through the real loop: the tools `calls` run (no side effects), then the reply, then a clean answer. */
  async function turn(shape: "lane" | "plain", request: string, calls: string[], reply: string) {
    const base = shape === "lane" ? executor.runner(ctx, undefined, { lane: lane() }) : executor.runner(ctx);
    const runner: ToolRunner = {
      definitions: () => base.definitions(),
      readOnly: (name) => base.readOnly?.(name) ?? false,
      correctDenial: (r, q, called) => base.correctDenial!(r, q, called),
      run: async () => ({ content: "{}", isError: false }),
    };
    const llm = new FakeLlm((_p, i) => {
      if (calls.length) {
        if (i === 0) return { toolCalls: calls.map(toolCall) };
        return i === 1 ? { text: reply } : { text: "Done." };
      }
      return i === 0 ? { text: reply } : { text: "Done." };
    });
    const res = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: `s-${Math.random()}`, request, messages: [{ role: "user", content: request }], tools: runner });
    const names = base.definitions().map((d) => d.name);
    const notice = res.denialCorrected ? String(llm.calls.at(-1)!.messages.at(-1)!.content) : "";
    return { res, names, notice };
  }
  return { turn, deferredTools };
}

describe("DU-113: only what the reply denies decides the groups, never a word of the request", () => {
  const REQUEST = "do you remember my memory settings?";

  for (const shape of ["lane", "plain"] as const) {
    test(`${shape} runner: memory_search ran and the reply denies memory tools: no correction, admin not attached`, async () => {
      const w = ownerWorld();
      const { res, names } = await w.turn(shape, REQUEST, ["memory_search"], "I don't have memory tools.");
      expect(res.denialCorrected).toBeUndefined();
      expect(res.llmCalls).toBe(2);
      if (shape === "lane") for (const tool of w.deferredTools("admin")) expect(names).not.toContain(tool);
    });

    test(`${shape} runner: a second denial in the same reply is kept while the used kind is skipped`, async () => {
      const w = ownerWorld();
      const { res, notice } = await w.turn(shape, REQUEST, ["memory_search"], "I don't have memory tools and I can't change settings.");
      expect(res.denialCorrected).toBe(true);
      expect(res.llmCalls).toBe(3);
      expect(w.deferredTools("admin").some((tool) => notice.includes(tool))).toBe(true);
      expect(w.deferredTools("memory").some((tool) => notice.includes(tool))).toBe(false);
    });

    // A second denial in its own sentence (a full stop, a line break or a Chinese one) is kept too.
    for (const reply of [
      "I don't have memory tools. I can't change settings.",
      "I don't have memory tools.\nI can't change settings.",
      "我没有记忆工具。我也无法修改设置。",
    ]) {
      test(`${shape} runner: a second denial in its own sentence is kept: ${JSON.stringify(reply)}`, async () => {
        const w = ownerWorld();
        const { res, notice } = await w.turn(shape, REQUEST, ["memory_search"], reply);
        expect(res.denialCorrected).toBe(true);
        expect(res.llmCalls).toBe(3);
        expect(w.deferredTools("admin").some((tool) => notice.includes(tool))).toBe(true);
        expect(w.deferredTools("memory").some((tool) => notice.includes(tool))).toBe(false);
      });
    }

    test(`${shape} runner: a sentence that only reports a result never revives a group`, async () => {
      const w = ownerWorld();
      const { res } = await w.turn(shape, REQUEST, ["memory_search"], "I searched and found nothing about settings. I don't have memory tools.");
      expect(res.denialCorrected).toBeUndefined();
      expect(res.llmCalls).toBe(2);
    });

    test(`${shape} runner: a generic denial still falls back to what the request is about`, async () => {
      const w = ownerWorld();
      const { res, notice } = await w.turn(shape, "change my settings", [], "Sorry, I don't have tools for that.");
      expect(res.denialCorrected).toBe(true);
      expect(res.llmCalls).toBe(2);
      expect(w.deferredTools("admin").some((tool) => notice.includes(tool))).toBe(true);
    });
  }
});

// ---------------------------------------------------------------------------
// context_inspect: the host's own answer for enabled plugins
// ---------------------------------------------------------------------------

function inspectWorld(enabledPluginsFor?: (scopeKey: string) => string[]) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const { port } = makePort(repos);
  const executor = createToolExecutor(silentLog);
  executor.register(createContextInspectTool({
    executor,
    skills: { activeFor: () => [] },
    sandbox: () => ({ available: false, isOwner: false, networkAllowed: false, timeoutMaxSec: 0, mountEnabled: false }),
  }));
  const services = makeServices(repos, port, { tools: executor, ...(enabledPluginsFor ? { enabledPluginsFor } : {}) });
  const run = async (scopeKey = GROUP_SCOPE) => {
    const spec = executor.specs().find((s) => s.name === "context_inspect")!;
    const out = (await spec.execute(spec.schema.parse({ section: "runtime" }), toolCtx(services, { callerId: "2000", scopeKey, isOwner: false }))) as { runtime: { enabledPlugins: string[] } };
    return out.runtime.enabledPlugins;
  };
  return { repos, run };
}

describe("context_inspect enabledPlugins", () => {
  test("uses the host's answer for the trusted conversation: no stale rows, default-on plugins included", async () => {
    const asked: string[] = [];
    const w = inspectWorld((scopeKey) => {
      asked.push(scopeKey);
      return scopeKey === GROUP_SCOPE ? ["default-on-observer", "tool-plugin"] : [];
    });
    // A stale row of a plugin that is no longer installed or active, and one switched on elsewhere.
    w.repos.pluginScopes.set("uninstalled-plugin", GROUP_SCOPE, true, OWNER_ID);
    w.repos.pluginScopes.set("elsewhere", groupScope("-100999"), true, OWNER_ID);
    expect(await w.run()).toEqual(["default-on-observer", "tool-plugin"]);
    expect(asked).toEqual([GROUP_SCOPE]);
  });

  test("without the host's answer (a minimal setup) the scope table is read as before", async () => {
    const w = inspectWorld();
    w.repos.pluginScopes.set("observer-plugin", GROUP_SCOPE, true, OWNER_ID);
    w.repos.pluginScopes.set("off-plugin", GROUP_SCOPE, false, OWNER_ID);
    expect(await w.run()).toEqual(["observer-plugin"]);
  });
});

// ---------------------------------------------------------------------------
// MultimodalClient: plugin backends need a trusted conversation
// ---------------------------------------------------------------------------

const ON = GROUP_SCOPE;
const OFF = groupScope("-100777");
const MP3 = Uint8Array.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);

function mediaWorld(withStt = false) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  let calls = 0;
  const plugins = new PluginMediaProviders();
  const backend = { id: "edge", name: "Voice box", enabledIn: (scopeKey: string) => scopeKey === ON };
  if (withStt) plugins.register("stt", "voice-box", { ...backend, call: async () => ({ text: "hello" }) });
  plugins.register("tts", "voice-box", {
    ...backend,
    call: async () => {
      calls++;
      return { bytes: MP3, mime: "audio/mpeg", format: "mp3" };
    },
  });
  const llm = new LlmRegistry(repos, silentLog);
  const multimodal = new MultimodalClient(llm, repos, undefined, {
    plugins,
    pluginFor: (kind) => (kind === "tts" || (withStt && kind === "stt") ? "voice-box" : null),
  });
  return { repos, multimodal, calls: () => calls };
}

describe("MultimodalClient plugin backends", () => {
  test("a call without a trusted conversation scope is refused and the plugin never runs", async () => {
    const w = mediaWorld();
    for (const opts of [{}, { subject: {} }, { subject: { scopeKey: null } }, { subject: { scopeKey: "" } }]) {
      const err = await w.multimodal.synthesize("hello", opts as never).catch((e: unknown) => e) as ToolError;
      expect(err).toBeInstanceOf(ToolError);
      expect(err.msg?.key).toBe("llm.media.providerUnavailable");
    }
    expect(w.calls()).toBe(0);
    const stt = await w.multimodal.transcribe(Uint8Array.from([1, 2, 3]), {}).catch((e: unknown) => e);
    // No plugin is chosen for stt: the slot is unconfigured and nothing runs.
    expect(stt).toBeNull();
    // With a conversation where the plugin is on, the same call works.
    expect(await w.multimodal.synthesize("hello", { subject: { scopeKey: ON } })).toMatchObject({ mime: "audio/mpeg", extension: "mp3" });
    expect(w.calls()).toBe(1);
    // Where it is switched off it is refused.
    const off = await w.multimodal.synthesize("hello", { subject: { scopeKey: OFF } }).catch((e: unknown) => e) as ToolError;
    expect(off.msg?.key).toBe("llm.media.providerUnavailable");
    expect(w.calls()).toBe(1);
  });

  test("the operator's own connection test of a plugin slot still runs without a conversation", async () => {
    const w = mediaWorld();
    expect((await w.multimodal.probe("tts")).ok).toBe(true);
    expect(w.calls()).toBe(1);
  });

  test("configured(slot, scopeKey) does not report a plugin that is switched off in that conversation", () => {
    const w = mediaWorld();
    expect(w.multimodal.configured("tts")).toBe(true);
    expect(w.multimodal.configured("tts", ON)).toBe(true);
    expect(w.multimodal.configured("tts", OFF)).toBe(false);
  });

  test("the runtime snapshot lists speech only where the selected plugin is on", () => {
    const { repos, multimodal } = mediaWorld();
    const snapshot = createSnapshotFor({
      settings: new RuntimeSettings(repos.settings), multimodal, sandbox: { canUse: () => false },
      vault: { configured: false }, playbooks: { list: () => [] }, goals: { store: repos.goals },
      background: { list: () => [] }, kb: { list: () => [] }, activePlugins: () => 1,
      kbIndex: { readableFor: (scopeKey) => ({ scopeKey, globalPaths: [] }), mayRead: () => false },
    });
    const caller = { id: OWNER_ID, isOwner: true, caps: new Set<Capability>() };
    const render = (key: string) => snapshot({ scope: scopeFromKey(key), caller, isOwnerDm: false });
    expect(render(ON)).toContain("Multimodal slots: tts");
    expect(render(OFF)).toContain("Multimodal slots: none configured");
  });

  test("a disabled voice plugin cannot wake a turn, load audio or start a voice reply", async () => {
    const { repos, multimodal } = mediaWorld(true);
    const { port, fake, channels } = makePort(repos);
    fake.port.sendMedia = async () => "900";
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { channels, multimodal, tools: executor });
    const { admins, timeZone } = services;
    const auth = new AuthService(repos.acl, admins, new OwnerDirectory(repos.owners));
    const tasks = new TaskTracker();
    const llm = new FakeLlm(() => ({ text: "Hello!" }));
    const noop = async () => {};
    const pipeline = new InboundPipeline({
      repos, port, llm, auth, admins, executor, services, tasks, timeZone, log: silentLog,
      shutdown: new AbortController().signal, compactor: null,
      verification: { startMemberVerification: noop, startJoinRequestVerification: noop, cancelOnLeave: noop, handleAnswer: noop },
    });
    const load = mock(async () => MP3);
    const speak = spyOn(multimodal, "synthesize");
    const send = async (key: string, text: string) => {
      const message = inbound({ chatId: scopeFromKey(key).chatId, text, mentionsSelf: true, kind: "media",
        attachments: [{ kind: "voice", mime: "audio/mpeg", load }] });
      repos.settings.ensureChat({ ...message, title: message.chatTitle });
      repos.settings.updateChatConfig(key, { voiceReply: "always" });
      await pipeline.handle({ type: "message", message });
      expect(await tasks.idle(5_000)).toBe(true);
    };
    await send(OFF, "");
    expect(llm.calls).toHaveLength(0);
    await send(OFF, "Hello");
    expect(llm.calls).toHaveLength(1);
    expect(load).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    await send(ON, "");
    expect(load).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledTimes(1);
  });

  test("a running chosen plugin overrides the slot's model: configured, the tool and the call agree where it is off", async () => {
    const w = mediaWorld();
    // Both a plugin and a speech model are configured; the plugin is chosen and switched off in OFF.
    w.repos.providers.upsert({ id: "speech", protocol: "openai", baseUrl: "https://speech.example/v1", apiKey: "sk-speech-12345678", extraHeaders: {}, enabled: true });
    w.repos.providers.assignSlot({ slot: "tts", providerId: "speech", modelId: "tts-1", ...SLOT_DEFAULTS.tts });
    const refused = await w.multimodal.synthesize("hi", { subject: { scopeKey: OFF } }).catch((e: unknown) => e) as ToolError;
    expect(refused.msg?.key).toBe("llm.media.providerUnavailable");
    expect(w.multimodal.configured("tts", OFF)).toBe(false);
    expect(w.multimodal.configured("tts", ON)).toBe(true);
    expect(w.multimodal.configured("tts")).toBe(true);

    const { port } = makePort(w.repos);
    const services = { ...makeServices(w.repos, port, { multimodal: w.multimodal }), port: { supports: () => true } as unknown as ToolServices["port"] };
    const ctxFor = (scopeKey: string) => toolCtx(services, { callerId: "2000", scopeKey, isOwner: false });
    expect(mediaGenerateSpeech.visible!(ctxFor(OFF))).toBe(false);
    expect(mediaGenerateSpeech.visible!(ctxFor(ON))).toBe(true);
    // Without a chosen plugin the slot's own model decides.
    const modelOnly = new MultimodalClient(new LlmRegistry(w.repos, silentLog), w.repos);
    expect(modelOnly.configured("tts", OFF)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// BackgroundTaskManager: a failed task never reports an empty message
// ---------------------------------------------------------------------------

describe("background task failure message", () => {
  test("job_finish fail without a reason and without a reply still reports the fixed failure text", async () => {
    setDefaultLocale("en");
    const repos = freshRepos();
    repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "code"], "owner");
    const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
    const { port, fake } = makePort(repos, undefined, privacy);
    const executor = createToolExecutor(silentLog);
    const llm: LlmClient = {
      generate: async (req) => (req.messages.at(-1)!.role === "tool"
        ? { text: "", toolCalls: [], latencyMs: 0 }
        : { text: "", toolCalls: [{ id: "jf", name: JOB_FINISH_TOOL, argumentsJson: JSON.stringify({ status: "fail" }) }], latencyMs: 0 }),
    };
    const background = new BackgroundTaskManager({ llm, port, executor, privacy, log: silentLog });
    const services = makeServices(repos, port, { background, privacy, tools: executor });
    cleanup.push(() => repos.db.close(), () => background.drain(1_000));
    const ctx = toolCtx(services, { callerId: "7", scopeKey: GROUP_SCOPE, caps: ["chat", "code"] });

    const started = await executor.execute({ id: "s", name: "spawn_background_task", argumentsJson: JSON.stringify({ title: "Research", instruction: "Check the facts." }) }, ctx);
    expect(started.isError).toBe(false);
    const id = (JSON.parse(started.content) as { taskId: string }).taskId;
    const deadline = Date.now() + 2_000;
    while (!background.get(id)?.finishedAt && Date.now() < deadline) await Bun.sleep(2);
    const task = background.get(id)!;
    expect(task.status).toBe("failed");
    expect(task.error).toBeTruthy();

    const sent = fake.callsOf("send");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.args[0]).toBe(GROUP_ID);
    const text = String((sent[0]!.args[1] as { text: string }).text);
    expect(text).toContain("The task failed.");
    // The message is the heading, the task and the fixed text: never nothing after the title.
    expect(text.trim().endsWith("</b>")).toBe(false);
  });
});
