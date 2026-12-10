import { describe, expect, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { NewJob, ScheduledJob } from "../src/db/repo/jobs";
import type { LlmRegistry } from "../src/llm/registry";
import { JobPermanentError, JobRunner, type JobRunnerDeps, restrictLinks } from "../src/scheduler/job-runner";
import { JobScheduler, MAX_CONSECUTIVE_FAILURES } from "../src/scheduler/jobs";
import { dailyCron, inDailyWindow, inspectCron, parseLocalDateTime, ScheduleError } from "../src/scheduler/schedule";
import { CAPABILITIES, type Capability, scopeKeyOf } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext, ToolServices } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import type { CleanResult } from "../src/web/fetch";
import {
  BOT, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, RepoJobs, silentLog, toolCtx,
} from "./helpers";

const TZ = "Asia/Shanghai";
const CHANNEL_ID = "-100555";
const CHANNEL_SCOPE = scopeKeyOf(INSTANCE, "channel", CHANNEL_ID);
const ELSEWHERE = groupScope("-100999");

// ---------------------------------------------------------------------------

describe("schedule helpers", () => {
  test("cron inspection, frequency and errors", () => {
    const from = new Date("2026-12-07T00:00:00Z");
    const daily = inspectCron("0 22 * * *", TZ, from);
    expect(daily.next[0]?.toISOString()).toBe("2026-12-07T14:00:00.000Z");
    expect(daily.minGapMs).toBe(86_400_000);
    expect(inspectCron("*/5 * * * *", TZ, from).minGapMs).toBe(300_000);
    expect(() => inspectCron("not cron", TZ)).toThrow(ScheduleError);
    expect(() => inspectCron("0 0 22 * * *", TZ)).toThrow(ScheduleError); // seconds field not allowed
  });

  test("daily windows and local date-times", () => {
    expect(dailyCron("23:05")).toBe("5 23 * * *");
    expect(() => dailyCron("25:00")).toThrow(ScheduleError);
    const at = (iso: string) => Date.parse(iso);
    expect(inDailyWindow(at("2026-12-07T15:30:00Z"), "23:00", "07:00", TZ)).toBe(true); // 23:30 local
    expect(inDailyWindow(at("2026-12-07T22:30:00Z"), "23:00", "07:00", TZ)).toBe(true); // 06:30 local
    expect(inDailyWindow(at("2026-12-07T04:00:00Z"), "23:00", "07:00", TZ)).toBe(false); // 12:00 local
    expect(parseLocalDateTime("2026-12-08 09:00", TZ)).toBe(at("2026-12-08T01:00:00Z"));
    expect(parseLocalDateTime("2026-12-08T09:00:00+08:00", TZ)).toBe(at("2026-12-08T01:00:00Z"));
    expect(() => parseLocalDateTime("2026-03-08 02:30", "America/New_York")).toThrow(ScheduleError); // skipped by DST
    expect(() => parseLocalDateTime("明天早上", TZ)).toThrow(ScheduleError);
    expect(() => parseLocalDateTime("2026-02-30 10:00", TZ)).toThrow("没有这个日期");
    expect(() => parseLocalDateTime("2026-12-07 24:00", TZ)).toThrow("没有这个日期");
    expect(parseLocalDateTime("2028-02-29 00:00", TZ)).toBe(at("2028-02-28T16:00:00Z"));
  });
});

// ---------------------------------------------------------------------------

function world() {
  const repos = freshRepos();
  const fake = new FakeChannel();
  fake.admins = [{ id: "50", status: "owner" }, { id: BOT.id, status: "admin" }];
  const { port, channels } = makePort(repos, fake);
  const chat = { instanceId: INSTANCE, platform: PLATFORM };
  repos.settings.ensureChat({ ...chat, chatId: GROUP_ID, chatType: "group", title: "测试群" });
  repos.settings.ensureChat({ ...chat, chatId: OWNER_ID, chatType: "private", title: "主人" });
  repos.settings.ensureChat({ ...chat, chatId: CHANNEL_ID, chatType: "channel", title: "测试频道" });
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const jobs = new RepoJobs(repos);
  const fetched: string[] = [];
  const fetchedBy: Array<boolean | undefined> = [];
  const pages = new Map<string, CleanResult>();
  const services: ToolServices = makeServices(repos, port, {
    admins,
    auth,
    jobs,
    web: {
      fetchImage: async () => { throw new Error("network disabled in tests"); },
      fetchClean: async (url, _mode, _signal, req) => {
        fetched.push(url);
        fetchedBy.push(req?.byOwner);
        const page = pages.get(url);
        if (!page) throw new Error("HTTP 404");
        return structuredClone(page);
      },
    },
  });
  const executor = createToolExecutor(silentLog);
  const ctxFor = (callerId: string, caps: Iterable<Capability>, scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps: [...caps], scopeKey, chatTitle: "测试群" });
  const manage = async (ctx: ToolContext, args: Record<string, unknown>) => {
    const out = await executor.execute({ id: "c", name: "job_manage", argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, data: (out.isError ? {} : JSON.parse(out.content)) as Record<string, any> };
  };
  return { repos, fake, port, auth, jobs, services, executor, ctxFor, manage, pages, fetched, fetchedBy };
}

const feed = (url: string, ids: string[]): CleanResult => ({
  url,
  kind: "feed",
  title: "Feed",
  description: "",
  text: "",
  items: ids.map((id) => ({ id, title: `标题 ${id}`, link: `https://news.example/${id}`, summary: `摘要 ${id}` })),
  truncated: false,
});

describe("job_manage", () => {
  test("members with task create jobs in their own group only", async () => {
    const w = world();
    w.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    const ctx = w.ctxFor("7", ["chat", "task"]);
    const ok = await w.manage(ctx, { action: "create", kind: "digest", title: "每日群报", cron: "0 22 * * *" });
    expect(ok.isError).toBe(false);
    const job = w.repos.jobs.get(ok.data.job.id)!;
    expect(job).toMatchObject({ jobKind: "digest", scopeKey: GROUP_SCOPE, channelInstanceId: INSTANCE, cronExpr: "0 22 * * *", params: { hours: 24 }, createdBy: "7" });

    expect((await w.manage(ctx, { action: "create", kind: "digest", cron: "*/2 * * * *" })).content).toContain("Runs too often");
    expect((await w.manage(ctx, { action: "create", kind: "digest", cron: "0 22 * * *", target: CHANNEL_ID })).content).toContain("Only the owner");
    expect((await w.manage(ctx, { action: "create", kind: "digest", runAt: "2020-01-01 10:00" })).content).toContain("in the future");
    expect((await w.manage(ctx, { action: "create", kind: "digest", cron: "bad" })).content).toContain("cron 表达式无效");
    expect((await w.manage(ctx, { action: "create", kind: "agent", cron: "0 9 * * *" })).content).toContain("instruction");
    expect((await w.manage(ctx, { action: "create", kind: "mod_curfew", start: "23:00", end: "07:00" })).content).toContain("mod permission");
  });

  test("per-scope limit for non-owners", async () => {
    const w = world();
    const ctx = w.ctxFor("7", ["chat", "task"]);
    w.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    for (let i = 0; i < 5; i++) expect((await w.manage(ctx, { action: "create", kind: "digest", cron: `${i} 22 * * *` })).isError).toBe(false);
    expect((await w.manage(ctx, { action: "create", kind: "digest", cron: "30 22 * * *" })).content).toContain("at most 5");
  });

  test("the global cap applies to everyone, the owner included", async () => {
    const w = world();
    for (let i = 0; i < 100; i++) {
      w.repos.jobs.create({
        title: "x",
        scopeKey: groupScope(String(-200000 - i)),
        jobKind: "digest",
        cronExpr: "0 22 * * *",
        runAt: null,
        instructionPrompt: "",
        allowedTools: [],
        params: {},
        createdBy: "7",
      });
    }
    expect((await w.manage(w.ctxFor(OWNER_ID, CAPABILITIES), { action: "create", kind: "digest", cron: "0 22 * * *" })).content).toContain("global limit of 100");
  });

  test("curfew and active chat: one per group, groups only", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    expect((await w.manage(owner, { action: "create", kind: "mod_curfew", start: "23:00", end: "07:00" })).data.job.schedule).toBe("daily 23:00–07:00");
    expect((await w.manage(owner, { action: "create", kind: "mod_curfew", start: "22:00", end: "06:00" })).content).toContain("already has an enabled");
    expect((await w.manage(owner, { action: "create", kind: "active_chat", idleMinutes: 120 })).data.job.params).toEqual({ idleMinutes: 120 });
    const dm = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    expect((await w.manage(dm, { action: "create", kind: "active_chat" })).content).toContain("can only be used in a group");
  });

  test("web_push validates links before saving", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    w.pages.set("https://news.example/feed", feed("https://news.example/feed", ["a"]));
    const bad = await w.manage(owner, { action: "create", kind: "web_push", cron: "0 * * * *", urls: ["https://news.example/missing"], target: CHANNEL_ID });
    expect(bad.content).toContain("was not created");
    expect((await w.manage(owner, { action: "create", kind: "web_push", cron: "*/10 * * * *", urls: ["https://news.example/feed"] })).content).toContain("Runs too often");
    const ok = await w.manage(owner, { action: "create", kind: "web_push", cron: "0 * * * *", urls: ["https://news.example/feed"], target: "测试频道", instruction: "简短" });
    expect(ok.data.job.target).toEqual({ scopeKey: CHANNEL_SCOPE, chatId: CHANNEL_ID, title: "测试频道" });
    expect(w.repos.jobs.get(ok.data.job.id)?.scopeKey).toBe(CHANNEL_SCOPE);
    // The trial fetch says who asked, so the direct-access policy (§6.5) can tell the owner apart.
    expect(w.fetchedBy).toEqual([true, true]);
  });

  test("agent jobs freeze the creator's tools minus management tools", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const r = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "早安问候", target: GROUP_ID });
    const tools: string[] = r.data.allowedTools;
    expect(tools).toContain("web_fetch_clean");
    expect(tools).toContain("mod_restrict");
    expect(tools.some((t) => t.startsWith("acl_") || t.startsWith("sys_") || t === "job_manage")).toBe(false);
  });

  test("list, pause, resume, run_now and delete respect scope", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    const created = await w.manage(owner, { action: "create", kind: "digest", cron: "0 22 * * *" });
    const id: string = created.data.job.id;
    const member = w.ctxFor("7", ["chat", "task"]);
    expect((await w.manage(member, { action: "list" })).data.count).toBe(1);
    const elsewhere = w.ctxFor("7", ["chat", "task"], ELSEWHERE);
    expect((await w.manage(elsewhere, { action: "pause", jobId: id })).content).toContain("only manage jobs in the current conversation");
    expect((await w.manage(member, { action: "pause", jobId: id.slice(-8) })).data.job.enabled).toBe(false);
    expect((await w.manage(member, { action: "run_now", jobId: id })).content).toContain("resume it first");
    expect((await w.manage(member, { action: "resume", jobId: id })).data.job.enabled).toBe(true);
    expect((await w.manage(member, { action: "run_now", jobId: id })).isError).toBe(false);
    expect(w.jobs.ran).toEqual([id]);
    expect((await w.manage(member, { action: "delete", jobId: id })).data.ok).toBe(true);
    expect(w.repos.jobs.get(id)).toBeNull();
    expect((await w.manage(member, { action: "delete", jobId: "abc" })).content).toContain("not found");
  });

  test("is hidden inside job runs", () => {
    const w = world();
    const ctx = { ...w.ctxFor(OWNER_ID, CAPABILITIES), job: { id: "j", title: "t" } };
    expect(w.executor.visibleNames(ctx)).not.toContain("job_manage");
  });
});

// ---------------------------------------------------------------------------

function runnerWorld(
  reply: (call: number) => { text?: string; toolCalls?: Array<{ id: string; name: string; argumentsJson: string }> } = () => ({ text: "ok" }),
  over: Partial<JobRunnerDeps> = {},
) {
  const w = world();
  const llm = new FakeLlm((_p, i) => reply(i));
  let clock = Date.parse("2026-12-07T04:00:00Z"); // 12:00 local
  const digested: unknown[] = [];
  let digestHtml: string | null = "<b>摘要</b>";
  const services = { ...w.services, llm: llm as unknown as LlmRegistry };
  const runner = new JobRunner({
    repos: w.repos,
    port: w.port,
    llm,
    auth: w.auth,
    executor: w.executor,
    services,
    digest: {
      generate: async (req) => {
        digested.push(req);
        return { html: digestHtml, messageCount: 12, participants: 3, reason: "太少" };
      },
    },
    web: w.services.web,
    owners: w.services.owners,
    timeZone: TZ,
    log: silentLog,
    now: () => clock,
    ...over,
  });
  const job = (over: Partial<NewJob>): ScheduledJob =>
    w.repos.jobs.create({
      title: "t",
      scopeKey: GROUP_SCOPE,
      jobKind: "digest",
      cronExpr: "0 22 * * *",
      runAt: null,
      instructionPrompt: "",
      allowedTools: [],
      params: {},
      createdBy: OWNER_ID,
      ...over,
    });
  return {
    ...w,
    llm,
    runner,
    job,
    digested,
    setDigest: (h: string | null) => {
      digestHtml = h;
    },
    setClock: (ms: number) => {
      clock = ms;
    },
  };
}

describe("JobRunner", () => {
  test("digest posts the generated HTML and re-checks the creator", async () => {
    const r = runnerWorld();
    const j = r.job({ params: { hours: 168, sourceScopeKey: CHANNEL_SCOPE } });
    expect((await r.runner.run(j)).status).toBe("done");
    expect(r.digested[0]).toMatchObject({ sourceScopeKey: CHANNEL_SCOPE, hours: 168, sessionKey: j.id });
    expect(r.fake.sent[0]).toMatchObject({ chatId: GROUP_ID, text: "<b>摘要</b>", format: "html" });
    r.setDigest(null);
    expect(await r.runner.run(j)).toEqual({ status: "skipped", detail: "太少" });
    const memberJob = r.job({ createdBy: "7" });
    await expect(r.runner.run(memberJob)).rejects.toBeInstanceOf(JobPermanentError);
  });

  test("web push: first run pushes the newest few, later runs only new items", async () => {
    const r = runnerWorld(() => ({ text: '<b>新闻</b> <a href="https://news.example/n1">原文</a> <a href="https://evil.example/x">别点</a>' }));
    const url = "https://news.example/feed";
    r.pages.set(url, feed(url, ["n1", "n2", "n3", "n4"]));
    const j = r.job({ jobKind: "web_push", cronExpr: "0 * * * *", params: { urls: [url], maxItems: 2 } });
    expect((await r.runner.run(j)).status).toBe("done");
    expect(r.llm.calls[0]?.messages[1]?.content).toContain("2 new items:");
    const sent = r.fake.sent[0]!.text;
    expect(sent).toContain('href="https://news.example/n1"');
    expect(sent).not.toContain("evil.example");
    expect(r.repos.jobs.get(j.id)?.state.seen).toEqual(["n1", "n2", "n3", "n4"]);

    expect((await r.runner.run(r.repos.jobs.get(j.id)!)).detail).toBe("没有新内容");
    r.pages.set(url, feed(url, ["n0", "n1"]));
    expect((await r.runner.run(r.repos.jobs.get(j.id)!)).status).toBe("done");
    expect(r.llm.calls.at(-1)?.messages[1]?.content).toContain("1 new item:");
    expect(r.repos.jobs.get(j.id)?.state.seen).toEqual(expect.arrayContaining(["n0", "n1", "n4"]));

    r.pages.delete(url);
    await expect(r.runner.run(r.repos.jobs.get(j.id)!)).rejects.toThrow("全部链接抓取失败");
  });

  test("web push strips unlisted Markdown links exactly like unlisted HTML links", async () => {
    const r = runnerWorld(() => ({
      text: "**新闻** [原文](https://news.example/n1) [点我](https://evil.example/x) <a href=\"https://evil.example/y\">也别点</a>",
    }));
    const url = "https://news.example/feed";
    r.pages.set(url, feed(url, ["n1"]));
    const j = r.job({ jobKind: "web_push", cronExpr: "0 * * * *", params: { urls: [url], maxItems: 1 } });
    expect((await r.runner.run(j)).status).toBe("done");
    const html = r.fake.sent[0]!.text;
    expect(html).toContain("原文");
    expect(html).toContain("点我");
    expect(html).toContain("也别点");
    expect(html).toContain('href="https://news.example/n1"');
    expect(html).not.toContain("evil.example");
  });

  test("restrictLinks keeps only allowed anchors", () => {
    expect(restrictLinks('<a href="https://a.example/?x=1&amp;y=2">a</a> <a href="https://b.example">b</a>', new Set(["https://a.example/?x=1&y=2"]))).toBe(
      '<a href="https://a.example/?x=1&amp;y=2">a</a> b',
    );
  });

  test("curfew locks with a snapshot, unlocks by restoring it, reconciles by time", async () => {
    const r = runnerWorld();
    const j = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", notice: true } });
    expect((await r.runner.run(j, { action: "lock" })).status).toBe("done");
    expect(r.fake.callsOf("lockChat")[0]?.args).toEqual([GROUP_ID, "all"]);
    // Whatever the channel returned from the lock is kept to restore the chat later.
    expect(r.repos.jobs.get(j.id)?.state).toMatchObject({ locked: true, saved: { previous: "open" } });
    expect(r.fake.sent[0]?.text).toContain("07:00");
    expect((await r.runner.run(r.repos.jobs.get(j.id)!, { action: "lock" })).status).toBe("skipped");

    // It is 12:00 local: reconcile lifts the curfew and restores the snapshot.
    expect((await r.runner.run(r.repos.jobs.get(j.id)!, { action: "reconcile" })).detail).toBe("已解除宵禁");
    expect(r.fake.callsOf("unlockChat")[0]?.args).toEqual([GROUP_ID, { previous: "open" }]);
    r.setClock(Date.parse("2026-12-07T16:00:00Z")); // 00:00 local
    expect((await r.runner.run(r.repos.jobs.get(j.id)!, { action: "reconcile" })).detail).toBe("已开启宵禁");
  });

  test("a creator who lost mod cannot lock, but unlocking always works", async () => {
    const r = runnerWorld();
    const j = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", notice: false }, createdBy: "7" });
    await expect(r.runner.run(j, { action: "lock" })).rejects.toBeInstanceOf(JobPermanentError);
    r.repos.jobs.saveState(j.id, { locked: true, saved: { previous: "members" } });
    expect((await r.runner.run(r.repos.jobs.get(j.id)!, { action: "unlock" })).status).toBe("done");
    expect(r.fake.callsOf("unlockChat")[0]?.args).toEqual([GROUP_ID, { previous: "members" }]);
    expect(r.fake.sent.length).toBe(0);
  });

  test("a channel without chat locking pauses the curfew for good", async () => {
    const r = runnerWorld();
    r.fake.port.moderation!.lockChat = undefined;
    const j = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00" } });
    await expect(r.runner.run(j, { action: "lock" })).rejects.toBeInstanceOf(JobPermanentError);
  });

  test("active chat speaks only into a quiet group whose last word was not the bot's", async () => {
    const r = runnerWorld(() => ({ text: "周末大家有什么安排？" }));
    // Outgoing messages are recorded with the real clock, so the scenario is anchored to it too.
    const base = Date.now();
    r.setClock(base);
    for (let i = 1; i <= 12; i++) {
      r.repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: String(i), senderId: "7", senderName: "小明", replyToId: null, kind: "text", content: `聊天${i}`, createdAt: base - 5 * 3_600_000 - 1000 + i });
    }
    r.repos.settings.touchLastMessage(GROUP_SCOPE, base - 5 * 3_600_000);
    const j = r.job({ jobKind: "active_chat", cronExpr: null, params: { idleMinutes: 600 } });
    expect((await r.runner.run(j)).detail).toBe("群里还不算冷场");
    const j2 = r.job({ jobKind: "active_chat", cronExpr: null, params: { idleMinutes: 180 }, instructionPrompt: "聊游戏" });
    expect((await r.runner.run(j2)).status).toBe("done");
    const prompt = r.llm.calls[0]!;
    expect(prompt.slot).toBe("chat");
    expect(prompt.messages[1]?.content).toContain("Topic preference: 聊游戏");
    expect(prompt.messages.at(-1)?.content).toContain("quiet for 5 hours");
    expect(prompt.messages.at(-1)?.content).toContain("聊天12");
    expect(r.fake.sent[0]).toMatchObject({ chatId: GROUP_ID, text: "周末大家有什么安排？" });
    expect((await r.runner.run(j2)).detail).toContain("上一条消息就是机器人发的");
    const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
    r.repos.settings.updateChatConfig(GROUP_SCOPE, { quietHours: { enabled: true, start: hhmm(base - 3_600_000), end: hhmm(base + 3_600_000) } });
    expect((await r.runner.run(j2)).detail).toBe("处于免打扰时段");
    const smallGroup = runnerWorld();
    smallGroup.setClock(base);
    smallGroup.repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: "1", senderId: "7", senderName: "小明", replyToId: null, kind: "text", content: "hi", createdAt: base - 5 * 3_600_000 });
    smallGroup.repos.settings.touchLastMessage(GROUP_SCOPE, base - 5 * 3_600_000);
    expect((await smallGroup.runner.run(smallGroup.job({ jobKind: "active_chat", cronExpr: null, params: { idleMinutes: 180 } }))).detail).toBe("聊天记录太少");
  });

  test("agent jobs only get their frozen tools and may skip", async () => {
    const r = runnerWorld((i) =>
      i === 0
        ? { toolCalls: [{ id: "a", name: "mod_restrict", argumentsJson: JSON.stringify({ targetUserId: "66", durationSeconds: 60 }) }] }
        : i === 1
          ? { text: "早上好！今天也要好好干饭。" }
          : { text: "[SKIP]" },
    );
    const j = r.job({ jobKind: "agent", cronExpr: "0 9 * * *", instructionPrompt: "发早安", allowedTools: ["web_fetch_clean"] });
    expect((await r.runner.run(j)).status).toBe("done");
    expect(r.llm.calls[0]?.slot).toBe("agent");
    expect(r.llm.calls[0]?.tools?.map((t) => t.name)).toEqual(["web_fetch_clean"]);
    expect(r.llm.calls[0]?.messages[1]?.content).toContain("## Scheduled job");
    expect(r.llm.calls[1]?.messages.at(-1)?.content).toContain("is not allowed in this task");
    expect(r.fake.callsOf("mute").length).toBe(0);
    expect(r.fake.sent[0]?.text).toBe("早上好！今天也要好好干饭。");
    expect((await r.runner.run(j)).status).toBe("skipped");
    // Every run is one turn of the job's own transcript lane.
    const lane = r.repos.sessionEvents.laneTurns(`job:${j.id}`);
    expect(lane.map((turn) => turn.events.map((e) => e.kind))).toEqual([
      ["user", "tool_call", "tool_result", "assistant"],
      ["user", "assistant"],
    ]);
  });

  test("agent jobs stop at the chatMaxIterations tool-round limit read on each run", async () => {
    let limit = 2;
    const fetch = { id: "f", name: "web_fetch_clean", argumentsJson: JSON.stringify({ url: "https://news.example/" }) };
    const r = runnerWorld((i) => (i < 2 ? { toolCalls: [fetch] } : { text: "summary" }), { maxIterations: () => limit });
    const j = r.job({ jobKind: "agent", cronExpr: "0 9 * * *", instructionPrompt: "research", allowedTools: ["web_fetch_clean"] });
    expect(await r.runner.run(j)).toEqual({ status: "done", detail: "已发送（调用工具 2 次）" });
    expect(r.llm.calls.map((call) => call.toolChoice)).toEqual(["auto", "auto", "none"]);
    limit = 1;
    r.llm.calls.length = 0;
    await r.runner.run(j);
    expect(r.llm.calls.map((call) => call.toolChoice)).toEqual(["auto", "none"]);
  });
});

describe("job_manage update (§7.6.2)", () => {
  test("changes schedule, instruction, title and enabled in place", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    const id: string = (await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "早安问候" })).data.job.id;
    const r = await w.manage(owner, { action: "update", jobId: id.slice(-8), cron: "30 8 * * 1-5", instruction: "工作日早安", title: "早安", enabled: false });
    expect(r.isError).toBe(false);
    expect(r.data.changed).toEqual(["schedule changed to cron 30 8 * * 1-5", 'title changed to "早安"', "instruction updated", "paused"]);
    expect(w.repos.jobs.get(id)).toMatchObject({ cronExpr: "30 8 * * 1-5", instructionPrompt: "工作日早安", title: "早安", enabled: false });
    expect((await w.manage(owner, { action: "update", jobId: id, enabled: true })).data.job.enabled).toBe(true);
    expect((await w.manage(owner, { action: "update", jobId: id })).content).toContain("Nothing to change");
    expect((await w.manage(owner, { action: "update", jobId: id, urls: ["https://news.example/feed"] })).content).toContain("do not apply to agent");
    expect((await w.manage(owner, { action: "update", jobId: id, cron: "*/5 * * * *" })).content).toContain("Runs too often");
    expect((await w.manage(owner, { action: "update", jobId: id, kind: "digest" })).content).toContain("kind cannot be changed");
    // Nothing was deleted and recreated.
    expect(w.repos.jobs.list().map((j) => j.id)).toEqual([id]);
  });

  test("the owner moves a job to a channel named by @username; digests keep their source", async () => {
    const w = world();
    w.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: CHANNEL_ID, chatType: "channel", title: "测试频道", username: "dejavuBlog" });
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    const id: string = (await w.manage(owner, { action: "create", kind: "digest", cron: "0 22 * * *" })).data.job.id;
    const r = await w.manage(owner, { action: "update", jobId: id, target: "@dejavublog" });
    expect(r.data.changed[0]).toContain('target changed to "测试频道"');
    expect(r.data.job.target).toEqual({ scopeKey: CHANNEL_SCOPE, chatId: CHANNEL_ID, title: "测试频道", username: "@dejavuBlog" });
    expect(w.repos.jobs.get(id)).toMatchObject({ scopeKey: CHANNEL_SCOPE, channelInstanceId: INSTANCE, params: { hours: 24, sourceScopeKey: GROUP_SCOPE } });
    // Pointing it back at its source drops the explicit source again.
    await w.manage(owner, { action: "update", jobId: id, target: GROUP_SCOPE });
    expect(w.repos.jobs.get(id)?.params).toEqual({ hours: 24 });
  });

  test("web_push: the owner retargets an RSS push from inside a group", async () => {
    const w = world();
    w.pages.set("https://news.example/feed", feed("https://news.example/feed", ["a"]));
    w.pages.set("https://blog.example/atom", feed("https://blog.example/atom", ["b"]));
    w.fake.publicChats.set("dejavublog", { chatId: "-100888", chatType: "channel", title: "Dejavu Blog", username: "dejavuBlog" });
    const NEW_CHANNEL = scopeKeyOf(INSTANCE, "channel", "-100888");
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    const id: string = (await w.manage(owner, { action: "create", kind: "web_push", cron: "0 * * * *", urls: ["https://news.example/feed"] })).data.job.id;
    const r = await w.manage(owner, { action: "update", jobId: id, target: "@dejavuBlog", urls: ["https://blog.example/atom"], maxItems: 3 });
    expect(r.isError).toBe(false);
    expect(w.repos.jobs.get(id)).toMatchObject({ scopeKey: NEW_CHANNEL, params: { urls: ["https://blog.example/atom"], maxItems: 3 } });
    expect(w.repos.settings.getChat(NEW_CHANNEL)).toMatchObject({ title: "Dejavu Blog", username: "dejavuBlog", isMember: true });
  });

  test("non-owners stay in their own chat", async () => {
    const w = world();
    w.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    const member = w.ctxFor("7", ["chat", "task"]);
    const id: string = (await w.manage(member, { action: "create", kind: "digest", cron: "0 22 * * *" })).data.job.id;
    expect((await w.manage(member, { action: "update", jobId: id, target: CHANNEL_ID })).content).toContain("Only the owner");
    expect((await w.manage(member, { action: "update", jobId: id, source: "测试频道" })).content).toContain("Only the owner");
    expect((await w.manage(member, { action: "update", jobId: id, hours: 48 })).data.job.params).toEqual({ hours: 48 });
    const elsewhere = w.ctxFor("7", ["chat", "task"], ELSEWHERE);
    expect((await w.manage(elsewhere, { action: "update", jobId: id, hours: 12 })).content).toContain("only manage jobs in the current conversation");
    expect(w.fake.callsOf("lookupChat").length).toBe(0);
  });

  test("curfew updates validate their window and kind", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    const id: string = (await w.manage(owner, { action: "create", kind: "mod_curfew", start: "23:00", end: "07:00" })).data.job.id;
    expect((await w.manage(owner, { action: "update", jobId: id, end: "23:00" })).content).toContain("cannot be the same");
    expect((await w.manage(owner, { action: "update", jobId: id, cron: "0 1 * * *" })).content).toContain("start / end");
    expect((await w.manage(owner, { action: "update", jobId: id, target: CHANNEL_ID })).content).toContain("can only be used in a group");
    expect((await w.manage(owner, { action: "update", jobId: id, start: "22:30", notice: false })).data.job.schedule).toBe("daily 22:30–07:00");
  });
});

// ---------------------------------------------------------------------------

describe("JobScheduler", () => {
  function schedulerWorld(run: (job: ScheduledJob, action?: string) => Promise<{ status: "done" | "skipped"; detail: string }>) {
    const w = world();
    const tasks = new TaskTracker();
    const runs: Array<{ id: string; action?: string }> = [];
    let now = Date.now();
    const scheduler = new JobScheduler({
      repos: w.repos,
      runner: {
        run: async (job, opts) => {
          runs.push({ id: job.id, action: opts?.action });
          return run(job, opts?.action);
        },
      },
      port: w.port,
      tasks,
      timeZone: TZ,
      owners: w.services.owners,
      shutdown: new AbortController().signal,
      log: silentLog,
      now: () => now,
    });
    const input = (over: Partial<NewJob> = {}): NewJob => ({
      title: "任务",
      scopeKey: GROUP_SCOPE,
      jobKind: "digest",
      cronExpr: "0 22 * * *",
      runAt: null,
      instructionPrompt: "",
      allowedTools: [],
      params: {},
      createdBy: OWNER_ID,
      ...over,
    });
    return { ...w, scheduler, tasks, runs, input, setNow: (t: number) => (now = t) };
  }

  test("cron jobs get a next run; runNow records success", async () => {
    const s = schedulerWorld(async () => ({ status: "done", detail: "ok" }));
    s.scheduler.start();
    const job = s.scheduler.create(s.input());
    expect(s.scheduler.nextRun(job.id)).toBeGreaterThan(Date.now());
    s.scheduler.runNow(job.id);
    await s.tasks.idle(2000);
    expect(s.runs).toEqual([{ id: job.id, action: undefined }]);
    expect(s.repos.jobs.get(job.id)?.lastRunAt).not.toBeNull();
    await s.scheduler.setEnabled(job.id, false);
    expect(s.scheduler.nextRun(job.id)).toBeNull();
    s.scheduler.stop();
  });

  test("repeated failures pause the job and tell the owner", async () => {
    const s = schedulerWorld(async () => {
      throw new Error("upstream down");
    });
    s.scheduler.start();
    const job = s.scheduler.create(s.input());
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
      s.scheduler.runNow(job.id);
      await s.tasks.idle(2000);
    }
    const after = s.repos.jobs.get(job.id)!;
    expect(after.enabled).toBe(false);
    expect(after.lastError).toBe("upstream down");
    const notice = s.fake.sent.at(-1)!;
    expect(notice.chatId).toBe(OWNER_ID);
    expect(notice.text).toContain("已自动暂停");
    s.scheduler.stop();
  });

  test("permanent errors pause at once", async () => {
    const s = schedulerWorld(async () => {
      throw new JobPermanentError("lost task");
    });
    s.scheduler.start();
    const job = s.scheduler.create(s.input());
    s.scheduler.runNow(job.id);
    await s.tasks.idle(2000);
    expect(s.repos.jobs.get(job.id)?.enabled).toBe(false);
    s.scheduler.stop();
  });

  test("one-shot jobs: missed within grace run once, older ones are retired", async () => {
    const s = schedulerWorld(async () => ({ status: "done", detail: "ok" }));
    const now = Date.now();
    const recent = s.repos.jobs.create(s.input({ jobKind: "agent", cronExpr: null, runAt: now - 60_000, instructionPrompt: "x" }));
    const stale = s.repos.jobs.create(s.input({ jobKind: "agent", cronExpr: null, runAt: now - 7 * 3_600_000, instructionPrompt: "x" }));
    const future = s.repos.jobs.create(s.input({ jobKind: "agent", cronExpr: null, runAt: now + 3_600_000, instructionPrompt: "x" }));
    s.scheduler.start();
    await s.tasks.idle(2000);
    expect(s.runs.map((r) => r.id)).toEqual([recent.id]);
    expect(s.repos.jobs.get(recent.id)?.enabled).toBe(false);
    expect(s.repos.jobs.get(stale.id)).toMatchObject({ enabled: false, lastError: "错过了执行时间（机器人当时不在线）" });
    expect(Math.abs((s.scheduler.nextRun(future.id) ?? 0) - (now + 3_600_000))).toBeLessThan(1000);
    s.scheduler.stop();
  });

  test("curfews reconcile on schedule and unlock when paused or deleted", async () => {
    const s = schedulerWorld(async () => ({ status: "done", detail: "ok" }));
    s.scheduler.start();
    const job = s.scheduler.create(s.input({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00" } }));
    await s.tasks.idle(2000);
    expect(s.runs).toEqual([{ id: job.id, action: "reconcile" }]);
    s.repos.jobs.saveState(job.id, { locked: true });
    await s.scheduler.setEnabled(job.id, false);
    expect(s.runs.at(-1)).toEqual({ id: job.id, action: "unlock" });
    await s.scheduler.setEnabled(job.id, true);
    await s.tasks.idle(2000);
    expect(await s.scheduler.remove(job.id)).toBe(true);
    expect(s.runs.at(-1)).toEqual({ id: job.id, action: "unlock" });
    s.scheduler.stop();
  });

  test("update reschedules in place; a curfew that moves lifts its lock first", async () => {
    const s = schedulerWorld(async () => ({ status: "done", detail: "ok" }));
    s.scheduler.start();
    const job = s.scheduler.create(s.input());
    const before = s.scheduler.nextRun(job.id)!;
    const moved = await s.scheduler.update(job.id, { cronExpr: "30 7 * * *", title: "早报" });
    expect(moved).toMatchObject({ id: job.id, cronExpr: "30 7 * * *", title: "早报" });
    const after = s.scheduler.nextRun(job.id)!;
    expect(after).not.toBe(before);
    expect(new Date(after).getUTCMinutes()).toBe(30);

    const curfew = s.scheduler.create(s.input({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00" } }));
    await s.tasks.idle(2000);
    s.repos.jobs.saveState(curfew.id, { locked: true });
    await s.scheduler.update(curfew.id, { scopeKey: ELSEWHERE });
    const unlock = s.runs.findIndex((r) => r.id === curfew.id && r.action === "unlock");
    expect(unlock).toBeGreaterThan(-1);
    expect(s.repos.jobs.get(curfew.id)).toMatchObject({ scopeKey: ELSEWHERE, state: {} });
    s.scheduler.stop();
  });
});
