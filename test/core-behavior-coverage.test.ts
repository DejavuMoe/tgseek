import { expect, test } from "bun:test";
import { InboundPipeline, recordInbound, type InboundDeps } from "../src/agent/inbound";
import { BackgroundTaskManager } from "../src/agent/background";
import { CommandRouter } from "../src/agent/commands";
import { ProfileStore } from "../src/memory/profile";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { PrivacyGuard } from "../src/privacy";
import { MAX_QUEUED_PER_CHAT, turnQueueKey, TurnTimeoutError } from "../src/agent/conversation";
import { scopeFromKey } from "../src/scope";
import { GroupRuleEngine, groupRulesSchema } from "../src/features/group-rules";
import { SkillManager } from "../src/skills/manager";
import { ChatRateLimiter } from "../src/util/ratelimit";
import { MAX_AUDIT_JSON_BYTES } from "../src/db/repo/tool-audits";
import { ActionTokenStore } from "../src/format/action-tokens";
import { createToolExecutor } from "../src/tools";
import { type ToolAudit, ToolAuditRecorder } from "../src/tools/audit";
import { TaskTracker } from "../src/util/tasks";
import {
  FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, sender, silentLog, toolCtx,
} from "./helpers";

function inspection() {
  const repos = freshRepos();
  const services = makeServices(repos, makePort(repos).port);
  const executor = createToolExecutor(silentLog);
  const inspect = (args: object, ctx = toolCtx(services)) =>
    executor.execute({ id: "i", name: "sys_inspect_chats", argumentsJson: JSON.stringify(args) }, ctx);
  return { repos, services, inspect };
}

test("only the owner DM can inspect the first 100 of 101 chats and their bounded history", async () => {
  const { repos, services, inspect } = inspection();
  for (let i = 1; i <= 100; i++) {
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: String(i), chatType: "group", title: "Group " + i });
  }
  for (const id of ["1", "2", "3"]) {
    recordInbound(repos, inbound({ chatId: GROUP_ID, messageId: id, text: id.repeat(301), chatUsername: "target" }));
  }
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  expect(await inspect({ chat: GROUP_SCOPE }, toolCtx(services, { scopeKey: GROUP_SCOPE }))).toMatchObject({
    isError: true, refused: "not_visible", errorCode: "owner_dm_only", content: "Tool sys_inspect_chats is only available in the owner's direct chat.",
  });
  expect(await inspect({ chat: GROUP_SCOPE }, toolCtx(services, { callerId: "7" }))).toMatchObject({
    isError: true, refused: "not_visible", content: "Tool sys_inspect_chats does not exist or the current user may not use it.",
  });
  const list = await inspect({});
  expect(list.isError).toBe(false);
  const { count, shown, truncated, chats } = JSON.parse(list.content);
  expect({ count, shown, truncated }).toEqual({ count: 101, shown: 100, truncated: true });
  expect(chats.map((c: { scopeKey: string }) => c.scopeKey)).toEqual(repos.settings.listChats().slice(0, 100).map(c => c.scopeKey));
  expect(chats).toContainEqual(expect.objectContaining({ scopeKey: GROUP_SCOPE, username: "@target", messagesStored: 3 }));
  const detail = JSON.parse((await inspect({ chat: "@target", messages: 2 })).content);
  expect(detail.scopeKey).toBe(GROUP_SCOPE);
  expect(detail.config).not.toHaveProperty("sessionUuid");
  expect(detail.acl).toEqual(repos.acl.list(GROUP_SCOPE));
  expect(detail.recentMessages).toEqual(["2", "3"].map(id => expect.objectContaining({ msgId: id, text: id.repeat(300) })));
});

test("chat listings clip long titles and drop only complete trailing entries when escaped JSON is too large", async () => {
  const { repos, inspect } = inspection();
  for (const title of ["a".repeat(128), "\n".repeat(128)]) {
    for (let i = 0; i < 100; i++) {
      repos.settings.ensureChat({ ...group, chatId: "-10012345678" + i, title, username: "u".repeat(32) });
    }
    const result = await inspect({});
    expect(result.isError).toBe(false);
    expect(result.content.length).toBeLessThan(32_000);
    const { chats, shown, count, truncated } = JSON.parse(result.content);
    expect({ count, truncated }).toEqual({ count: 100, truncated: true });
    expect(shown).toBe(chats.length);
    expect(shown).toBeGreaterThan(0);
    if (title.startsWith("a")) expect(shown).toBe(100);
    else expect(shown).toBeLessThan(100);
    expect(chats[0].title.length).toBeLessThanOrEqual(80);
    expect(chats.map((c: { chatId: string }) => c.chatId)).toEqual(repos.settings.listChats().slice(0, shown).map(c => c.chatId));
  }
});

test("large chat details keep the newest complete messages and still parse when the config alone exceeds the cap", async () => {
  const { repos, inspect } = inspection();
  for (let i = 1; i <= 50; i++) {
    recordInbound(repos, inbound({ ...group, messageId: String(i), text: "x".repeat(400), timestampMs: i }));
  }
  for (let i = 0; i < 20; i++) {
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: i + "f".repeat(500), createdBy: OWNER_ID });
  }
  for (const size of [6000, 40_000]) {
    repos.settings.updateChatConfig(GROUP_SCOPE, { personaOverride: { rules: "r".repeat(size) } });
    const result = await inspect({ chat: GROUP_SCOPE, messages: 50 });
    expect(result.isError).toBe(false);
    expect(result.content.length).toBeLessThan(32_000);
    const detail = JSON.parse(result.content);
    expect(detail).toMatchObject({ scopeKey: GROUP_SCOPE, truncated: true });
    expect(detail.config).not.toHaveProperty("sessionUuid");
    if (size === 6000) {
      const n = detail.recentMessages.length;
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThan(50);
      expect(detail.recentMessages.map((m: { msgId: string }) => m.msgId)).toEqual(Array.from({ length: n }, (_, i) => String(51 - n + i)));
      expect(detail.memories).toHaveLength(20);
    }
  }
});

test("inspection compacts a 40 KiB config before dropping recent messages", async () => {
  const { repos, inspect } = inspection();
  const ids = ["1", "2", "3", "4", "5"];
  for (const messageId of ids) {
    recordInbound(repos, inbound({ ...group, messageId, text: "hello", timestampMs: Number(messageId) }));
  }
  repos.settings.updateChatConfig(GROUP_SCOPE, { personaOverride: { rules: "r".repeat(40 * 1024) } });
  const result = await inspect({ chat: GROUP_SCOPE, messages: 5 });
  expect(result.content.length).toBeLessThan(32_000);
  const detail = JSON.parse(result.content);
  expect(detail.truncated).toBe(true);
  expect(detail.config).toEqual({ chatId: GROUP_ID, chatType: "group" });
  expect(detail.recentMessages.map((m: { msgId: string }) => m.msgId)).toEqual(ids);
});

const availability = { offered: [], deferred: [], excluded: {}, missing: [] };
test("audit keeps the first 40 requests and 80 calls, counts overflow and survives a failed save", () => {
  const repos = freshRepos();
  const recorder = new ToolAuditRecorder({
    turnId: "turn", laneKey: "lane", runKind: "live", initiator: "message", executionScope: GROUP_SCOPE,
    identity: { callerId: OWNER_ID, role: "owner" }, slot: "chat", availability,
  });
  for (let i = 0; i <= 40; i++) recorder.request({ tools: ["tool_load"], model: String(i), toolCalls: 1, ok: true });
  for (let i = 0; i <= 80; i++) {
    recorder.call({ id: String(i), name: "tool_load", argumentsJson: i ? '{"group":42}' : "{" }, { content: "", isError: false }, i);
  }
  recorder.save(repos.toolAudits);
  const audit = repos.toolAudits.get("turn")!.audit!;
  expect(audit).toMatchObject({ moreRequests: 1, moreCalls: 1, loaded: [], offeredSets: [["tool_load"]] });
  expect(audit.requests).toHaveLength(40);
  expect(audit.calls).toHaveLength(80);
  expect(audit.requests.at(-1)).toMatchObject({ model: "39" });
  expect(audit.calls.at(-1)).toMatchObject({ ms: 79 });
  repos.db.run("DROP TABLE tool_audits");
  const warnings: unknown[] = [];
  const log = silentLog.child({});
  log.warn = (_, fields) => void warnings.push(fields);
  recorder.save(repos.toolAudits, log);
  expect(warnings).toEqual([expect.objectContaining({ turnId: "turn" })]);
});

const auditRow = { turnId: "large", laneKey: "lane", scopeKey: GROUP_SCOPE, runKind: "live", jobId: null, createdAt: 10 };
const sampleAudit = {
  v: 1, runKind: "live", initiator: "message", identity: { callerId: OWNER_ID, role: "owner" }, executionScope: GROUP_SCOPE,
  slot: "chat", availability, offeredSets: [["skill_read"]], requests: [{ set: 0, toolCalls: 1, ok: true }],
  loaded: ["admin"], calls: [{ name: "skill_read", status: "ok" }],
} satisfies ToolAudit;

test("stored audit stages shed optional lists and then the full catalogue before trimming calls by UTF-8 bytes", () => {
  const repos = freshRepos();
  const store = (audit: ToolAudit) => {
    repos.toolAudits.save({ ...auditRow, audit: { ...audit } });
    const raw = repos.db.query<{ audit_json: string }, []>("SELECT audit_json FROM tool_audits").get()!.audit_json;
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(MAX_AUDIT_JSON_BYTES);
    const saved: ToolAudit = JSON.parse(raw);
    expect(repos.toolAudits.get(auditRow.turnId)).toEqual({ ...auditRow, audit: { ...saved } });
    return saved;
  };
  const trimmed = { ...sampleAudit, truncated: true, offeredSets: [] };
  const first = { ...availability, offered: ["skill_read"], missing: ["old_tool"] };
  expect(store({ ...sampleAudit, availability: { ...first, excluded: { scope: ["界".repeat(6000)] } } }))
    .toEqual({ ...trimmed, availability: first });
  const tools = Array.from({ length: 400 }, (_, i) => "mcp:" + "a".repeat(40) + i);
  expect(store({ ...sampleAudit, availability: { ...first, offered: tools } })).toEqual(trimmed);
  expect(store({ ...sampleAudit, availability: { ...first, deferred: [{ group: "mcp", tools }] } })).toEqual(trimmed);
  const calls = tools.map(name => ({ name, status: "ok" as const }));
  const capped = store({ ...sampleAudit, calls, moreCalls: 2 });
  expect(capped.calls.length).toBeGreaterThan(0);
  expect(capped.calls.length).toBeLessThan(calls.length);
  expect(capped).toMatchObject({ ...trimmed, requests: [], loaded: [], calls: calls.slice(0, capped.calls.length), moreCalls: calls.length + 2 - capped.calls.length });
});

test("both audit readers repair legacy truncated rows without rewriting them", () => {
  const repos = freshRepos();
  repos.toolAudits.save({ ...auditRow, audit: { ...sampleAudit } });
  const { offeredSets: _sets, ...legacy } = sampleAudit;
  for (const audit of [{ ...legacy, truncated: true }, { v: 1, truncated: true }]) {
    const raw = JSON.stringify(audit);
    repos.db.query("UPDATE tool_audits SET audit_json = ?").run(raw);
    const row = repos.toolAudits.get(auditRow.turnId)!;
    expect(repos.toolAudits.forTurns([auditRow.turnId]).get(auditRow.turnId)).toEqual(row);
    expect(row.audit).toMatchObject({
      ...audit, runKind: "live", identity: expect.any(Object), slot: expect.any(String), initiator: expect.any(String),
      executionScope: GROUP_SCOPE, offeredSets: [], availability,
      ...("calls" in audit ? {} : { requests: [], loaded: [], calls: [] }),
    });
    expect(repos.db.query("SELECT audit_json FROM tool_audits").get()).toEqual({ audit_json: raw });
  }
});

test("both audit readers preserve row metadata but return null for corrupt audits", () => {
  const repos = freshRepos();
  repos.toolAudits.save({ ...auditRow, audit: sampleAudit });
  for (const raw of ["{", "null", "[]", "42", "false", '"text"']) {
    repos.db.query("UPDATE tool_audits SET audit_json = ?").run(raw);
    const expected = { ...auditRow, audit: null };
    expect(repos.toolAudits.get(auditRow.turnId)).toEqual(expected);
    expect(repos.toolAudits.forTurns([auditRow.turnId]).get(auditRow.turnId)).toEqual(expected);
  }
});

const group = { instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group" } as const;
const alice = sender("7", { name: "Alice" });

function conversation(reply: ConstructorParameters<typeof FakeLlm>[0] = () => ({ text: "Delivered" }), extra: Partial<InboundDeps> = {}) {
  const repos = freshRepos();
  const owners = new OwnerDirectory(repos.owners);
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: key => owners.isOwnerDm(key), detectPublicIp: false });
  const { port, fake, channels } = makePort(repos, undefined, privacy);
  const admins = new AdminCache(channels, silentLog);
  const auth = new AuthService(repos.acl, admins, owners);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { admins, auth, privacy, tools: executor });
  const llm = new FakeLlm(reply);
  const tasks = new TaskTracker();
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const events: unknown[] = [];
  const reactions: string[] = [];
  Object.assign(fake.port, { react: async (_chat: string, id: string, emoji: string) => void reactions.push(id + emoji) });
  const rules = new GroupRuleEngine({ repos, port, admins, isOwner: (i, u) => auth.isOwner(i, u), log: silentLog });
  const background = new BackgroundTaskManager({ llm, port, executor, privacy, log: silentLog, store: repos.durableTasks });
  services.background = background;
  const pipeline = new InboundPipeline({
    timeZone: "UTC", repos, port, llm, auth, admins, executor, services, tasks, actions, rules, log: silentLog,
    commands: new CommandRouter({ repos, port, profiles: new ProfileStore(repos), log: silentLog }),
    shutdown: new AbortController().signal, compactor: null,
    hooks: { has: () => true, emit: (kind, scope, event) => void events.push({ kind, scope, event }) },
    verification: {
      startMemberVerification: async () => "pending",
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    ...extra,
  });
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  const send = (message: ReturnType<typeof inbound>) => pipeline.handle({ type: "message", message });
  const idle = async () => { expect(await tasks.idle(5000)).toBe(true); };
  const shown = () => [...fake.sentTexts, ...fake.callsOf("edit").map(c => (c.args[2] as { text: string }).text)];
  return { repos, pipeline, auth, executor, services, actions, llm, background, events, reactions, fake, send, idle, shown };
}

test("only archived messages and reactions reach plugins, and the quiz delays the named welcome", async () => {
  const h = conversation();
  await h.send(inbound({ ...group, messageId: "10", sender: alice, text: "" }));
  await h.send(inbound({ ...group, messageId: "11", sender: alice, text: "ordinary remark" }));
  for (const messageId of ["10", "11"]) {
    await h.pipeline.handle({ type: "reaction", reaction: {
      ...group, user: alice, messageId, timestampMs: 100, added: ["", "👍"], removed: ["👎"],
    } });
  }
  expect(h.repos.messages.get(GROUP_SCOPE, "10")).toBeNull();
  expect(h.repos.messages.get(GROUP_SCOPE, "11")?.content).toBe("ordinary remark");
  expect(h.events).toMatchObject([
    { kind: "message", scope: GROUP_SCOPE },
    { kind: "reaction", scope: GROUP_SCOPE, event: { messageId: "11", added: ["👍"], removed: ["👎"] } },
  ]);
  h.repos.moderation.saveRulesJson(GROUP_SCOPE, JSON.stringify(groupRulesSchema.parse({ welcome: { enabled: true, text: "Welcome {name} to {group}!" } })));
  await h.pipeline.handle({ type: "member", event: { ...group, kind: "joined", chatTitle: "Garden", user: alice, timestampMs: Date.now() } });
  await h.idle();
  expect(h.events).toHaveLength(2);
  expect(h.fake.sent).toHaveLength(0);
  h.pipeline.memberVerified(GROUP_SCOPE, alice.id);
  await h.idle();
  expect(h.events.at(-1)).toMatchObject({ kind: "member", event: { kind: "joined", user: { id: "7", name: "Alice" } } });
  expect(h.fake.sent).toMatchObject([{ chatId: GROUP_ID, text: 'Welcome <a href="tgseek://user/7">Alice</a> to Garden!' }]);
});

test("a persisted button expiring during authorization cannot run its handler", async () => {
  const h = conversation();
  let runs = 0;
  h.actions.registerKind("check", () => { runs++; });
  const data = h.actions.issue({ kind: "check", scopeKey: GROUP_SCOPE, requiredCaps: ["chat"], payload: null });
  const token = h.actions.get(data)!;
  expect(h.repos.actionTokens.get(data)).not.toBeNull();
  const check = h.auth.accessFor.bind(h.auth);
  h.auth.accessFor = async (...args) => {
    const access = await check(...args);
    token.expiresAt = 0;
    return access;
  };
  await h.pipeline.handle({ type: "action", action: { ...group, user: alice, data, actionId: "cb", timestampMs: Date.now() } });
  expect(runs).toBe(0);
  expect(h.fake.callsOf("answerAction").map(c => c.args)).toEqual([["cb", "操作已失效", true]]);
  expect(h.repos.actionTokens.get(data)).toBeNull();
});

test("a rate-limited follow-up is archived and marked without starting another turn", async () => {
  const h = conversation(undefined, { rateLimiter: new ChatRateLimiter({ limits: { userPerMin: 1, chatPerMin: 0 } }) });
  for (const id of ["21", "22", "23"]) {
    await h.send(inbound({ ...group, sender: alice, messageId: id, mentionsSelf: true, text: id === "22" ? "/help" : "check " + id }));
    await h.idle();
  }
  expect(h.llm.calls).toHaveLength(1);
  expect(h.shown().filter(t => t.includes("Delivered"))).toHaveLength(1);
  expect(h.reactions).toEqual(["22😴"]);
  expect(h.repos.messages.get(GROUP_SCOPE, "23")?.content).toBe("check 23");
});

test("a full lane marks excess work, archives it and runs no second model turn", async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const h = conversation(async () => {
    entered.resolve();
    await gate.promise;
    return { text: "Only answer" };
  });
  await h.send(inbound({ messageId: "31", text: "start" }));
  await entered.promise;
  for (let i = 1; i < MAX_QUEUED_PER_CHAT; i++) h.pipeline.scheduler.submit(OWNER_DM, async () => {});
  await h.send(inbound({ messageId: "32", text: "excess" }));
  gate.resolve();
  await h.idle();
  expect(h.reactions).toEqual(["32🤯"]);
  expect(h.llm.calls).toHaveLength(1);
  expect(h.shown()).toContain("Only answer");
  expect(h.repos.messages.get(OWNER_DM, "32")?.content).toBe("excess");
  expect(h.repos.sessionEvents.laneTurns(OWNER_DM)).toHaveLength(1);
});

test("two simultaneous mentions competing for the last queue slot get one answer and one overflow mark", async () => {
  const h = conversation();
  const lane = turnQueueKey(scopeFromKey(GROUP_SCOPE), alice.id);
  const gate = Promise.withResolvers<void>();
  for (let i = 1; i < MAX_QUEUED_PER_CHAT; i++) h.pipeline.scheduler.submit(lane, () => gate.promise);
  await Promise.all(["51", "52"].map(messageId => h.send(inbound({
    ...group, messageId, mentionsSelf: true, sender: alice, text: "Request " + messageId,
  }))));
  gate.resolve();
  await h.idle();
  expect(h.llm.calls).toHaveLength(1);
  expect(h.shown().filter(t => t.includes("Delivered"))).toHaveLength(1);
  expect(h.reactions).toEqual(["52🤯"]);
  expect(h.repos.sessionEvents.laneTurns(lane)[0]?.events[0]?.messageId).toBe("51");
  expect(h.repos.messages.get(GROUP_SCOPE, "52")?.content).toBe("Request 52");
});

test("a queued first turn rebuilds a missing chat and honors the stored text-only model without downloading images", async () => {
  const h = conversation();
  const p = h.repos.providers;
  p.upsert({ id: "plain", protocol: "openai", baseUrl: "https://plain.example", apiKey: "test-plain-key", extraHeaders: {}, enabled: true });
  p.upsertModel({ providerId: "plain", modelId: "custom", displayName: "", enabled: true, protocol: null, baseUrl: null, supportsVision: false });
  p.assignSlot({ slot: "chat", providerId: "plain", modelId: "custom", temperature: 0, maxTokens: 512, timeoutMs: 5000 });
  const gate = Promise.withResolvers<void>();
  h.pipeline.scheduler.submit(OWNER_DM, () => gate.promise);
  let downloads = 0;
  await h.send(inbound({ text: "Describe it", images: [{ mime: "image/png", load: async () => { downloads++; return new Uint8Array(); } }] }));
  h.repos.db.query("DELETE FROM chat_configs WHERE scope_key = ?").run(OWNER_DM);
  gate.resolve();
  await h.idle();
  expect(h.repos.settings.getChat(OWNER_DM)?.chatId).toBe(OWNER_ID);
  expect(downloads).toBe(0);
  expect(JSON.stringify(h.llm.calls[0]?.messages)).toContain("has no vision");
  expect(h.shown()).toContain("Delivered");
});

test("unavailable lane history, episodes and lessons leave a new archived answer", async () => {
  const reads: string[] = [];
  const fail = (name: string): never => { reads.push(name); throw new Error("read unavailable"); };
  const h = conversation(undefined, {
    episodeRecall: { forTurn: async () => fail("episodes") },
    lessons: { candidatesFor: () => [], forTurn: () => fail("lessons") },
    semantic: { lessonSimilarities: async () => fail("semantic") },
  });
  h.repos.sessionEvents.latestCompaction = () => fail("history");
  h.repos.kb.bind("reports/", OWNER_DM, OWNER_ID);
  h.services.kbIndex = {
    readableFor: scopeKey => ({ scopeKey, globalPaths: "all" }),
    search: async () => fail("knowledge"),
    syncScope: () => fail("sync"),
  };
  await h.send(inbound({ text: "How did we write the earlier report?" }));
  await h.idle();
  expect(reads.sort()).toEqual(["episodes", "history", "knowledge", "lessons", "semantic"]);
  expect(h.shown()).toContain("Delivered");
  expect(h.repos.sessionEvents.laneTurns(OWNER_DM)[0]?.events.at(-1)?.content).toBe("Delivered");
  expect(h.repos.messages.recent(OWNER_DM, 1)[0]?.content).toContain("Delivered");
});

test("handoff carries the successful skill read and the sender's later instruction into the durable task", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const outcomes: unknown[] = [];
  const h = conversation(async (_, i) => {
    if (i === 0) {
      entered.resolve();
      await gate.promise;
      return { toolCalls: [{ id: "read", name: "skill_read", argumentsJson: '{"id":"brief"}' }] };
    }
    if (i === 1) throw new TurnTimeoutError();
    return { text: "French report ready" };
  }, { learning: { turnEnded: turn => void outcomes.push(turn), onReaction: () => false } });
  const skills = new SkillManager({ repo: h.repos.skills, log: silentLog });
  skills.create({ id: "brief", scopes: ["global"], content: "---\nname: Brief\ndescription: Summarize\n---\nWrite a summary." });
  h.executor.register(skills.tool());
  h.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "Owner" });
  h.repos.settings.updateChatConfig(OWNER_DM, { whileBusy: "steer" });
  await h.send(inbound({ text: "Prepare report" }));
  await entered.promise;
  await h.send(inbound({ messageId: "42", text: "Write it in French" }));
  gate.resolve();
  await h.idle();
  expect(outcomes).toMatchObject([{ status: "timeout", skillIds: ["brief"] }]);
  const [task] = h.repos.durableTasks.list();
  expect(task?.payload.prompt).toContain("Prepare report");
  expect(task?.payload.prompt).toContain("skill_read");
  expect(task?.payload.prompt).toContain("brief");
  expect(task?.payload.prompt).toContain("Write it in French");
  expect(h.reactions).toContain("42👀");
  for (let i = 0; i < 2000 && h.repos.durableTasks.get(task!.id)?.status !== "done"; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(h.repos.durableTasks.get(task!.id)?.status).toBe("done");
  expect(h.shown().join("\n")).toContain("French report ready");
  expect(await h.background.drain()).toBe(true);
});

test("evicting the oldest steering box queues its pending message exactly once", async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const h = conversation(async (_, i) => {
    if (i === 0) {
      entered.resolve();
      await gate.promise;
    }
    return { text: "Reply " + i };
  });
  for (const msg of [inbound({ text: "seed" }), inbound({ ...group, text: "seed" })]) {
    const scope = recordInbound(h.repos, msg);
    h.repos.settings.updateChatConfig(scope.key, { whileBusy: "steer" });
  }
  await h.send(inbound({ text: "First" }));
  await entered.promise;
  await h.send(inbound({ messageId: "61", text: "Keep this pending request" }));
  // Only eight turns can run at once. Fill the gap to the defensive cap without starting 499 more turns.
  const boxes = h.pipeline["steering"];
  const oldest = boxes.get(OWNER_DM)!;
  for (let i = 1; i < 500; i++) boxes.set("idle-" + i, oldest);
  await h.send(inbound({ ...group, sender: alice, mentionsSelf: true, text: "Another lane" }));
  for (let i = 0; i < 100 && boxes.has(OWNER_DM); i++) await new Promise<void>(resolve => setImmediate(resolve));
  const depth = h.pipeline.scheduler.depth(OWNER_DM);
  gate.resolve();
  await h.idle();
  expect(depth).toBe(2);
  expect(h.repos.sessionEvents.laneTurns(OWNER_DM)).toHaveLength(2);
  expect(h.llm.calls).toHaveLength(3);
  expect(h.llm.calls.at(-1)?.messages.at(-1)?.content).toContain("msg_id=61]");
  expect(h.shown()).toContain("Reply 2");
});

test("a failed handoff reports the timeout and never promises a background result", async () => {
  const h = conversation(() => { throw new TurnTimeoutError(); });
  await h.background.drain();
  await h.send(inbound({ text: "Prepare report" }));
  await h.idle();
  expect(h.shown().join("\n")).toContain("这次处理超时，已经停止");
  expect(h.repos.durableTasks.list()).toEqual([]);
  const [turn] = h.repos.sessionEvents.laneTurns(OWNER_DM);
  expect(h.repos.toolAudits.get(turn!.turnId)?.audit?.verdict).toMatchObject({ status: "timeout" });
});
