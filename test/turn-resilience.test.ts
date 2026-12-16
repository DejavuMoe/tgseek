import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { BackgroundTaskManager } from "../src/agent/background";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { InboundMessage, InboundSender } from "../src/channels/types";
import { runAgentLoop, SKIPPED_FOR_TIME_NOTICE, SOFT_DEADLINE_NOTICE } from "../src/llm/agent-loop";
import type { LlmRegistry } from "../src/llm/registry";
import { messageTextOf, type LlmGenerateParams, type LlmGenerateResult } from "../src/llm/types";
import { PrivacyGuard } from "../src/privacy";
import type { Capability } from "../src/scope";
import { runtimeSettingsSchema } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import type { ChatRateLimiter } from "../src/util/ratelimit";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, makePort, makeServices, OWNER_ID, sender, silentLog } from "./helpers";

const ALICE = sender("7", { name: "Alice", username: "alice" });
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

type Reply = (params: LlmGenerateParams, call: number) => Partial<LlmGenerateResult> | Promise<Partial<LlmGenerateResult>>;

function promptText(params: LlmGenerateParams): string {
  return params.messages.map((m) => messageTextOf(m.content)).join("\n");
}

function mention(from: InboundSender, text: string): InboundMessage {
  return inbound({ chatId: GROUP_ID, chatTitle: "Test group", sender: from, text: `@tgseek_bot ${text}`, mentionsSelf: true });
}

function harness(
  reply: Reply,
  opts: { timeoutSec?: number; toolMs?: number; caps?: Array<Exclude<Capability, "system">>; rateLimiter?: Pick<ChatRateLimiter, "check">; react?: boolean } = {},
) {
  const repos = freshRepos();
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
  const { port, fake, channels } = makePort(repos, undefined, privacy);
  const reactions: Array<{ messageId: string; emoji: string | null }> = [];
  if (opts.react) {
    (fake.port as { react?: (chatId: string, messageId: string, emoji: string | null) => Promise<void> }).react = async (_chatId, messageId, emoji) => {
      reactions.push({ messageId, emoji });
    };
  }
  const admins = new AdminCache(channels, silentLog);
  const auth = new AuthService(repos.acl, admins, new OwnerDirectory(repos.owners));
  const llm = new FakeLlm(async (params, call) => reply(params, call));
  const tasks = new TaskTracker();
  const executor = createToolExecutor(silentLog);
  executor.register({
    name: "test_slow_lookup",
    description: "Looks something up, slowly.",
    schema: z.object({}),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    phase: 1,
    execute: async () => {
      await Bun.sleep(opts.toolMs ?? 0);
      return { rows: 3 };
    },
  });
  const background = new BackgroundTaskManager({ llm, port, executor, privacy, log: silentLog });
  cleanup.push(() => background.drain(1_000));
  const services = makeServices(repos, port, { llm: llm as unknown as LlmRegistry, admins, channels, tools: executor, background, privacy });
  const pipeline = new InboundPipeline({
    timeZone: "Asia/Shanghai",
    repos, port, llm, auth, admins, executor, services,
    verification: {
      startMemberVerification: async () => undefined,
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    tasks,
    shutdown: new AbortController().signal,
    log: silentLog,
    compactor: null,
    rateLimiter: opts.rateLimiter ?? null,
    chatTurnTimeoutSec: opts.timeoutSec === undefined ? undefined : () => opts.timeoutSec!,
  });
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", opts.caps ?? ["chat"], OWNER_ID);
  const handle = (m: InboundMessage) => pipeline.handle({ type: "message", message: m });
  const send = async (m: InboundMessage) => {
    await handle(m);
    expect(await tasks.idle(5_000)).toBe(true);
  };
  /** Everything the chat was shown: sent messages and the placeholders edited into replies. */
  const shown = () =>
    [...fake.callsOf("send"), ...fake.callsOf("edit")].map((c) => (c.args[c.method === "send" ? 1 : 2] as { text: string }).text).join("\n");
  const settled = async () => {
    for (let i = 0; i < 200 && background.list().some((task) => !task.finishedAt); i++) await Bun.sleep(10);
  };
  return { repos, llm, fake, background, tasks, reactions, handle, send, shown, settled };
}

const slowCall = { toolCalls: [{ id: "c1", name: "test_slow_lookup", argumentsJson: "{}" }] };

describe("soft deadline of the agent loop", () => {
  test("no further tool round starts once the time is nearly up; one call with tools disabled wraps up", async () => {
    const soft = new AbortController();
    const llm = new FakeLlm((_p, call) => (call === 0 ? slowCall : { text: "Half done: the lookup ran, the report is still open." }));
    const result = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      softDeadline: { signal: soft.signal },
      tools: {
        definitions: () => [{ name: "test_slow_lookup", description: "", parameters: { type: "object" } }],
        run: async () => {
          soft.abort();
          return { content: "{}", isError: false };
        },
      },
    });
    expect(result).toMatchObject({ softDeadlineHit: true, llmCalls: 2, text: "Half done: the lookup ran, the report is still open." });
    expect(llm.calls[1]!.toolChoice).toBe("none");
    expect(llm.calls[1]!.messages.at(-1)).toEqual({ role: "user", content: SOFT_DEADLINE_NOTICE });
  });

  test("a turn that has not used tools is left alone, and the handover notice replaces the default", async () => {
    const fired = AbortSignal.abort();
    const plain = new FakeLlm(() => ({ text: "hi" }));
    expect(await runAgentLoop(plain, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }], softDeadline: { signal: fired } }))
      .toMatchObject({ text: "hi", llmCalls: 1 });
    const llm = new FakeLlm((_p, call) => (call === 0 ? slowCall : { text: "handed over" }));
    await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      softDeadline: { signal: fired, onReached: () => "[system notice] continues as bg_12345678" },
      tools: { definitions: () => [{ name: "test_slow_lookup", description: "", parameters: { type: "object" } }], run: async () => ({ content: "{}", isError: false }) },
    });
    expect(llm.calls[1]!.messages.at(-1)!.content).toBe("[system notice] continues as bg_12345678");
  });
});

describe("turn resilience in the pipeline", () => {
  test("the turn time limit is a setting between 60 and 900 seconds", () => {
    expect(runtimeSettingsSchema.parse({}).chatTurnTimeoutSec).toBe(180);
    expect(runtimeSettingsSchema.safeParse({ chatTurnTimeoutSec: 59 }).success).toBe(false);
    expect(runtimeSettingsSchema.safeParse({ chatTurnTimeoutSec: 901 }).success).toBe(false);
    expect(runtimeSettingsSchema.parse({ chatTurnTimeoutSec: 600 }).chatTurnTimeoutSec).toBe(600);
  });

  test("a slow turn of a caller who may start background tasks is handed over instead of failing", async () => {
    const h = harness(
      (params, call) => {
        if (params.sessionKey.startsWith("bg_")) return { text: "The full report." };
        return call === 0 ? slowCall : { text: "The lookup is done; the rest follows." };
      },
      { timeoutSec: 1, toolMs: 850, caps: ["chat", "task"] },
    );
    await h.send(mention(ALICE, "compile the long report"));
    const chat = h.llm.calls.filter((c) => !c.sessionKey.startsWith("bg_"));
    expect(chat).toHaveLength(2);
    expect(chat[1]!.toolChoice).toBe("none");
    const notice = chat[1]!.messages.at(-1)!.content as string;
    const taskId = /background task (bg_[0-9a-f]{8})/.exec(notice)?.[1];
    expect(taskId).toBeDefined();
    await h.settled();
    // The task inherits what the turn already did.
    const task = h.llm.calls.find((c) => c.sessionKey === taskId)!;
    expect(promptText(task)).toContain("compile the long report");
    expect(promptText(task)).toContain("test_slow_lookup");
    expect(promptText(task)).toContain('"rows":3');
    const sent = h.shown();
    expect(sent).toContain("The lookup is done; the rest follows.");
    expect(sent).toContain("The full report.");
    expect(sent).not.toContain("模型暂时不可用");
  });

  test("a caller who may not start background tasks gets a wrap-up instead", async () => {
    const h = harness((_params, call) => (call === 0 ? slowCall : { text: "Only the lookup is done." }), { timeoutSec: 1, toolMs: 850 });
    await h.send(mention(ALICE, "compile the long report"));
    expect(h.llm.calls).toHaveLength(2);
    expect(h.llm.calls[1]!.messages.at(-1)).toEqual({ role: "user", content: SOFT_DEADLINE_NOTICE });
    expect(h.background.list()).toHaveLength(0);
    expect(h.shown()).toContain("Only the lookup is done.");
  });

  test("a request that ran out of time goes on as a background task when its sender may start one", async () => {
    // The model itself is slow: no tool has run when the time limit ends the turn, so the soft deadline never handed over.
    const hang = (params: LlmGenerateParams) => new Promise<never>((_resolve, reject) => params.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    const h = harness((params) => (params.sessionKey.startsWith("bg_") ? { text: "The full report." } : hang(params)), { timeoutSec: 0.3, caps: ["chat", "task"] });
    await h.send(mention(ALICE, "compile the long report"));
    await h.settled();
    const [task] = h.background.list();
    expect(task).toBeDefined();
    expect(h.background.list()).toHaveLength(1);
    expect(promptText(h.llm.calls.find((c) => c.sessionKey === task!.id)!)).toContain("compile the long report");
    const sent = h.shown();
    expect(sent).toContain(task!.id);
    expect(sent).toContain("后台任务");
    expect(sent).not.toContain("处理超时");
    expect(sent).toContain("The full report.");

    // Without the right to start one, the request ends with the time-limit notice as before.
    const plain = harness((params) => hang(params), { timeoutSec: 0.3 });
    await plain.send(mention(ALICE, "compile the long report"));
    expect(plain.background.list()).toHaveLength(0);
    expect(plain.shown()).toContain("处理超时");
  });

  test("running out of time is reported as a timeout, a provider failure as the model being unavailable", async () => {
    const slow = harness(() => slowCall, { timeoutSec: 0.3, toolMs: 450 });
    await slow.send(mention(ALICE, "look it up"));
    expect(slow.shown()).toContain("处理超时");
    expect(slow.shown()).not.toContain("模型暂时不可用");
    const down = harness(() => {
      throw new Error("provider down");
    });
    await down.send(mention(ALICE, "hello"));
    expect(down.shown()).toContain("模型暂时不可用");
  });

  test("a rate-limited caller is told once per window: by a reaction, or by text where the platform has none", async () => {
    const limiter = { check: () => ({ allowed: false, retryAfterMs: 5_000 }) };
    const withReact = harness(() => ({ text: "never" }), { rateLimiter: limiter, react: true });
    const first = mention(ALICE, "one");
    await withReact.send(first);
    await withReact.send(mention(ALICE, "two"));
    expect(withReact.reactions).toEqual([{ messageId: first.messageId, emoji: "😴" }]);
    expect(withReact.llm.calls).toHaveLength(0);
    expect(withReact.fake.sent).toHaveLength(0);

    const textOnly = harness(() => ({ text: "never" }), { rateLimiter: limiter });
    await textOnly.send(mention(ALICE, "one"));
    await textOnly.send(mention(ALICE, "two"));
    expect(textOnly.fake.sent).toHaveLength(1);
    expect(textOnly.fake.sentTexts[0]).toContain("5 秒");
    // The notice is not conversation: it is not stored as history.
    expect(textOnly.repos.messages.recent(GROUP_SCOPE, 10).some((m) => m.content.includes("5 秒"))).toBe(false);
  });

  test("a message that finds its sender's lane full gets a reaction", async () => {
    const gate = Promise.withResolvers<void>();
    const h = harness(async () => {
      await gate.promise;
      return { text: "ok" };
    }, { react: true });
    const messages = ["one", "two", "three", "four"].map((text) => mention(ALICE, text));
    for (const m of messages) await h.handle(m);
    await Bun.sleep(20);
    expect(h.reactions).toEqual([{ messageId: messages[3]!.messageId, emoji: "🤯" }]);
    gate.resolve();
    expect(await h.tasks.idle(5_000)).toBe(true);
    expect(h.llm.calls).toHaveLength(3);
  });
});

describe("read-only tools in one round", () => {
  function timeline() {
    const events: string[] = [];
    const run = async (name: string) => {
      events.push(`start:${name}`);
      await Bun.sleep(40);
      events.push(`end:${name}`);
      return { content: "{}", isError: false };
    };
    return { events, run };
  }
  const call = (id: string, name: string) => ({ id, name, argumentsJson: "{}" });
  const definitions = () => ["read_a", "read_b", "write_c"].map((name) => ({ name, description: "", parameters: { type: "object" } }));

  test("neighbouring read-only calls overlap in time; a write never does, and results keep the model's order", async () => {
    const t = timeline();
    const seen: string[] = [];
    const llm = new FakeLlm((_p, i) =>
      i === 0 ? { toolCalls: [call("1", "read_a"), call("2", "read_b"), call("3", "write_c"), call("4", "read_a")] } : { text: "done" },
    );
    await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      onToolRun: (c) => seen.push(c.id),
      tools: { definitions, run: (c) => t.run(`${c.name}#${c.id}`), readOnly: (name) => name.startsWith("read_") },
    });
    expect(t.events).toEqual([
      "start:read_a#1", "start:read_b#2", "end:read_a#1", "end:read_b#2",
      "start:write_c#3", "end:write_c#3",
      "start:read_a#4", "end:read_a#4",
    ]);
    expect(seen).toEqual(["1", "2", "3", "4"]);
    expect(llm.calls[1]!.messages.filter((m) => m.role === "tool").map((m) => (m as { toolCallId: string }).toolCallId)).toEqual(["1", "2", "3", "4"]);
  });

  test("every model call and every tool run reports how long it took", async () => {
    const t = timeline();
    const tools: Array<[string, number | undefined]> = [];
    const models: Array<[number, boolean]> = [];
    const llm = new FakeLlm((_p, i) => {
      if (i === 0) return { toolCalls: [call("1", "read_a"), call("2", "write_c")] };
      throw new Error("provider down");
    });
    await expect(runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      onToolRun: (c, _o, ms) => tools.push([c.id, ms]),
      onModelCall: (ms, ok) => models.push([ms, ok]),
      tools: { definitions, run: (c) => t.run(`${c.name}#${c.id}`), readOnly: (name) => name.startsWith("read_") },
    })).rejects.toThrow("provider down");
    expect(tools.map(([id]) => id)).toEqual(["1", "2"]);
    for (const [, ms] of tools) expect(ms).toBeGreaterThanOrEqual(0);
    // The call that failed is reported too: that is where a turn that ran out of time spent it.
    expect(models.map(([, ok]) => ok)).toEqual([true, false]);
  });

  test("nothing further starts once the turn was stopped while a batch was running", async () => {
    const t = timeline();
    const seen: string[] = [];
    const stop = new AbortController();
    const llm = new FakeLlm(() => ({ toolCalls: [call("1", "read_a"), call("2", "write_c")] }));
    const run = runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }], signal: stop.signal,
      onToolRun: (c) => seen.push(c.id),
      tools: { definitions, run: (c) => t.run(`${c.name}#${c.id}`), readOnly: (name) => name.startsWith("read_") },
    });
    setTimeout(() => stop.abort(new Error("time is up")), 10);
    await expect(run).rejects.toThrow("time is up");
    // The read that was running finished and is recorded; the write after it never started.
    expect(t.events).toEqual(["start:read_a#1", "end:read_a#1"]);
    expect(seen).toEqual(["1"]);
  });

  test("calls left in a round when the time is nearly up are answered as not run", async () => {
    const t = timeline();
    const soft = new AbortController();
    const llm = new FakeLlm((_p, i) => (i === 0 ? { toolCalls: [call("1", "read_a"), call("2", "write_c"), call("3", "read_b")] } : { text: "wrapped up" }));
    setTimeout(() => soft.abort(), 10);
    const result = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      softDeadline: { signal: soft.signal },
      tools: { definitions, run: (c) => t.run(`${c.name}#${c.id}`), readOnly: (name) => name.startsWith("read_") },
    });
    expect(t.events).toEqual(["start:read_a#1", "end:read_a#1"]);
    expect(result.toolRuns).toEqual([{ name: "read_a", isError: false }, { name: "write_c", isError: true }, { name: "read_b", isError: true }]);
    // Every call still has its result, in the model's order, and the next request is the wrap-up.
    const results = llm.calls[1]!.messages.filter((m) => m.role === "tool").map((m) => messageTextOf(m.content));
    expect(results).toEqual(["{}", SKIPPED_FOR_TIME_NOTICE, SKIPPED_FOR_TIME_NOTICE]);
    expect(result).toMatchObject({ softDeadlineHit: true, text: "wrapped up" });
  });

  test("at most four reads run together, and a runner that does not say runs everything in order", async () => {
    const t = timeline();
    let running = 0;
    let peak = 0;
    const llm = new FakeLlm((_p, i) =>
      i === 0 ? { toolCalls: Array.from({ length: 6 }, (_, n) => call(String(n), "read_a")) } : { text: "done" },
    );
    await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      tools: {
        definitions,
        readOnly: () => true,
        run: async () => {
          peak = Math.max(peak, ++running);
          await Bun.sleep(20);
          running--;
          return { content: "{}", isError: false };
        },
      },
    });
    expect(peak).toBe(4);
    const plain = new FakeLlm((_p, i) => (i === 0 ? { toolCalls: [call("1", "read_a"), call("2", "read_b")] } : { text: "done" }));
    await runAgentLoop(plain, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      tools: { definitions, run: (c) => t.run(c.name) },
    });
    expect(t.events).toEqual(["start:read_a", "end:read_a", "start:read_b", "end:read_b"]);
  });

  test("the executor reports only tools declared read-only", () => {
    const h = harness(() => ({ text: "ok" }));
    const executor = createToolExecutor(silentLog);
    const runner = executor.runner({} as never);
    expect(runner.readOnly?.("memory_search")).toBe(true);
    expect(runner.readOnly?.("web_fetch_clean")).toBe(true);
    expect(runner.readOnly?.("memory_save")).toBe(false);
    expect(runner.readOnly?.("mod_kick_ban")).toBe(false);
    expect(runner.readOnly?.("no_such_tool")).toBe(false);
    expect(h.llm.calls).toHaveLength(0);
  });
});
