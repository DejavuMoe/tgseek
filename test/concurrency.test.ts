import { describe, expect, test } from "bun:test";
import { Bot } from "grammy";
import type { Message, Update, User } from "grammy/types";
import { MAX_CONCURRENT_TURNS, MAX_QUEUED_PER_CHAT, turnQueueKey, turnSessionKey } from "../src/agent/conversation";
import { createChatHandler, TypingKeeper } from "../src/bot/handlers/chat";
import { AdminCache, AuthService, dmGate } from "../src/bot/middlewares/auth";
import { recorder } from "../src/bot/middlewares/recorder";
import { StickerService } from "../src/bot/stickers";
import type { AppConfig } from "../src/config";
import { sessionHeaderValue } from "../src/llm/adapters/http";
import type { LlmRegistry } from "../src/llm/registry";
import { messageTextOf, type LlmGenerateParams } from "../src/llm/types";
import { scopeForChat } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { Semaphore, TaskTracker } from "../src/util/tasks";
import { BOT, FakeApi, FakeLlm, freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, richText, silentLog } from "./helpers";

const ALICE: User = { id: 7, is_bot: false, first_name: "Alice" };
const BOB: User = { id: 8, is_bot: false, first_name: "Bob" };
const PLACEHOLDER = "<i>思考中…</i>";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Yields to the event loop until `cond` holds; fails instead of hanging. Condition-based, not time-based. */
async function waitFor(cond: () => boolean, label: string, maxTurns = 2_000): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/** Lets every pending microtask/macrotask chain run, to show something did NOT start. */
async function settle(turns = 50): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Trigger msg_id of an LLM call (from the final user turn's reply marker). */
function triggerOf(params: LlmGenerateParams): number {
  const last = messageTextOf(params.messages.at(-1)!.content);
  const m = /\[请回复 msg_id=(\d+) 这条消息\]/.exec(last);
  if (!m) throw new Error(`no trigger marker in: ${last.slice(-200)}`);
  return Number(m[1]);
}

function mention(id: number, from: User, threadId?: number): Message {
  return {
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    chat: { id: GROUP_ID, type: "supergroup", title: "测试群", is_forum: threadId !== undefined },
    from,
    text: `@tgseek_bot 帮我查点东西 #${id}`,
    entities: [{ type: "mention", offset: 0, length: 11 }],
    ...(threadId !== undefined ? { is_topic_message: true, message_thread_id: threadId } : {}),
  } as Message;
}

/**
 * Group chat pipeline whose model answers are gated per trigger msg_id: a turn
 * stays "in the model" until the test calls `reply(msgId, text)`.
 */
function harness(opts: { rateLimit?: { chatPerMin: number; userPerMin: number } } = {}) {
  const repos = freshRepos();
  const fake = new FakeApi();
  const { port } = makePort(repos, fake);
  const admins = new AdminCache(port, silentLog);
  const auth = new AuthService(repos, admins, OWNER_ID);
  const gates = new Map<number, ReturnType<typeof deferred<string>>>();
  const gate = (msgId: number) => {
    let d = gates.get(msgId);
    if (!d) gates.set(msgId, (d = deferred<string>()));
    return d;
  };
  let inFlight = 0;
  let peakInFlight = 0;
  const llm = new FakeLlm(async (params) => {
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      return { text: await gate(triggerOf(params)).promise };
    } finally {
      inFlight--;
    }
  });
  const tasks = new TaskTracker();
  const shutdown = new AbortController();
  const stickers = new StickerService(repos, port, silentLog, () => Date.now());
  const bot = new Bot("123456:" + "x".repeat(35), {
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
  bot.use(dmGate(auth, silentLog));
  bot.use(recorder(repos, silentLog));
  bot.on(
    "message",
    createChatHandler({
      config: { timeZone: "Asia/Shanghai", ownerId: OWNER_ID, ...(opts.rateLimit ? { rateLimit: opts.rateLimit } : {}) } as AppConfig,
      repos,
      port,
      llm,
      auth,
      executor: createToolExecutor(silentLog),
      services: makeServices(repos, port, { llm: llm as unknown as LlmRegistry, admins, stickers }),
      tasks,
      shutdown: shutdown.signal,
      log: silentLog,
      runtime: () => ({ version: "v0.0.0-test", model: "mock-model" }),
      summaries: null,
    }),
  );
  repos.acl.grant(`chat:${GROUP_ID}`, "role", "everyone", ["chat"], OWNER_ID);

  // Remember which placeholder message answers which trigger.
  const placeholderFor = new Map<number, number>();
  fake.handlers.sendRichMessage = (chatId, rich, opts) => {
    const id = fake.nextMessageId++;
    const replyTo = (opts as { reply_parameters?: { message_id: number } } | undefined)?.reply_parameters?.message_id;
    if (replyTo !== undefined && richText(rich) === PLACEHOLDER) placeholderFor.set(replyTo, id);
    return { message_id: id, chat: { id: chatId }, rich_message: rich, date: Math.floor(Date.now() / 1000) };
  };

  let updateId = 1;
  /** Delivers an update; returns once the middleware has queued the turn (not when it finishes). */
  const dispatch = (m: Message) => bot.handleUpdate({ update_id: updateId++, message: m } as Update);
  const triggers = () => llm.calls.map(triggerOf);
  const reply = (msgId: number, text: string) => gate(msgId).resolve(text);
  const editsOf = (placeholderId: number) =>
    fake.callsOf("editMessageText").filter((c) => c.args[0] === GROUP_ID && c.args[1] === placeholderId).map((c) => richText(c.args[2]));
  return {
    repos,
    fake,
    llm,
    tasks,
    shutdown,
    dispatch,
    triggers,
    reply,
    editsOf,
    placeholderFor,
    peak: () => peakInFlight,
    sessionUuid: () => repos.settings.getChat(GROUP_ID)!.sessionUuid,
  };
}

describe("turn lanes and session keys (pure)", () => {
  const group = scopeForChat({ id: GROUP_ID, type: "supergroup" });
  const dm = scopeForChat({ id: ALICE.id, type: "private" });

  test("group lanes are per caller and topic; DMs keep one lane per chat", () => {
    expect(turnQueueKey(group, 7)).toBe(`chat:${GROUP_ID}:t:0:u:7`);
    expect(turnQueueKey(group, 7)).not.toBe(turnQueueKey(group, 8));
    expect(turnQueueKey(group, 7, 42)).not.toBe(turnQueueKey(group, 7));
    expect(turnQueueKey(group, null)).toBe(`chat:${GROUP_ID}:t:0:u:anon`);
    expect(turnQueueKey(dm, ALICE.id)).toBe(`dm:${ALICE.id}`);
    expect(turnQueueKey(dm, ALICE.id, 5)).toBe(`dm:${ALICE.id}`);
  });

  test("session keys: distinct per group caller, stable per caller, unchanged in DMs", () => {
    const base = "0193e4c2-7b1a-7c3d-9e8f-a1b2c3d4e5f6";
    const a = turnSessionKey(base, group, ALICE.id);
    const b = turnSessionKey(base, group, BOB.id);
    expect(a).not.toBe(b);
    expect(turnSessionKey(base, group, ALICE.id)).toBe(a);
    expect(turnSessionKey(base, group, ALICE.id, 3)).not.toBe(a);
    expect(turnSessionKey(base, dm, ALICE.id)).toBe(base);
    // Opaque: the suffix is a short hex hash, never the raw Telegram user id or topic.
    expect(a).toMatch(new RegExp(`^${base}-[0-9a-f]{12}$`));
    expect(turnSessionKey(base, group, 1795429144)).not.toContain("1795429144");
    expect(turnSessionKey(base, group, null)).not.toContain("anon");
    // The OpenCode header (alphanumerics only) stays distinct, valid and unambiguous.
    const headers = [a, b, turnSessionKey(base, group, 1, 23), turnSessionKey(base, group, 12, 3), turnSessionKey(base, group, null)].map(sessionHeaderValue);
    expect(new Set(headers).size).toBe(headers.length);
    for (const h of headers) expect(h).toMatch(/^ses_[A-Za-z0-9]+$/);
    expect(sessionHeaderValue(turnSessionKey(base, dm, ALICE.id))).toBe(sessionHeaderValue(base));
  });

  test("global bound leaves room for several concurrent group callers", () => {
    expect(MAX_CONCURRENT_TURNS).toBe(8);
    expect(MAX_QUEUED_PER_CHAT).toBe(3);
  });
});

describe("TypingKeeper", () => {
  test("concurrent turns share one indicator per topic; it stops after the last release", () => {
    const sent: Array<[number, number | undefined]> = [];
    const keeper = new TypingKeeper((chatId, threadId) => void sent.push([chatId, threadId]), 60_000);
    const releaseA = keeper.acquire(GROUP_ID);
    const releaseB = keeper.acquire(GROUP_ID);
    const releaseTopic = keeper.acquire(GROUP_ID, 9);
    expect(sent).toEqual([
      [GROUP_ID, undefined],
      [GROUP_ID, 9],
    ]);
    expect(keeper.size).toBe(2);
    releaseA();
    releaseA(); // idempotent: must not release B's reference
    expect(keeper.size).toBe(2);
    releaseB();
    expect(keeper.size).toBe(1);
    releaseTopic();
    expect(keeper.size).toBe(0);
  });
});

describe("multi-user summoning in one group", () => {
  test("different users run their LLM turns concurrently, with distinct session keys", async () => {
    const h = harness();
    await h.dispatch(mention(10, ALICE));
    await h.dispatch(mention(11, BOB));
    // Both turns are inside the model at the same time: neither gate has been released.
    await waitFor(() => h.llm.calls.length === 2, "both users' turns reach the model");
    expect(h.triggers().sort()).toEqual([10, 11]);
    expect(h.peak()).toBe(2);

    const keyOf = (msgId: number) => h.llm.calls.find((c) => triggerOf(c) === msgId)!.sessionKey;
    const group = scopeForChat({ id: GROUP_ID, type: "supergroup" });
    expect(keyOf(10)).toBe(turnSessionKey(h.sessionUuid(), group, ALICE.id));
    expect(keyOf(11)).toBe(turnSessionKey(h.sessionUuid(), group, BOB.id));
    expect(keyOf(10)).toMatch(/-[0-9a-f]{12}$/);
    expect(sessionHeaderValue(keyOf(10))).not.toBe(sessionHeaderValue(keyOf(11)));

    h.reply(11, "回复Bob");
    h.reply(10, "回复Alice");
    expect(await h.tasks.idle(5_000)).toBe(true);
  });

  test("the same user's rapid messages stay strictly serialized, on one stable session key", async () => {
    const h = harness();
    await h.dispatch(mention(10, ALICE));
    await h.dispatch(mention(11, ALICE));
    await waitFor(() => h.llm.calls.length === 1, "first turn reaches the model");
    await settle();
    expect(h.llm.calls.length).toBe(1); // the second turn waits for the first
    expect(h.triggers()).toEqual([10]);

    h.reply(10, "第一条");
    await waitFor(() => h.llm.calls.length === 2, "second turn starts after the first finished");
    expect(h.triggers()).toEqual([10, 11]);
    expect(h.peak()).toBe(1);
    expect(h.llm.calls[0]!.sessionKey).toBe(h.llm.calls[1]!.sessionKey);

    h.reply(11, "第二条");
    expect(await h.tasks.idle(5_000)).toBe(true);
  });

  test("queue overflow drops only the flooding user's excess turns, never another user's", async () => {
    const h = harness();
    const flood = [10, 11, 12, 13, 14];
    for (const id of flood) await h.dispatch(mention(id, ALICE));
    await waitFor(() => h.llm.calls.length === 1, "Alice's first turn reaches the model");

    // Bob is not stuck behind Alice's full lane: his turn starts while hers is still running.
    await h.dispatch(mention(20, BOB));
    await waitFor(() => h.llm.calls.length === 2, "Bob's turn reaches the model");
    expect(h.triggers()).toEqual([10, 20]);

    for (const id of [...flood, 20]) h.reply(id, `回复 ${id}`);
    expect(await h.tasks.idle(5_000)).toBe(true);
    const ran = h.triggers();
    // Lane depth 3 = 1 running + 2 waiting: 13 and 14 were dropped; Bob's turn ran.
    expect(ran.filter((id) => id < 20)).toEqual([10, 11, 12]);
    expect(ran).toContain(20);
    expect(ran.length).toBe(4);
  });

  test("concurrent group turns each own their placeholder and reply to their own msg_id", async () => {
    const h = harness();
    await h.dispatch(mention(10, ALICE));
    await h.dispatch(mention(11, BOB));
    await waitFor(() => h.llm.calls.length === 2 && h.placeholderFor.size === 2, "both placeholders sent");

    const pa = h.placeholderFor.get(10)!;
    const pb = h.placeholderFor.get(11)!;
    expect(pa).not.toBe(pb);

    // Finish in the opposite order of arrival.
    h.reply(11, "回复Bob");
    await waitFor(() => h.editsOf(pb).length === 1, "Bob's placeholder replaced");
    expect(h.editsOf(pb)).toEqual(["回复Bob"]);
    expect(h.editsOf(pa)).toEqual([]); // Alice's placeholder untouched while her turn still runs

    h.reply(10, "回复Alice");
    expect(await h.tasks.idle(5_000)).toBe(true);
    expect(h.editsOf(pa)).toEqual(["回复Alice"]);
    expect(h.editsOf(pb)).toEqual(["回复Bob"]);
    expect(h.fake.callsOf("deleteMessage").length).toBe(0);

    const placeholders = h.fake.callsOf("sendRichMessage").filter((c) => richText(c.args[1]) === PLACEHOLDER);
    expect(placeholders.map((c) => (c.args[2] as { reply_parameters: { message_id: number } }).reply_parameters.message_id).sort()).toEqual([10, 11]);

    // Each recorded bot reply points at its own trigger.
    const botReplies = h.repos.messages.recent(GROUP_ID).filter((m) => m.senderId === BOT.id);
    expect(botReplies.find((m) => m.content === "回复Alice")?.replyToMsgId).toBe(10);
    expect(botReplies.find((m) => m.content === "回复Bob")?.replyToMsgId).toBe(11);
  });

  test("typing indicator survives the first of two concurrent turns finishing", async () => {
    const h = harness();
    await h.dispatch(mention(10, ALICE));
    await h.dispatch(mention(11, BOB));
    await waitFor(() => h.llm.calls.length === 2, "both turns running");
    // Shared per topic: one initial chat action, not one per turn.
    expect(h.fake.callsOf("sendChatAction").length).toBe(1);
    h.reply(10, "A");
    h.reply(11, "B");
    expect(await h.tasks.idle(5_000)).toBe(true);
  });
});

describe("Semaphore handoff", () => {
  test("a newcomer arriving as a holder releases with a waiter queued cannot steal the slot", async () => {
    const sem = new Semaphore(1);
    let inside = 0;
    let peak = 0;
    const order: string[] = [];
    const enter = async (name: string) => {
      inside++;
      peak = Math.max(peak, inside);
      order.push(name);
      await settle(3);
      inside--;
    };
    const gateA = deferred<void>();
    // A's fn returns the gate promise itself, so its release runs one microtask after `resolve`.
    const a = sem.use(() => {
      inside++;
      peak = Math.max(peak, inside);
      order.push("A");
      return gateA.promise;
    });
    const b = sem.use(() => enter("B"));
    await settle(5); // A holds the slot, B is queued
    expect(order).toEqual(["A"]);

    // Release A, then queue the newcomer as the very next microtask: it runs right after A's release
    // but before B's wake-up continuation, the exact window the old release logic left open.
    inside--; // A's work is done as the gate opens
    gateA.resolve();
    let c!: Promise<void>;
    queueMicrotask(() => {
      c = sem.use(() => enter("C"));
    });
    await Promise.all([a, b]);
    await c;
    expect(peak).toBe(1);
    expect(order).toEqual(["A", "B", "C"]); // FIFO: the waiter keeps its place in line
  });

  test("slots free up again after a drained handoff chain", async () => {
    const sem = new Semaphore(2);
    let inside = 0;
    let peak = 0;
    const run = () =>
      sem.use(async () => {
        inside++;
        peak = Math.max(peak, inside);
        await settle(2);
        inside--;
      });
    await Promise.all(Array.from({ length: 10 }, run));
    expect(peak).toBe(2);
    await run();
    expect(inside).toBe(0);
  });
});

describe("TypingKeeper hardening", () => {
  test("ticks are skipped while a send for the topic is still in flight", () => {
    const pending = deferred<void>();
    let sends = 0;
    const keeper = new TypingKeeper(() => {
      sends++;
      return pending.promise;
    }, 5);
    const release = keeper.acquire(GROUP_ID);
    expect(sends).toBe(1);
    return new Promise<void>((done) => {
      setTimeout(async () => {
        expect(sends).toBe(1); // several 5ms ticks elapsed, none re-sent
        pending.resolve();
        await settle(2);
        setTimeout(() => {
          expect(sends).toBeGreaterThan(1);
          release();
          done();
        }, 30);
      }, 40);
    });
  });

  test("shutdown abort clears every timer and refuses new indicators", () => {
    const sent: number[] = [];
    const ac = new AbortController();
    const keeper = new TypingKeeper((chatId) => void sent.push(chatId), 60_000, ac.signal);
    const release = keeper.acquire(GROUP_ID);
    keeper.acquire(GROUP_ID, 4);
    expect(keeper.size).toBe(2);
    ac.abort();
    expect(keeper.size).toBe(0);
    release(); // releasing after stopAll is harmless
    keeper.acquire(GROUP_ID, 5)();
    expect(keeper.size).toBe(0);
    expect(sent.length).toBe(2); // nothing sent after the abort
    expect(new TypingKeeper(() => undefined, 60_000, ac.signal).acquire(GROUP_ID)).toBeInstanceOf(Function);
  });
});

describe("global slot admission", () => {
  const callers = Array.from({ length: MAX_CONCURRENT_TURNS + 1 }, (_, i): User => ({ id: 100 + i, is_bot: false, first_name: `U${i}` }));

  /** Saturates every slot with one turn per forum topic (each topic has its own typing indicator). */
  async function saturate(h: ReturnType<typeof harness>) {
    for (const [i, u] of callers.entries()) await h.dispatch(mention(200 + i, u, i + 1));
    await waitFor(() => h.llm.calls.length === MAX_CONCURRENT_TURNS, "all slots busy");
    await settle();
  }

  test("a turn waiting for a global slot shows no typing indicator and no placeholder", async () => {
    const h = harness();
    await saturate(h);
    expect(h.llm.calls.length).toBe(MAX_CONCURRENT_TURNS);
    expect(h.fake.callsOf("sendChatAction").length).toBe(MAX_CONCURRENT_TURNS); // the queued 9th is silent
    expect(h.placeholderFor.size).toBe(MAX_CONCURRENT_TURNS);

    h.reply(200, "done"); // frees a slot: the queued turn starts, and only now starts typing
    await waitFor(() => h.llm.calls.length === MAX_CONCURRENT_TURNS + 1, "queued turn admitted");
    expect(h.fake.callsOf("sendChatAction").length).toBe(MAX_CONCURRENT_TURNS + 1);
    for (let i = 1; i <= MAX_CONCURRENT_TURNS; i++) h.reply(200 + i, "done");
    expect(await h.tasks.idle(5_000)).toBe(true);
  });

  test("a queued turn aborted by shutdown sends no placeholder and never reaches the model", async () => {
    const h = harness();
    await saturate(h);
    h.shutdown.abort(new Error("shutdown"));
    for (let i = 0; i < MAX_CONCURRENT_TURNS; i++) h.reply(200 + i, "done");
    expect(await h.tasks.idle(5_000)).toBe(true);
    expect(h.llm.calls.length).toBe(MAX_CONCURRENT_TURNS);
    expect(h.placeholderFor.has(200 + MAX_CONCURRENT_TURNS)).toBe(false);
    expect(h.triggers()).not.toContain(200 + MAX_CONCURRENT_TURNS);
  });
});

describe("rate budget vs dropped turns", () => {
  test("a user overflowing their own lane does not burn the group's shared rate budget", async () => {
    // Budget for 4 turns per minute per chat: Alice's 3 admitted turns + Bob's 1 fit exactly.
    const h = harness({ rateLimit: { chatPerMin: 4, userPerMin: 0 } });
    for (const id of [10, 11, 12, 13, 14, 15]) await h.dispatch(mention(id, ALICE)); // 13..15 overflow her lane
    await waitFor(() => h.llm.calls.length === 1, "Alice's first turn reaches the model");

    await h.dispatch(mention(20, BOB));
    await waitFor(() => h.llm.calls.length === 2, "Bob is not rate limited by Alice's dropped turns");
    expect(h.triggers()).toEqual([10, 20]);

    for (const id of [10, 11, 12, 20]) h.reply(id, `回复 ${id}`);
    expect(await h.tasks.idle(5_000)).toBe(true);
    expect(h.triggers().filter((id) => id < 20)).toEqual([10, 11, 12]);
  });
});
