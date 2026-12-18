import { afterEach, describe, expect, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { NewJob } from "../src/db/repo/jobs";
import { msg, setDefaultLocale } from "../src/i18n";
import type { LlmRegistry } from "../src/llm/registry";
import { PlaybookRegistry } from "../src/playbooks";
import { JobPermanentError, JobRunner } from "../src/scheduler/job-runner";
import { type JobControl, JobRunningError, JobScheduler, MAX_CONSECUTIVE_FAILURES, MISSED_ONE_SHOT_GRACE_MS } from "../src/scheduler/jobs";
import { CAPABILITIES, type Capability, scopeKeyOf } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import type { ToolContext, ToolServices } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import type { CleanResult } from "../src/web/fetch";
import {
  BOT, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS, toolCtx,
} from "./helpers";

const TZ = "Asia/Shanghai";
const ELSEWHERE_ID = "-100999";
const ELSEWHERE = groupScope(ELSEWHERE_ID);
const HOUR = 3_600_000;

const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
  setDefaultLocale("zh-CN");
});

type Outcome = { status: "done" | "skipped"; detail: string };

/**
 * A real scheduler whose runner waits on a gate the test opens, with `job_manage` wired to that scheduler and a
 * console served on top of it.
 */
function world() {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  const fake = new FakeChannel();
  fake.admins = [{ id: "50", status: "owner" }, { id: BOT.id, status: "admin" }];
  const { port, channels } = makePort(repos, fake);
  const chat = { instanceId: INSTANCE, platform: PLATFORM };
  repos.settings.ensureChat({ ...chat, chatId: GROUP_ID, chatType: "group", title: "测试群" });
  repos.settings.ensureChat({ ...chat, chatId: ELSEWHERE_ID, chatType: "group", title: "别的群" });
  repos.settings.ensureChat({ ...chat, chatId: OWNER_ID, chatType: "private", title: "主人" });
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const tasks = new TaskTracker();
  const runs: string[] = [];
  let gate: Promise<void> | null = null;
  /** What the next runs throw once the gate opens; none: they finish. */
  let failWith: (() => unknown) | null = null;
  const started: Array<() => void> = [];
  const scheduler = new JobScheduler({
    repos,
    runner: {
      run: async (job): Promise<Outcome> => {
        runs.push(job.id);
        for (const notify of started.splice(0)) notify();
        if (gate) await gate;
        if (failWith) throw failWith();
        return { status: "done", detail: "ok" };
      },
    },
    port, tasks, timeZone: TZ, owners, shutdown: new AbortController().signal, log: silentLog,
  });
  scheduler.start();
  disposers.push(() => scheduler.stop());
  const services: ToolServices = makeServices(repos, port, { admins, auth, jobs: scheduler });
  const executor = createToolExecutor(silentLog);
  services.tools = executor;
  const ctxFor = (callerId: string, caps: Iterable<Capability>, scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps: [...caps], scopeKey, chatTitle: "测试群" });
  const owner = ctxFor(OWNER_ID, CAPABILITIES);
  const manage = async (ctx: ToolContext, args: Record<string, unknown>) => {
    const out = await executor.execute({ id: "c", name: "job_manage", argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, data: (out.isError ? {} : JSON.parse(out.content)) as Record<string, any> };
  };
  const input = (over: Partial<NewJob> = {}): NewJob => ({
    title: "任务", scopeKey: GROUP_SCOPE, jobKind: "digest", cronExpr: "0 22 * * *", runAt: null, instructionPrompt: "",
    allowedTools: [], params: {}, createdBy: OWNER_ID, ...over,
  });
  /** Holds every run until `release()`; resolves once a run has started. */
  const hold = () => {
    const open = Promise.withResolvers<void>();
    gate = open.promise;
    const begun = new Promise<void>((resolve) => started.push(resolve));
    return { begun, release: () => { gate = null; open.resolve(); } };
  };
  const failRuns = (make: (() => unknown) | null) => { failWith = make; };
  return { repos, fake, port, owners, auth, tasks, runs, scheduler, services, executor, ctxFor, owner, manage, input, hold, failRuns };
}

const ADMIN = { username: "admin", password: "correct horse battery" };
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });

/** The console on top of a world's scheduler, signed in. */
async function openConsole(w: ReturnType<typeof world>, jobs: WebAdminDeps["jobs"] = w.scheduler) {
  const { repos } = w;
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  const deps: WebAdminDeps = {
    repos, owners: w.owners, secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), playbooks: new PlaybookRegistry(),
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async () => ({ providerId: "", modelId: "", ok: true, steps: [] }) } as never,
    jobs,
  };
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, {
    adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS,
  });
  server.start();
  disposers.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port;
  let cookie = "";
  let csrf = "";
  const call = (path: string, method = "GET", body?: unknown) => fetch(base + "/api/" + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const login = await call("auth/login", "POST", ADMIN);
  expect(login.status).toBe(200);
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  return { call, deps };
}

/** Fills the installation up to the global limit of enabled jobs, in other groups. */
function fillToLimit(w: ReturnType<typeof world>, n = 100) {
  for (let i = 0; i < n; i++) {
    w.repos.jobs.create(w.input({ title: "x", scopeKey: groupScope(String(-200000 - i)), createdBy: "7" }));
  }
}

// ---------------------------------------------------------------------------

describe("one-time jobs changed while they run (BUG-01, BUG-09, BUG-21)", () => {
  test("a one-time job given a cron schedule during its run keeps that schedule when the run ends", async () => {
    const w = world();
    const job = w.scheduler.create(w.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + HOUR, instructionPrompt: "x" }));
    const run = w.hold();
    expect(w.scheduler.runNow(job.id)).toBe(true);
    await run.begun;
    await w.scheduler.update(job.id, { cronExpr: "0 9 * * *", runAt: null });
    run.release();
    await w.tasks.idle(2000);
    expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: true, cronExpr: "0 9 * * *", state: {} });
    expect(w.scheduler.nextRun(job.id)).not.toBeNull();
  });

  test("a one-time job given a new time during its run waits for that time and runs once then", async () => {
    const w = world();
    const job = w.scheduler.create(w.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + HOUR, instructionPrompt: "x" }));
    const run = w.hold();
    w.scheduler.runNow(job.id);
    await run.begun;
    const later = Math.ceil((Date.now() + 2 * HOUR) / 1000) * 1000;
    await w.scheduler.update(job.id, { runAt: later });
    run.release();
    await w.tasks.idle(2000);
    expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: true, runAt: later, state: {} });
    expect(w.scheduler.nextRun(job.id)).toBe(later);
    expect(w.runs).toEqual([job.id]);
  });

  test("a new time that passes while the old run is still going is served once that run ends", async () => {
    const w = world();
    const job = w.scheduler.create(w.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + HOUR, instructionPrompt: "x" }));
    const run = w.hold();
    w.scheduler.runNow(job.id);
    await run.begun;
    await w.scheduler.update(job.id, { runAt: Date.now() + 30 });
    await Bun.sleep(80);
    run.release();
    await w.tasks.idle(2000);
    await Bun.sleep(20);
    await w.tasks.idle(2000);
    expect(w.runs).toEqual([job.id, job.id]);
    expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: false, state: {} });
  });

  test("a running one-time job is not moved to another conversation, by the scheduler or by job_manage", async () => {
    const w = world();
    const job = w.scheduler.create(w.input({ cronExpr: null, runAt: Date.now() + HOUR }));
    const run = w.hold();
    w.scheduler.runNow(job.id);
    await run.begun;
    await expect(w.scheduler.update(job.id, { scopeKey: ELSEWHERE })).rejects.toBeInstanceOf(JobRunningError);
    const moved = await w.manage(w.owner, { action: "update", jobId: job.id, target: ELSEWHERE_ID });
    expect(moved.isError).toBe(true);
    expect(moved.content).toContain("running");
    expect(w.repos.jobs.get(job.id)!.scopeKey).toBe(GROUP_SCOPE);
    // Other changes still go through.
    expect((await w.manage(w.owner, { action: "update", jobId: job.id, title: "Renamed" })).isError).toBe(false);
    run.release();
    await w.tasks.idle(2000);
    // Once it is over, it may move.
    expect(await w.scheduler.update(job.id, { scopeKey: ELSEWHERE })).toMatchObject({ scopeKey: ELSEWHERE, title: "Renamed" });
  });

  test("a paused job left marked by an unclean stop runs at its new time once it is given one and resumed", async () => {
    const w = world();
    const was = Date.now() - 10 * 60_000;
    const job = w.repos.jobs.create(w.input({ jobKind: "agent", cronExpr: null, runAt: was, instructionPrompt: "x" }));
    w.repos.jobs.setEnabled(job.id, false);
    w.repos.jobs.saveState(job.id, { runStartedAt: was });
    const next = Math.ceil((Date.now() + HOUR) / 1000) * 1000;
    await w.scheduler.update(job.id, { runAt: next });
    const resumed = await w.scheduler.setEnabled(job.id, true);
    expect(resumed).toMatchObject({ enabled: true, lastError: null, scheduling: "scheduled" });
    expect(w.repos.jobs.get(job.id)!.state.runStartedAt).toBeUndefined();
    expect(w.scheduler.nextRun(job.id)).toBe(next);
    expect(w.runs).toEqual([]);
  });
});

describe("run now on a job that is already running (BUG-25)", () => {
  test("the scheduler, job_manage and the console say it is busy, and accept it again once the run ended", async () => {
    const w = world();
    const job = w.scheduler.create(w.input());
    const run = w.hold();
    expect(w.scheduler.runNow(job.id)).toBe(true);
    await run.begun;
    expect(w.scheduler.isRunning(job.id)).toBe(true);
    expect(w.scheduler.runNow(job.id)).toBe(false);
    const tool = await w.manage(w.owner, { action: "run_now", jobId: job.id });
    expect(tool.isError).toBe(true);
    expect(tool.content).toContain("still running");
    const c = await openConsole(w);
    const busy = await c.call(`jobs/${job.id}/run`, "POST", {});
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "RUN_BUSY" });
    run.release();
    await w.tasks.idle(2000);
    expect((await c.call(`jobs/${job.id}/run`, "POST", {})).status).toBe(202);
    await w.tasks.idle(2000);
    expect(w.runs).toEqual([job.id, job.id]);
    expect(w.repos.taskStates.listRuns(job.id)).toHaveLength(2);
  });
});

describe("resuming a one-time job says what happened (BUG-26)", () => {
  const paused = (w: ReturnType<typeof world>, runAt: number) => {
    const job = w.repos.jobs.create(w.input({ jobKind: "agent", cronExpr: null, runAt, instructionPrompt: "x" }));
    w.repos.jobs.setEnabled(job.id, false);
    return job;
  };

  test("inside the grace it runs at once, outside it is closed as missed, a future one is scheduled", async () => {
    const w = world();
    const late = paused(w, Date.now() - (MISSED_ONE_SHOT_GRACE_MS - HOUR));
    expect((await w.scheduler.setEnabled(late.id, true))?.scheduling).toBe("ran_now");
    await w.tasks.idle(2000);
    expect(w.runs).toEqual([late.id]);
    const missed = paused(w, Date.now() - (MISSED_ONE_SHOT_GRACE_MS + HOUR));
    expect(await w.scheduler.setEnabled(missed.id, true)).toMatchObject({ scheduling: "closed_missed", enabled: false });
    await w.tasks.idle(2000);
    expect(w.runs).toEqual([late.id]);
    const future = paused(w, Date.now() + HOUR);
    expect((await w.scheduler.setEnabled(future.id, true))?.scheduling).toBe("scheduled");
    // Enabling a job that is already on changes nothing.
    expect((await w.scheduler.setEnabled(future.id, true))?.scheduling).toBe("unchanged");
  });

  test("job_manage resume and the console toggle report the decision", async () => {
    const w = world();
    const late = paused(w, Date.now() - HOUR);
    const resumed = await w.manage(w.owner, { action: "resume", jobId: late.id });
    expect(resumed.isError).toBe(false);
    expect(resumed.data.scheduling).toBe("ran_now");
    expect(resumed.data.note).toContain("now");
    await w.tasks.idle(2000);
    const missed = paused(w, Date.now() - (MISSED_ONE_SHOT_GRACE_MS + HOUR));
    const c = await openConsole(w);
    const toggled = await c.call(`jobs/${missed.id}/toggle`, "POST", { enabled: true });
    expect(toggled.status).toBe(200);
    expect(await toggled.json()).toMatchObject({ id: missed.id, enabled: false, scheduling: "closed_missed" });
  });
});

describe("activation limits on every path (BUG-12, BUG-13)", () => {
  test("update with enabled=true at the global limit changes nothing", async () => {
    const w = world();
    const job = w.repos.jobs.create(w.input({ title: "Old" }));
    w.repos.jobs.setEnabled(job.id, false);
    fillToLimit(w);
    const out = await w.manage(w.owner, { action: "update", jobId: job.id, title: "New", cron: "0 8 * * *", enabled: true });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("global limit of 100");
    expect(w.repos.jobs.get(job.id)).toMatchObject({ title: "Old", cronExpr: "0 22 * * *", enabled: false });
  });

  test("resume respects the global limit, the per-conversation limit and the one-per-group rule; resuming an enabled job is a no-op", async () => {
    const w = world();
    const active = (title: string) => w.repos.jobs.create(w.input({ title, jobKind: "active_chat", cronExpr: null, params: { idleMinutes: 180 } }));
    const a = active("A");
    w.repos.jobs.setEnabled(a.id, false);
    const b = active("B");
    const twin = await w.manage(w.owner, { action: "resume", jobId: a.id });
    expect(twin.isError).toBe(true);
    expect(twin.content).toContain("already has an enabled proactive topic job");
    expect(w.repos.jobs.get(a.id)!.enabled).toBe(false);
    // The same through update.
    expect((await w.manage(w.owner, { action: "update", jobId: a.id, enabled: true })).content).toContain("already has an enabled proactive topic job");
    // An enabled job resumed again stays as it is.
    expect((await w.manage(w.owner, { action: "resume", jobId: b.id })).isError).toBe(false);

    // A member at the per-conversation limit.
    const member = w.ctxFor("7", ["chat", "task"]);
    w.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    const mine = w.repos.jobs.create(w.input({ createdBy: "7" }));
    w.repos.jobs.setEnabled(mine.id, false);
    for (let i = 0; i < 4; i++) w.repos.jobs.create(w.input({ createdBy: "7", cronExpr: `${i} 21 * * *` }));
    expect(w.repos.jobs.countEnabled(GROUP_SCOPE)).toBe(5);
    expect((await w.manage(member, { action: "resume", jobId: mine.id })).content).toContain("at most 5");
    expect(w.repos.jobs.get(mine.id)!.enabled).toBe(false);
    // An owner keeps the exemption.
    expect((await w.manage(w.owner, { action: "resume", jobId: mine.id })).isError).toBe(false);
    await w.manage(w.owner, { action: "pause", jobId: mine.id });

    // The global limit, the owner included.
    fillToLimit(w, 100 - w.repos.jobs.countEnabled());
    expect((await w.manage(w.owner, { action: "resume", jobId: mine.id })).content).toContain("global limit of 100");
  });

  test("the console toggle refuses an activation over a limit and keeps an enabled job as it is", async () => {
    const w = world();
    const active = (title: string) => w.repos.jobs.create(w.input({ title, jobKind: "active_chat", cronExpr: null, params: { idleMinutes: 180 } }));
    const a = active("A");
    w.repos.jobs.setEnabled(a.id, false);
    const b = active("B");
    const c = await openConsole(w);
    const twin = await c.call(`jobs/${a.id}/toggle`, "POST", { enabled: true });
    expect(twin.status).toBe(409);
    expect(w.repos.jobs.get(a.id)!.enabled).toBe(false);
    const again = await c.call(`jobs/${b.id}/toggle`, "POST", { enabled: true });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ enabled: true, scheduling: "unchanged" });
    await c.call(`jobs/${b.id}/toggle`, "POST", { enabled: false });
    fillToLimit(w);
    const full = await c.call(`jobs/${b.id}/toggle`, "POST", { enabled: true });
    expect(full.status).toBe(409);
    expect(w.repos.jobs.get(b.id)!.enabled).toBe(false);
  });
});

describe("console edits are one change (BUG-04)", () => {
  test("a new instruction and a destination that cannot be used change nothing; a valid pair is written at once", async () => {
    const w = world();
    const job = w.repos.jobs.create(w.input({ title: "A report", jobKind: "agent", instructionPrompt: "Post the A report", allowedTools: ["web_search"] }));
    const updates: Array<Record<string, unknown>> = [];
    const jobs: WebAdminDeps["jobs"] = {
      runNow: (id) => w.scheduler.runNow(id),
      nextRun: (id) => w.scheduler.nextRun(id),
      setEnabled: (id, enabled) => w.scheduler.setEnabled(id, enabled),
      update: async (id, patch) => (updates.push({ ...patch }), w.scheduler.update(id, patch)),
    };
    const c = await openConsole(w, jobs);
    const unknown = await c.call(`jobs/${job.id}`, "PATCH", { instruction: "Post the B report", deliveryScopeKey: groupScope("-404") });
    expect(unknown.status).toBe(404);
    const otherInstance = await c.call(`jobs/${job.id}`, "PATCH", { title: "B report", deliveryScopeKey: scopeKeyOf("other", "chat", ELSEWHERE_ID) });
    expect(otherInstance.status).toBe(400);
    const badRequire = await c.call(`jobs/${job.id}`, "PATCH", { instruction: "Post the B report", requires: [{ tool: "sandbox_read_file" }] });
    expect(badRequire.status).toBe(400);
    expect(updates).toEqual([]);
    expect(w.repos.jobs.get(job.id)).toMatchObject({ title: "A report", instructionPrompt: "Post the A report", deliveryScopeKey: null, requires: [] });
    // Where it runs and its tools are still not the console's to change here.
    expect((await c.call(`jobs/${job.id}`, "PATCH", { title: "B", scopeKey: ELSEWHERE })).status).toBe(400);
    expect((await c.call(`jobs/${job.id}`, "PATCH", { title: "B", allowedTools: ["sys_status"] })).status).toBe(400);
    expect((await c.call(`jobs/${job.id}`, "PATCH", {})).status).toBe(400);

    const saved = await c.call(`jobs/${job.id}`, "PATCH", {
      title: "B report", instruction: "Post the B report", deliveryScopeKey: ELSEWHERE, failureScopeKey: "off", requires: [{ tool: "web_search" }],
    });
    expect(saved.status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(w.repos.jobs.get(job.id)).toMatchObject({
      title: "B report", instructionPrompt: "Post the B report", deliveryScopeKey: ELSEWHERE, failureScopeKey: "off", requires: [{ tool: "web_search" }],
      scopeKey: GROUP_SCOPE, allowedTools: ["web_search"],
    });
  });
});

describe("web push keys opaque feed ids by their feed (BUG-18)", () => {
  function pushWorld() {
    const w = world();
    const llm = new FakeLlm(() => ({ text: "<b>news</b>" }));
    const pages = new Map<string, CleanResult>();
    const web = {
      fetchImage: async () => { throw new Error("network disabled in tests"); },
      fetchClean: async (url: string) => {
        const page = pages.get(url);
        if (!page) throw new Error("HTTP 404");
        return structuredClone(page);
      },
    };
    const services = { ...w.services, llm: llm as unknown as LlmRegistry, web };
    const runner = new JobRunner({
      repos: w.repos, port: w.port, llm, auth: w.auth, executor: w.executor, services,
      digest: { generate: async () => ({ html: null, messageCount: 0, participants: 0, reason: "" }) },
      web, owners: w.owners, timeZone: TZ, log: silentLog,
    });
    const feed = (url: string, host: string): CleanResult => ({
      url, kind: "feed", title: "Feed", description: "", text: "", truncated: false,
      items: [{ id: "1", title: `${host} one`, link: `https://${host}/posts/1`, summary: `${host} summary` }],
    });
    return { ...w, llm, runner, pages, feed };
  }

  test("two feeds with the same guid both reach the post, once", async () => {
    const p = pushWorld();
    const a = "https://a.example/feed";
    const b = "https://b.example/feed";
    p.pages.set(a, p.feed(a, "a.example"));
    p.pages.set(b, p.feed(b, "b.example"));
    const job = p.repos.jobs.create(p.input({ jobKind: "web_push", cronExpr: "0 * * * *", params: { urls: [a, b], maxItems: 5 } }));
    expect((await p.runner.run(p.repos.jobs.get(job.id)!)).status).toBe("done");
    const material = p.llm.calls.map((call) => call.messages.map((m) => String(m.content)).join("\n")).join("\n");
    expect(material).toContain("https://a.example/posts/1");
    expect(material).toContain("https://b.example/posts/1");
    expect((await p.runner.run(p.repos.jobs.get(job.id)!)).detail).toBe("no new items");
  });

  test("an id remembered before the change is not pushed again", async () => {
    const p = pushWorld();
    const a = "https://a.example/feed";
    p.pages.set(a, p.feed(a, "a.example"));
    const job = p.repos.jobs.create(p.input({ jobKind: "web_push", cronExpr: "0 * * * *", params: { urls: [a] } }));
    p.repos.jobs.saveState(job.id, { seen: ["1"] });
    expect((await p.runner.run(p.repos.jobs.get(job.id)!)).detail).toBe("no new items");
    expect(p.llm.calls).toHaveLength(0);
    // From then on it is remembered under its feed too.
    expect(p.repos.jobs.get(job.id)!.state.seen).toEqual(expect.arrayContaining([`${a}\n1`]));
  });
});

// ---------------------------------------------------------------------------
// Follow-ups of the independent review of the batch.

describe("review follow-ups", () => {
  const replaceDuringRun = async (w: ReturnType<typeof world>, failure: () => unknown, earlierFailures = 0) => {
    const job = w.scheduler.create(w.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + HOUR, instructionPrompt: "x" }));
    for (let i = 0; i < earlierFailures; i++) w.repos.jobs.recordRun(job.id, Date.now(), "earlier failure");
    const run = w.hold();
    w.failRuns(failure);
    w.scheduler.runNow(job.id);
    await run.begun;
    await w.scheduler.update(job.id, { cronExpr: "0 9 * * *", runAt: null });
    run.release();
    await w.tasks.idle(2000);
    return job;
  };

  test("an old run that fails for good does not pause the schedule that replaced it during the run", async () => {
    const w = world();
    const job = await replaceDuringRun(w, () => new JobPermanentError(msg("jobs.error.noUrls")));
    expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: true, cronExpr: "0 9 * * *" });
    expect(w.scheduler.nextRun(job.id)).toBeGreaterThan(Date.now());
    // Its run is still in the history.
    expect(w.repos.taskStates.listRuns(job.id).map((r) => r.status)).toEqual(["failed"]);
  });

  test("an old run that is the fifth failure in a row does not pause the schedule that replaced it", async () => {
    const w = world();
    const job = await replaceDuringRun(w, () => new Error("upstream down"), MAX_CONSECUTIVE_FAILURES - 1);
    expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: true, cronExpr: "0 9 * * *" });
    expect(w.scheduler.nextRun(job.id)).toBeGreaterThan(Date.now());
  });

  test("a paused interrupted one-time job moved without a new time still closes as interrupted when switched on", async () => {
    const w = world();
    const was = Date.now() - 10 * 60_000;
    const job = w.repos.jobs.create(w.input({ jobKind: "agent", cronExpr: null, runAt: was, instructionPrompt: "x" }));
    w.repos.jobs.setEnabled(job.id, false);
    w.repos.jobs.saveState(job.id, { runStartedAt: was, seen: ["x"] });
    await w.scheduler.update(job.id, { scopeKey: ELSEWHERE });
    // The move starts its state over, but keeps the mark of the cut run.
    expect(w.repos.jobs.get(job.id)!.state).toEqual({ runStartedAt: was });
    const resumed = await w.scheduler.setEnabled(job.id, true);
    expect(resumed).toMatchObject({ enabled: false, lastError: "执行到一半时服务重启，没有再次执行" });
    await w.tasks.idle(2000);
    expect(w.runs).toEqual([]);
  });

  test("two web pushes created at once cannot both pass the global limit", async () => {
    const w = world();
    fillToLimit(w, 99);
    const fetching = Promise.withResolvers<void>();
    let waiting = 0;
    w.services.web = {
      fetchImage: async () => { throw new Error("network disabled in tests"); },
      fetchClean: async (url) => {
        waiting++;
        await fetching.promise;
        return { url, kind: "feed", title: "Feed", description: "", text: "", truncated: false, items: [] };
      },
    };
    const create = (url: string) => w.manage(w.owner, { action: "create", kind: "web_push", cron: "0 * * * *", urls: [url] });
    const first = create("https://a.example/feed");
    const second = create("https://b.example/feed");
    while (waiting < 2) await Bun.sleep(1);
    fetching.resolve();
    const results = await Promise.all([first, second]);
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect(results.find((r) => r.isError)!.content).toContain("global limit of 100");
    expect(w.repos.jobs.countEnabled()).toBe(100);
  });

  test("an update that switches a job on is refused when another activation filled the limit while it waited", async () => {
    const w = world();
    const job = w.repos.jobs.create(w.input({ title: "Old" }));
    w.repos.jobs.setEnabled(job.id, false);
    const other = w.repos.jobs.create(w.input({ title: "Other", cronExpr: "0 8 * * *" }));
    w.repos.jobs.setEnabled(other.id, false);
    fillToLimit(w, 99);
    // The scheduler is slow to take the change (a curfew's lock being lifted, say).
    const slow = Promise.withResolvers<void>();
    let entered = false;
    const s = w.scheduler;
    const jobs: JobControl = {
      create: (input) => s.create(input),
      update: async (id, patch, opts) => { entered = true; await slow.promise; return s.update(id, patch, opts); },
      setEnabled: (id, enabled) => s.setEnabled(id, enabled),
      remove: (id) => s.remove(id),
      runNow: (id) => s.runNow(id),
      isRunning: (id) => s.isRunning(id),
      nextRun: (id) => s.nextRun(id),
    };
    w.services.jobs = jobs;
    const updating = w.manage(w.owner, { action: "update", jobId: job.id, title: "New", enabled: true });
    while (!entered) await Bun.sleep(1);
    expect((await w.manage(w.owner, { action: "resume", jobId: other.id })).isError).toBe(false);
    slow.resolve();
    const out = await updating;
    expect(out.isError).toBe(true);
    expect(out.content).toContain("global limit of 100");
    expect(w.repos.jobs.get(job.id)).toMatchObject({ title: "Old", enabled: false });
    expect(w.repos.jobs.countEnabled()).toBe(100);
  });

  test("switching on a job that is already on keeps its failure count", async () => {
    const w = world();
    const job = w.scheduler.create(w.input());
    w.repos.jobs.recordRun(job.id, Date.now(), "boom");
    w.repos.jobs.recordRun(job.id, Date.now(), "boom");
    const again = await w.scheduler.setEnabled(job.id, true);
    expect(again).toMatchObject({ scheduling: "unchanged", failCount: 2 });
    expect(w.repos.jobs.get(job.id)!.failCount).toBe(2);
  });

  test("a one-time job switched on again while its run still goes on is not reported as run now", async () => {
    const w = world();
    const job = w.scheduler.create(w.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + HOUR, instructionPrompt: "x" }));
    const run = w.hold();
    w.scheduler.runNow(job.id);
    await run.begun;
    // Paused and given a time that has just passed while the run is still going.
    w.repos.jobs.update(job.id, { runAt: Date.now() - 60_000 });
    w.repos.jobs.setEnabled(job.id, false);
    const resumed = await w.scheduler.setEnabled(job.id, true);
    expect(resumed?.scheduling).not.toBe("ran_now");
    run.release();
    await w.tasks.idle(2000);
    expect(w.runs).toEqual([job.id]);
  });
});

describe("second review follow-ups", () => {
  test("a schedule put in place while the failure notice is prepared is not paused for the old run", async () => {
    const w = world();
    const job = w.scheduler.create(w.input({ jobKind: "agent", instructionPrompt: "x" }));
    // The notice is slow to prepare (a send to the creator, say); the schedule is replaced meanwhile.
    const s = w.scheduler as unknown as { failureNotice: (...args: unknown[]) => Promise<unknown> };
    const prepare = s.failureNotice.bind(w.scheduler);
    const noticing = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    s.failureNotice = async (...args) => {
      noticing.resolve();
      await held.promise;
      return prepare(...args);
    };
    w.failRuns(() => new JobPermanentError(msg("jobs.error.noUrls")));
    expect(w.scheduler.runNow(job.id)).toBe(true);
    await noticing.promise;
    await w.scheduler.update(job.id, { cronExpr: "0 9 * * *" });
    held.resolve();
    await w.tasks.idle(2000);
    expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: true, cronExpr: "0 9 * * *" });
    expect(w.scheduler.nextRun(job.id)).not.toBeNull();
  });

  test("a paused interrupted one-time job changed and switched on in one update stays closed", async () => {
    const w = world();
    // Run by hand ahead of its time, and cut by a restart: switched on again, it is closed, not scheduled a second time.
    const job = w.repos.jobs.create(w.input({ jobKind: "agent", cronExpr: null, runAt: Date.now() + HOUR, instructionPrompt: "x" }));
    w.repos.jobs.setEnabled(job.id, false);
    w.repos.jobs.saveState(job.id, { runStartedAt: Date.now() - 10 * 60_000 });
    const out = await w.manage(w.owner, { action: "update", jobId: job.id, title: "New", enabled: true });
    expect(out.isError).toBe(false);
    expect(out.data.scheduling).toBe("closed_missed");
    expect(w.repos.jobs.get(job.id)).toMatchObject({ title: "New", enabled: false });
    await w.tasks.idle(2000);
    expect(w.runs).toEqual([]);
  });

  test("moving an enabled curfew is refused when the target group got one while its lock was being lifted", async () => {
    const w = world();
    const curfew = (scopeKey: string) => w.input({ jobKind: "mod_curfew", cronExpr: null, scopeKey, params: { start: "23:00", end: "07:00" } });
    const a = w.scheduler.create(curfew(GROUP_SCOPE));
    await w.tasks.idle(2000);
    expect(w.scheduler.nextRun(a.id)).not.toBeNull();
    // A run of it is still going, so the move waits for it to end.
    const run = w.hold();
    expect(w.scheduler.runNow(a.id)).toBe(true);
    await run.begun;
    const moving = w.manage(w.owner, { action: "update", jobId: a.id, target: ELSEWHERE_ID });
    while (w.scheduler.nextRun(a.id) !== null) await Bun.sleep(1);
    const b2 = w.scheduler.create(curfew(ELSEWHERE));
    run.release();
    const out = await moving;
    expect(out.isError).toBe(true);
    expect(out.content).toContain("already has an enabled");
    await w.tasks.idle(2000);
    expect(w.repos.jobs.list(ELSEWHERE).filter((j) => j.enabled && j.jobKind === "mod_curfew").map((j) => j.id)).toEqual([b2.id]);
    expect(w.repos.jobs.get(a.id)).toMatchObject({ scopeKey: GROUP_SCOPE, enabled: true });
    expect(w.scheduler.nextRun(a.id)).not.toBeNull();
  });

  test("a change and the switch that comes with it are written together or not at all", async () => {
    const w = world();
    const job = w.repos.jobs.create(w.input({ title: "Old" }));
    w.repos.jobs.setEnabled(job.id, false);
    w.repos.db.run("CREATE TRIGGER refuse_enable BEFORE UPDATE OF enabled ON scheduled_jobs WHEN NEW.enabled = 1 BEGIN SELECT RAISE(ABORT, 'refused'); END");
    await expect(w.scheduler.update(job.id, { title: "New", cronExpr: "0 8 * * *" }, { enable: true })).rejects.toThrow("refused");
    expect(w.repos.jobs.get(job.id)).toMatchObject({ title: "Old", cronExpr: "0 22 * * *", enabled: false });
    expect(w.scheduler.nextRun(job.id)).toBeNull();
  });
});
