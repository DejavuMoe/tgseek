import { afterEach, describe, expect, test } from "bun:test";
import { GoalEngine } from "../src/goals/engine";
import { setDefaultLocale } from "../src/i18n";
import { PrivacyGuard } from "../src/privacy";
import { createToolExecutor } from "../src/tools";
import { FakeLlm, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  setDefaultLocale("zh-CN");
});

const MIN = 60_000;

/** A goal engine whose report delivery waits until the test lets it go. */
function fixture() {
  const repos = freshRepos();
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
  const { port, fake } = makePort(repos, undefined, privacy);
  const executor = createToolExecutor(silentLog);
  const llm = new FakeLlm(() => ({ text: "Something to report." }));
  const clock = { now: Date.now() };
  const services = makeServices(repos, port, { privacy, tools: executor });
  const engine = new GoalEngine({
    repos, llm, port, executor, auth: services.auth, owners: services.owners, services: () => services,
    privacy, timeZone: "Asia/Shanghai", log: silentLog, now: () => clock.now,
  });
  services.goals = engine;
  cleanup.push(() => repos.db.close(), () => engine.drain(1_000));
  const sending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.handlers.send = async () => {
    sending.resolve();
    await release.promise;
    return "900";
  };
  return { repos, engine, clock, sending: sending.promise, release: () => release.resolve() };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(1);
  expect(condition()).toBe(true);
}

describe("a goal changed while its report is being delivered (BUG-05)", () => {
  test("a one-shot follow-up cancelled during the send stays cancelled, with one run recorded", async () => {
    const f = fixture();
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Check", objective: "Ask once", cadenceMin: 0, nextWakeAt: f.clock.now - 1,
    });
    expect(f.engine.tick()).toBe(1);
    await f.sending;
    f.engine.update(goal.id, { status: "cancelled" });
    f.release();
    await waitFor(() => f.repos.goals.runs(goal.id).length >= 1 && !f.engine.isRunning(goal.id));
    expect(f.repos.goals.get(goal.id)).toMatchObject({ status: "cancelled", nextWakeAt: null });
    expect(f.repos.goals.runs(goal.id)).toHaveLength(1);
    expect(f.repos.goals.get(goal.id)!.lastRunAt).not.toBeNull();
  });

  test("a recurring goal given a new wake time during the send keeps that time", async () => {
    const f = fixture();
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch", objective: "Watch it", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    f.engine.tick();
    await f.sending;
    const chosen = f.clock.now + 90 * MIN;
    f.engine.update(goal.id, { nextWakeAt: chosen });
    f.release();
    await waitFor(() => f.repos.goals.runs(goal.id).length >= 1 && !f.engine.isRunning(goal.id));
    expect(f.repos.goals.get(goal.id)).toMatchObject({ status: "active", nextWakeAt: chosen });
    expect(f.repos.goals.runs(goal.id)).toHaveLength(1);
  });

  test.each([
    { stateMd: "Checked" },
    { title: "New title", objective: "New objective", successCriteria: "Released" },
    { settings: { activeHours: { start: "08:00", end: "17:00" } } },
  ])("CV-03 non-scheduling edits during delivery still advance the heartbeat: %j", async (patch) => {
    const f = fixture();
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch", objective: "Watch it", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    const running = f.engine.runGoal(goal.id, "heartbeat");
    await f.sending;
    f.engine.update(goal.id, patch);
    f.release();
    await running;
    expect(f.engine.store.get(goal.id)).toMatchObject({ ...patch, nextWakeAt: f.clock.now + goal.cadenceMin * MIN });
    f.clock.now += 30_000;
    expect(f.engine.tick()).toBe(0);
  });

  test("a cadence change during delivery keeps the explicitly retained wake time", async () => {
    const f = fixture();
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch", objective: "Watch it", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    const running = f.engine.runGoal(goal.id, "heartbeat");
    await f.sending;
    f.engine.update(goal.id, { cadenceMin: 30, nextWakeAt: goal.nextWakeAt });
    f.release();
    await running;
    expect(f.engine.store.get(goal.id)).toMatchObject({ status: "active", cadenceMin: 30, nextWakeAt: goal.nextWakeAt });
  });

  test("a goal paused during the send stays paused", async () => {
    const f = fixture();
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch", objective: "Watch it", cadenceMin: 10, nextWakeAt: f.clock.now - 1,
    });
    f.engine.tick();
    await f.sending;
    f.engine.update(goal.id, { status: "paused" });
    const paused = f.repos.goals.get(goal.id)!;
    f.release();
    await waitFor(() => !f.engine.isRunning(goal.id) && f.repos.goals.runs(goal.id).some((r) => r.status === "acted"));
    expect(f.repos.goals.get(goal.id)).toMatchObject({ status: "paused", nextWakeAt: paused.nextWakeAt });
  });

  test("a goal deleted during the send records no run, and the run ends without an error", async () => {
    const f = fixture();
    const goal = f.engine.create({
      scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Check", objective: "Ask once", cadenceMin: 0, nextWakeAt: f.clock.now - 1,
    });
    // Run directly, not through tick(), which logs and swallows what a run throws.
    const running = f.engine.runGoal(goal.id, "followup");
    await f.sending;
    expect(f.engine.delete(goal.id)).toBe(true);
    f.release();
    expect(await running).toBeNull();
    expect(f.repos.goals.get(goal.id)).toBeNull();
    expect(f.repos.goals.runs(goal.id)).toEqual([]);
  });
});
