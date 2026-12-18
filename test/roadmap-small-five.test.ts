import { expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { JobScheduler } from "../src/scheduler/jobs";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_SCOPE, makePort, OWNER_ID, silentLog } from "./helpers";

test("startup clears a paused one-shot's interrupted mark without running it until explicitly resumed", async () => {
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
    expect(repos.jobs.get(job.id)?.enabled).toBe(false);
    expect(repos.jobs.get(job.id)?.state.runStartedAt).toBeUndefined();
    expect((await scheduler.setEnabled(job.id, true))?.scheduling).toBe("ran_now");
    expect(await tasks.idle(2000)).toBe(true);
    expect(runs).toEqual([job.id]);
    expect(repos.jobs.get(job.id)?.enabled).toBe(false);
  } finally {
    scheduler.stop();
    repos.db.close();
  }
});
