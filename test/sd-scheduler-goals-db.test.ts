import { afterEach, expect, test } from "bun:test";
import type { NewJob } from "../src/db/repo/jobs";
import { GoalEngine } from "../src/goals/engine";
import { PrivacyGuard } from "../src/privacy";
import { JobRunner } from "../src/scheduler/job-runner";
import { JobRunningError, JobScheduler } from "../src/scheduler/jobs";
import { JobReviewer } from "../src/scheduler/review";
import { nextDailyTime, parseLocalDateTime } from "../src/scheduler/schedule";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_SCOPE, groupScope, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const elsewhere = groupScope("-123456");
const goal = { scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Report", objective: "Report", nextWakeAt: 1 };

function fixture(timeZone = "UTC") {
  const repos = freshRepos();
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
  const { fake, port } = makePort(repos, undefined, privacy);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { tools: executor });
  const { auth, owners, digest, web } = services;
  const clock = { now: Date.now() };
  const llm = new FakeLlm(() => ({ text: "Report ready" }));
  const deps = { repos, auth, owners, llm, executor, port, timeZone, now: () => clock.now, log: silentLog };
  const engine = new GoalEngine({ ...deps, privacy, services: () => services });
  const reviewer = new JobReviewer({ ...deps, tools: executor, services: () => services });
  const runner = new JobRunner({ ...deps, services, digest, web });
  const tasks = new TaskTracker();
  const scheduler = new JobScheduler({ ...deps, tasks, runner, shutdown: new AbortController().signal });
  cleanup.push(() => repos.db.close(), () => engine.drain(1000), () => tasks.drain(1000), () => scheduler.stop());
  const job = (patch: Partial<NewJob>) => repos.jobs.create({
    scopeKey: GROUP_SCOPE, createdBy: OWNER_ID, title: "Job", jobKind: "digest", cronExpr: "0 1 * * *",
    runAt: null, instructionPrompt: "", allowedTools: [], params: {}, ...patch,
  });
  return { repos, scheduler, tasks, job, runner, engine, reviewer, fake, clock, web, llm };
}

test.each([
  "UPDATE OF last_run_at ON scheduled_jobs",
  "INSERT ON task_runs",
  "UPDATE OF enabled ON scheduled_jobs",
  "UPDATE OF status ON durable_tasks",
])("SD-01 restart cannot replay after a failed %s", async (write) => {
  const { repos, scheduler, tasks, runner, job, clock } = fixture();
  const { id } = job({ cronExpr: null, runAt: clock.now });
  let deliveries = 0;
  runner.run = async () => { deliveries++; return { status: "done", detail: "sent" }; };
  repos.db.run(`CREATE TRIGGER crash BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'crash'); END`);
  scheduler.start();
  await tasks.idle(1000);
  scheduler.stop();
  repos.db.run("DROP TRIGGER crash");
  const interrupted = repos.jobs.get(id)!;
  expect(interrupted).toMatchObject({ enabled: true, lastRunAt: null });
  expect(repos.taskStates.lastRun(id)).toBeNull();
  const record = repos.durableTasks.list({ kind: "scheduled_job" })[0]!;
  scheduler.start();
  await tasks.idle(1000);
  expect(deliveries).toBe(1);
  expect(interrupted.state.runStartedAt).toBe(clock.now);
  expect(record.status).toBe("running");
  expect(repos.jobs.get(id)?.enabled).toBe(false);
});

test("SD-02 restart ignores a mark from an earlier schedule", async () => {
  const { repos, scheduler, job, clock, runner, tasks } = fixture();
  const { id } = job({ cronExpr: null, runAt: clock.now });
  const gate = Promise.withResolvers<void>();
  runner.run = async () => { await gate.promise; return { status: "done", detail: "sent" }; };
  scheduler.start();
  const runAt = Math.floor(clock.now / 1000) * 1000 + 3600000;
  await scheduler.update(id, { runAt });
  const state = repos.jobs.get(id)!.state;
  scheduler.stop();
  gate.resolve();
  await tasks.idle(1000);
  repos.jobs.saveState(id, state);
  scheduler.start();
  expect(repos.jobs.get(id)).toMatchObject({ enabled: true, runAt });
  expect(scheduler.nextRun(id)).toBe(runAt);
});

test("SD-03 a cron run catches up a new one-shot that fell due during execution", async () => {
  const { scheduler, job, clock, runner, tasks } = fixture();
  const { id } = job({});
  let runs = 0;
  runner.run = async () => {
    if (++runs === 1) {
      const runAt = clock.now + 1000;
      clock.now = runAt + 1;
      await scheduler.update(id, { cronExpr: null, runAt });
    }
    return { status: "done", detail: "sent" };
  };
  scheduler.start();
  scheduler.runNow(id);
  await tasks.idle(1000);
  expect(runs).toBe(2);
});

test.each([0, 10])("SD-04 changing a keyword does not repeat a timed report (cadence %d)", async (cadenceMin) => {
  const { engine, fake, repos, clock } = fixture();
  const { id } = engine.create({ ...goal, cadenceMin, eventTrigger: { keywords: ["old"] } });
  fake.handlers.send = () => { engine.update(id, { eventTrigger: { keywords: ["new"] } }); return "42"; };
  await engine.runGoal(id, cadenceMin ? "heartbeat" : "followup");
  expect(repos.goals.get(id)).toMatchObject({ status: "active", nextWakeAt: cadenceMin ? clock.now + 600000 : null });
  expect(engine.tick()).toBe(0);
});

test.each(["capability", "failures"])("SD-07 resume restores only pending one-shots after %s", async (reason) => {
  const { engine, repos, llm, clock } = fixture();
  const lost = reason === "capability";
  const { id } = engine.create({ ...goal, ownerId: lost ? "7" : OWNER_ID, byOwner: !lost });
  llm.generate = async () => { throw new Error("offline"); };
  for (let i = 0; i < (lost ? 1 : 3); i++) {
    repos.goals.update(id, { nextWakeAt: 1 });
    await engine.runGoal(id, "followup");
  }
  expect(repos.goals.get(id)?.status).toBe("paused");
  expect(engine.update(id, { status: "active" }).nextWakeAt).toBeGreaterThan(clock.now);
  const event = engine.create({ ...goal, nextWakeAt: null, eventTrigger: { onMemberJoin: true } });
  engine.update(event.id, { status: "paused" });
  expect(engine.update(event.id, { status: "active" }).nextWakeAt).toBeNull();
});

test("SD-08 pause while locking restores the snapshot immediately", async () => {
  const { job, scheduler, fake, tasks, repos, clock } = fixture();
  clock.now = Date.UTC(2026, 1, 1, 1);
  const { id } = job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", notice: false } });
  fake.handlers.lockChat = async () => { await scheduler.setEnabled(id, false); return { previous: "open" }; };
  scheduler.start();
  expect(await tasks.idle(1000)).toBe(true);
  expect(fake.callsOf("unlockChat")[0]?.args[1]).toEqual({ previous: "open" });
  expect(repos.jobs.get(id)?.state.locked).toBe(false);
});

test("SD-08 an expired window retains the snapshot until compensation succeeds", async () => {
  const { job, scheduler, fake, tasks, repos, clock } = fixture();
  clock.now = Date.UTC(2026, 1, 1, 1);
  const { id } = job({ jobKind: "mod_curfew", cronExpr: null, params: { start: "23:00", end: "07:00", notice: false } });
  fake.handlers.lockChat = () => { clock.now += 7 * 3600000; return { previous: "open" }; };
  fake.handlers.unlockChat = () => { throw new Error("offline"); };
  scheduler.start();
  await tasks.idle(1000);
  expect(fake.callsOf("unlockChat")).toHaveLength(1);
  expect(repos.jobs.get(id)?.state).toMatchObject({ locked: true, saved: { previous: "open" } });
  delete fake.handlers.unlockChat;
  clock.now += 60000;
  scheduler.retryUnlocks();
  await tasks.idle(1000);
  expect(fake.callsOf("unlockChat")[1]?.args[1]).toEqual({ previous: "open" });
  expect(repos.jobs.get(id)?.state.locked).toBe(false);
});

const agent = { jobKind: "agent", instructionPrompt: "Fetch https://example.org/" } as const;

test("SD-09 a repair cannot add a ninth requirement", async () => {
  const { job, reviewer } = fixture();
  const j = job({ ...agent, requires: Array.from({ length: 8 }, (_, i) => ({ tool: "web_fetch_clean", args: { url: `https://example.org/${i}` } })) });
  expect(j.requires).toHaveLength(8);
  expect((await reviewer.review(j)).proposal).toBeNull();
});

test("SD-10 undo refuses an edited instruction", async () => {
  const { job, reviewer, scheduler, repos } = fixture();
  const j = job(agent);
  const update = scheduler.update.bind(scheduler);
  const { proposal } = await reviewer.review(j);
  await reviewer.repair(j.id, proposal!.fingerprint, update);
  repos.jobs.update(j.id, { instructionPrompt: "Different report" });
  await expect(reviewer.undo(j.id, update)).rejects.toMatchObject({ code: "changed" });
  repos.jobs.update(j.id, { instructionPrompt: agent.instructionPrompt, state: { lastRepair: { before: proposal!.before, after: proposal!.after } } });
  await expect(reviewer.undo(j.id, update)).rejects.toMatchObject({ code: "changed" });
});

test("SD-11 moving a web push during delivery discards stale seen IDs", async () => {
  const { job, scheduler, runner, fake, repos, web } = fixture();
  const url = "https://example.org/news";
  const j = job({ jobKind: "web_push", params: { urls: [url] } });
  web.fetchClean = async () => ({ url, kind: "article", title: "News", text: "News", description: "", items: [], truncated: false });
  fake.handlers.send = async () => { await scheduler.update(j.id, { scopeKey: elsewhere }); return "42"; };
  await runner.run(j);
  expect(repos.jobs.get(j.id)?.scopeKey).toBe(elsewhere);
  expect(repos.jobs.get(j.id)?.state.seen).toBeUndefined();
});

test("SD-12 playbook moves wait for idle and reset the old baseline", async () => {
  const { job, scheduler, runner, tasks, repos } = fixture();
  const { id } = job({ jobKind: "playbook", playbookId: "watch" });
  repos.db.run("INSERT INTO task_states VALUES (?, 'watch', 1, '{}', 1, 1)", [id]);
  runner.run = async () => ({ status: "done", detail: "ok" });
  scheduler.runNow(id);
  const moving = scheduler.update(id, { scopeKey: elsewhere });
  await expect(moving).rejects.toBeInstanceOf(JobRunningError);
  await tasks.idle(1000);
  repos.db.run("CREATE TRIGGER crash BEFORE UPDATE OF scope_key ON scheduled_jobs BEGIN SELECT RAISE(ABORT, 'crash'); END");
  await expect(scheduler.update(id, { scopeKey: elsewhere })).rejects.toThrow("crash");
  expect(repos.taskStates.getState(id)).not.toBeNull();
  repos.db.run("DROP TRIGGER crash");
  await scheduler.update(id, { scopeKey: elsewhere });
  expect(repos.taskStates.getState(id)).toBeNull();
});

test.each([
  ["2026-11-01T06:05Z", "01:30", "02:30", "2026-11-01T06:30Z"],
  ["2026-03-08T06:50Z", "02:30", "04:00", "2026-03-08T07:00Z"],
] as const)("SD-13 first real opening after %s", (from, start, end, expected) => {
  const zone = "America/New_York";
  const { engine, clock, repos } = fixture(zone);
  clock.now = Date.parse(from);
  const { id } = engine.create({ ...goal, settings: { activeHours: { start, end } } });
  expect(engine.tick()).toBe(0);
  expect(repos.goals.get(id)?.nextWakeAt).toBe(Date.parse(expected));
  if (start === "01:30") expect(nextDailyTime(clock.now, start, zone)).toBe(Date.parse(expected));
});

test("SD-14 webhook candidates beyond the first 500 are reachable", () => {
  const { repos, engine } = fixture();
  for (let i = 0; i <= 500; i++) {
    repos.goals.create({ ...goal, scopeKey: groupScope(String(-1000 - i)), nextWakeAt: null, eventTrigger: { webhookTag: "other" } });
  }
  const target = repos.db.query<{ id: string }, []>(
    "SELECT id FROM goals WHERE status = 'active' AND event_trigger_json <> '{}' LIMIT 1 OFFSET 500",
  ).get()!;
  repos.goals.update(target.id, { eventTrigger: { webhookTag: "target" } });
  repos.db.run("UPDATE goals SET event_trigger_json = 'invalid' WHERE id = (SELECT id FROM goals WHERE id <> ? LIMIT 1)", [target.id]);
  expect(engine.onWebhook("target", "hello")).toBe(1);
});

test.each(["run", "resume"])("SD-15 a rejected goal run insert rolls back %s", async (action) => {
  const { repos, engine } = fixture();
  const { id } = engine.create(goal);
  if (action === "resume") engine.update(id, { status: "paused" });
  const before = repos.goals.get(id);
  repos.db.run("CREATE TRIGGER crash BEFORE INSERT ON goal_runs BEGIN SELECT RAISE(ABORT, 'crash'); END");
  if (action === "resume") expect(() => engine.update(id, { status: "active" })).toThrow("crash");
  else await expect(engine.runGoal(id, "followup")).rejects.toThrow("crash");
  expect(repos.goals.get(id)).toEqual(before);
  expect(repos.goals.runs(id)).toHaveLength(0);
});

test("SD-16 a deleted summary anchor does not hide delayed arrivals", () => {
  const { repos } = fixture();
  repos.summaries.upsert({ scopeKey: GROUP_SCOPE, summary: "Old", lastMsgId: "gone", msgCount: 1 });
  const anchor = repos.summaries.get(GROUP_SCOPE)!;
  repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: "late", senderId: "8", senderName: "Bob", replyToId: null, kind: "text", content: "Hi", createdAt: 1 });
  expect(repos.messages.after(GROUP_SCOPE, "", "gone", 10, anchor.updatedAt)).toHaveLength(1);
  expect(repos.db.query("SELECT sent_at FROM messages").get()).toEqual({ sent_at: 1 });
});

test("SD-17 lexical search includes binding 201 and treats folder names literally", () => {
  const { repos: { kb } } = fixture();
  const doc = kb.upsertDocument({ scopeKey: "global", path: "a_/report.md", title: "New", sha256: "1", bytes: 5 });
  kb.replaceChunks(doc.id, "global", [{ seq: 0, headingPath: "", text: "hello", tokensEst: 1 }]);
  const paths = Array.from({ length: 200 }, (_, i) => i + ".md");
  const search = (globalPaths: string[]) => kb.searchChunks({ scopeKey: GROUP_SCOPE, globalPaths }, "hello", 5);
  expect(search(["a%/"])).toHaveLength(0);
  expect(search([...paths, "a_/"])).toHaveLength(1);
});

test("SD-25 resolution pagination preserves ties and pending rows", () => {
  const { repos: { learningEvents } } = fixture();
  for (let i = 0; i < 450; i++) {
    learningEvents.record({ kind: "lesson", action: "add", scopeKey: "global", summary: "A", origin: "owner", source: "turn",
      status: i >= 250 ? "pending" : "applied", createdAt: 500 - Math.floor(i / 3) });
  }
  const ids = [...learningEvents.all({ byResolution: true })].map(e => e.id);
  expect(ids.length).toBe(450);
  expect(ids).toEqual(learningEvents.list({ byResolution: true, limit: 500 }).map(e => e.id));
});

test("SD-30 local seconds are validated and preserved", () => {
  expect(parseLocalDateTime("2026-05-01 14:30:59", "Asia/Shanghai")).toBe(Date.parse("2026-05-01T14:30:59+08:00"));
  expect(() => parseLocalDateTime("2026-05-01 14:30:99", "UTC")).toThrow();
});
