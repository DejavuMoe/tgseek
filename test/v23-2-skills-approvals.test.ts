import { afterEach, expect, test } from "bun:test";
import { ApprovalService } from "../src/agent/approvals";
import type { ButtonRows } from "../src/channels/types";
import { ActionTokenStore } from "../src/format/action-tokens";
import { GoalEngine } from "../src/goals/engine";
import { redact, registerSecret } from "../src/logger";
import { PrivacyGuard } from "../src/privacy";
import { JobRunner } from "../src/scheduler/job-runner";
import { JobScheduler } from "../src/scheduler/jobs";
import { scopeFromKey } from "../src/scope";
import { SkillManager } from "../src/skills/manager";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import {
  FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

const skill = "my-skill";
const read = { id: "read", name: "skill_read", argumentsJson: JSON.stringify({ id: skill }) };

function automation() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const { port, channels } = makePort(repos);
  const chat = { instanceId: INSTANCE, platform: PLATFORM };
  repos.settings.ensureChat({ ...chat, chatId: OWNER_ID, chatType: "private", title: "Owner" });
  repos.settings.ensureChat({ ...chat, chatId: GROUP_ID, chatType: "group", title: "Group" });
  const skills = new SkillManager({ repo: repos.skills, log: silentLog });
  skills.create({ id: skill, enabled: false, scopes: [OWNER_DM], content: "---\nname: Brief\ndescription: Make a brief\n---\nUse a short headline." });
  const executor = createToolExecutor(silentLog);
  executor.register(skills.tool());
  const llm = new FakeLlm((_, i) => i === 0 ? { toolCalls: [read] } : { text: "Brief ready." });
  const services = makeServices(repos, port, { channels, skills, tools: executor });
  const { owners, auth, timeZone, digest, web } = services;
  const common = { repos, port, executor, llm, owners, auth, timeZone, log: silentLog };
  const goals = new GoalEngine({
    ...common, services: () => services, privacy: new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false }),
  });
  services.goals = goals;
  const runner = new JobRunner({ ...common, services, digest, web });
  const tasks = new TaskTracker();
  const scheduler = new JobScheduler({ ...common, runner, tasks, shutdown: new AbortController().signal });
  scheduler.start();
  cleanup.push(() => scheduler.stop());
  services.jobs = scheduler;
  const runJob = async (id: string) => {
    expect(scheduler.runNow(id)).toBe(true);
    await tasks.idle(5_000);
    return repos.taskStates.lastRun(id);
  };
  const manage = async (name: string, args: object) => {
    const result = await executor.execute({ id: "manage", name, argumentsJson: JSON.stringify(args) }, toolCtx(services));
    if (result.isError) throw new Error(result.content);
    return JSON.parse(result.content);
  };
  return { repos, skills, llm, runJob, goals, manage };
}

function expectSkillRead(llm: FakeLlm) {
  expect(llm.calls).toHaveLength(2);
  expect(JSON.stringify(llm.calls[0]!.messages)).toContain("my-skill. Read each named skill with skill_read first");
  expect(llm.calls[0]!.tools?.some((tool) => tool.name === "skill_read")).toBe(true);
  expect(JSON.stringify(llm.calls[1]!.messages)).toContain("Use a short headline.");
}

test("agent job validates in the execution scope, reads its skill and stops before the model on disable", async () => {
  const { manage, skills, repos, llm, runJob } = automation();
  const job = (args: object) => manage("job_manage", args);
  const create = { action: "create", kind: "agent", instruction: "Brief", cron: "0 8 * * *", tools: [], skills: [skill] };
  await expect(job({ ...create, skills: ["absent"] })).rejects.toThrow("absent");
  await expect(job(create)).rejects.toThrow(skill);
  skills.update(skill, { enabled: true });
  await expect(job({ ...create, skills: [skill, skill] })).rejects.toThrow("distinct");
  await expect(job({ ...create, kind: "digest" })).rejects.toThrow("only to agent");
  const { job: { id } } = await job({ ...create, runIn: "here", target: GROUP_ID });
  expect(repos.jobs.get(id)).toMatchObject({ scopeKey: OWNER_DM, deliveryScopeKey: GROUP_SCOPE, allowedTools: ["skill_read"], params: { skills: [skill] } });
  expect((await job({ action: "list" })).jobs[0].skills).toEqual([skill]);
  expect((await job({ action: "get", jobId: id })).skills).toEqual([skill]);
  const update = { action: "update", jobId: id };
  await expect(job({ ...update, runIn: GROUP_ID })).rejects.toThrow(skill);
  await expect(job({ ...update, skills: ["missing"] })).rejects.toThrow("missing");
  expect(await runJob(id)).toMatchObject({ status: "success" });
  expectSkillRead(llm);
  skills.update(skill, { enabled: false });
  await expect(job({ ...update, title: "Edit" })).rejects.toThrow(skill);
  expect(await runJob(id)).toMatchObject({ status: "failed", outcome: "missing_dependency", error: expect.stringContaining(skill) });
  expect(llm.calls).toHaveLength(2);
  await job({ ...update, skills: [] });
  expect(repos.jobs.get(id)?.params.skills).toBeUndefined();
});

test("goal preserves skills beside active hours, reads them and fails before the model on deletion", async () => {
  const { manage, goals, skills, repos, llm } = automation();
  const goal = (args: object) => manage("goal_manage", args);
  const create = { action: "create", title: "Weekly", objective: "Brief", cadence_minutes: 30, skills: [skill] };
  await expect(goal({ ...create, skills: ["absent"] })).rejects.toThrow("absent");
  await expect(goal(create)).rejects.toThrow(skill);
  skills.update(skill, { enabled: true });
  await expect(goal({ ...create, skills: ["bad/id"] })).rejects.toThrow("valid");
  await expect(goal({ ...create, skills: Array(6).fill(skill) })).rejects.toThrow();
  const { created: { id } } = await goal(create);
  const update = { action: "update", goal_id: id };
  await expect(goal({ ...update, skills: ["missing"] })).rejects.toThrow("missing");
  const activeHours = { start: "09:00", end: "12:00" };
  await goal({ ...update, active_hours: activeHours });
  expect(repos.goals.get(id)?.settings).toEqual({ activeHours, skills: [skill] });
  expect((await goal({ action: "list" })).goals[0].skills).toEqual([skill]);
  expect((await goal({ action: "get", goal_id: id })).skills).toEqual([skill]);
  expect(await goals.runGoal(id, "manual")).toMatchObject({ status: "acted" });
  expectSkillRead(llm);
  skills.delete(skill);
  await expect(goal({ ...update, title: "Edit" })).rejects.toThrow(skill);
  expect(await goals.runGoal(id, "heartbeat")).toMatchObject({ status: "failed", summary: expect.stringContaining(skill) });
  expect(llm.calls).toHaveLength(2);
  await goal({ ...update, skills: [] });
  expect(repos.goals.get(id)?.settings).toEqual({ activeHours });
});

function pending() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const { port, fake } = makePort(repos);
  const { auth, owners } = makeServices(repos, port);
  const secret = "approval-private-example";
  registerSecret(secret);
  let now = Date.now();
  let runs = 0;
  const start = () => {
    const actions = new ActionTokenStore({ repo: repos.actionTokens });
    const service = new ApprovalService({
      actions, db: repos.db, port, settings: repos.settings,
      auth: { isOwner: owners.isOwner.bind(owners), accessFor: auth.accessFor.bind(auth) },
      scrub: redact, now: () => now,
    });
    service.register();
    service.handle("mcp_tool", {
      parse: (payload) => payload, check: async () => null, run: async () => { runs++; return "ok"; },
    });
    return { service, actions };
  };
  const { service, actions } = start();
  const submit = async () => {
    const result = await service.submit({
      kind: "mcp_tool", requiredCaps: "owner", scopeKey: OWNER_DM, requester: { id: OWNER_ID, name: `Name ${secret}` },
      action: () => "Review", details: `<b>details</b> ${secret}`, payload: { internal: "hidden-payload" },
    });
    if (!result.ok) throw new Error(result.reason);
    const buttons = (fake.sent.at(-1)!.opts!.buttons as ButtonRows)[0]!;
    return { ...result, approve: buttons[0]!.data!, decline: buttons[1]!.data! };
  };
  return { actions, service, start, submit, runs: () => runs, expire: () => { now += service.ttlMs; } };
}

test("pending views omit tokens, payload and markup, and decisions cannot race cancellation", async () => {
  const p = pending();
  const { approvalId, approve, expiresAt } = await p.submit();
  const views = p.service.listPending();
  expect(views).toEqual([{
    approvalId, kind: "mcp_tool", requesterId: OWNER_ID, requesterName: "Name [redacted]", scopeKey: OWNER_DM,
    summary: expect.stringContaining("details"), createdAt: expiresAt - p.service.ttlMs, expiresAt,
  }]);
  expect(JSON.stringify(views)).not.toMatch(/act:|hidden-payload|approval-private-example|[<>]/);
  const running = p.actions.get(approve)!.run(scopeFromKey(OWNER_DM), OWNER_ID);
  expect(await p.service.cancel(approvalId)).toBe(false);
  await running;
  expect(p.service.listPending()).toEqual([]);
  const second = await p.submit();
  await p.actions.get(second.decline)!.run(scopeFromKey(OWNER_DM), OWNER_ID);
  expect(p.service.listPending()).toEqual([]);
  expect(p.runs()).toBe(1);
  await p.submit();
  p.expire();
  expect(p.service.listPending()).toEqual([]);
});

test("console cancellation after restart invalidates both persisted buttons and a previously fetched action", async () => {
  const p = pending();
  const { approvalId, approve, decline } = await p.submit();
  const { actions, service } = p.start();
  expect(service.listPending()[0]?.approvalId).toBe(approvalId);
  const held = actions.get(approve)!;
  expect(await service.cancel(approvalId)).toBe(true);
  expect(await service.cancel(approvalId)).toBe(false);
  expect(service.listPending()).toEqual([]);
  expect(actions.get(approve)).toBeUndefined();
  expect(actions.get(decline)).toBeUndefined();
  await held.run(scopeFromKey(OWNER_DM), OWNER_ID);
  expect(p.runs()).toBe(0);
  expect(p.start().service.listPending()).toEqual([]);
});
