import { expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { td } from "../src/i18n";
import { JobScheduler } from "../src/scheduler/jobs";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_SCOPE, makePort, OWNER_ID, silentLog } from "./helpers";

test("startup closes a paused interrupted one-shot and only the creator's Run again can repeat it", async () => {
  const repos = freshRepos();
  const tasks = new TaskTracker();
  const runs: string[] = [];
  const now = Date.now();
  const scheduler = new JobScheduler({
    repos, tasks, port: makePort(repos).port, owners: new OwnerDirectory(repos.owners),
    timeZone: "UTC", shutdown: new AbortController().signal, log: silentLog, now: () => now,
    runner: { run: async job => {
      runs.push(job.id);
      return { status: "done", detail: "ok" };
    } },
  });
  try {
    const job = repos.jobs.create({
      title: "Paused", scopeKey: GROUP_SCOPE, jobKind: "agent", cronExpr: null, runAt: now - 60_000,
      instructionPrompt: "x", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    repos.jobs.saveState(job.id, { runStartedAt: now - 30_000 });
    repos.jobs.setEnabled(job.id, false);
    scheduler.start();
    expect(await tasks.idle(2000)).toBe(true);
    expect(runs).toEqual([]);
    expect(repos.jobs.get(job.id)).toMatchObject({ enabled: false, lastRunAt: now, lastError: td("jobs.run.interrupted") });
    expect(repos.jobs.get(job.id)?.state.runStartedAt).toBeUndefined();
    expect(await scheduler.setEnabled(job.id, true)).toMatchObject({ enabled: false, scheduling: "closed_missed" });
    expect(await tasks.idle(2000)).toBe(true);
    expect(runs).toEqual([]);
    expect(scheduler.rerunOneShot(job.id, { scopeKey: GROUP_SCOPE, createdBy: "other" })).toBe(false);
    expect(scheduler.rerunOneShot(job.id, { scopeKey: GROUP_SCOPE, createdBy: OWNER_ID })).toBe(true);
    expect(await tasks.idle(2000)).toBe(true);
    expect(runs).toEqual([job.id]);
    expect(repos.jobs.get(job.id)?.enabled).toBe(false);
  } finally {
    scheduler.stop();
    repos.db.close();
  }
});
