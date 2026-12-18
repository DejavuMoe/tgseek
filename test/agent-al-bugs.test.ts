import { expect, test } from "bun:test";
import { BackgroundTaskManager } from "../src/agent/background";
import { CommandRouter } from "../src/agent/commands";
import { startFreshContext } from "../src/agent/fresh-context";
import { InboundPipeline } from "../src/agent/inbound";
import { TaskRecovery } from "../src/agent/recovery";
import { ReplyStream } from "../src/agent/reply-stream";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { PrivacyGuard } from "../src/privacy";
import { ActionTokenStore } from "../src/format/action-tokens";
import { defaultLocale, t } from "../src/i18n";
import type { FinishedTurn } from "../src/learning/pipeline";
import { BudgetExhaustedError } from "../src/llm/budget";
import { LlmError } from "../src/llm/types";
import { ProfileStore } from "../src/memory/profile";
import { PluginHooks } from "../src/plugins/hooks";
import { PluginScopes } from "../src/plugins/scopes";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_ID, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog as log, toolCtx } from "./helpers";

function fixture(respond: ConstructorParameters<typeof FakeLlm>[0]) {
  const repos = freshRepos();
  const { fake, port, channels } = makePort(repos);
  const llm = new FakeLlm(respond);
  const executor = createToolExecutor(log);
  const admins = new AdminCache(channels, log);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const privacy = new PrivacyGuard({ log, isOwnerDm: key => owners.isOwnerDm(key), detectPublicIp: false });
  const services = makeServices(repos, port, { channels, admins, auth, privacy, tools: executor });
  const tasks = new TaskTracker();
  const hooks = new PluginHooks({ scopes: new PluginScopes(repos.pluginScopes), log });
  const commands = new CommandRouter({
    repos, port, profiles: new ProfileStore(repos), hooks, log,
    freshContext: (...args) => startFreshContext(repos, ...args),
  });
  const outcomes: FinishedTurn[] = [];
  const pipeline = new InboundPipeline({
    timeZone: "UTC", repos, port, llm, auth, admins, executor, services, tasks,
    shutdown: new AbortController().signal, log, commands, hooks, rateLimiter: null,
    learning: { turnEnded: (turn) => outcomes.push(turn), onReaction: () => false },
    verification: {
      startMemberVerification: async () => undefined, startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined, handleAnswer: async () => undefined,
    },
    runtime: () => ({ version: "test", model: "mock" }),
  });
  const send = (text: string, over: Partial<ReturnType<typeof inbound>> = {}) =>
    pipeline.handle({ type: "message", message: inbound({ text, ...over }) });
  const idle = async () => expect(await tasks.idle(3000)).toBe(true);
  return { repos, port, fake, llm, send, idle, outcomes, executor, services, privacy };
}

test("AL-01 /new waits for the last DM history write before B reads its context", async () => {
  const h = fixture(() => ({ text: "A-LATE-ANSWER" }));
  const held = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  h.fake.handlers.send = async () => {
    delete h.fake.handlers.send;
    sending.resolve();
    await held.promise;
    return "410";
  };
  await h.send("old question");
  await sending.promise;
  await h.send("/new");
  await Bun.sleep(0);
  const early = h.fake.sentTexts.includes(t(defaultLocale(), "chat.command.new.dm"));
  held.resolve();
  await h.idle();
  await h.send("new question");
  await h.idle();
  expect(h.llm.calls).toHaveLength(2);
  expect(JSON.stringify(h.llm.calls[1]!.messages)).not.toContain("A-LATE-ANSWER");
  expect(early).toBe(false);
});

for (const closed of [true, false]) test(`AL-02 overflow replays accepted steering exactly once, closed=${closed}`, async () => {
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const h = fixture(async (_, i) => {
    if (i === 1) {
      entered[0].resolve();
      await first.promise;
      return { text: "I have banned that user and removed every one of their messages from the group." };
    }
    if (i === 2) {
      entered[1].resolve();
      await second.promise;
      throw new LlmError("bad request", 400, '{"error":{"code":"context_length_exceeded"}}');
    }
    return { text: "ok" };
  });
  await h.send("hello");
  await h.idle();
  h.repos.settings.updateChatConfig(OWNER_DM, { whileBusy: "steer" });
  h.repos.providers.upsert({ id: "p", protocol: "openai", baseUrl: "https://example.com/v1", apiKey: "k", extraHeaders: {}, enabled: true });
  h.repos.providers.assignSlot({ slot: "chat", providerId: "p", modelId: "small", temperature: 1, maxTokens: 1024, timeoutMs: 1000 });
  h.repos.providers.upsertModel({ providerId: "p", modelId: "small", displayName: "", protocol: null, baseUrl: null,
    supportsVision: null, enabled: true, contextWindow: 4000 });
  const acks: string[] = [];
  h.fake.port.react = async (_, id) => { acks.push(id); };
  await h.send("question A");
  await entered[0].promise;
  await h.send("append-UNIQUE-B", { messageId: "310" });
  first.resolve();
  await entered[1].promise;
  expect(JSON.stringify(h.llm.calls[2]!.messages)).toContain("append-UNIQUE-B");
  if (closed) {
    await h.send("文".repeat(4000), { kind: "media" });
    h.repos.summaries.upsert({ scopeKey: OWNER_DM, summary: "Earlier conversation", lastMsgId: "310", msgCount: 4 });
  }
  second.resolve();
  await h.idle();
  expect(JSON.stringify(h.llm.calls[3]!.messages)).toContain("question A");
  expect(JSON.stringify(h.llm.calls[3]!.messages).split("append-UNIQUE-B")).toHaveLength(2);
  expect(acks).toEqual(["310"]);
  expect(h.outcomes).toHaveLength(closed ? 3 : 2);
});

test("AL-03 a slow thinking draft flushes the latest cumulative frame", async () => {
  const { port, fake } = makePort(freshRepos());
  const held = Promise.withResolvers<boolean>();
  const frames: string[] = [];
  fake.handlers.sendDraft = (_, __, message) => {
    frames.push(message.text);
    return frames.length === 1 ? held.promise : true;
  };
  const stream = new ReplyStream({ port, scopeKey: OWNER_DM, mode: "draft", streaming: true, locale: "en",
    reply: { replyTo: "1" }, activityOf: () => "work", draftIntervalMs: 5 });
  stream.start();
  stream.sink!.text("Last ");
  stream.sink!.text("words. ");
  await Bun.sleep(40);
  held.resolve(true);
  await Bun.sleep(15);
  stream.abort();
  expect(frames.slice(1)).toEqual(["Last words."]);
});

const group = { chatId: GROUP_ID, mentionsSelf: true };
for (const budget of [false, true]) test(`AL-04 undeletable group placeholder gets a terminal edit, budget=${budget}`, async () => {
  const h = fixture(() => {
    if (budget) throw new BudgetExhaustedError({ kind: "global", subject: null,
      limit: { tokens: 10, usd: 0 }, spent: { tokens: 10, costMicroUsd: 0 } });
    return { text: "" };
  });
  h.fake.handlers.deleteMessage = () => false;
  await h.send("@tgseek_bot question", group);
  await h.idle();
  expect(h.fake.calls.map(c => c.method)).toContain("deleteMessage");
  expect(h.fake.calls.find(c => c.method === "edit")?.args[2]).toMatchObject({ text: t(defaultLocale(), budget ? "chat.background.budget" : "chat.background.noText") });
});

test("AL-05 a failed overflow retains the first edit and all sent chunk links", async () => {
  const h = fixture(() => ({ text: "x".repeat(1000) }));
  h.fake.capabilities.maxMessageLength = 300;
  let n = 0;
  h.fake.handlers.send = () => {
    if (++n === 3) throw new Error("channel failure");
    return String(500 + n);
  };
  await h.send("@tgseek_bot question", group);
  await h.idle();
  expect(h.outcomes[0]).toMatchObject({ status: "failed", replyMessageIds: ["501", "502"] });
  expect(h.fake.calls.filter(c => c.method === "edit")).toHaveLength(1);
  expect(h.fake.sentTexts.at(-1)).toContain(t(defaultLocale(), "jobs.notice.code.deliveryUncertain"));
});

test("AL-06 restart during delivery recovers only the full stored result, once", async () => {
  const body = "r".repeat(2100) + "RESULT-END";
  const { services, repos, executor, llm, fake, port, privacy } = fixture(() => ({ text: body }));
  const tasks = repos.durableTasks;
  const held = Promise.withResolvers<string[]>();
  const sending = Promise.withResolvers<void>();
  const background = new BackgroundTaskManager({ llm, executor, privacy, log, store: tasks,
    port: { sendRichMarkdown: async () => { sending.resolve(); return held.promise; } } });
  const id = background.spawn({ title: "Work", instruction: "do it" }, toolCtx(services));
  await sending.promise;
  try {
    const recovery = new TaskRecovery({ tasks, settings: repos.settings, port, actions: new ActionTokenStore(),
      owners: services.owners, auth: services.auth, background, services: () => services, log });
    expect(tasks.pendingNotices()).toEqual([]);
    expect(tasks.get(id)?.resultSummary).toHaveLength(2001);
    expect(recovery.markInterrupted()).toEqual([]);
    expect(tasks.get(id)?.status).toBe("done");
    await recovery.deliverPending();
    await recovery.deliverPending();
    expect(tasks.get(id)?.payload.pendingDelivery).toBeUndefined();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sentTexts[0]).toContain("RESULT-END");
    expect(fake.sent[0]?.opts?.buttons).toBeUndefined();
    expect(llm.calls).toHaveLength(1);
  } finally {
    held.resolve(["1"]);
    await background.drain();
  }
});

test("AL-07 boot releases only an unlaunched rerun claim", () => {
  const tasks = freshRepos().durableTasks;
  for (const id of ["pending", "bound"]) {
    tasks.insert({ id, kind: "background", scopeKey: OWNER_DM, chatId: OWNER_ID, instanceId: INSTANCE, title: id,
      payload: { prompt: "run" }, caller: { id: OWNER_ID, name: "Owner", caps: [], isOwner: true } });
  }
  tasks.markInterruptedRunning();
  for (const id of ["pending", "bound"]) {
    tasks.noticeSent(id);
    expect(tasks.claimRerun(id)).toBe(true);
  }
  tasks.settleRerun("bound", "replacement");
  tasks.markInterruptedRunning();
  expect(tasks.claimRerun("bound")).toBe(false);
  expect(tasks.claimRerun("pending")).toBe(true);
});

test("AL-07 a stale authorizer cannot release or launch a new attempt", () => {
  const tasks = freshRepos().durableTasks;
  tasks.insert({ id: "old", kind: "background", scopeKey: OWNER_DM, chatId: OWNER_ID, instanceId: INSTANCE, title: "task",
    payload: { prompt: "work" }, caller: { id: OWNER_ID, name: "Owner", caps: [], isOwner: true } });
  tasks.markInterruptedRunning();
  expect(tasks.claimRerun("old", 1, "first")).toBe(true);
  tasks.markInterruptedRunning();
  expect(tasks.claimRerun("old", 2, "second")).toBe(true);
  tasks.settleRerun("old", null, 3, "first");
  expect(tasks.launchRerun("old", "first", () => { throw new Error("stale launch"); })).toBeNull();
  expect(tasks.launchRerun("old", "second", () => "replacement")).toBe("replacement");
  expect(tasks.get("old")?.payload.rerunAs).toBe("replacement");
});

test("AL-07 sandbox replacement binds at row insertion before the launcher returns", async () => {
  const tasks = freshRepos().durableTasks;
  const job = { kind: "sandbox_job" as const, scopeKey: OWNER_DM, chatId: OWNER_ID, instanceId: INSTANCE, title: "job",
    payload: { rerunCommand: "true" }, caller: { id: OWNER_ID, name: "Owner", caps: [], isOwner: true } };
  tasks.insert({ ...job, id: "old" });
  tasks.markInterruptedRunning();
  expect(tasks.claimRerun("old", 1, "attempt")).toBe(true);
  await tasks.launchJob("old", "attempt", async () => {
    await Bun.sleep(0);
    tasks.markInterruptedRunning();
    expect(tasks.claimRerun("old")).toBe(false);
    tasks.insert({ ...job, id: "replacement" });
    expect(tasks.get("old")?.payload.rerunAs).toBe("replacement");
    return { id: "replacement" };
  });
  expect(tasks.markInterruptedRunning().map(task => task.id)).toEqual(["replacement"]);
  expect(tasks.claimRerun("old")).toBe(false);
});
