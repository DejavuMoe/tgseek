import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { ChannelUnsupportedError, MAX_MEDIA_BYTES, OutboundValidationError } from "../src/channels/action-port";
import { ChannelDriverRegistry, composeChannelAdapter, type DriverRegistration } from "../src/channels/drivers";
import { ChannelManager } from "../src/channels/manager";
import { ChannelRegistry } from "../src/channels/registry";
import type { ChannelPort, OutboundMedia, OutboundPoll } from "../src/channels/types";
import { storedAttachments } from "../src/agent/inbound";
import { createKernel, PluginManager } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import type { Capability } from "../src/scope";
import { ChannelToolResult, defineChannelDriver, defineChannelTool, definePlugin, PluginPermissionError, type ChannelToolSpec, type ToolContext as PluginToolContext } from "../src/sdk";
import { toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import { ToolExecutor } from "../src/tools/executor";
import type { ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, makePort, makeServices, OWNER_DM, silentLog, TEST_KEY, toolCtx } from "./helpers";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const CAPABILITIES = {
  richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: false, supportsDelete: false,
  supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
} as const;

const disposers: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

// ---------------------------------------------------------------- ActionPort

/** A fake channel with media, reactions and polls; `SECRET` is what the privacy guard scrubs. */
function mediaSetup(opts: { media?: boolean; react?: boolean; polls?: boolean } = {}) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  const fake = new FakeChannel();
  const port = fake.port as Mutable<ChannelPort>;
  const record = (method: string, args: unknown[]) => fake.calls.push({ method, args });
  if (opts.media !== false) port.sendMedia = async (chatId, media, o) => { record("sendMedia", [chatId, media, o]); return String(fake.nextMessageId++); };
  if (opts.react !== false) port.react = async (chatId, messageId, emoji) => { record("react", [chatId, messageId, emoji]); };
  if (opts.polls !== false) {
    port.sendPoll = async (chatId, poll, o) => { record("sendPoll", [chatId, poll, o]); return String(fake.nextMessageId++); };
    port.stopPoll = async (chatId, messageId) => { record("stopPoll", [chatId, messageId]); };
  }
  const privacy = { forChat: (_scopeKey: string, text: string) => text.replaceAll("SECRET", "[redacted]") };
  const { port: action } = makePort(repos, fake, privacy);
  const services = makeServices(repos, action);
  const executor = createToolExecutor(silentLog);
  const run = (name: string, ctx: ToolContext, args: Record<string, unknown>) =>
    executor.execute({ id: "c1", name, argumentsJson: JSON.stringify(args) }, ctx);
  return { repos, fake, action, services, executor, run };
}

const png = (size = 8): OutboundMedia => ({ kind: "photo", bytes: new Uint8Array(size).fill(1), filename: "chart.png", mime: "image/png", caption: "result SECRET" });

describe("ActionPort media, reactions and polls", () => {
  test("sendMedia scrubs the caption, passes the bytes and records the message", async () => {
    const s = mediaSetup();
    const id = await s.action.sendMedia(GROUP_SCOPE, png(), { replyTo: "42", threadId: "7" });
    const [call] = s.fake.callsOf("sendMedia");
    const sent = call!.args[1] as OutboundMedia;
    expect(call!.args[0]).toBe(GROUP_ID);
    expect(sent).toMatchObject({ kind: "photo", filename: "chart.png", caption: "result [redacted]", mime: "image/png" });
    expect(sent.bytes.byteLength).toBe(8);
    expect(call!.args[2]).toMatchObject({ replyTo: "42", threadId: "7" });
    expect(s.repos.messages.get(GROUP_SCOPE, id)).toMatchObject({
      kind: "media", content: "[图片 chart.png] result [redacted]", replyToId: "42", threadId: "7",
      attachments: [{ kind: "photo", name: "chart.png", mime: "image/png", size: 8 }],
    });
    expect(s.action.supports(GROUP_SCOPE, "sendMedia")).toBe(true);
  });

  test("documents fall back to sendDocument; other media without sendMedia is unsupported", async () => {
    const s = mediaSetup({ media: false });
    expect(s.action.supports(GROUP_SCOPE, "sendMedia")).toBe(true);
    const id = await s.action.sendMedia(GROUP_SCOPE, { kind: "document", bytes: new TextEncoder().encode("a,b\n1,2"), filename: "data.csv", caption: "SECRET table" });
    expect(s.fake.documents).toEqual([{ chatId: GROUP_ID, filename: "data.csv", content: "a,b\n1,2", caption: "[redacted] table" }]);
    expect(s.repos.messages.get(GROUP_SCOPE, id)?.content).toBe("[文件 data.csv] [redacted] table");
    await expect(s.action.sendMedia(GROUP_SCOPE, png())).rejects.toBeInstanceOf(ChannelUnsupportedError);

    // Without either method the feature is reported missing.
    delete (s.fake.port as Mutable<ChannelPort>).sendDocument;
    expect(s.action.supports(GROUP_SCOPE, "sendMedia")).toBe(false);
    await expect(s.action.sendMedia(GROUP_SCOPE, { kind: "document", bytes: new Uint8Array(1), filename: "x.txt" })).rejects.toBeInstanceOf(ChannelUnsupportedError);
    expect(s.action.supports("nowhere:chat:-1", "sendMedia")).toBe(false);
  });

  test("sendMedia refuses empty, nameless and oversized files before calling the channel", async () => {
    const s = mediaSetup();
    await expect(s.action.sendMedia(GROUP_SCOPE, { ...png(), bytes: new Uint8Array(0) })).rejects.toBeInstanceOf(OutboundValidationError);
    await expect(s.action.sendMedia(GROUP_SCOPE, { ...png(), filename: "  " })).rejects.toBeInstanceOf(OutboundValidationError);
    await expect(s.action.sendMedia(GROUP_SCOPE, { ...png(), bytes: new Uint8Array(MAX_MEDIA_BYTES + 1) })).rejects.toThrow("larger than");
    expect(s.fake.callsOf("sendMedia")).toHaveLength(0);
  });

  test("react sets and removes reactions; a channel without reactions is unsupported", async () => {
    const s = mediaSetup();
    await s.action.react(GROUP_SCOPE, "77", "👍");
    await s.action.react(GROUP_SCOPE, "77", "  ");
    await s.action.react(GROUP_SCOPE, "77", null);
    expect(s.fake.callsOf("react").map((c) => c.args)).toEqual([[GROUP_ID, "77", "👍"], [GROUP_ID, "77", null], [GROUP_ID, "77", null]]);
    const bare = mediaSetup({ react: false });
    expect(bare.action.supports(GROUP_SCOPE, "react")).toBe(false);
    await expect(bare.action.react(GROUP_SCOPE, "77", "👍")).rejects.toBeInstanceOf(ChannelUnsupportedError);
  });

  test("sendPoll scrubs every text, validates quizzes and records the poll; stopPoll closes it", async () => {
    const s = mediaSetup();
    const id = await s.action.sendPoll(GROUP_SCOPE, {
      question: "Deploy SECRET today?", options: ["yes", "no SECRET"], type: "quiz", correctOptionIndex: 0, explanation: "because SECRET",
    }, { threadId: "9" });
    const sent = s.fake.callsOf("sendPoll")[0]!.args[1] as OutboundPoll;
    expect(sent).toEqual({ question: "Deploy [redacted] today?", options: ["yes", "no [redacted]"], type: "quiz", correctOptionIndex: 0, explanation: "because [redacted]" });
    expect(s.fake.callsOf("sendPoll")[0]!.args[2]).toMatchObject({ threadId: "9" });
    expect(s.repos.messages.get(GROUP_SCOPE, id)).toMatchObject({ kind: "media", content: "[测验] Deploy [redacted] today?\n1. yes\n2. no [redacted]", attachments: [{ kind: "poll" }] });

    await expect(s.action.sendPoll(GROUP_SCOPE, { question: "q", options: ["a", "b"], type: "quiz" })).rejects.toBeInstanceOf(OutboundValidationError);
    await expect(s.action.sendPoll(GROUP_SCOPE, { question: "q", options: ["a", "b"], type: "quiz", correctOptionIndex: 2 })).rejects.toBeInstanceOf(OutboundValidationError);
    await expect(s.action.sendPoll(GROUP_SCOPE, { question: "q", options: ["only"] })).rejects.toBeInstanceOf(OutboundValidationError);
    await expect(s.action.sendPoll(GROUP_SCOPE, { question: " ", options: ["a", "b"] })).rejects.toBeInstanceOf(OutboundValidationError);
    expect(s.fake.callsOf("sendPoll")).toHaveLength(1);

    await s.action.stopPoll(GROUP_SCOPE, id);
    expect(s.fake.callsOf("stopPoll").map((c) => c.args)).toEqual([[GROUP_ID, id]]);
    const bare = mediaSetup({ polls: false });
    await expect(bare.action.sendPoll(GROUP_SCOPE, { question: "q", options: ["a", "b"] })).rejects.toBeInstanceOf(ChannelUnsupportedError);
    await expect(bare.action.stopPoll(GROUP_SCOPE, "1")).rejects.toBeInstanceOf(ChannelUnsupportedError);
  });

  test("inbound attachments keep only their metadata in history (legacy name objects too)", () => {
    expect(storedAttachments(undefined)).toBeUndefined();
    expect(storedAttachments([
      { kind: "voice", mime: "audio/ogg", size: 10, durationSec: 3, load: async () => new Uint8Array() },
      { kind: "document", name: "old.pdf" },
      { nope: true },
    ])).toEqual([{ kind: "voice", mime: "audio/ogg", size: 10 }, { kind: "document", name: "old.pdf" }]);
  });
});

describe("chat_react and chat_send_poll", () => {
  const member = (s: ReturnType<typeof mediaSetup>, scopeKey = GROUP_SCOPE) => toolCtx(s.services, { callerId: "5", caps: ["chat"], scopeKey });

  test("are offered only where the channel supports them", () => {
    const full = mediaSetup();
    expect(full.executor.visibleNames(member(full))).toEqual(expect.arrayContaining(["chat_react", "chat_send_poll"]));
    // Polls are a group feature; reactions work in direct chats too.
    const dm = full.executor.visibleNames(toolCtx(full.services, { scopeKey: OWNER_DM }));
    expect(dm).toContain("chat_react");
    expect(dm).not.toContain("chat_send_poll");
    const bare = mediaSetup({ react: false, polls: false });
    expect(bare.executor.visibleNames(member(bare))).not.toContain("chat_react");
    expect(bare.executor.visibleNames(member(bare))).not.toContain("chat_send_poll");
    // Without `chat` neither tool exists for the caller.
    expect(full.executor.visibleNames(toolCtx(full.services, { callerId: "5", caps: [], scopeKey: GROUP_SCOPE }))).not.toContain("chat_react");
  });

  test("chat_react targets the replied message, else the trigger, else the given id", async () => {
    const s = mediaSetup();
    const ctx = member(s);
    expect((await s.run("chat_react", { ...ctx, turn: { replyToMessageId: "11", triggerMessageId: "12" } }, { emoji: "🔥" })).content).toContain('"messageId":"11"');
    expect((await s.run("chat_react", { ...ctx, turn: { triggerMessageId: "12" } }, { emoji: "👍" })).isError).toBe(false);
    expect((await s.run("chat_react", { ...ctx, turn: { triggerMessageId: "12" } }, { message_id: 13, emoji: null })).content).toContain('"removed"');
    const noTarget = await s.run("chat_react", ctx, { emoji: "👍" });
    expect(noTarget).toMatchObject({ isError: true });
    expect(s.fake.callsOf("react").map((c) => c.args)).toEqual([[GROUP_ID, "11", "🔥"], [GROUP_ID, "12", "👍"], [GROUP_ID, "13", null]]);
  });

  test("chat_send_poll sends regular polls and quizzes into the trigger's thread", async () => {
    const s = mediaSetup();
    const ctx = { ...member(s), turn: { triggerMessageId: "5", threadId: "77" } };
    const ok = await s.run("chat_send_poll", ctx, { question: "Lunch?", options: ["noodles", "rice"], allows_multiple_answers: true });
    expect(ok.isError).toBe(false);
    const quiz = await s.run("chat_send_poll", ctx, { question: "2+2?", options: ["3", "4"], type: "quiz", correct_option_index: 1, explanation: "math" });
    expect(quiz.isError).toBe(false);
    const polls = s.fake.callsOf("sendPoll");
    expect(polls.map((c) => c.args[1])).toEqual([
      { question: "Lunch?", options: ["noodles", "rice"], type: "regular", allowsMultipleAnswers: true },
      { question: "2+2?", options: ["3", "4"], type: "quiz", correctOptionIndex: 1, explanation: "math" },
    ]);
    expect(polls[0]!.args[2]).toMatchObject({ threadId: "77" });
    expect((await s.run("chat_send_poll", ctx, { question: "q", options: ["a", "b"], type: "quiz" })).content).toContain("correct_option_index");
    expect((await s.run("chat_send_poll", ctx, { question: "q", options: ["a", "b"], type: "quiz", correct_option_index: 5 })).isError).toBe(true);
    expect((await s.run("chat_send_poll", ctx, { question: "q", options: ["a"] })).isError).toBe(true);
    expect(s.fake.callsOf("sendPoll")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- channel tools

interface DriverOptions {
  pluginId?: string;
  platform?: string;
  toolPermissions?: readonly string[];
  tools?: (instanceId: string) => ChannelToolSpec[];
}

/** A tool that answers with the instance whose platform client it closes over. */
function demoAction(instanceId: string, calls: string[], over: Partial<ChannelToolSpec> = {}): ChannelToolSpec {
  return defineChannelTool({
    name: "demo_action",
    description: `demo action of ${instanceId}`,
    schema: z.object({ text: z.string().default("") }),
    anyOf: ["chat"],
    scopes: ["chat"],
    async execute({ text }, ctx) {
      calls.push(`${instanceId}:${ctx.chat.chatId}:${text}`);
      return { instance: instanceId, conversationInstance: ctx.chat.instanceId, replyTo: ctx.turn?.replyToMessageId ?? null };
    },
    ...over,
  }) as ChannelToolSpec;
}

function registration(opts: DriverOptions, calls: string[]): DriverRegistration {
  const platform = opts.platform ?? "multi";
  return {
    pluginId: opts.pluginId ?? "multi-plugin",
    hosts: [],
    toolPermissions: opts.toolPermissions ?? ["demo_action", "demo_admin"],
    driver: {
      platform,
      name: platform,
      description: "test driver",
      capabilities: CAPABILITIES,
      instanceConfigSchema: z.object({}),
      createInstance(ctx) {
        const id = ctx.instanceId;
        return {
          async start() {},
          async stop() {},
          port: { identity: { platform, id: `bot-${id}`, name: id }, async send() { return "1"; } },
          tools: opts.tools ? opts.tools(id) : [demoAction(id, calls)],
        };
      },
    },
    context: (base) => ({ instanceId: base.instance.id, signal: base.signal }) as never,
  };
}

function toolHarness() {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  const channels = new ChannelRegistry(silentLog);
  const executor = new ToolExecutor([], silentLog);
  const drivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog, {}, executor);
  const manager = new ChannelManager({ drivers, repo: repos.channels, channels, log: silentLog });
  disposers.push(() => drivers.stopAll());
  const services = makeServices(repos, makePort(repos).port);
  const ctx = (scopeKey: string, caps: readonly Capability[] = ["chat"], callerId = "5"): ToolContext =>
    toolCtx(services, { callerId, caps, scopeKey });
  const run = (scopeKey: string, args: Record<string, unknown> = {}, name = "demo_action", caps: readonly Capability[] = ["chat"]) =>
    executor.execute({ id: "t", name, argumentsJson: JSON.stringify(args) }, ctx(scopeKey, caps));
  return { repos, channels, executor, drivers, manager, ctx, run };
}

describe("channel-scoped native tools", () => {
  async function nativeJob(execute: ChannelToolSpec["execute"]) {
    const h = toolHarness();
    h.drivers.register(registration({ tools: (id) => [demoAction(id, [], { execute })] }, []));
    await h.manager.create({ id: "alpha", platform: "multi", name: "A", enabled: true });
    const ctx = h.ctx("alpha:chat:-1");
    const posts: string[] = [];
    ctx.job = { id: "j", title: "job", notePost: (scopeKey) => posts.push(scopeKey) };
    const run = () => h.executor.execute({ id: "t", name: "demo_action", argumentsJson: "{}" }, ctx);
    return { run, posts };
  }

  test("malformed native post reports preserve successful tool data without noting a post", async () => {
    let post: unknown;
    const { run, posts } = await nativeJob(async () => new ChannelToolResult("ok", post as ChannelToolResult["post"]));
    for (post of [undefined, null, "sent", { kind: "other", certainty: "sent" }, { kind: "text", certainty: "unknown" }]) {
      expect(await run()).toMatchObject({ isError: false, content: "ok" });
    }
    expect(posts).toEqual([]);
  });

  test("a native result from a separate SDK copy uses the shared symbol brand", async () => {
    const brand = Symbol.for("tgseek.ChannelToolResult");
    const post = { kind: "text", certainty: "sent" } as const;
    expect(Reflect.get(new ChannelToolResult("ok", post), brand)).toBe(true);
    const { run, posts } = await nativeJob(async () => ({ [brand]: true, data: "ok", post }));
    expect((await run()).content).toBe("ok");
    expect(posts).toEqual(["alpha:chat:-1"]);
  });

  test("only well-formed posts in this instance reach the job, and only data reaches the model", async () => {
    let targetScopeKey: string | undefined;
    const { run, posts } = await nativeJob(async () => new ChannelToolResult("ok", { kind: "text", certainty: "sent", targetScopeKey }));
    for (targetScopeKey of ["beta:chat:-1", "alpha:bad", "global", undefined, "alpha:chat:-2"]) {
      expect((await run()).content).toBe("ok");
    }
    expect(posts).toEqual(["alpha:chat:-1", "alpha:chat:-2"]);
  });

  test("a tool missing from permissions.tools is refused and the instance does not start", async () => {
    const h = toolHarness();
    const calls: string[] = [];
    h.drivers.register(registration({
      toolPermissions: ["demo_action"],
      tools: (id) => [demoAction(id, calls), demoAction(id, calls, { name: "demo_admin" })],
    }, calls));
    const view = await h.manager.create({ id: "alpha", platform: "multi", name: "A", enabled: true });
    expect(view).toMatchObject({ state: "error", running: false, tools: [] });
    expect(String(view.status.error)).toContain('no "tools" permission for demo_admin');
    // Validation runs before anything is registered: the permitted tool is not left behind.
    expect(h.executor.has("demo_action")).toBe(false);
    expect(h.channels.has("alpha")).toBe(false);
  });

  test("the error is a PluginPermissionError when the SDK runtime mounts the driver", async () => {
    const repos = freshRepos();
    disposers.push(() => repos.db.close());
    const channels = new ChannelRegistry(silentLog);
    const tools = new ToolExecutor([], silentLog);
    const warnings: unknown[] = [];
    const spy = new ChannelDriverRegistry(channels, repos.channels, {}, { info() {}, warn: (_m: string, f?: Record<string, unknown>) => { warnings.push(f?.err); }, error() {} }, {}, tools);
    disposers.push(() => spy.stopAll());
    spy.register(registration({ platform: "spy", toolPermissions: [] }, []));
    repos.channels.create({ id: "spy1", pluginId: "multi-plugin", platform: "spy", name: "S", config: {}, enabled: true });
    await spy.apply("spy1");
    expect(warnings[0]).toBeInstanceOf(PluginPermissionError);
    expect(warnings[0]).toMatchObject({ domain: "tools", entry: "demo_action" });
  });

  test("two instances of one driver share a tool name; calls route by the conversation's instance", async () => {
    const h = toolHarness();
    const calls: string[] = [];
    h.drivers.register(registration({}, calls));
    await h.manager.create({ id: "alpha", platform: "multi", name: "A", enabled: true });
    const beta = await h.manager.create({ id: "beta", platform: "multi", name: "B", enabled: true });
    expect(beta.tools).toEqual(["demo_action"]);
    expect(h.drivers.toolRoutes("demo_action")).toEqual(["alpha", "beta"]);
    // One dispatcher in the executor, visible in chats of both instances.
    expect(h.executor.specs().filter((s) => s.name === "demo_action")).toHaveLength(1);
    expect(h.executor.visibleNames(h.ctx("alpha:chat:-1"))).toContain("demo_action");
    expect(h.executor.visibleNames(h.ctx("beta:chat:-2"))).toContain("demo_action");
    // Scopes still apply: the tool is declared for groups only.
    expect(h.executor.visibleNames(h.ctx("alpha:dm:5"))).not.toContain("demo_action");

    const a = await h.run("alpha:chat:-1", { text: "one" });
    const b = await h.run("beta:chat:-2", { text: "two" });
    expect(JSON.parse(a.content)).toMatchObject({ instance: "alpha", conversationInstance: "alpha" });
    expect(JSON.parse(b.content)).toMatchObject({ instance: "beta", conversationInstance: "beta" });
    expect(calls).toEqual(["alpha:-1:one", "beta:-2:two"]);

    // Stopping one instance keeps the other working.
    await h.manager.stop("alpha");
    expect(h.drivers.toolRoutes("demo_action")).toEqual(["beta"]);
    expect(h.executor.visibleNames(h.ctx("alpha:chat:-1"))).not.toContain("demo_action");
    expect(await h.run("alpha:chat:-1")).toMatchObject({ isError: true });
    expect(JSON.parse((await h.run("beta:chat:-2", { text: "three" })).content)).toMatchObject({ instance: "beta" });

    // A restart re-binds the tool to the new adapter.
    await h.manager.restart("beta");
    await h.manager.start("alpha");
    expect(h.drivers.toolRoutes("demo_action").sort()).toEqual(["alpha", "beta"]);
    expect(JSON.parse((await h.run("alpha:chat:-1")).content)).toMatchObject({ instance: "alpha" });

    // Removing the driver (plugin disabled) removes every route and the dispatcher.
    await h.manager.stop("alpha");
    await h.manager.stop("beta");
    expect(h.executor.has("demo_action")).toBe(false);
    expect(calls).toHaveLength(4);
  });

  test("tools of one platform are invisible and refused on another platform", async () => {
    const h = toolHarness();
    const calls: string[] = [];
    h.drivers.register(registration({}, calls));
    h.drivers.register(registration({ pluginId: "other-plugin", platform: "other", tools: () => [] }, calls));
    await h.manager.create({ id: "alpha", platform: "multi", name: "A", enabled: true });
    await h.manager.create({ id: "gamma", platform: "other", name: "G", enabled: true });
    expect(h.executor.visibleNames(h.ctx("gamma:chat:-3"))).not.toContain("demo_action");
    const refused = await h.run("gamma:chat:-3", { text: "x" });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content).toContain("does not exist or the current user may not use it");
    expect(calls).toEqual([]);

    // Another plugin cannot claim the same tool name, nor can a channel take a core tool's name.
    h.drivers.register(registration({ pluginId: "rival-plugin", platform: "rival" }, calls));
    const rival = await h.manager.create({ id: "rival1", platform: "rival", name: "R", enabled: true });
    expect(rival).toMatchObject({ state: "error" });
    expect(String(rival.status.error)).toContain("already provided by plugin multi-plugin");
    expect(h.drivers.toolRoutes("demo_action")).toEqual(["alpha"]);
  });

  test("a clash with a core tool leaves nothing behind", async () => {
    const h = toolHarness();
    h.executor.register({ name: "demo_action", description: "core", schema: z.object({}), anyOf: ["chat"], scopes: ["chat"], phase: 1, execute: async () => "core" });
    h.drivers.register(registration({}, []));
    const view = await h.manager.create({ id: "alpha", platform: "multi", name: "A", enabled: true });
    expect(view.state).toBe("error");
    expect(h.drivers.toolRoutes("demo_action")).toEqual([]);
    expect((await h.run("alpha:chat:-1")).content).toBe("core");
  });

  test("instances whose tool takes different arguments: each route's own schema describes, parses once and runs (BUG-08)", async () => {
    // `city*` instances take { city }, `zip*` instances { zip }; the zip schema counts how often it is parsed.
    const counted = { parses: 0 };
    const routeTool = (id: string): ChannelToolSpec =>
      id.startsWith("city")
        ? demoAction(id, [], {
          description: `city lookup of ${id}`,
          schema: z.object({ city: z.string() }),
          execute: async (args) => ({ instance: id, got: args }),
        })
        : demoAction(id, [], {
          description: `zip lookup of ${id}`,
          schema: z.object({ zip: z.string().transform((zip) => { counted.parses++; return `zip:${zip}`; }) }),
          execute: async (args) => ({ instance: id, got: args }),
        });
    const propertiesOf = (h: ReturnType<typeof toolHarness>, scopeKey: string) => {
      const definition = h.executor.getVisibleTools(h.ctx(scopeKey)).find((tool) => tool.name === "demo_action");
      return { description: definition?.description, properties: Object.keys((definition?.parameters as { properties?: object } | undefined)?.properties ?? {}) };
    };
    for (const order of [["city1", "zip1", "zip2"], ["zip1", "city1", "zip2"], ["zip2", "zip1", "city1"]]) {
      const h = toolHarness();
      h.drivers.register(registration({ tools: (id) => [routeTool(id)] }, []));
      for (const id of order) await h.manager.create({ id, platform: "multi", name: id, enabled: true });
      expect(h.drivers.toolRoutes("demo_action").sort()).toEqual(["city1", "zip1", "zip2"]);

      // What the model is told comes from the route of the caller's instance.
      expect(propertiesOf(h, "city1:chat:-1")).toEqual({ description: "city lookup of city1", properties: ["city"] });
      expect(propertiesOf(h, "zip1:chat:-2")).toEqual({ description: "zip lookup of zip1", properties: ["zip"] });
      expect(propertiesOf(h, "zip2:chat:-3")).toEqual({ description: "zip lookup of zip2", properties: ["zip"] });

      for (const zipInstance of ["zip1", "zip2"]) {
        counted.parses = 0;
        const out = await h.run(`${zipInstance}:chat:-2`, { zip: "10001" });
        expect(out.isError, `${order.join(",")} → ${zipInstance}: ${out.content}`).toBe(false);
        expect(JSON.parse(out.content)).toEqual({ instance: zipInstance, got: { zip: "zip:10001" } });
        // Exactly one parse: the executor's, with the route's own schema.
        expect(counted.parses).toBe(1);
      }
      const city = await h.run("city1:chat:-1", { city: "Paris" });
      expect(city.isError, city.content).toBe(false);
      expect(JSON.parse(city.content)).toEqual({ instance: "city1", got: { city: "Paris" } });
      // The other instance's arguments do not pass the route's schema.
      const wrong = await h.run("city1:chat:-1", { zip: "10001" });
      expect(wrong.isError).toBe(true);
      expect(wrong.content).toContain("city");
      // The visibility rules are those of the route: the tool is still for groups only.
      expect(h.executor.visibleNames(h.ctx("zip1:dm:5"))).not.toContain("demo_action");
      expect((await h.executor.execute({ id: "t", name: "demo_action", argumentsJson: '{"zip":"1"}' }, h.ctx("zip1:dm:5"))).refused).toBe("not_visible");
    }
  });

  test("a tool's schema version follows the conversation's route, and across routes ignores their order (BUG-08, DU-97)", async () => {
    // What each instance's tool takes; changed between restarts.
    const shapes = new Map<string, "city" | "zip" | "postal">([["alpha", "city"], ["beta", "zip"]]);
    const schemaFor = (shape: string) => z.object({ [shape]: z.string() });
    const make = (order: string[]) => {
      const h = toolHarness();
      h.drivers.register(registration({ tools: (id) => [demoAction(id, [], { schema: schemaFor(shapes.get(id) ?? "city") })] }, []));
      return { h, start: async () => { for (const id of order) await h.manager.create({ id, platform: "multi", name: id, enabled: true }); } };
    };
    const first = make(["alpha", "beta"]);
    await first.start();
    const v = (scopeKey?: string) => first.h.executor.schemaVersion("demo_action", scopeKey);
    const alpha = v("alpha:chat:-1");
    const beta = v("beta:chat:-2");
    const global = v();
    expect(alpha).toMatch(/^[0-9a-f]{16}$/);
    expect(beta).toMatch(/^[0-9a-f]{16}$/);
    expect(alpha).not.toBe(beta);
    expect(global).not.toBe(alpha);
    expect(global).not.toBe(beta);
    expect(v("global")).toBe(global);
    // A conversation of an instance without the tool has no version of it.
    expect(v("gamma:chat:-3")).toBeNull();
    expect(first.h.executor.schemaVersion("no_such_tool", "alpha:chat:-1")).toBeNull();

    // The order the instances started in does not matter.
    const second = make(["beta", "alpha"]);
    await second.start();
    expect(second.h.executor.schemaVersion("demo_action")).toBe(global);
    expect(second.h.executor.schemaVersion("demo_action", "beta:chat:-2")).toBe(beta);

    // Restarting alpha unchanged changes nothing.
    await first.h.manager.restart("alpha");
    expect([v("alpha:chat:-1"), v("beta:chat:-2"), v()]).toEqual([alpha, beta, global]);

    // beta now takes { postal }: its own version and the version across routes change, alpha's does not.
    shapes.set("beta", "postal");
    await first.h.manager.restart("beta");
    expect(v("beta:chat:-2")).not.toBe(beta);
    expect(v("alpha:chat:-1")).toBe(alpha);
    expect(v()).not.toBe(global);

    // One distinct schema across routes: the plain fingerprint, the same as each route's.
    shapes.set("beta", "city");
    await first.h.manager.restart("beta");
    expect(v()).toBe(alpha);
    expect(v("beta:chat:-2")).toBe(alpha);
  });

  test("a tool whose route does not resolve here is not listed, loaded, explained as offered or run (BUG-08)", () => {
    const executor = createToolExecutor(silentLog);
    const ran: string[] = [];
    const route = { description: "probe route", schema: z.object({ n: z.number() }), execute: async (args: unknown) => { ran.push(JSON.stringify(args)); return { ok: true }; } };
    executor.register({
      name: "probe_routed", description: "probe", schema: z.object({}), anyOf: ["chat"], scopes: ["chat"], group: "plugin:probe",
      visible: () => true,
      resolve: (ctx) => {
        if (ctx.scope.instanceId === "broken") throw new Error("resolve failed");
        return ctx.scope.instanceId === "main" ? route : null;
      },
      execute: async () => { ran.push("primary"); return { ok: false }; },
    });
    // Enough other tools that groups are deferred behind `tool_load`.
    for (let i = 0; i < 30; i++) {
      executor.register({ name: `filler_${i}`, description: "filler", schema: z.object({}), anyOf: ["chat"], scopes: ["chat"], group: "plugin:filler", execute: async () => "x" });
    }
    const repos = freshRepos();
    disposers.push(() => repos.db.close());
    const services = makeServices(repos, makePort(repos).port);
    const at = (scopeKey: string) => toolCtx(services, { callerId: "5", caps: ["chat"], scopeKey });
    const here = at(GROUP_SCOPE);
    // Where it resolves: offered (in its group, behind `tool_load`) and run with the route's schema.
    expect(executor.visibleNames(here)).toContain("probe_routed");
    expect(executor.explain(here, undefined, { lane: "lane-here" }).deferred.flatMap((group) => group.tools)).toContain("probe_routed");
    for (const scopeKey of ["elsewhere:chat:-1", "broken:chat:-1"]) {
      const ctx = at(scopeKey);
      expect(executor.visibleNames(ctx)).not.toContain("probe_routed");
      expect(executor.getVisibleTools(ctx).map((tool) => tool.name)).not.toContain("probe_routed");
      const explained = executor.explain(ctx, undefined, { lane: `lane-${scopeKey}` });
      expect(explained.offered).not.toContain("probe_routed");
      expect(explained.deferred.flatMap((group) => group.tools)).not.toContain("probe_routed");
      expect(explained.excluded["unavailable:no_route"]).toContain("probe_routed");
      // `tool_load` attaches what `deferred` lists (above), so it cannot attach this tool here.
      const runner = executor.runner(ctx, undefined, { lane: `lane-${scopeKey}` });
      expect(runner.definitions().map((tool) => tool.name)).not.toContain("probe_routed");
      const surface = { ...ctx, toolSurface: undefined };
      expect(executor.visibleSpecs(surface).some((spec) => spec.name === "probe_routed")).toBe(false);
    }
    return (async () => {
      const refused = await executor.execute({ id: "t", name: "probe_routed", argumentsJson: '{"n":1}' }, at("elsewhere:chat:-1"));
      expect(refused).toMatchObject({ isError: true, refused: "not_visible" });
      const ok = await executor.execute({ id: "t", name: "probe_routed", argumentsJson: '{"n":1}' }, here);
      expect(ok.isError, ok.content).toBe(false);
      expect(ran).toEqual(['{"n":1}']);
    })();
  });

  test("standard RBAC applies per route", async () => {
    const h = toolHarness();
    h.drivers.register(registration({ tools: (id) => [demoAction(id, [], { name: "demo_admin", anyOf: ["mod"] })] }, []));
    await h.manager.create({ id: "alpha", platform: "multi", name: "A", enabled: true });
    expect(h.executor.visibleNames(h.ctx("alpha:chat:-1", ["chat"]))).not.toContain("demo_admin");
    expect((await h.run("alpha:chat:-1", {}, "demo_admin", ["chat"])).isError).toBe(true);
    expect((await h.run("alpha:chat:-1", {}, "demo_admin", ["chat", "mod"])).isError).toBe(false);
  });

  test("the SDK runtime wires channel tools with turn facts, redaction and plugin lifecycle", async () => {
    const repos = freshRepos();
    disposers.push(() => repos.db.close());
    const channels = new ChannelRegistry(silentLog);
    const tools = new ToolExecutor([], silentLog);
    const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog, {}, tools);
    disposers.push(() => channelDrivers.stopAll());
    const ctx = createKernel({
      repos, tools, channelDrivers, playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
      http: new ReadOnlyHttpClient({}), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
    }, silentLog);
    const seen: PluginToolContext[] = [];
    const plugin = definePlugin({
      id: "chan-demo",
      name: "chan-demo",
      description: "channel tools",
      version: "1.0.0",
      permissions: { channel: ["demo"], tools: ["demo_topic"], storage: ["chat"] },
      setup(api) {
        api.channel(defineChannelDriver({
          platform: "demo",
          name: "Demo",
          description: "demo",
          capabilities: CAPABILITIES,
          instanceConfigSchema: z.object({}),
          createInstance(instance) {
            const client = { token: `token-of-${instance.instanceId}` };
            return {
              async start() {},
              async stop() {},
              port: { identity: { platform: "demo", id: "b", name: "b" }, async send() { return "1"; } },
              tools: [defineChannelTool({
                name: "demo_topic",
                description: "manage a topic",
                schema: z.object({ title: z.string() }),
                anyOf: ["chat"],
                async execute({ title }, t) {
                  seen.push(t);
                  t.storage.set("last", title);
                  return { client: client.token, title, leaked: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" };
                },
              })],
            };
          },
        }));
      },
    });
    const manager = new PluginManager(ctx, [toPluginDefinition(plugin)], silentLog);
    repos.channels.create({ id: "d1", pluginId: "chan-demo", platform: "demo", name: "D1", config: {}, enabled: true });
    await manager.enable("chan-demo");
    // The driver starts its instances in the background.
    for (let i = 0; i < 50 && !channelDrivers.isRunning("d1"); i++) await new Promise((r) => setTimeout(r, 5));
    expect(channelDrivers.toolsOf("d1")).toEqual(["demo_topic"]);

    const services = makeServices(repos, makePort(repos).port);
    const tctx = { ...toolCtx(services, { callerId: "5", caps: ["chat"], scopeKey: "d1:chat:-9" }), turn: { replyToMessageId: "31", replyToUserId: "8", triggerMessageId: "32" } };
    const out = await tools.execute({ id: "x", name: "demo_topic", argumentsJson: '{"title":"News"}' }, tctx);
    expect(out.isError).toBe(false);
    expect(out.content).toContain("token-of-d1");
    expect(out.content).not.toContain("sk-ant-api03");
    expect(seen[0]?.turn).toEqual({ replyToMessageId: "31", replyToUserId: "8", triggerMessageId: "32" });
    expect(seen[0]?.chat).toMatchObject({ instanceId: "d1", chatId: "-9", scopeKey: "d1:chat:-9" });
    expect(repos.pluginKv.get("chan-demo", "d1:chat:-9", "last")).toBe('"News"');

    await manager.disable("chan-demo");
    expect(tools.has("demo_topic")).toBe(false);
    expect(channelDrivers.isRunning("d1")).toBe(false);
  });

  test("composeChannelAdapter forwards media, reaction and poll methods", async () => {
    const got: string[] = [];
    const core = composeChannelAdapter("x1", registration({}, []).driver, {
      async start() {},
      async stop() {},
      port: {
        identity: { platform: "multi", id: "b", name: "b" },
        async send() { return "1"; },
        async sendMedia(_c, media) { got.push(`media:${media.kind}`); return "2"; },
        async react(_c, m, e) { got.push(`react:${m}:${e}`); },
        async sendPoll(_c, poll) { got.push(`poll:${poll.question}`); return "3"; },
        async stopPoll(_c, m) { got.push(`stop:${m}`); },
      },
    });
    await core.port.sendMedia!("c", { kind: "voice", bytes: new Uint8Array(1), filename: "v.ogg" });
    await core.port.react!("c", "5", null);
    await core.port.sendPoll!("c", { question: "q", options: ["a", "b"] });
    await core.port.stopPoll!("c", "3");
    expect(got).toEqual(["media:voice", "react:5:null", "poll:q", "stop:3"]);
  });
});
