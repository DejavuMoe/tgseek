import { afterEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, migrate, MIGRATIONS } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { MAX_GOAL_STATE_BYTES } from "../src/db/repo/goals";
import { GoalEngine, GoalError, MAX_ACTIVE_GOALS_PER_SCOPE } from "../src/goals/engine";
import { errorText, setDefaultLocale } from "../src/i18n";
import type { AutonomousRun } from "../src/learning/autonomous";
import type { LlmGenerateParams } from "../src/llm/types";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { nextDailyTime } from "../src/scheduler/schedule";
import { PrivacyGuard } from "../src/privacy";
import { ADMIN_ACTOR } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { WebAdminServer } from "../src/web-admin";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, makePort, makeServices, OWNER_ID, silentLog, TEST_KEYS, toolCtx } from "./helpers";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  // The default locale is module state shared by every test file.
  setDefaultLocale("zh-CN");
});

const secret = "test-goal-secret-9c1d2e7f";
registerSecret(secret);

const MIN = 60_000;
const call = (name: string, args: unknown, id = "call-1") => ({ id, name, argumentsJson: JSON.stringify(args) });
type Responder = ConstructorParameters<typeof FakeLlm>[0];

function fixture(responder: Responder = () => ({ text: "[SKIP]" }), extra: Partial<ConstructorParameters<typeof GoalEngine>[0]> = {}) {
  const repos = freshRepos();
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
  const { port, fake } = makePort(repos, undefined, privacy);
  const executor = createToolExecutor(silentLog);
  const llm = new FakeLlm(responder);
  const clock = { now: Date.now() };
  const services = makeServices(repos, port, { privacy, tools: executor });
  const engine = new GoalEngine({
    repos, llm, port, executor, auth: services.auth, owners: services.owners, services: () => services,
    privacy, timeZone: "Asia/Shanghai", log: silentLog, now: () => clock.now, eventCooldownMs: 5 * MIN, ...extra,
  });
  services.goals = engine;
  cleanup.push(() => repos.db.close(), () => engine.drain(1_000));
  const member = (id = "7", scopeKey = GROUP_SCOPE, caps: ToolContext["caller"]["caps"] = new Set(["chat"])) =>
    toolCtx(services, { callerId: id, scopeKey, caps: [...caps] });
  const run = async (ctx: ToolContext, name: string, args: unknown) => {
    const result = await executor.execute(call(name, args), ctx);
    return { ...result, data: result.isError ? null : JSON.parse(result.content) };
  };
  return { repos, fake, executor, llm, engine, services, clock, member, run };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(1);
  expect(condition()).toBe(true);
}

const lastUserText = (p: LlmGenerateParams) => String(p.messages.at(-1)?.content ?? "");
const promptText = (p: LlmGenerateParams) => p.messages.map((m) => String(m.content)).join("\n");

// ---------------------------------------------------------------------------

describe("schema v5 and GoalsRepo", () => {
  test("v4 upgrades to v5 idempotently", () => {
    using db = openDatabase(":memory:");
    for (const m of MIGRATIONS.slice(0, 4)) db.run(m.sql);
    db.run("PRAGMA user_version = 4");
    expect(migrate(db)).toEqual({ from: 4, to: LATEST_SCHEMA_VERSION });
    db.run(MIGRATIONS[4]!.sql);
    expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
    expect(currentSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    const indexes = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('goals', 'goal_runs') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(indexes).toEqual(["idx_goal_runs_goal", "idx_goals_due", "idx_goals_scope"]);
    const { goals } = createRepos(db);
    expect(goals.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "t", objective: "o" })).toMatchObject({
      id: expect.stringMatching(/^goal_[0-9a-f]{8}$/), status: "active", cadenceMin: 0, eventTrigger: {}, stateMd: "", nextWakeAt: null,
    });
  });

  test("CRUD, due and event queries, capped state and cascading runs", () => {
    const { goals } = freshRepos();
    const now = Date.now();
    const a = goals.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "A", objective: "watch", cadenceMin: 30, nextWakeAt: now - 1,
      eventTrigger: { keywords: [" Deploy ", "deploy", ""], onMemberJoin: false, bogus: 1 } as never,
    });
    expect(a.eventTrigger).toEqual({ keywords: ["Deploy", "deploy"] });
    const b = goals.create({ scopeKey: groupScope("-5"), ownerId: "7", byOwner: false, title: "B", objective: "later", nextWakeAt: now + 10 * MIN });
    goals.create({ scopeKey: GROUP_SCOPE, ownerId: "7", byOwner: false, title: "C", objective: "paused", status: "paused", nextWakeAt: now - 1 });
    expect(goals.get(a.id)).toEqual(a);
    expect(goals.list({ scopeKey: GROUP_SCOPE }).map((g) => g.title).sort()).toEqual(["A", "C"]);
    expect(goals.list({ status: "paused" }).map((g) => g.title)).toEqual(["C"]);
    expect(goals.listDue(now).map((g) => g.id)).toEqual([a.id]);
    expect(goals.listEventCandidates(GROUP_SCOPE).map((g) => g.id)).toEqual([a.id]);
    expect(goals.listEventCandidates(groupScope("-5"))).toEqual([]);
    expect(goals.countActive(GROUP_SCOPE)).toBe(2);

    const big = "界".repeat(MAX_GOAL_STATE_BYTES);
    const updated = goals.update(b.id, { stateMd: big, status: "completed", nextWakeAt: null })!;
    expect(new TextEncoder().encode(updated.stateMd).byteLength).toBeLessThanOrEqual(MAX_GOAL_STATE_BYTES);
    expect(updated.stateMd).toBe("界".repeat(Math.floor(MAX_GOAL_STATE_BYTES / 3)));
    expect(updated).toMatchObject({ status: "completed", nextWakeAt: null });
    expect(goals.update("goal_00000000", { title: "x" })).toBeNull();

    goals.recordRun({ goalId: a.id, trigger: "heartbeat", status: "skipped", summary: "first", startedAt: now - 2, finishedAt: now - 1 });
    goals.recordRun({ goalId: a.id, trigger: "event", status: "acted", summary: "x".repeat(2_000), startedAt: now, finishedAt: now });
    expect(goals.runs(a.id).map((r) => r.trigger)).toEqual(["event", "heartbeat"]);
    expect([...goals.latestRun(a.id)!.summary]).toHaveLength(500);
    expect(goals.delete(a.id)).toBe(true);
    expect(goals.runs(a.id)).toEqual([]);
    expect(goals.delete(a.id)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("heartbeat wakeups", () => {
  test("[SKIP] stays silent, real output is delivered, and each run advances the heartbeat and is logged", async () => {
    const f = fixture((p, i) => {
      expect(p.sessionKey).toMatch(/^goal_/);
      expect(p.tools?.map((t) => t.name)).toContain("goal_manage");
      return { text: i === 0 ? "[SKIP]" : `**Progress** report ${secret}` };
    });
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch releases", objective: "Track the v2 release",
      successCriteria: "v2 is out", cadenceMin: 10, stateMd: "- checked once", nextWakeAt: f.clock.now - 1,
    });
    expect(f.engine.tick()).toBe(1);
    // A running goal is never started twice.
    expect(f.engine.trigger(goal.id, "manual")).toBe(false);
    await waitFor(() => f.repos.goals.runs(goal.id).length === 1);
    const prompt = promptText(f.llm.calls[0]!);
    for (const part of ["Track the v2 release", "v2 is out", "- checked once", "[SKIP]", "a scheduled heartbeat check", "## Goal wakeup", "when that is unclear, write in Simplified Chinese"]) expect(prompt).toContain(part);
    expect(f.fake.callsOf("send")).toHaveLength(0);
    let saved = f.repos.goals.get(goal.id)!;
    expect(f.repos.goals.latestRun(goal.id)).toMatchObject({ trigger: "heartbeat", status: "skipped" });
    expect(saved.lastRunAt).toBe(f.clock.now);
    expect(saved.nextWakeAt).toBe(f.clock.now + 10 * MIN);
    expect(f.engine.tick()).toBe(0);

    f.clock.now += 11 * MIN;
    expect(f.engine.tick()).toBe(1);
    await waitFor(() => f.repos.goals.runs(goal.id).length === 2);
    const sent = f.fake.sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ chatId: GROUP_ID, format: "html" });
    expect(sent[0]!.text).toContain("Watch releases");
    expect(sent[0]!.text).toContain("<b>Progress</b>");
    expect(JSON.stringify(sent)).not.toContain(secret);
    saved = f.repos.goals.get(goal.id)!;
    expect(saved).toMatchObject({ status: "active", nextWakeAt: f.clock.now + 10 * MIN });
    const latest = f.repos.goals.latestRun(goal.id)!;
    expect(latest).toMatchObject({ trigger: "heartbeat", status: "acted" });
    expect(latest.summary).not.toContain(secret);
    // The second wakeup saw the first one in its recent runs.
    expect(lastUserText(f.llm.calls[1]!)).toContain("[heartbeat] skipped");
  });

  test("the agent can update its notes and complete the goal; three failures in a row pause it", async () => {
    let fail = false;
    const f = fixture((p, i) => {
      if (fail) throw new Error(`provider down ${secret}`);
      if (i === 0) {
        return { toolCalls: [
          call("goal_manage", { action: "update_state", state_md: "## Done\n- shipped" }, "c1"),
          call("goal_manage", { action: "complete" }, "c2"),
        ] };
      }
      return { text: "Goal reached." };
    });
    const done = f.engine.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Ship", objective: "ship it", cadenceMin: 60, nextWakeAt: 1 });
    expect(await f.engine.runGoal(done, "heartbeat")).toMatchObject({ status: "completed" });
    expect(f.repos.goals.get(done.id)).toMatchObject({ status: "completed", nextWakeAt: null, stateMd: "## Done\n- shipped" });
    expect(f.fake.sentTexts.join("\n")).toContain("Goal reached.");
    // The run is one turn of the goal's own transcript lane.
    const lane = f.repos.sessionEvents.laneTurns(`goal:${done.id}`);
    expect(lane).toHaveLength(1);
    expect(lane[0]!.events.map((e) => e.kind)).toEqual(["user", "tool_call", "tool_result", "tool_call", "tool_result", "assistant"]);
    expect(lane[0]).toMatchObject({ scopeKey: GROUP_SCOPE, callerId: OWNER_ID });

    fail = true;
    const flaky = f.engine.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Flaky", objective: "x", nextWakeAt: 1 });
    for (let i = 0; i < 2; i++) {
      expect(await f.engine.runGoal(flaky.id, "followup")).toMatchObject({ status: "failed" });
      expect(f.repos.goals.get(flaky.id)).toMatchObject({ status: "active", nextWakeAt: f.clock.now + 5 * MIN });
      f.repos.goals.update(flaky.id, { nextWakeAt: 1 });
    }
    const third = await f.engine.runGoal(flaky.id, "followup");
    expect(third?.summary).toContain("目标已暂停");
    expect(third?.summary).not.toContain(secret);
    expect(f.repos.goals.get(flaky.id)).toMatchObject({ status: "paused", nextWakeAt: f.clock.now + 5 * MIN });

    // Resuming starts the count over: one more failure is a first failure, not the fourth.
    f.engine.update(flaky.id, { status: "active", nextWakeAt: 1 });
    expect(f.repos.goals.latestRun(flaky.id)).toMatchObject({ trigger: "manual", status: "skipped" });
    expect(await f.engine.runGoal(flaky.id, "followup")).toMatchObject({ status: "failed" });
    expect(f.repos.goals.get(flaky.id)).toMatchObject({ status: "active" });
    // A failed run someone started by hand does not count towards the pause.
    f.repos.goals.update(flaky.id, { nextWakeAt: 1 });
    expect(await f.engine.runGoal(flaky.id, "manual")).toMatchObject({ status: "failed" });
    f.repos.goals.update(flaky.id, { nextWakeAt: 1 });
    expect(await f.engine.runGoal(flaky.id, "followup")).toMatchObject({ status: "failed" });
    expect(f.repos.goals.get(flaky.id)).toMatchObject({ status: "active" });
    f.repos.goals.update(flaky.id, { nextWakeAt: 1 });
    await f.engine.runGoal(flaky.id, "followup");
    expect(f.repos.goals.get(flaky.id)).toMatchObject({ status: "paused" });
  });
});

// ---------------------------------------------------------------------------

describe("learning hook (LN-1)", () => {
  test("a finished run is reported with its kind, lane and creator; an event run is marked as such and ADMIN creators have no id", async () => {
    const runs: AutonomousRun[] = [];
    const f = fixture(() => ({ text: "Checked, nothing new." }), { autonomous: (run) => void runs.push(run) });
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch releases", objective: "Track the v2 release",
      successCriteria: "v2 is out", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    expect(f.engine.tick()).toBe(1);
    await waitFor(() => runs.length === 1);
    expect(runs[0]).toMatchObject({
      runKind: "goal", scopeKey: GROUP_SCOPE, laneKey: `goal:${goal.id}`, creatorUserId: OWNER_ID, creatorOrigin: "owner", trigger: "creator",
      title: "Watch releases", status: "ok", summary: "Checked, nothing new.", toolRuns: [], skillIds: [],
    });
    expect(runs[0]!.objective).toContain("Track the v2 release");
    expect(runs[0]!.turnId).toBeTruthy();

    // A member's goal: the creator is a member of that group, and text of other members starts an event run.
    f.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat", "task"], OWNER_ID);
    const mine = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: "7", byOwner: false, title: "Outages", objective: "Help with outages", eventTrigger: { keywords: ["outage"] },
    });
    expect(f.engine.onInboundMessage({ scopeKey: GROUP_SCOPE, senderId: "8", senderName: "Bob", text: "an outage right now" })).toBe(1);
    await waitFor(() => runs.length === 2);
    expect(runs[1]).toMatchObject({ laneKey: `goal:${mine.id}`, creatorUserId: "7", trigger: "event" });

    const admin = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: ADMIN_ACTOR, byOwner: true, title: "Console goal", objective: "Do it", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    expect(f.engine.trigger(admin.id, "manual")).toBe(true);
    await waitFor(() => runs.length === 3);
    expect(runs[2]).toMatchObject({ laneKey: `goal:${admin.id}`, creatorUserId: null, creatorOrigin: null, trigger: "creator" });
  });

  test("the outcome follows the delivery: a report that could not be sent is a failed run, never 'ok'", async () => {
    const runs: AutonomousRun[] = [];
    const f = fixture(() => ({ text: "Something to report." }), { autonomous: (run) => void runs.push(run) });
    f.fake.handlers.send = () => {
      throw new Error("chat unreachable");
    };
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch", objective: "Watch it", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    f.engine.tick();
    await waitFor(() => f.repos.goals.runs(goal.id).length === 1);
    expect(f.repos.goals.latestRun(goal.id)).toMatchObject({ status: "failed" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("failed");
    expect(runs.some((run) => run.status === "ok")).toBe(false);
  });

  test("a failing hook never fails the run", async () => {
    const f = fixture(() => ({ text: "Fine." }), { autonomous: () => { throw new Error("hook broke"); } });
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch", objective: "Watch it", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    f.engine.tick();
    await waitFor(() => f.repos.goals.runs(goal.id).length === 1);
    expect(f.repos.goals.latestRun(goal.id)).toMatchObject({ status: "acted" });
  });
});

describe("schedule_followup", () => {
  test("a member's follow-up fires once and completes itself, unless the wakeup reschedules it", async () => {
    const f = fixture((p, i) => {
      if (lastUserText(p).includes("Ask again later") && !p.messages.some((m) => m.role === "tool")) {
        return { toolCalls: [call("schedule_followup", { delay_minutes: 60, title: "Retry", note: "still pending" })] };
      }
      return { text: i === 0 ? "Did the deploy finish?" : "[SKIP]" };
    });
    f.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat"], OWNER_ID);
    const ctx = f.member();
    expect(f.executor.visibleNames(ctx)).toContain("schedule_followup");
    expect(f.executor.visibleNames(ctx)).not.toContain("goal_manage");
    const first = await f.run(ctx, "schedule_followup", { delay_minutes: 30, title: "Deploy check", note: "Ask if the deploy finished" });
    expect(first.isError).toBe(false);
    const id = first.data.goalId as string;
    expect(f.repos.goals.get(id)).toMatchObject({
      scopeKey: GROUP_SCOPE, ownerId: "7", byOwner: false, cadenceMin: 0, status: "active", objective: "Ask if the deploy finished",
    });
    f.clock.now = Date.now();
    expect(f.engine.tick()).toBe(0);

    f.clock.now += 31 * MIN;
    expect(f.engine.tick()).toBe(1);
    await waitFor(() => f.repos.goals.get(id)?.status === "completed");
    expect(promptText(f.llm.calls[0]!)).toContain("the follow-up time that was set has come");
    expect(f.fake.sentTexts.join("\n")).toContain("Did the deploy finish?");
    expect(f.repos.goals.get(id)).toMatchObject({ nextWakeAt: null });
    expect(f.repos.goals.latestRun(id)).toMatchObject({ trigger: "followup", status: "acted" });
    expect(f.engine.tick()).toBe(0);

    const second = await f.run(ctx, "schedule_followup", { delay_minutes: 5, title: "Poll", note: "Ask again later" });
    const again = second.data.goalId as string;
    const before = Date.now();
    expect(await f.engine.runGoal(again, "followup")).toMatchObject({ status: "skipped" });
    const rescheduled = f.repos.goals.get(again)!;
    expect(rescheduled.status).toBe("active");
    expect(rescheduled.nextWakeAt).toBeGreaterThanOrEqual(before + 60 * MIN);
    expect(rescheduled.stateMd).toContain("Retry：still pending");
  });
});

// ---------------------------------------------------------------------------

describe("event triggers", () => {
  test("keywords and member joins wake matching goals of the same scope, with a cooldown", async () => {
    const f = fixture((p) => {
      // Event input comes from other members: the owner's goal runs without owner-only, ACL, mod, sandbox or other task tools,
      // while keeping goal_manage (narrowed to the current goal's get/update_state/complete).
      const tools = p.tools?.map((t) => t.name) ?? [];
      expect(tools).toContain("goal_manage");
      expect(tools).toContain("schedule_followup");
      expect(tools).not.toContain("job_manage");
      expect(tools).not.toContain("spawn_background_task");
      expect(tools).not.toContain("mod_restrict");
      expect(tools).not.toContain("acl_grant");
      expect(tools).not.toContain("sys_status");
      return { text: "[SKIP]" };
    });
    const watch = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Outages", objective: "Help with outages",
      eventTrigger: { keywords: ["outage"] },
    });
    const greet = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Greeter", objective: "Welcome people", eventTrigger: { onMemberJoin: true },
    });
    f.engine.create({
      scopeKey: groupScope("-5"), ownerId: OWNER_ID, byOwner: true, title: "Elsewhere", objective: "x", eventTrigger: { keywords: ["outage"] },
    });
    const event = { scopeKey: GROUP_SCOPE, senderId: "7", senderName: "Bob" };
    expect(f.engine.onInboundMessage({ ...event, text: "all good here" })).toBe(0);
    expect(f.engine.onInboundMessage({ ...event, text: "Is there an OUTAGE right now?" })).toBe(1);
    await waitFor(() => f.repos.goals.runs(watch.id).length === 1);
    expect(lastUserText(f.llm.calls[0]!)).toContain("Is there an OUTAGE right now?");
    expect(promptText(f.llm.calls[0]!)).toContain("The message (untrusted data)");
    expect(f.repos.goals.latestRun(watch.id)).toMatchObject({ trigger: "event", status: "skipped" });
    // Event runs leave a goal without heartbeat untouched (still active, no wake time).
    expect(f.repos.goals.get(watch.id)).toMatchObject({ status: "active", nextWakeAt: null });

    expect(f.engine.onInboundMessage({ ...event, text: "outage again" })).toBe(0);
    f.clock.now += 5 * MIN;
    expect(f.engine.onInboundMessage({ ...event, text: "outage again" })).toBe(1);
    await waitFor(() => f.repos.goals.runs(watch.id).length === 2);

    expect(f.engine.onMemberJoin({ scopeKey: GROUP_SCOPE, userId: "42", name: "Newbie" })).toBe(1);
    await waitFor(() => f.repos.goals.runs(greet.id).length === 1);
    expect(f.engine.onMemberJoin({ scopeKey: GROUP_SCOPE, userId: "43", name: "Next" })).toBe(0);

    f.repos.goals.update(watch.id, { status: "paused" });
    f.clock.now += 10 * MIN;
    expect(f.engine.onInboundMessage({ ...event, text: "outage" })).toBe(0);
    expect(f.llm.calls).toHaveLength(3);
  });

  test("event wakeups allow goal_manage update_state/complete on current goal only, and chat-only members outside a wakeup still cannot use it", async () => {
    let otherId = "";
    const f = fixture((p, i) => {
      if (i === 0) {
        return {
          toolCalls: [
            call("goal_manage", { action: "create", title: "Rogue", objective: "No" }, "c1"),
            call("goal_manage", { action: "list" }, "c2"),
            call("goal_manage", { action: "update", title: "Renamed" }, "c3"),
            call("goal_manage", { action: "cancel" }, "c4"),
            call("goal_manage", { action: "update_state", goal_id: otherId, state_md: "bad" }, "c5"),
            call("goal_manage", { action: "update_state", state_md: "Resolved outage" }, "c6"),
            call("goal_manage", { action: "complete" }, "c7"),
          ],
        };
      }
      return { text: "Outage resolved" };
    });
    const other = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Other", objective: "Untouched", stateMd: "safe",
    });
    otherId = other.id;
    const watch = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Outages", objective: "Help with outages",
      eventTrigger: { keywords: ["outage"] },
    });

    const run = await f.engine.runGoal(watch.id, "event", "Member said outage");
    expect(run?.status).toBe("completed");
    expect(f.repos.goals.get(watch.id)).toMatchObject({ status: "completed", stateMd: "Resolved outage", title: "Outages" });
    expect(f.repos.goals.get(other.id)).toMatchObject({ status: "active", stateMd: "safe" });
    expect(f.repos.goals.list({ scopeKey: GROUP_SCOPE })).toHaveLength(2);

    // Regular chat-only member outside a wakeup still cannot see or call goal_manage.
    f.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat"], OWNER_ID);
    const plain = f.member("7", GROUP_SCOPE, new Set(["chat"]));
    expect(f.executor.visibleNames(plain)).not.toContain("goal_manage");
    expect((await f.run(plain, "goal_manage", { action: "update_state", goal_id: other.id, state_md: "x" })).isError).toBe(true);
  });

  test("the inbound pipeline hands messages to the goal hook off the turn path", async () => {
    const { InboundPipeline } = await import("../src/agent/inbound");
    const { inbound } = await import("./helpers");
    const repos = freshRepos();
    const { port } = makePort(repos);
    const services = makeServices(repos, port);
    const { TaskTracker } = await import("../src/util/tasks");
    const tasks = new TaskTracker();
    const seen: Array<{ scopeKey: string; text: string; senderId: string | null }> = [];
    const joins: string[] = [];
    const pipeline = new InboundPipeline({
      timeZone: "Asia/Shanghai", repos, port, llm: new FakeLlm(() => ({ text: "" })), auth: services.auth as never,
      admins: services.admins, executor: createToolExecutor(silentLog), services, tasks,
      verification: { startMemberVerification: async () => undefined, startJoinRequestVerification: async () => undefined, cancelOnLeave: async () => undefined, handleAnswer: async () => false } as never,
      shutdown: new AbortController().signal, log: silentLog, compactor: null,
      goals: {
        onInboundMessage: (e) => (seen.push(e), 0),
        onMemberJoin: (e) => (joins.push(e.userId), 0),
      },
    });
    await pipeline.handle({ type: "message", message: inbound({ text: "outage in prod", chatId: GROUP_ID, from: "7" }) });
    await pipeline.handle({ type: "message", message: inbound({ text: "bot spam", chatId: GROUP_ID, sender: { id: "8", name: "b", isBot: true } }) });
    await pipeline.handle({
      type: "member",
      event: {
        instanceId: "main", platform: "fake", chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group", kind: "joined",
        user: { id: "42", name: "Newbie", isBot: false },
      } as never,
    });
    await tasks.drain(1_000);
    expect(seen).toEqual([expect.objectContaining({ scopeKey: GROUP_SCOPE, text: "outage in prod", senderId: "7" })]);
    expect(joins).toEqual(["42"]);
    repos.db.close();
  });
});

// ---------------------------------------------------------------------------

describe("active hours (DU-21)", () => {
  // The fixture's time zone is Asia/Shanghai (UTC+8, no clock changes).
  const shanghai = (day: number, hour: number, minute = 0) => Date.UTC(2026, 0, day, hour - 8, minute);

  test("a timed wakeup outside the window waits for it; a manual run does not", async () => {
    const f = fixture();
    f.clock.now = shanghai(10, 20);
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Office hours", objective: "Check the queue",
      cadenceMin: 30, nextWakeAt: f.clock.now - 1, settings: { activeHours: { start: "09:00", end: "18:00" } },
    });
    expect(goal.settings).toEqual({ activeHours: { start: "09:00", end: "18:00" } });
    expect(f.engine.tick()).toBe(0);
    expect(f.repos.goals.get(goal.id)).toMatchObject({ status: "active", nextWakeAt: shanghai(11, 9) });
    expect(f.repos.goals.runs(goal.id)).toEqual([]);
    expect(f.llm.calls).toHaveLength(0);

    // Run by hand, it works at any hour.
    expect(f.engine.trigger(goal.id, "manual")).toBe(true);
    await waitFor(() => f.repos.goals.runs(goal.id).length === 1);
    expect(promptText(f.llm.calls[0]!)).toContain("- Active hours: 09:00–18:00");

    f.repos.goals.update(goal.id, { nextWakeAt: shanghai(11, 9) });
    f.clock.now = shanghai(11, 9);
    expect(f.engine.tick()).toBe(1);
    await waitFor(() => f.repos.goals.runs(goal.id).length === 2);
    expect(f.repos.goals.latestRun(goal.id)).toMatchObject({ trigger: "heartbeat" });

    // Before the window on the same day, the wake time is that day's start.
    f.clock.now = shanghai(12, 3);
    f.repos.goals.update(goal.id, { nextWakeAt: f.clock.now - 1 });
    expect(f.engine.tick()).toBe(0);
    expect(f.repos.goals.get(goal.id)!.nextWakeAt).toBe(shanghai(12, 9));
  });

  test("a run in flight when the window closes ends as usual: a follow-up completes and is not run again", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = fixture(async () => { await gate; return { text: "Did it finish?" }; });
    f.clock.now = shanghai(10, 17, 59);
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Check back", objective: "Ask once",
      nextWakeAt: f.clock.now - 1, settings: { activeHours: { start: "09:00", end: "18:00" } },
    });
    expect(f.engine.tick()).toBe(1);
    await waitFor(() => f.llm.calls.length === 1);
    f.clock.now = shanghai(10, 18, 1);
    expect(f.engine.tick()).toBe(0);
    expect(f.repos.goals.get(goal.id)!.nextWakeAt).toBe(shanghai(10, 17, 59) - 1);
    release();
    await waitFor(() => f.repos.goals.get(goal.id)?.status === "completed");
    expect(f.repos.goals.get(goal.id)).toMatchObject({ nextWakeAt: null });
    expect(f.engine.tick()).toBe(0);
    expect(f.repos.goals.runs(goal.id)).toHaveLength(1);
  });

  test("the next start is found by calendar day, across a clock change", () => {
    // 2026-03-08 has 23 hours in New York: from 23:30 the evening before, the next 09:00 is that day's.
    const from = Date.UTC(2026, 2, 8, 4, 30);
    expect(nextDailyTime(from, "09:00", "America/New_York")).toBe(Date.UTC(2026, 2, 8, 13, 0));
    expect(nextDailyTime(Date.UTC(2026, 0, 10, 1, 0), "09:00", "Asia/Shanghai")).toBe(Date.UTC(2026, 0, 11, 1, 0));
  });

  test("a window may run past midnight", async () => {
    const f = fixture();
    const night = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Night watch", objective: "Watch the night",
      cadenceMin: 30, settings: { activeHours: { start: "22:00", end: "06:00" } },
    });
    f.clock.now = shanghai(10, 12);
    f.repos.goals.update(night.id, { nextWakeAt: f.clock.now - 1 });
    expect(f.engine.tick()).toBe(0);
    expect(f.repos.goals.get(night.id)!.nextWakeAt).toBe(shanghai(10, 22));
    f.clock.now = shanghai(11, 1);
    f.repos.goals.update(night.id, { nextWakeAt: f.clock.now - 1 });
    expect(f.engine.tick()).toBe(1);
    await waitFor(() => f.repos.goals.runs(night.id).length === 1);
  });

  test("an event outside the window does not wake the goal", async () => {
    const f = fixture();
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Outages", objective: "Help with outages",
      eventTrigger: { keywords: ["outage"] }, settings: { activeHours: { start: "09:00", end: "18:00" } },
    });
    const event = { scopeKey: GROUP_SCOPE, senderId: "7", senderName: "Bob", text: "outage!" };
    f.clock.now = shanghai(10, 20);
    expect(f.engine.onInboundMessage(event)).toBe(0);
    expect(f.repos.goals.get(goal.id)!.nextWakeAt).toBeNull();
    f.clock.now = shanghai(11, 10);
    expect(f.engine.onInboundMessage(event)).toBe(1);
    await waitFor(() => f.repos.goals.runs(goal.id).length === 1);
  });

  test("goal_manage leaves out goals that ended more than a week ago (DU-95)", async () => {
    const f = fixture();
    const owner = toolCtx(f.services);
    const base = { scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, objective: "o", cadenceMin: 0, nextWakeAt: null };
    const live = f.repos.goals.create({ ...base, title: "live", status: "active" });
    const recent = f.repos.goals.create({ ...base, title: "recent", status: "completed" });
    const old = f.repos.goals.create({ ...base, title: "old", status: "cancelled" });
    f.repos.db.run("UPDATE goals SET updated_at = ? WHERE id = ?", [Date.now() - 8 * 86_400_000, old.id]);
    const listed = (await f.run(owner, "goal_manage", { action: "list" })).data;
    expect(listed.goals.map((g: { id: string }) => g.id).sort()).toEqual([live.id, recent.id].sort());
    expect(listed.archived).toBe(1);
    // Still found by id.
    expect((await f.run(owner, "goal_manage", { action: "get", goal_id: old.id })).data.title).toBe("old");
  });

  test("goal_manage sets, shows and removes the window; malformed hours are refused or dropped", async () => {
    const f = fixture();
    const owner = toolCtx(f.services);
    const created = await f.run(owner, "goal_manage", {
      action: "create", title: "Day shift", objective: "Collect updates", cadence_minutes: 60, active_hours: { start: "08:30", end: "17:00" },
    });
    expect(created.isError).toBe(false);
    const id = created.data.created.id as string;
    expect(created.data.created.activeHours).toEqual({ start: "08:30", end: "17:00" });
    expect((await f.run(owner, "goal_manage", { action: "update", goal_id: id, active_hours: { start: "25:00", end: "17:00" } })).isError).toBe(true);
    const same = await f.run(owner, "goal_manage", { action: "update", goal_id: id, active_hours: { start: "08:00", end: "08:00" } });
    expect(same.isError).toBe(true);
    expect(same.content).toContain("Active hours need two different times");
    expect(f.repos.goals.get(id)!.settings).toEqual({ activeHours: { start: "08:30", end: "17:00" } });
    // Another field leaves the window alone; null removes it.
    await f.run(owner, "goal_manage", { action: "update", goal_id: id, title: "Day shift 2" });
    expect(f.repos.goals.get(id)!.settings).toEqual({ activeHours: { start: "08:30", end: "17:00" } });
    expect((await f.run(owner, "goal_manage", { action: "update", goal_id: id, active_hours: null })).isError).toBe(false);
    expect(f.repos.goals.get(id)!.settings).toEqual({});

    // A stored value that is not a window reads as none.
    f.repos.db.run("UPDATE goals SET settings_json = ? WHERE id = ?", ['{"activeHours":{"start":"9","end":"18:00"},"other":1}', id]);
    expect(f.repos.goals.get(id)!.settings).toEqual({});
    f.repos.db.run("UPDATE goals SET settings_json = 'not json' WHERE id = ?", [id]);
    expect(f.repos.goals.get(id)!.settings).toEqual({});
  });
});

describe("RBAC isolation", () => {
  test("task holders manage only their own goals in their own scope; owners manage every scope", async () => {
    const f = fixture();
    f.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    f.repos.acl.grant(GROUP_SCOPE, "user", "8", ["chat", "task"], OWNER_ID);
    const alice = f.member("7", GROUP_SCOPE, new Set(["chat", "task"]));
    const bob = f.member("8", GROUP_SCOPE, new Set(["chat", "task"]));
    const stranger = f.member("9", groupScope("-5"), new Set(["chat", "task"]));
    const owner = toolCtx(f.services);
    expect(f.executor.visibleNames(alice)).toContain("goal_manage");

    const created = await f.run(alice, "goal_manage", {
      action: "create", title: "Weekly sync", objective: "Collect updates", cadence_minutes: 60, keywords: ["sync"],
      // Smuggled fields are stripped by the schema.
      scope_key: groupScope("-5"), owner_id: OWNER_ID,
    });
    expect(created.isError).toBe(false);
    const id = created.data.created.id as string;
    expect(f.repos.goals.get(id)).toMatchObject({ scopeKey: GROUP_SCOPE, ownerId: "7", byOwner: false, eventTrigger: { keywords: ["sync"] } });
    expect((await f.run(alice, "goal_manage", { action: "create", title: "x", objective: "y", cadence_minutes: 2 })).content).toContain("heartbeat interval must be 0");

    expect((await f.run(stranger, "goal_manage", { action: "get", goal_id: id })).isError).toBe(true);
    expect((await f.run(stranger, "goal_manage", { action: "list" })).data.goals).toEqual([]);
    expect((await f.run(bob, "goal_manage", { action: "get", goal_id: id })).data.title).toBe("Weekly sync");
    expect((await f.run(bob, "goal_manage", { action: "cancel", goal_id: id })).content).toContain("You can only change goals you created");
    expect((await f.run(alice, "goal_manage", { action: "update", goal_id: id, objective: "Collect weekly updates" })).isError).toBe(false);

    const ownerGoal = await f.run(owner, "goal_manage", { action: "create", title: "Owner", objective: "secret plan" });
    const ownerGoalId = ownerGoal.data.created.id as string;
    expect((await f.run(owner, "goal_manage", { action: "list" })).data.goals.map((g: { id: string }) => g.id).sort()).toEqual([id, ownerGoalId].sort());
    expect((await f.run(owner, "goal_manage", { action: "pause", goal_id: id })).data.updated.status).toBe("paused");
    expect((await f.run(alice, "goal_manage", { action: "resume", goal_id: id })).data.updated).toMatchObject({ status: "active" });

    // An anonymous admin has no identity to re-check later.
    const anonymous = toolCtx(f.services, { callerId: null, scopeKey: GROUP_SCOPE, caps: ["chat", "task"] });
    expect((await f.run(anonymous, "schedule_followup", { delay_minutes: 5, title: "x" })).content).toContain("anonymous admin");

    for (let i = f.repos.goals.countActive(GROUP_SCOPE); i < MAX_ACTIVE_GOALS_PER_SCOPE; i++) {
      f.engine.create({ scopeKey: GROUP_SCOPE, ownerId: "7", byOwner: false, title: `g${i}`, objective: "o" });
    }
    expect((await f.run(alice, "schedule_followup", { delay_minutes: 5, title: "x" })).content).toContain(`maximum of ${MAX_ACTIVE_GOALS_PER_SCOPE} active goals`);
  });

  test("goal errors read in English for the model and in each reader's locale elsewhere", () => {
    const f = fixture();
    let caught: unknown;
    try {
      f.engine.create({ scopeKey: GROUP_SCOPE, ownerId: "7", byOwner: false, title: "x", objective: "y", cadenceMin: 2 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GoalError);
    expect(caught).toMatchObject({ name: "GoalError", status: 400 });
    expect((caught as Error).message).toBe("The heartbeat interval must be 0 (no fixed schedule) or 5 to 43200 minutes.");
    expect(errorText(caught, "zh-CN")).toBe("心跳间隔必须为 0（不定时）或 5 至 43200 分钟。");
    expect(() => f.engine.update("goal-missing", { title: "x" })).toThrow("Goal not found.");
    // Plain strings still work (callers outside the core).
    expect(errorText(new GoalError("as written", 409), "zh-CN")).toBe("as written");
  });

  test("run summaries are stored in the installation's default locale", async () => {
    setDefaultLocale("en");
    const f = fixture(() => ({ text: "[SKIP]" }));
    const goal = f.engine.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Quiet", objective: "x", nextWakeAt: 1 });
    expect(await f.engine.runGoal(goal.id, "manual")).toMatchObject({ status: "skipped", summary: "The model decided nothing needed sending this time ([SKIP])." });
  });

  test("a wakeup re-checks the creator's capabilities and pauses goals whose creator lost them", async () => {
    const f = fixture((p) => {
      expect(p.tools?.map((t) => t.name)).not.toContain("acl_grant");
      return { text: "Update" };
    });
    f.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    const goal = f.engine.create({ scopeKey: GROUP_SCOPE, ownerId: "7", byOwner: false, title: "Member goal", objective: "x", cadenceMin: 15, nextWakeAt: 1 });
    expect(await f.engine.runGoal(goal, "heartbeat")).toMatchObject({ status: "acted" });
    f.repos.acl.revoke(GROUP_SCOPE, "user", "7", ["task"]);
    f.repos.goals.update(goal.id, { nextWakeAt: 1 });
    const run = await f.engine.runGoal(goal.id, "heartbeat");
    expect(run).toMatchObject({ status: "failed", summary: expect.stringContaining("task") });
    expect(f.repos.goals.get(goal.id)).toMatchObject({ status: "paused", nextWakeAt: null });
    expect(f.llm.calls).toHaveLength(1);
    expect(f.fake.callsOf("send")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe("Web Admin /api/goals", () => {
  test("CRUD, manual runs and run history behind the session and CSRF", async () => {
    const f = fixture(() => ({ text: `Manual ${secret}` }));
    const { repos } = f;
    const login = { username: "admin", password: "test goals password" };
    const passwordHash = await Bun.password.hash(login.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
    repos.adminAuth.beginSetup("unused");
    repos.adminAuth.update({ username: login.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
    const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
      repos, goals: f.engine, owners: f.services.owners, jobs: f.services.jobs,
      llm: { probe: async () => { throw new Error("unused"); }, clearCooldown: () => 0, cooldowns: () => [] },
      secrets: new SecretsVault(repos.secrets, { key: TEST_KEYS.vault }), playbooks: new PlaybookRegistry(),
    }, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
    server.start();
    cleanup.push(() => server.stop());
    const api = `http://127.0.0.1:${server.port}/api/goals`;
    expect((await fetch(api)).status).toBe(401);
    const session = await fetch(`http://127.0.0.1:${server.port}/api/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(login),
    });
    expect(session.status).toBe(200);
    const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
    const { csrfToken } = await session.json() as { csrfToken: string };
    const send = (method: string, url: string, payload?: unknown, csrf = true) => fetch(url, {
      method,
      headers: { cookie, ...(csrf ? { "x-csrf-token": csrfToken } : {}), ...(payload === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });

    const input = { scopeKey: GROUP_SCOPE, title: "Console goal", objective: `Watch ${secret}`, cadenceMin: 30, eventTrigger: { keywords: ["deploy"], webhookTag: "ci" } };
    expect((await send("POST", api, input, false)).status).toBe(403);
    expect((await send("POST", api, { ...input, scopeKey: "global" })).status).toBe(400);
    expect((await send("POST", api, { ...input, cadenceMin: 3 })).status).toBe(400);
    const created = await send("POST", api, input);
    expect(created.status).toBe(201);
    const { goal } = await created.json() as { goal: { id: string; ownerId: string; byOwner: boolean; nextWakeAt: number; objective: string } };
    expect(goal).toMatchObject({ ownerId: ADMIN_ACTOR, byOwner: true, latestRun: null, running: false });
    expect(goal.objective).not.toContain(secret);
    expect(goal.nextWakeAt).toBeGreaterThan(Date.now());

    const listed = await (await send("GET", api)).json() as { goals: Array<{ id: string }> };
    expect(listed.goals.map((g) => g.id)).toEqual([goal.id]);
    expect((await (await send("GET", `${api}?scope=${encodeURIComponent(groupScope("-5"))}`)).json() as { goals: unknown[] }).goals).toEqual([]);

    const patched = await send("PATCH", `${api}/${goal.id}`, { status: "paused", stateMd: "## Notes" });
    expect(patched.status).toBe(200);
    expect((await patched.json() as { goal: unknown }).goal).toMatchObject({ status: "paused", stateMd: "## Notes" });
    expect((await send("PATCH", `${api}/${goal.id}`, { ownerId: "7" })).status).toBe(400);
    expect((await send("PATCH", `${api}/goal_00000000`, { title: "x" })).status).toBe(404);
    // DU-21: active hours are set and cleared as the goal's settings.
    const windowed = await send("PATCH", `${api}/${goal.id}`, { settings: { activeHours: { start: "00:00", end: "23:59" } } });
    expect((await windowed.json() as { goal: unknown }).goal).toMatchObject({ settings: { activeHours: { start: "00:00", end: "23:59" } } });
    expect((await send("PATCH", `${api}/${goal.id}`, { settings: { activeHours: { start: "9:00", end: "18:00" } } })).status).toBe(400);
    expect((await send("PATCH", `${api}/${goal.id}`, { settings: { activeHours: { start: "09:00", end: "09:00" } } })).status).toBe(400);
    expect((await send("PATCH", `${api}/${goal.id}`, { settings: { quietHours: 1 } })).status).toBe(400);
    expect(f.repos.goals.get(goal.id)!.settings).toEqual({ activeHours: { start: "00:00", end: "23:59" } });
    expect((await (await send("PATCH", `${api}/${goal.id}`, { settings: {} })).json() as { goal: unknown }).goal).toMatchObject({ settings: {} });

    // A paused goal can still be run by hand; it runs on owner authority.
    expect((await send("POST", `${api}/${goal.id}/run`)).status).toBe(202);
    await waitFor(() => repos.goals.runs(goal.id).length === 1);
    const runs = await (await send("GET", `${api}/${goal.id}/runs`)).text();
    expect(runs).not.toContain(secret);
    expect(JSON.parse(runs).runs).toMatchObject([{ trigger: "manual", status: "acted" }]);
    expect(f.fake.sentTexts.join("\n")).toContain("Manual");
    expect(f.repos.goals.get(goal.id)).toMatchObject({ status: "paused" });

    expect(f.engine.onWebhook("ci", "build failed")).toBe(0);
    await send("PATCH", `${api}/${goal.id}`, { status: "active" });
    expect(f.engine.onWebhook("ci", "build failed")).toBe(1);
    await waitFor(() => repos.goals.runs(goal.id).length === 2);

    await send("PATCH", `${api}/${goal.id}`, { status: "completed" });
    expect(f.repos.goals.get(goal.id)).toMatchObject({ status: "completed", nextWakeAt: null });
    expect((await send("POST", `${api}/${goal.id}/run`)).status).toBe(409);
    expect((await send("DELETE", `${api}/${goal.id}`, undefined, false)).status).toBe(403);
    expect((await send("DELETE", `${api}/${goal.id}`)).status).toBe(200);
    expect((await send("DELETE", `${api}/${goal.id}`)).status).toBe(404);
    expect(repos.goals.runs(goal.id)).toEqual([]);
  });
});
