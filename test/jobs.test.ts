import type { AutonomousRun } from "../src/learning/autonomous";
import { afterEach, describe, expect, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { NewJob, ScheduledJob } from "../src/db/repo/jobs";
import { errorText, msg, setDefaultLocale } from "../src/i18n";
import type { LlmRegistry } from "../src/llm/registry";
import { JobPermanentError, JobRunner, type JobRunnerDeps, restrictLinks } from "../src/scheduler/job-runner";
import { CURFEW_RETRY_DELAYS_MS, CurfewLockedError, JobRunningError, JobScheduler, MAX_CONSECUTIVE_FAILURES } from "../src/scheduler/jobs";
import { dailyCron, inDailyWindow, inspectCron, parseLocalDateTime, ScheduleError } from "../src/scheduler/schedule";
import { CAPABILITIES, type Capability, scopeKeyOf } from "../src/scope";
import { SkillManager } from "../src/skills/manager";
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

// The default locale is module state shared by every test file.
afterEach(() => setDefaultLocale("zh-CN"));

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
    expect(() => parseLocalDateTime("2026-02-30 10:00", TZ)).toThrow("No such date or time: 2026-02-30 10:00");
    expect(() => parseLocalDateTime("2026-12-07 24:00", TZ)).toThrow("No such date or time");
    expect(parseLocalDateTime("2028-02-29 00:00", TZ)).toBe(at("2028-02-28T16:00:00Z"));
  });

  test("schedule errors keep an English message and are worded for each reader", () => {
    let caught: unknown;
    try {
      parseLocalDateTime("2026-02-30 10:00", TZ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ScheduleError);
    expect((caught as Error).message).toBe("No such date or time: 2026-02-30 10:00 (format YYYY-MM-DD HH:MM)");
    expect(errorText(caught, "zh-CN")).toBe("没有这个日期或时间：2026-02-30 10:00（格式 YYYY-MM-DD HH:MM）");
    expect(errorText(caught, "en")).toBe((caught as Error).message);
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
    expect((await w.manage(ctx, { action: "create", kind: "digest", cron: "bad" })).content).toContain("Invalid cron expression");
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

  test("agent jobs freeze least-privilege tools by default and allow opting into mod tools explicitly", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const r = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "早安问候", target: GROUP_ID });
    const tools: string[] = r.data.allowedTools;
    expect(tools).toContain("web_fetch_clean");
    expect(tools).not.toContain("mod_restrict");
    expect(r.data.omittedHighPrivilegeTools).toContain("mod_restrict");
    expect(tools.some((t) => t.startsWith("acl_") || t.startsWith("sys_") || t === "job_manage")).toBe(false);
    // Explicit tools still lets creators with mod opt in.
    const explicit = await w.manage(owner, { action: "create", kind: "agent", cron: "0 10 * * *", instruction: "巡查", target: GROUP_ID, tools: ["mod_restrict"] });
    expect(explicit.isError).toBe(false);
    expect(explicit.data.allowedTools).toEqual(["mod_restrict"]);
  });

  test("list marks an ended one-time job and leaves out the archived ones (DU-95)", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    const now = Date.now();
    const once = (title: string, runAt: number) => {
      const job = w.repos.jobs.create({ title, scopeKey: GROUP_SCOPE, jobKind: "agent", cronExpr: null, runAt, instructionPrompt: "x", allowedTools: [], params: {}, createdBy: OWNER_ID });
      w.repos.jobs.recordRun(job.id, runAt, null);
      w.repos.jobs.setEnabled(job.id, false);
      return job;
    };
    const recent = once("recent", now - 3_600_000);
    const old = once("old", now - 8 * 86_400_000);
    const listed = (await w.manage(owner, { action: "list" })).data;
    expect(listed.jobs.map((j: { id: string }) => j.id)).toEqual([recent.id]);
    expect(listed.jobs[0].ended).toBe(true);
    expect(listed.archived).toBe(1);
    expect((await w.manage(owner, { action: "delete", jobId: old.id })).data.ok).toBe(true);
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
  test("article pushes remember a skipped summary and only reconsider changed content", async () => {
    const r = runnerWorld(i => ({ text: i === 0 ? "[SKIP]" : "Updated story" }));
    const url = "https://news.example/story";
    const page: CleanResult = { ...feed(url, []), kind: "article", text: "first version" };
    r.pages.set(url, page);
    const j = r.job({ jobKind: "web_push", params: { urls: [url] } });
    const current = () => r.repos.jobs.get(j.id)!;
    expect(await r.runner.run(j)).toMatchObject({ status: "skipped", detail: "the model found nothing worth pushing" });
    const first = current().state.seen;
    expect(first).toHaveLength(1);
    expect(await r.runner.run(current())).toMatchObject({ status: "skipped", detail: "no new items" });
    expect(r.llm.calls).toHaveLength(1);
    expect(r.fake.sent).toHaveLength(0);
    page.text = "second version";
    expect((await r.runner.run(current())).status).toBe("done");
    expect(current().state.seen).toEqual([expect.any(String), ...(first as string[])]);
    expect(r.llm.calls).toHaveLength(2);
    expect(r.fake.sent).toMatchObject([{ chatId: GROUP_ID, text: "Updated story" }]);
  });

  test("curfew on a channel without moderation fails permanently without taking a lock", async () => {
    const r = runnerWorld();
    Reflect.deleteProperty(r.fake.port, "moderation");
    const j = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "06:00" } });
    await expect(r.runner.run(j)).rejects.toBeInstanceOf(JobPermanentError);
    expect(r.repos.jobs.get(j.id)!.state).toEqual({});
    expect(r.fake.sent).toHaveLength(0);
  });

  test("learning sees only successful skill reads and cannot undo a delivered agent run", async () => {
    const runs: AutonomousRun[] = [];
    const toolCalls = ["brief", "missing"].map(id => ({ id, name: "skill_read", argumentsJson: JSON.stringify({ id }) }));
    const r = runnerWorld(i => i === 0 ? { toolCalls } : { text: "Brief ready" }, {
      autonomous(run) {
        runs.push(run);
        throw new Error("learning unavailable");
      },
    });
    const skills = new SkillManager({ repo: r.repos.skills, log: silentLog });
    skills.create({ id: "brief", scopes: [GROUP_SCOPE], content: "---\nname: Brief\ndescription: Summarize\n---\nWrite a summary." });
    r.executor.register(skills.tool());
    const j = r.job({ jobKind: "agent", instructionPrompt: "Summarize", allowedTools: ["skill_read"] });
    expect((await r.runner.run(j)).status).toBe("done");
    expect(r.fake.sent).toMatchObject([{ chatId: GROUP_ID, text: "Brief ready" }]);
    expect(runs).toMatchObject([{ status: "ok", skillIds: ["brief"], toolRuns: [{ isError: false }, { isError: true }] }]);
    expect(r.repos.toolAudits.get(runs[0]!.turnId)?.audit?.calls).toMatchObject([{ status: "ok" }, { status: "error" }]);
  });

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

  test("web push: a busy link does not push a quiet link's entries out of the memory", async () => {
    const r = runnerWorld(() => ({ text: "<b>news</b>" }));
    const quiet = "https://blog.example/feed";
    const busy = "https://news.example/feed";
    r.pages.set(quiet, feed(quiet, ["q1", "q2", "q3"]));
    const j = r.job({ jobKind: "web_push", cronExpr: "0 * * * *", params: { urls: [quiet, busy], maxItems: 1 } });
    // More new entries from the busy link than the memory holds.
    for (let round = 0; round < 20; round++) {
      r.pages.set(busy, feed(busy, Array.from({ length: 30 }, (_, i) => `b${round}-${i}`)));
      await r.runner.run(r.repos.jobs.get(j.id)!);
    }
    const seen = r.repos.jobs.get(j.id)!.state.seen as string[];
    // A feed's own ids are remembered under its link (BUG-18).
    expect(seen).toEqual(expect.arrayContaining(["q1", "q2", "q3"].map((id) => `${quiet}\n${id}`)));
    expect(seen.length).toBeLessThanOrEqual(500);
    // Nothing new anywhere: the quiet link's old entries are not news again.
    expect((await r.runner.run(r.repos.jobs.get(j.id)!)).detail).toBe("no new items");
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
    const key = (id: string) => `${url}\n${id}`;
    expect(r.repos.jobs.get(j.id)?.state.seen).toEqual(["n1", "n2", "n3", "n4"].map(key));

    expect((await r.runner.run(r.repos.jobs.get(j.id)!)).detail).toBe("no new items");
    r.pages.set(url, feed(url, ["n0", "n1"]));
    expect((await r.runner.run(r.repos.jobs.get(j.id)!)).status).toBe("done");
    expect(r.llm.calls.at(-1)?.messages[1]?.content).toContain("1 new item:");
    expect(r.repos.jobs.get(j.id)?.state.seen).toEqual(expect.arrayContaining(["n0", "n1", "n4"].map(key)));

    r.pages.delete(url);
    const failed = await r.runner.run(r.repos.jobs.get(j.id)!).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toStartWith("None of the links could be fetched: https://news.example/feed: ");
    expect(errorText(failed, "zh-CN")).toStartWith("全部链接抓取失败：https://news.example/feed：");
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
    expect((await r.runner.run(r.repos.jobs.get(j.id)!, { action: "reconcile" })).detail).toBe("curfew lifted");
    expect(r.fake.callsOf("unlockChat")[0]?.args).toEqual([GROUP_ID, { previous: "open" }]);
    r.setClock(Date.parse("2026-12-07T16:00:00Z")); // 00:00 local
    expect((await r.runner.run(r.repos.jobs.get(j.id)!, { action: "reconcile" })).detail).toBe("curfew started");
    // Default notices are chat text: the default locale here.
    expect(r.fake.sent.map((m) => m.text)).toEqual([
      "🌙 夜间宵禁开始，07:00 自动恢复发言。晚安~",
      "☀️ 宵禁结束，大家可以正常发言了。",
      "🌙 夜间宵禁开始，07:00 自动恢复发言。晚安~",
    ]);
  });

  test("curfew notices follow the group's locale; the operator's own messages win", async () => {
    const r = runnerWorld();
    r.repos.settings.updateChatConfig(GROUP_SCOPE, { locale: "en" });
    const j = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", notice: true } });
    await r.runner.run(j, { action: "lock" });
    await r.runner.run(r.repos.jobs.get(j.id)!, { action: "unlock" });
    expect(r.fake.sent.map((m) => m.text)).toEqual([
      "🌙 The night curfew has started; everyone can talk again at 07:00. Good night~",
      "☀️ The curfew is over; everyone can talk again.",
    ]);
    const own = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", lockMessage: "Lights out <3" } });
    await r.runner.run(own, { action: "lock" });
    expect(r.fake.sent.at(-1)?.text).toBe("Lights out &lt;3");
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
    expect((await r.runner.run(j)).detail).toBe("the group is not quiet yet");
    const j2 = r.job({ jobKind: "active_chat", cronExpr: null, params: { idleMinutes: 180 }, instructionPrompt: "聊游戏" });
    expect((await r.runner.run(j2)).status).toBe("done");
    const prompt = r.llm.calls[0]!;
    expect(prompt.slot).toBe("chat");
    expect(prompt.messages[1]?.content).toContain("Topic preference: 聊游戏");
    expect(prompt.messages.at(-1)?.content).toContain("quiet for 5 hours");
    expect(prompt.messages.at(-1)?.content).toContain("聊天12");
    expect(r.fake.sent[0]).toMatchObject({ chatId: GROUP_ID, text: "周末大家有什么安排？" });
    expect((await r.runner.run(j2)).detail).toContain("the last message is the bot's own");
    const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
    r.repos.settings.updateChatConfig(GROUP_SCOPE, { quietHours: { enabled: true, start: hhmm(base - 3_600_000), end: hhmm(base + 3_600_000) } });
    expect((await r.runner.run(j2)).detail).toBe("quiet hours");
    const smallGroup = runnerWorld();
    smallGroup.setClock(base);
    smallGroup.repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: "1", senderId: "7", senderName: "小明", replyToId: null, kind: "text", content: "hi", createdAt: base - 5 * 3_600_000 });
    smallGroup.repos.settings.touchLastMessage(GROUP_SCOPE, base - 5 * 3_600_000);
    expect((await smallGroup.runner.run(smallGroup.job({ jobKind: "active_chat", cronExpr: null, params: { idleMinutes: 180 } }))).detail).toBe("too little chat history");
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
    // The frozen tools, plus the run's own `job_finish`.
    expect(r.llm.calls[0]?.tools?.map((t) => t.name)).toEqual(["web_fetch_clean", "job_finish"]);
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

  test("an agent job's end is reported for learning with its tool record and creator; other job kinds report nothing", async () => {
    const runs: AutonomousRun[] = [];
    const fetch = { id: "f", name: "web_fetch_clean", argumentsJson: JSON.stringify({ url: "https://news.example/" }) };
    const r = runnerWorld((i) => (i === 0 ? { toolCalls: [fetch] } : { text: "早上好" }), { autonomous: (run) => void runs.push(run) });
    const j = r.job({ jobKind: "agent", cronExpr: "0 9 * * *", instructionPrompt: "发早安", allowedTools: ["web_fetch_clean"] });
    expect((await r.runner.run(j)).status).toBe("done");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      runKind: "job", scopeKey: GROUP_SCOPE, laneKey: `job:${j.id}`, trigger: "creator", objective: "发早安", status: "ok", summary: "早上好",
      creatorUserId: j.createdBy, skillIds: [],
    });
    expect(runs[0]!.toolRuns.map((t) => t.name)).toEqual(["web_fetch_clean"]);
    expect(runs[0]!.turnId).toBeTruthy();
    await r.runner.run(r.job({ jobKind: "digest", cronExpr: "0 9 * * *" }));
    expect(runs).toHaveLength(1);
  });

  test("an agent job whose message cannot be sent is reported as failed, not ok", async () => {
    const runs: AutonomousRun[] = [];
    const r = runnerWorld(() => ({ text: "早上好" }), { autonomous: (run) => void runs.push(run) });
    r.fake.handlers.send = () => {
      throw new Error("chat unreachable");
    };
    const j = r.job({ jobKind: "agent", cronExpr: "0 9 * * *", instructionPrompt: "发早安", allowedTools: ["web_fetch_clean"] });
    await r.runner.run(j).catch(() => undefined);
    expect(runs.map((run) => run.status)).toEqual(["failed"]);
  });

  test("agent jobs stop at the chatMaxIterations tool-round limit read on each run", async () => {
    let limit = 2;
    const fetch = { id: "f", name: "web_fetch_clean", argumentsJson: JSON.stringify({ url: "https://news.example/" }) };
    const r = runnerWorld((i) => (i < 2 ? { toolCalls: [fetch] } : { text: "summary" }), { maxIterations: () => limit });
    const j = r.job({ jobKind: "agent", cronExpr: "0 9 * * *", instructionPrompt: "research", allowedTools: ["web_fetch_clean"] });
    expect(await r.runner.run(j)).toMatchObject({ status: "done", detail: "sent (2 tool calls)", outcome: "done", facts: { delivery: "sent", toolCalls: 2 } });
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
  test("a second curfew of a group takes the lock record over instead of locking a locked group", async () => {
    const r = runnerWorld();
    const first = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", notice: false } });
    const second = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "22:00", end: "06:00", notice: false } });
    // Both at once: the group's lock is changed one curfew at a time.
    const [a, b] = await Promise.all([r.runner.run(first, { action: "lock" }), r.runner.run(second, { action: "lock" })]);
    expect([a.detail, b.detail]).toEqual(["curfew started", "curfew taken over"]);
    expect(r.fake.callsOf("lockChat")).toHaveLength(1);
    expect(r.repos.jobs.get(first.id)?.state).toMatchObject({ locked: false });
    expect(r.repos.jobs.get(first.id)?.state.saved).toBeUndefined();
    expect(r.repos.jobs.get(second.id)?.state).toMatchObject({ locked: true, saved: { previous: "open" } });
    // The first one holds nothing any more; the holder restores what the group had before the first lock.
    expect((await r.runner.run(r.repos.jobs.get(first.id)!, { action: "unlock" })).status).toBe("skipped");
    expect(r.fake.callsOf("unlockChat")).toHaveLength(0);
    expect((await r.runner.run(r.repos.jobs.get(second.id)!, { action: "unlock" })).detail).toBe("curfew lifted");
    expect(r.fake.callsOf("unlockChat").map((c) => c.args)).toEqual([[GROUP_ID, { previous: "open" }]]);
    // A run that was loaded before the record moved reads it again.
    expect((await r.runner.run(second, { action: "unlock" })).status).toBe("skipped");
  });

  test("a curfew that was deleted or paused while it waited touches no lock record", async () => {
    const r = runnerWorld();
    const holder = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", notice: false } });
    r.repos.jobs.saveState(holder.id, { locked: true, saved: { previous: "open" } });
    r.repos.jobs.setEnabled(holder.id, false);
    const gone = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "22:00", end: "06:00", notice: false } });
    const paused = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "21:00", end: "05:00", notice: false } });
    // Both were loaded enabled; one is deleted and one paused before their turn comes.
    r.repos.jobs.delete(gone.id);
    r.repos.jobs.setEnabled(paused.id, false);
    expect((await r.runner.run(gone, { action: "lock" })).status).toBe("skipped");
    expect((await r.runner.run(paused, { action: "lock" })).status).toBe("skipped");
    expect(r.fake.callsOf("lockChat")).toHaveLength(0);
    expect(r.repos.jobs.get(holder.id)?.state).toMatchObject({ locked: true, saved: { previous: "open" } });
  });

  test("a curfew that ends inside another enabled curfew's window hands the record over", async () => {
    const r = runnerWorld();
    r.setClock(Date.parse("2026-12-07T17:00:00Z")); // 01:00 local
    const outer = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "22:00", end: "07:00", notice: false } });
    const inner = r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "01:00", notice: false } });
    r.repos.jobs.saveState(inner.id, { locked: true, saved: { previous: "open" }, lockedAt: 5 });
    expect((await r.runner.run(r.repos.jobs.get(inner.id)!, { action: "unlock" })).detail).toBe("curfew handed over");
    expect(r.fake.callsOf("unlockChat")).toHaveLength(0);
    expect(r.repos.jobs.get(inner.id)?.state).toMatchObject({ locked: false });
    expect(r.repos.jobs.get(inner.id)?.state.saved).toBeUndefined();
    expect(r.repos.jobs.get(outer.id)?.state).toMatchObject({ locked: true, saved: { previous: "open" }, lockedAt: 5 });
    // The outer one ends with nobody left to hold the group: it restores the first snapshot.
    r.setClock(Date.parse("2026-12-07T23:00:00Z")); // 07:00 local
    expect((await r.runner.run(r.repos.jobs.get(outer.id)!, { action: "unlock" })).detail).toBe("curfew lifted");
    expect(r.fake.callsOf("unlockChat").map((c) => c.args)).toEqual([[GROUP_ID, { previous: "open" }]]);

    // A paused curfew, or one whose creator may no longer lock the group, is no heir: the lock is lifted.
    r.setClock(Date.parse("2026-12-07T17:00:00Z"));
    r.repos.jobs.setEnabled(outer.id, false);
    r.job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "22:00", end: "07:00", notice: false }, createdBy: "7" });
    r.repos.jobs.saveState(inner.id, { locked: true, saved: { previous: "members" } });
    expect((await r.runner.run(r.repos.jobs.get(inner.id)!, { action: "unlock" })).detail).toBe("curfew lifted");
    expect(r.fake.callsOf("unlockChat").at(-1)?.args).toEqual([GROUP_ID, { previous: "members" }]);
  });

  function schedulerWorld(run: (job: ScheduledJob, action?: string, signal?: AbortSignal) => Promise<{ status: "done" | "skipped"; detail: string }>, shutdown = new AbortController().signal) {
    const w = world();
    const tasks = new TaskTracker();
    const runs: Array<{ id: string; action?: string }> = [];
    let now = Date.now();
    const scheduler = new JobScheduler({
      repos: w.repos,
      runner: {
        run: async (job, opts) => {
          runs.push({ id: job.id, action: opts?.action });
          return run(job, opts?.action, opts?.signal);
        },
      },
      port: w.port,
      tasks,
      timeZone: TZ,
      owners: w.services.owners,
      shutdown,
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

  test("every run leaves a line of history, and its model calls carry the job's id (DU-94)", async () => {
    let outcome: "done" | "skipped" | "fail" = "done";
    const s = schedulerWorld(async (job) => {
      // A model call made deep inside the run: the usage row is tagged without anyone passing the id.
      await Bun.sleep(1);
      s.repos.usage.record({ createdAt: CLOCK, slot: "agent", providerId: "p", modelId: "m", inputTokens: 100, outputTokens: 20, costMicroUsd: 50 });
      if (outcome === "fail") throw new Error("boom");
      return { status: outcome, detail: job.id };
    });
    const CLOCK = Date.now();
    s.setNow(CLOCK);
    s.scheduler.start();
    const job = s.scheduler.create(s.input({ jobKind: "agent", instructionPrompt: "x" }));
    for (const next of ["done", "skipped", "fail"] as const) {
      outcome = next;
      s.scheduler.runNow(job.id);
      await s.tasks.idle(2000);
    }
    const runs = s.repos.taskStates.listRuns(job.id);
    expect(runs.map((r) => r.status)).toEqual(["failed", "skipped", "success"]);
    expect(runs[0]!.error).toContain("boom");
    // A call outside a run carries no job.
    s.repos.usage.record({ slot: "chat", providerId: "p", modelId: "m", inputTokens: 5 });
    expect(s.repos.usage.jobSpend(job.id, 0)).toEqual({ calls: 3, tokens: 360, costMicroUsd: 150, unpricedTokens: 0 });
    expect(s.repos.usage.spendByJob(0).get(job.id)?.calls).toBe(3);
    const first = runs[2]!;
    // The run's window holds its own calls (all three runs share the frozen clock here).
    expect(s.repos.usage.jobSpend(job.id, first.startedAt, first.finishedAt).calls).toBe(3);
    expect(s.repos.usage.jobSpend(job.id, first.finishedAt + 1).calls).toBe(0);
    s.scheduler.stop();
  });

  test("deleting a job stops its run in progress, and its error text is masked (DU-94)", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    let sawAbort = false;
    const s = schedulerWorld(async (_job, _action, signal) => {
      started();
      await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
      sawAbort = true;
      throw new Error("aborted");
    });
    s.scheduler.start();
    const job = s.scheduler.create(s.input({ jobKind: "agent", instructionPrompt: "x" }));
    s.scheduler.runNow(job.id);
    await running;
    expect(await s.scheduler.remove(job.id)).toBe(true);
    await s.tasks.idle(2000);
    expect(sawAbort).toBe(true);
    expect(s.repos.jobs.get(job.id)).toBeNull();
    s.scheduler.stop();

    const t = schedulerWorld(async () => {
      throw new Error("upstream said Authorization: Bearer sk-live-0123456789abcdef0123");
    });
    t.scheduler.start();
    const failing = t.scheduler.create(t.input({ jobKind: "agent", instructionPrompt: "x" }));
    t.scheduler.runNow(failing.id);
    await t.tasks.idle(2000);
    expect(t.repos.taskStates.listRuns(failing.id)[0]!.error).not.toContain("sk-live-0123456789abcdef0123");
    t.scheduler.stop();
  });

  test("an idle-chat check or a curfew that had nothing to do leaves no history line", async () => {
    const s = schedulerWorld(async () => ({ status: "skipped", detail: "quiet" }));
    s.scheduler.start();
    const job = s.scheduler.create(s.input({ jobKind: "active_chat", cronExpr: null, params: {} }));
    s.scheduler.runNow(job.id);
    await s.tasks.idle(2000);
    expect(s.runs).toHaveLength(1);
    expect(s.repos.taskStates.listRuns(job.id)).toEqual([]);
    s.scheduler.stop();
  });

  test("a recurring job cut short by shutdown is not counted as a failure", async () => {
    const stopping = new AbortController();
    const s = schedulerWorld(async () => {
      stopping.abort();
      throw new Error("aborted");
    }, stopping.signal);
    s.scheduler.start();
    const job = s.scheduler.create(s.input());
    s.scheduler.runNow(job.id);
    await s.tasks.idle(2000);
    expect(s.runs).toHaveLength(1);
    expect(s.repos.jobs.get(job.id)).toMatchObject({ enabled: true, lastRunAt: null, lastError: null, failCount: 0 });
    // A one-time job is closed as before: running it again could repeat what it had already done.
    const once = s.scheduler.create(s.input({ cronExpr: null, runAt: Date.now() + 3_600_000 }));
    s.scheduler.runNow(once.id);
    await s.tasks.idle(2000);
    expect(s.repos.jobs.get(once.id)).toMatchObject({ enabled: false, failCount: 1 });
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

  test("the pause notice follows each owner chat's locale; the stored error the default one", async () => {
    const s = schedulerWorld(async () => {
      throw new JobPermanentError(msg("jobs.error.noUrls"));
    });
    s.repos.settings.updateChatConfig(OWNER_DM, { locale: "en" });
    s.scheduler.start();
    const job = s.scheduler.create(s.input({ title: "<Feed>" }));
    s.scheduler.runNow(job.id);
    await s.tasks.idle(2000);
    expect(s.repos.jobs.get(job.id)).toMatchObject({ enabled: false, lastError: "任务没有配置抓取链接" });
    const notice = s.fake.sent.at(-1)!;
    expect(notice.chatId).toBe(OWNER_ID);
    expect(notice.text).toBe(`⚠️ The scheduled job "&lt;Feed&gt;" was paused automatically\n<code>${job.id}</code>\nReason: The job has no links to fetch`);
    s.scheduler.stop();
  });

  test("repeated failures are counted in the notice of an English installation", async () => {
    setDefaultLocale("en");
    const s = schedulerWorld(async () => {
      throw new Error("upstream down");
    });
    s.scheduler.start();
    const job = s.scheduler.create(s.input());
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) {
      s.scheduler.runNow(job.id);
      await s.tasks.idle(2000);
    }
    expect(s.fake.sent.at(-1)!.text).toContain(`Reason: Failed ${MAX_CONSECUTIVE_FAILURES} times in a row; the last error: upstream down`);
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

  test("a one-time job that ran before its present time (DU-66) is still caught up or reported as missed", async () => {
    const s = schedulerWorld(async () => ({ status: "done", detail: "ok" }));
    const now = Date.now();
    const once = (lateMs: number) => s.repos.jobs.create(s.input({ jobKind: "agent", cronExpr: null, runAt: now - lateMs, instructionPrompt: "x" }));
    // Each ran once, an hour before the time it has now: as a recurring job, or under an earlier time.
    const recent = once(60_000);
    const stale = once(7 * 3_600_000);
    for (const job of [recent, stale]) s.repos.jobs.recordRun(job.id, job.runAt! - 3_600_000, null);
    // This one ran for the time it has: it is only closed.
    const served = once(60_000);
    s.repos.jobs.recordRun(served.id, served.runAt! + 5, null);
    s.scheduler.start();
    await s.tasks.idle(2000);
    expect(s.runs.map((r) => r.id)).toEqual([recent.id]);
    expect(s.repos.jobs.get(recent.id)?.enabled).toBe(false);
    expect(s.repos.jobs.get(stale.id)).toMatchObject({ enabled: false, lastError: "错过了执行时间（机器人当时不在线）" });
    expect(s.repos.jobs.get(served.id)).toMatchObject({ enabled: false, lastError: null, lastRunAt: served.runAt! + 5 });
    s.scheduler.stop();
  });

  test("a one-time job is marked while it runs and has a stored run record; both are closed when it ends", async () => {
    const seen: Array<{ mark: unknown; status: string | undefined }> = [];
    const s = schedulerWorld(async (job) => {
      seen.push({ mark: s.repos.jobs.get(job.id)?.state.runStartedAt, status: s.repos.durableTasks.list({ kind: "scheduled_job" })[0]?.status });
      return { status: "done", detail: "ok" };
    });
    s.scheduler.start();
    const once = s.scheduler.create(s.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + 3_600_000, instructionPrompt: "x", title: "Send the report" }));
    s.scheduler.runNow(once.id);
    await s.tasks.idle(2000);
    expect(seen).toHaveLength(1);
    expect(typeof seen[0]?.mark).toBe("number");
    expect(seen[0]?.status).toBe("running");
    expect(s.repos.jobs.get(once.id)).toMatchObject({ enabled: false, state: {} });
    const records = s.repos.durableTasks.list({ kind: "scheduled_job" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: "done", scopeKey: GROUP_SCOPE, title: "Send the report", payload: { jobId: once.id }, caller: { id: OWNER_ID, isOwner: true, caps: [] } });
    // A recurring job has neither.
    const cron = s.scheduler.create(s.input());
    s.scheduler.runNow(cron.id);
    await s.tasks.idle(2000);
    expect(s.repos.durableTasks.list({ kind: "scheduled_job" })).toHaveLength(1);
    expect(s.repos.jobs.get(cron.id)?.state.runStartedAt).toBeUndefined();
    s.scheduler.stop();
  });

  test("a one-time job that fails closes its record as failed; one made in the console names nobody", async () => {
    const s = schedulerWorld(async () => {
      throw new Error("upstream down");
    });
    s.scheduler.start();
    const once = s.scheduler.create(s.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + 3_600_000, instructionPrompt: "x", createdBy: "system:web-admin" }));
    s.scheduler.runNow(once.id);
    await s.tasks.idle(2000);
    const [record] = s.repos.durableTasks.list({ kind: "scheduled_job" });
    expect(record).toMatchObject({ status: "failed", caller: { id: null, isOwner: false } });
    expect(record?.error).toContain("upstream down");
    expect(s.repos.jobs.get(once.id)).toMatchObject({ enabled: false, state: {} });
    s.scheduler.stop();
  });

  test("a one-time job cut by the stop keeps its record open; one found marked at start is closed and never run on its own", async () => {
    const stopping = new AbortController();
    const s = schedulerWorld(async () => {
      stopping.abort();
      throw new Error("aborted");
    }, stopping.signal);
    s.scheduler.start();
    const once = s.scheduler.create(s.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + 3_600_000, instructionPrompt: "x" }));
    s.scheduler.runNow(once.id);
    await s.tasks.idle(2000);
    expect(s.repos.jobs.get(once.id)).toMatchObject({ enabled: false, state: {} });
    expect(s.repos.durableTasks.list({ kind: "scheduled_job" }).map((r) => r.status)).toEqual(["running"]);
    s.scheduler.stop();

    // The process died in the middle (no orderly stop): the job is still enabled and due, with its mark.
    const after = schedulerWorld(async () => ({ status: "done", detail: "ok" }));
    const moved = after.repos.jobs.create(after.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() - 60_000, instructionPrompt: "x" }));
    after.repos.jobs.saveState(moved.id, { runStartedAt: Date.now() - 30_000 });
    after.scheduler.start();
    await after.tasks.idle(2000);
    expect(after.runs).toEqual([]);
    expect(after.repos.jobs.get(moved.id)).toMatchObject({ enabled: false, lastError: "执行到一半时服务重启，没有再次执行", state: {} });
    // Given a new time instead of "Run again", it is an ordinary job again.
    const later = after.repos.jobs.create(after.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() - 60_000, instructionPrompt: "x" }));
    after.repos.jobs.saveState(later.id, { runStartedAt: Date.now() - 30_000 });
    await after.scheduler.setEnabled(later.id, true);
    expect(after.repos.jobs.get(later.id)?.enabled).toBe(false);
    await after.scheduler.update(later.id, { runAt: Date.now() + 3_600_000 });
    await after.scheduler.setEnabled(later.id, true);
    expect(after.repos.jobs.get(later.id)?.enabled).toBe(true);
    expect(after.scheduler.nextRun(later.id)).toBeGreaterThan(Date.now());
    await after.scheduler.setEnabled(later.id, false);
    // Run again: only a closed one-time job that is not running; the mark goes, the job runs once and closes again.
    expect(after.scheduler.rerunOneShot("missing")).toBe(false);
    const cron = after.scheduler.create(after.input());
    expect(after.scheduler.rerunOneShot(cron.id)).toBe(false);
    const waiting = after.scheduler.create(after.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + 3_600_000, instructionPrompt: "x" }));
    expect(after.scheduler.rerunOneShot(waiting.id)).toBe(false);
    expect(after.scheduler.rerunOneShot(moved.id)).toBe(true);
    await after.tasks.idle(2000);
    expect(after.runs.map((r) => r.id)).toEqual([moved.id]);
    expect(after.repos.jobs.get(moved.id)).toMatchObject({ enabled: false, lastError: null, state: {} });
    after.scheduler.stop();
    expect(after.scheduler.rerunOneShot(moved.id)).toBe(false);
  });

  test("a one-time job changed in the middle of its run keeps its mark and is not taken for an interrupted one; it is not moved until the run ends", async () => {
    let release = (): void => {};
    const s = schedulerWorld(() => new Promise((resolve) => (release = () => resolve({ status: "done", detail: "ok" }))));
    s.scheduler.start();
    const once = s.scheduler.create(s.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + 3_600_000, instructionPrompt: "x" }));
    s.scheduler.runNow(once.id);
    await Bun.sleep(20);
    await s.scheduler.update(once.id, { title: "Renamed" });
    expect(s.repos.jobs.get(once.id)).toMatchObject({ enabled: true, lastError: null, failCount: 0 });
    // Its run record belongs to the conversation it started in (BUG-09): moving it waits for the end of the run.
    await expect(s.scheduler.update(once.id, { scopeKey: ELSEWHERE })).rejects.toBeInstanceOf(JobRunningError);
    expect(typeof s.repos.jobs.get(once.id)?.state.runStartedAt).toBe("number");
    expect(s.repos.jobs.get(once.id)).toMatchObject({ enabled: true, lastError: null, scopeKey: GROUP_SCOPE });
    release();
    await s.tasks.idle(2000);
    expect(s.repos.jobs.get(once.id)).toMatchObject({ enabled: false, state: {}, lastError: null });
    expect(s.repos.durableTasks.list({ kind: "scheduled_job" }).map((r) => r.status)).toEqual(["done"]);
    s.scheduler.stop();
  });

  test("curfews reconcile on schedule and unlock when paused or deleted", async () => {
    const s = schedulerWorld(async (job, action) => {
      if (action === "unlock") s.repos.jobs.saveState(job.id, { locked: false });
      return { status: "done", detail: "ok" };
    });
    s.scheduler.start();
    const job = s.scheduler.create(s.input({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00" } }));
    await s.tasks.idle(2000);
    expect(s.runs).toEqual([{ id: job.id, action: "reconcile" }]);
    s.repos.jobs.saveState(job.id, { locked: true });
    await s.scheduler.setEnabled(job.id, false);
    expect(s.runs.at(-1)).toEqual({ id: job.id, action: "unlock" });
    await s.scheduler.setEnabled(job.id, true);
    await s.tasks.idle(2000);
    s.repos.jobs.saveState(job.id, { locked: true });
    expect(await s.scheduler.remove(job.id)).toBe(true);
    expect(s.runs.at(-1)).toEqual({ id: job.id, action: "unlock" });
    s.scheduler.stop();
  });

  test("a curfew whose unlock is refused is tried again, tells the owners once, and is not deleted or moved meanwhile", async () => {
    let refuse = true;
    const s = schedulerWorld(async (job, action) => {
      if (action !== "unlock") return { status: "skipped", detail: "kept" };
      if (refuse) throw new Error("not enough rights");
      s.repos.jobs.saveState(job.id, { locked: false });
      return { status: "done", detail: "curfew lifted" };
    });
    const noon = Date.parse("2026-12-07T04:00:00Z"); // 12:00 local: outside the window
    s.setNow(noon);
    const job = s.repos.jobs.create(s.input({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00" } }));
    s.repos.jobs.saveState(job.id, { locked: true, saved: { previous: "open" } });
    s.repos.jobs.setEnabled(job.id, false);
    const unlocks = () => s.runs.filter((r) => r.id === job.id && r.action === "unlock").length;
    const notices = () => s.fake.sent.filter((m) => m.text.includes("not enough rights")).length;

    // A paused curfew is not on any schedule: the look at start finds its lock.
    s.scheduler.start();
    await s.tasks.idle(2000);
    expect(unlocks()).toBe(1);
    expect(notices()).toBe(1);
    expect(s.repos.jobs.get(job.id)?.state).toMatchObject({ locked: true, saved: { previous: "open" } });

    // Not before its wait is over; then again, with a longer wait and no second notice.
    s.scheduler.retryUnlocks();
    await s.tasks.idle(2000);
    expect(unlocks()).toBe(1);
    s.setNow(noon + CURFEW_RETRY_DELAYS_MS[0]!);
    s.scheduler.retryUnlocks();
    await s.tasks.idle(2000);
    expect(unlocks()).toBe(2);
    s.setNow(noon + CURFEW_RETRY_DELAYS_MS[0]! + CURFEW_RETRY_DELAYS_MS[1]! - 1);
    s.scheduler.retryUnlocks();
    await s.tasks.idle(2000);
    expect(unlocks()).toBe(2);
    expect(notices()).toBe(1);

    // Deleting or moving it now would drop the snapshot: refused, the record stays.
    await expect(s.scheduler.remove(job.id)).rejects.toBeInstanceOf(CurfewLockedError);
    await expect(s.scheduler.update(job.id, { scopeKey: ELSEWHERE })).rejects.toBeInstanceOf(CurfewLockedError);
    expect(s.repos.jobs.get(job.id)).toMatchObject({ scopeKey: GROUP_SCOPE, state: { locked: true, saved: { previous: "open" } } });
    expect(notices()).toBe(1);

    // Inside the window an enabled curfew's lock is right: nothing to retry.
    const before = unlocks();
    s.repos.jobs.setEnabled(job.id, true);
    s.setNow(Date.parse("2026-12-07T16:00:00Z")); // 00:00 local
    s.scheduler.retryUnlocks();
    await s.tasks.idle(2000);
    expect(unlocks()).toBe(before);

    // The platform lets it through: the lock goes, and the curfew can be deleted.
    refuse = false;
    s.repos.jobs.setEnabled(job.id, false);
    s.setNow(noon + 86_400_000);
    s.scheduler.retryUnlocks();
    await s.tasks.idle(2000);
    expect(s.repos.jobs.get(job.id)?.state).toEqual({ locked: false });
    expect(await s.scheduler.remove(job.id)).toBe(true);
    s.scheduler.stop();
  });

  test("an enabled curfew whose unlock keeps being refused is not paused by the retries", async () => {
    const s = schedulerWorld(async (_job, action) => {
      if (action === "unlock") throw new Error("not enough rights");
      return { status: "skipped", detail: "kept" };
    });
    let now = Date.parse("2026-12-07T04:00:00Z"); // 12:00 local: outside the window
    s.setNow(now);
    const job = s.repos.jobs.create(s.input({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00" } }));
    s.repos.jobs.saveState(job.id, { locked: true, saved: { previous: "open" } });
    s.scheduler.start();
    await s.tasks.idle(2000);
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES + 3; i++) {
      now += 3_600_000;
      s.setNow(now);
      s.scheduler.retryUnlocks();
      await s.tasks.idle(2000);
    }
    expect(s.runs.filter((r) => r.action === "unlock").length).toBeGreaterThan(MAX_CONSECUTIVE_FAILURES);
    expect(s.repos.jobs.get(job.id)).toMatchObject({ enabled: true, state: { locked: true, saved: { previous: "open" } } });
    expect(s.fake.sent.filter((m) => m.text.includes("not enough rights"))).toHaveLength(1);
    expect(s.fake.sent.some((m) => m.text.includes("已自动暂停") || m.text.includes("paused automatically"))).toBe(false);
    s.scheduler.stop();
  });

  test("deleting a curfew waits for its run in progress and lifts the lock that run took", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const s = schedulerWorld(async (job, action) => {
      if (action === "unlock") {
        s.repos.jobs.saveState(job.id, { locked: false });
        return { status: "done", detail: "curfew lifted" };
      }
      await gate;
      s.repos.jobs.saveState(job.id, { locked: true, saved: { previous: "open" } });
      return { status: "done", detail: "curfew started" };
    });
    s.scheduler.start();
    const job = s.scheduler.create(s.input({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00" } }));
    await Bun.sleep(10);
    let removed: boolean | undefined;
    const removing = s.scheduler.remove(job.id).then((ok) => (removed = ok));
    await Bun.sleep(20);
    // The run is still locking the group: the row stays until it has ended.
    expect(removed).toBeUndefined();
    expect(s.repos.jobs.get(job.id)).not.toBeNull();
    open();
    await removing;
    expect(removed).toBe(true);
    expect(s.runs.map((r) => r.action)).toEqual(["reconcile", "unlock"]);
    expect(s.repos.jobs.get(job.id)).toBeNull();
    s.scheduler.stop();
  });

  test("update reschedules in place; a curfew that moves lifts its lock first", async () => {
    const s = schedulerWorld(async (job, action) => {
      if (action === "unlock") s.repos.jobs.saveState(job.id, {});
      return { status: "done", detail: "ok" };
    });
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
