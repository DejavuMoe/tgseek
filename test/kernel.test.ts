import { describe, expect, test } from "bun:test";
import type { Context } from "cordis";
import { Bot } from "grammy";
import type { Message, Update } from "grammy/types";
import { z } from "zod";
import { decideWake, runConversationTurn, TurnScheduler } from "../src/agent/conversation";
import { ChannelRegistry } from "../src/channels/registry";
import type { ChannelAdapter, ChannelPort } from "../src/channels/types";
import type { AppConfig } from "../src/config";
import type { ChatConfig } from "../src/db/repo/settings";
import {
  CORE_SERVICES,
  createKernel,
  definePlugin,
  FIBER_ACTIVE,
  PluginManager,
  useChannel,
  useInterval,
  useTool,
  type AnyPluginDefinition,
} from "../src/kernel";
import {
  BUILTIN_PLUGINS,
  channelTelegram,
  createPluginManager,
  pipelineSlot,
  toInboundMessage,
  type TelegramRuntime,
} from "../src/plugins";
import { PlaybookRegistry } from "../src/playbooks";
import { ToolExecutor, type AnyToolSpec } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { BOT, FakeLlm, freshRepos, makePort, OWNER_ID, silentLog } from "./helpers";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function toolSpec(name: string): AnyToolSpec {
  return {
    name,
    description: `test tool ${name}`,
    schema: z.object({ q: z.string().optional() }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    phase: 1,
    execute: async () => ({ ok: true }),
  };
}

function fakeAdapter(platform = "fake"): ChannelAdapter {
  let running = false;
  const port = { platform } as unknown as ChannelPort;
  return {
    platform,
    port,
    isRunning: () => running,
    start: async () => {
      running = true;
    },
    stop: async () => {
      running = false;
    },
  };
}

/** A kernel with the services the test plugins need (real executor and registry, stub rest). */
function kernel() {
  const tools = new ToolExecutor([toolSpec("builtin_tool")], silentLog);
  const channels = new ChannelRegistry();
  const ctx = createKernel({ tools, channels, log: silentLog, tasks: new TaskTracker() }, silentLog);
  return { ctx, tools, channels };
}

/** Records lifecycle events of a plugin that registers one of every resource kind. */
function resourcefulPlugin(events: string[], ticks: { n: number }): AnyPluginDefinition {
  return definePlugin({
    id: "res",
    name: "Resources",
    description: "registers tools, timers, listeners and channels",
    defaultEnabled: false,
    configSchema: z.object({ tool: z.string().default("dyn_tool"), platform: z.string().default("fake") }),
    inject: ["tools", "channels"],
    apply(ctx, cfg) {
      events.push(`apply:${cfg.tool}`);
      ctx.effect(() => {
        events.push("e1:on");
        return () => events.push("e1:off");
      }, "e1");
      useTool(ctx, toolSpec(cfg.tool));
      useInterval(ctx, () => ticks.n++, 2);
      ctx.on("test/ping" as never, (() => events.push("ping")) as never);
      useChannel(ctx, fakeAdapter(cfg.platform));
      ctx.effect(() => {
        events.push("e2:on");
        return () => events.push("e2:off");
      }, "e2");
    },
  });
}

describe("ToolExecutor dynamic registry", () => {
  test("register adds a visible tool and the disposer removes it, idempotently", () => {
    const ex = new ToolExecutor([toolSpec("a")], silentLog);
    const spec = toolSpec("b");
    const dispose = ex.register(spec);
    expect(ex.has("b")).toBe(true);
    expect(ex.specs().map((s) => s.name)).toEqual(["a", "b"]);
    expect(() => ex.register(toolSpec("b"))).toThrow("duplicate tool name: b");
    expect(() => ex.register(toolSpec("a"))).toThrow("duplicate tool name: a");
    dispose();
    expect(ex.has("b")).toBe(false);
    dispose(); // second call is a no-op
    expect(ex.specs().map((s) => s.name)).toEqual(["a"]);
  });

  test("a stale disposer never removes a re-registered tool of the same name", () => {
    const ex = new ToolExecutor([], silentLog);
    const first = ex.register(toolSpec("x"));
    first();
    const second = toolSpec("x");
    const disposeSecond = ex.register(second);
    first();
    expect(ex.specs()).toEqual([second]);
    disposeSecond();
    expect(ex.has("x")).toBe(false);
  });

  test("the constructor stays backward compatible (duplicate names rejected)", () => {
    expect(() => new ToolExecutor([toolSpec("a"), toolSpec("a")], silentLog)).toThrow("duplicate tool name: a");
    expect(new ToolExecutor([toolSpec("a")], silentLog).has("a")).toBe(true);
  });

  test("the JSON schema cache is dropped with the tool", () => {
    const ex = new ToolExecutor([], silentLog);
    const caps = new Set(["chat"] as const);
    const toolCtx = {
      caller: { id: 1, displayName: "u", caps, isOwner: false },
      scope: { type: "chat", key: "chat:-1", chatId: -1 },
      chatTitle: "g",
      isOwnerDm: false,
      services: {} as never,
      log: silentLog,
    } as const;
    const d1 = ex.register(toolSpec("s"));
    expect(ex.getVisibleTools(toolCtx as never)[0]?.parameters).toMatchObject({ type: "object" });
    d1();
    const replaced: AnyToolSpec = { ...toolSpec("s"), schema: z.object({ other: z.number() }) };
    ex.register(replaced);
    const params = ex.getVisibleTools(toolCtx as never)[0]?.parameters as { properties: Record<string, unknown> };
    expect(Object.keys(params.properties)).toEqual(["other"]);
  });
});

describe("kernel services", () => {
  test("core services are provided on the root context", () => {
    const tools = new ToolExecutor([], silentLog);
    const channels = new ChannelRegistry();
    const ctx = createKernel({ tools, channels, log: silentLog });
    expect(ctx.tools).toBe(tools);
    expect(ctx.channels).toBe(channels);
    expect(CORE_SERVICES).toContain("repos");
    expect(CORE_SERVICES).toContain("scheduler");
  });

  test("a plugin stays pending until every injected service exists", async () => {
    const { ctx } = kernel();
    const seen: unknown[] = [];
    const def = definePlugin({
      id: "needs-repos",
      name: "x",
      description: "x",
      defaultEnabled: false,
      configSchema: z.object({}),
      inject: ["repos"],
      apply(c) {
        seen.push(c.repos);
      },
    });
    const manager = new PluginManager(ctx, [def], silentLog);
    const status = await manager.enable("needs-repos");
    expect(status).toMatchObject({ enabled: true, active: false });
    expect(seen).toEqual([]);
    const repos = freshRepos();
    ctx.provide("repos", repos);
    await tick(5);
    expect(seen).toEqual([repos]);
    expect(manager.status()[0]).toMatchObject({ enabled: true, active: true });
    await manager.disposeAll();
  });

  test("withdrawing an injected service unloads dependents and reloads them when it returns", async () => {
    const { ctx } = kernel();
    let applied = 0;
    let disposed = 0;
    const def = definePlugin({
      id: "dep",
      name: "dep",
      description: "dep",
      defaultEnabled: false,
      configSchema: z.object({}),
      inject: ["repos"],
      apply(c) {
        applied++;
        c.effect(() => () => disposed++);
      },
    });
    const withdraw = ctx.provide("repos", freshRepos());
    const manager = new PluginManager(ctx, [def], silentLog);
    await manager.enable("dep");
    expect([applied, disposed]).toEqual([1, 0]);
    await withdraw();
    await tick(5);
    expect(disposed).toBe(1);
    expect(manager.status()[0]?.active).toBe(false);
    ctx.provide("repos", freshRepos());
    await tick(5);
    expect(applied).toBe(2);
    expect(manager.status()[0]?.active).toBe(true);
    await manager.disposeAll();
    expect(disposed).toBe(2);
  });

  test("cordis diagnostics are forwarded to the JSON logger", async () => {
    const { ctx } = kernel();
    const manager = new PluginManager(
      ctx,
      [
        definePlugin({
          id: "boom",
          name: "boom",
          description: "",
          defaultEnabled: false,
          configSchema: z.object({}),
          apply() {
            throw new Error("kaboom");
          },
        }),
      ],
      silentLog,
    );
    const { logLines } = await import("./helpers");
    const before = logLines.length;
    await expect(manager.enable("boom")).rejects.toThrow("kaboom");
    expect(logLines.slice(before).some((l) => l.includes('"mod":"kernel"') && l.includes("kaboom"))).toBe(true);
  });
});

describe("PluginManager lifecycle", () => {
  test("disable tears down effects, tools, timers, listeners and channels in LIFO order", async () => {
    const { ctx, tools, channels } = kernel();
    const events: string[] = [];
    const ticks = { n: 0 };
    const manager = new PluginManager(ctx, [resourcefulPlugin(events, ticks)], silentLog);

    const status = await manager.enable("res");
    expect(status).toMatchObject({ id: "res", name: "Resources", kind: "builtin", enabled: true, active: true });
    expect(tools.has("dyn_tool")).toBe(true);
    expect(channels.has("fake")).toBe(true);
    ctx.emit("test/ping" as never);
    expect(events).toEqual(["apply:dyn_tool", "e1:on", "e2:on", "ping"]);
    await tick(15);
    expect(ticks.n).toBeGreaterThan(0);

    await manager.disable("res");
    expect(events.slice(4)).toEqual(["e2:off", "e1:off"]);
    expect(tools.has("dyn_tool")).toBe(false);
    expect(tools.has("builtin_tool")).toBe(true);
    expect(channels.has("fake")).toBe(false);
    const frozen = ticks.n;
    await tick(15);
    expect(ticks.n).toBe(frozen);
    ctx.emit("test/ping" as never);
    expect(events.filter((e) => e === "ping")).toHaveLength(1);
    expect(manager.status()).toMatchObject([{ id: "res", name: "Resources", enabled: false, active: false }]);
  });

  test("reload swaps the old fiber's resources for the new config with no leftovers", async () => {
    const { ctx, tools, channels } = kernel();
    const events: string[] = [];
    const ticks = { n: 0 };
    const manager = new PluginManager(ctx, [resourcefulPlugin(events, ticks)], silentLog);
    await manager.enable("res", { tool: "v1_tool", platform: "p1" });
    await manager.reload("res", { tool: "v2_tool", platform: "p2" });
    expect(tools.has("v1_tool")).toBe(false);
    expect(tools.has("v2_tool")).toBe(true);
    expect(channels.list().map((a) => a.platform)).toEqual(["p2"]);
    expect(events).toEqual(["apply:v1_tool", "e1:on", "e2:on", "e2:off", "e1:off", "apply:v2_tool", "e1:on", "e2:on"]);
    expect(manager.configOf("res")).toEqual({ tool: "v2_tool", platform: "p2" });
    // Repeated reloads never accumulate listeners or tools.
    for (let i = 0; i < 5; i++) await manager.reload("res");
    ctx.emit("test/ping" as never);
    expect(events.filter((e) => e === "ping")).toHaveLength(1);
    expect(tools.specs().map((s) => s.name)).toEqual(["builtin_tool", "v2_tool"]);
    await manager.disposeAll();
    expect(tools.specs().map((s) => s.name)).toEqual(["builtin_tool"]);
    expect(channels.list()).toEqual([]);
  });

  test("an invalid config is rejected before the running instance is touched", async () => {
    const { ctx, tools } = kernel();
    const events: string[] = [];
    const manager = new PluginManager(ctx, [resourcefulPlugin(events, { n: 0 })], silentLog);
    await expect(manager.enable("res", { tool: 42 })).rejects.toThrow("invalid config");
    expect(manager.status()[0]).toMatchObject({ enabled: false, active: false, error: expect.stringContaining("tool") });
    await manager.enable("res");
    await expect(manager.reload("res", { tool: 1 })).rejects.toThrow("invalid config");
    expect(tools.has("dyn_tool")).toBe(true);
    expect(manager.status()[0]).toMatchObject({ enabled: true, active: true });
    await manager.disposeAll();
  });

  test("a plugin whose apply throws is unmounted and its partial effects released", async () => {
    const { ctx, tools, channels } = kernel();
    const def = definePlugin({
      id: "half",
      name: "Half",
      description: "",
      defaultEnabled: false,
      configSchema: z.object({}),
      async apply(c) {
        useTool(c, toolSpec("half_tool"));
        useChannel(c, fakeAdapter("half"));
        await tick(1);
        throw new Error("no luck");
      },
    });
    const manager = new PluginManager(ctx, [def], silentLog);
    await expect(manager.enable("half")).rejects.toThrow("no luck");
    expect(tools.has("half_tool")).toBe(false);
    expect(channels.has("half")).toBe(false);
    expect(manager.status()).toMatchObject([{ id: "half", name: "Half", enabled: false, active: false, error: "no luck" }]);
  });

  test("enable is idempotent and concurrent calls are serialized", async () => {
    const { ctx, tools } = kernel();
    const events: string[] = [];
    const manager = new PluginManager(ctx, [resourcefulPlugin(events, { n: 0 })], silentLog);
    await Promise.all([manager.enable("res"), manager.enable("res"), manager.disable("res"), manager.enable("res")]);
    expect(events.filter((e) => e.startsWith("apply"))).toHaveLength(2);
    expect(tools.has("dyn_tool")).toBe(true);
    await manager.disposeAll();
    expect(tools.has("dyn_tool")).toBe(false);
  });

  test("startDefaults mounts default plugins; disposeAll unmounts the latest first", async () => {
    const { ctx } = kernel();
    const order: string[] = [];
    const mk = (id: string, defaultEnabled: boolean) =>
      definePlugin({
        id,
        name: id,
        description: "",
        defaultEnabled,
        configSchema: z.object({}),
        apply(c) {
          order.push(`+${id}`);
          c.effect(() => () => order.push(`-${id}`));
        },
      });
    const manager = new PluginManager(ctx, [mk("a", true), mk("b", false), mk("c", true)], silentLog);
    const status = await manager.startDefaults();
    expect(status.map((s) => [s.id, s.active])).toEqual([
      ["a", true],
      ["b", false],
      ["c", true],
    ]);
    await manager.enable("b");
    await manager.disposeAll();
    expect(order).toEqual(["+a", "+c", "+b", "-b", "-c", "-a"]);
    expect(() => manager.enable("nope")).toThrow("unknown plugin: nope");
    expect(() => manager.define(mk("a", false))).toThrow("duplicate plugin id: a");
  });

  test("the fiber is a Cordis fiber in the ACTIVE state while mounted", async () => {
    const { ctx } = kernel();
    const manager = new PluginManager(ctx, [resourcefulPlugin([], { n: 0 })], silentLog);
    await manager.enable("res");
    expect(manager.fiberOf("res")?.state).toBe(FIBER_ACTIVE);
    await manager.disable("res");
    expect(manager.fiberOf("res")).toBeUndefined();
  });
});

describe("ChannelRegistry under plugins", () => {
  test("useChannel registers on mount and unregisters on dispose", async () => {
    const { ctx, channels } = kernel();
    const adapter = fakeAdapter("matrix");
    const fiber = ctx.use({
      name: "chan",
      apply(c: Context) {
        useChannel(c, adapter);
      },
    });
    await fiber;
    expect(channels.get("matrix")).toBe(adapter);
    await channels.startAll(() => undefined);
    expect(channels.health()).toMatchObject({ ok: true, running: 1, total: 1 });
    await fiber.dispose();
    expect(channels.has("matrix")).toBe(false);
    expect(channels.health()).toMatchObject({ ok: false, total: 0 });
  });

  test("a duplicate platform makes the second plugin fail without disturbing the first", async () => {
    const { ctx, channels } = kernel();
    const first = fakeAdapter("dup");
    const mk = (id: string, adapter: ChannelAdapter) =>
      definePlugin({
        id,
        name: id,
        description: "",
        defaultEnabled: false,
        configSchema: z.object({}),
        apply(c) {
          useChannel(c, adapter);
        },
      });
    const manager = new PluginManager(ctx, [mk("one", first), mk("two", fakeAdapter("dup"))], silentLog);
    await manager.enable("one");
    await expect(manager.enable("two")).rejects.toThrow("channel already registered: dup");
    expect(channels.get("dup")).toBe(first);
    await manager.disable("two");
    expect(channels.get("dup")).toBe(first);
    await manager.disposeAll();
    expect(channels.has("dup")).toBe(false);
  });
});

describe("channel-telegram plugin", () => {
  function telegramKernel() {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    const bot = new Bot("123:test", {
      botInfo: {
        id: BOT.id,
        is_bot: true,
        first_name: BOT.name,
        username: BOT.username,
        can_join_groups: true,
        can_read_all_group_messages: true,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
      } as never,
    });
    const tools = new ToolExecutor([], silentLog);
    const channels = new ChannelRegistry();
    const tasks = new TaskTracker();
    const config = { ownerId: OWNER_ID, timeZone: "Asia/Shanghai", dataDir: ".", rateLimit: { chatPerMin: 0, userPerMin: 0 } } as AppConfig;
    const ctx = createKernel(
      { repos, appConfig: config, tools, channels, tasks, log: silentLog, llm: new FakeLlm(() => ({ text: "hi" })) as never },
      silentLog,
    );
    const auth = { capabilitiesFor: async () => new Set(), isOwner: () => false };
    const runtime: TelegramRuntime = {
      bot,
      port,
      identity: BOT,
      auth: auth as never,
      admins: {} as never,
      verification: {} as never,
      pool: {} as never,
      stickers: {} as never,
      services: {} as never,
      shutdown: new AbortController().signal,
    };
    ctx.provide("telegram", runtime);
    return { ctx, bot, channels, repos, fake };
  }

  test("an empty provider manifest boots the Telegram pipeline with zero templates", async () => {
    const { ctx, bot, channels, repos } = telegramKernel();
    using _db = repos.db;
    const playbooks = new PlaybookRegistry();
    ctx.provide("playbooks", playbooks);
    const manager = createPluginManager(ctx, silentLog, [], [], []);
    try {
      await manager.startDefaults({ "channel-telegram": { polling: false, runner: false } });
      expect(manager.status()).toMatchObject([{ id: "channel-telegram", active: true }, { id: "web-admin", active: false }]);
      expect(pipelineSlot(bot).current).not.toBeNull();
      expect(channels.has("telegram")).toBe(true);
      expect(playbooks.list()).toEqual([]);
    } finally {
      await manager.disposeAll();
    }
  });

  test("is a built-in plugin, on by default, mounted after the playbooks", () => {
    expect(BUILTIN_PLUGINS.map((p) => [p.id, p.defaultEnabled])).toEqual([
      ["github-watch", true],
      ["http-json-watch", true],
      ["channel-telegram", true],
      ["web-admin", false],
    ]);
    expect(channelTelegram.configSchema.parse({})).toEqual({ polling: true, runner: true });
  });

  test("mounts the update pipeline and the Telegram adapter, and removes both on disable", async () => {
    const { ctx, bot, channels, repos } = telegramKernel();
    const manager = createPluginManager(ctx, silentLog);
    const inbound: string[] = [];
    await manager.enable("channel-telegram", { polling: false, runner: false });
    expect(manager.status().find((p) => p.id === "channel-telegram")).toMatchObject({ id: "channel-telegram", name: "Telegram", enabled: true, active: true });
    const adapter = channels.get("telegram");
    expect(adapter?.port.identity).toMatchObject({ platform: "telegram", id: String(BOT.id), username: BOT.username });
    expect(adapter?.isRunning()).toBe(false);
    expect(pipelineSlot(bot).current).not.toBeNull();

    // Feed one group message through the bot: the recorder (inside the pipeline) stores it.
    (adapter as unknown as { listener?: (m: unknown) => void }).listener = (m) => inbound.push((m as { text: string }).text);
    const date = Math.floor(Date.now() / 1000);
    const update = (id: number, text: string) =>
      ({
        update_id: id,
        message: { message_id: id, date, chat: { id: -100777, type: "supergroup", title: "G" }, from: { id: 5, is_bot: false, first_name: "U" }, text },
      }) as Update;
    await bot.handleUpdate(update(1, "first"));
    expect(repos.messages.recent(-100777, 10).map((m) => m.content)).toEqual(["first"]);
    await tick(1);
    expect(inbound).toEqual(["first"]);

    await manager.disable("channel-telegram");
    expect(channels.has("telegram")).toBe(false);
    expect(pipelineSlot(bot).current).toBeNull();
    await bot.handleUpdate(update(2, "second"));
    expect(repos.messages.recent(-100777, 10).map((m) => m.content)).toEqual(["first"]);

    // Re-enabling reuses the one permanent dispatcher (no duplicate middleware).
    await manager.enable("channel-telegram", { polling: false, runner: false });
    await bot.handleUpdate(update(3, "third"));
    expect(repos.messages.recent(-100777, 10).map((m) => m.content)).toEqual(["first", "third"]);
    await manager.disposeAll();
  });

  test("toInboundMessage normalizes a Telegram message", () => {
    const m = {
      message_id: 7,
      date: 1_700_000_000,
      chat: { id: -1001, type: "supergroup", title: "Group", is_forum: true },
      from: { id: 42, is_bot: false, first_name: "Ann", username: "ann" },
      is_topic_message: true,
      message_thread_id: 3,
      reply_to_message: { message_id: 6 },
      text: "hello",
    } as unknown as Message;
    expect(toInboundMessage(m)).toMatchObject({
      platform: "telegram",
      chatId: "-1001",
      chatType: "chat",
      chatTitle: "Group",
      threadId: "3",
      messageId: "7",
      senderId: "42",
      senderUsername: "ann",
      isBot: false,
      text: "hello",
      replyToMessageId: "6",
      timestampMs: 1_700_000_000_000,
    });
    const dm = toInboundMessage({ message_id: 1, date: 1, chat: { id: 9, type: "private", first_name: "Bo" }, from: { id: 9, is_bot: false, first_name: "Bo" }, text: "x" } as Message);
    expect(dm).toMatchObject({ chatType: "dm", chatTitle: "Bo" });
  });
});

describe("conversation core", () => {
  test("turns of one scope run strictly in order, one at a time", async () => {
    const scheduler = new TurnScheduler({ tasks: new TaskTracker(), maxConcurrent: 4, maxQueuedPerScope: 10 });
    const log: string[] = [];
    let inFlight = 0;
    for (let i = 0; i < 5; i++) {
      scheduler.submit("chat-a", async () => {
        inFlight++;
        expect(inFlight).toBe(1);
        log.push(`start${i}`);
        await tick(2);
        log.push(`end${i}`);
        inFlight--;
      });
    }
    while (scheduler.depth("chat-a") > 0) await tick(2);
    expect(log).toEqual(["start0", "end0", "start1", "end1", "start2", "end2", "start3", "end3", "start4", "end4"]);
  });

  test("the global concurrency bound holds across scopes", async () => {
    const tasks = new TaskTracker();
    const scheduler = new TurnScheduler({ tasks, maxConcurrent: 2 });
    for (let i = 0; i < 6; i++) scheduler.submit(`chat-${i}`, async () => void (await tick(5)));
    await tick(1);
    expect(scheduler.active).toBe(2);
    expect(await tasks.idle(2_000)).toBe(true);
    expect(scheduler.peakActive).toBe(2);
    expect(scheduler.active).toBe(0);
  });

  test("a full scope queue drops further turns; a closed tracker refuses them", async () => {
    const tasks = new TaskTracker();
    const scheduler = new TurnScheduler({ tasks, maxQueuedPerScope: 2 });
    let ran = 0;
    let dropped = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    for (let i = 0; i < 4; i++) {
      scheduler.submit("busy", async () => {
        ran++;
        await gate;
      }, { onDropped: () => dropped++ });
    }
    await tick(1);
    expect(dropped).toBe(2);
    release();
    await tasks.drain(1_000);
    expect(ran).toBe(2);
    expect(scheduler.submit("busy", async () => undefined)).toBe("shutdown");
  });

  test("around() wraps the turn and errors reach onError", async () => {
    const tasks = new TaskTracker();
    const scheduler = new TurnScheduler({ tasks });
    const seen: string[] = [];
    scheduler.submit("k", async () => {
      seen.push("turn");
      throw new Error("bad turn");
    }, {
      around: async (run) => {
        seen.push("before");
        try {
          await run();
        } finally {
          seen.push("after");
        }
      },
      onError: (err) => seen.push((err as Error).message),
    });
    await tasks.idle(1_000);
    expect(seen).toEqual(["before", "turn", "after", "bad turn"]);
  });

  test("admit charges the rate limiter when one is configured", () => {
    const calls: Array<[number, number | null]> = [];
    const limited = new TurnScheduler({
      tasks: new TaskTracker(),
      rateLimiter: { check: (c, u) => (calls.push([c, u]), { allowed: calls.length < 2, retryAfterMs: calls.length < 2 ? 0 : 500 }) },
    });
    expect(limited.admit(1, 2)).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limited.admit(1, null)).toEqual({ allowed: false, retryAfterMs: 500 });
    expect(calls).toEqual([
      [1, 2],
      [1, null],
    ]);
    expect(new TurnScheduler({ tasks: new TaskTracker() }).admit(1, 2).allowed).toBe(true);
  });

  test("decideWake is platform-agnostic", () => {
    const cfg = { wakeKeywords: ["鲸鱼"], randomReplyProb: 1, randomCooldownSec: 60, quietHours: { enabled: false, start: "00:00", end: "00:00" } } as unknown as ChatConfig;
    const opts = { now: Date.now(), timeZone: "UTC", lastRandomAt: 0, rand: () => 0 };
    const base = { chatType: "group", mentioned: false, repliedToBot: false, text: "" };
    expect(decideWake({ ...base, chatType: "private" }, null, opts)).toBe("dm");
    expect(decideWake({ ...base, chatType: "channel", mentioned: true }, cfg, opts)).toBeNull();
    expect(decideWake({ ...base, mentioned: true }, cfg, opts)).toBe("mention");
    expect(decideWake({ ...base, repliedToBot: true }, cfg, opts)).toBe("reply");
    expect(decideWake({ ...base, text: "小鲸鱼在吗" }, cfg, opts)).toBe("keyword");
    expect(decideWake(base, cfg, opts)).toBe("random");
    expect(decideWake(base, cfg, { ...opts, lastRandomAt: opts.now })).toBeNull();
    expect(decideWake(base, null, opts)).toBeNull();
  });

  test("runConversationTurn strips sticker tags and reports tool-only turns", async () => {
    const llm = new FakeLlm(() => ({ text: '好的 <whale-sticker id="s3"/>' }));
    const out = await runConversationTurn({ llm, log: silentLog }, { sessionKey: "s", messages: [{ role: "user", content: "hi" }] });
    expect(out.reply).toBe("好的");
    expect(out.stickerIds).toEqual(["s3"]);
    expect(out.result.llmCalls).toBe(1);
    expect(llm.calls[0]?.slot).toBe("chat");

    const silent = new FakeLlm((_p, call) =>
      call === 0 ? { toolCalls: [{ id: "1", name: "t", argumentsJson: "{}" }] } : { text: "" },
    );
    const tools = { definitions: () => [{ name: "t", description: "t", parameters: { type: "object" } }], run: async () => ({ content: "ok", isError: false }) };
    const quiet = await runConversationTurn({ llm: silent, log: silentLog }, { sessionKey: "s", messages: [{ role: "user", content: "x" }], tools });
    expect(quiet.reply).toBe("✅ 已处理。");
  });

  test("runConversationTurn honours the abort signal", async () => {
    const llm = new FakeLlm(async (p) => {
      await new Promise((_, reject) => p.abortSignal?.addEventListener("abort", () => reject(p.abortSignal?.reason)));
      return { text: "never" };
    });
    const ac = new AbortController();
    const turn = runConversationTurn({ llm, log: silentLog }, { sessionKey: "s", messages: [{ role: "user", content: "x" }], signal: ac.signal });
    ac.abort(new Error("shutdown"));
    await expect(turn).rejects.toThrow();
  });
});
