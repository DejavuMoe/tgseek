import { expect, test } from "bun:test";
import { handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import { handleAgentApi, type AgentApiDeps } from "../src/web-admin/agent-routes";
import { SandboxError } from "../src/sandbox/runner";
import { Runner } from "../src/scheduler/runner";
import { freshRepos, silentLog } from "./helpers";

const waitForMicrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("media tasks expose live cancellation and return 409 after they finish", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  const liveId = "media-live";
  const doneId = "media-done";
  for (const [id, status] of [[liveId, "running"], [doneId, "done"]] as const) {
    repos.durableTasks.insert({
      id, kind: "media_job", scopeKey: "instance:dm:1", instanceId: "instance", chatId: "1", title: "media",
      payload: {}, caller: { id: "owner", name: "", isOwner: true, caps: [] }, status, steps: [],
    });
  }
  const background = { list: () => [], get: () => null, cancel: () => false } as unknown as AgentApiDeps["background"];
  let cancelled = 0;
  const deps = {
    repos: { settings: repos.settings, durableTasks: repos.durableTasks }, background,
    mediaJobs: { hasLive: (id: string) => id === liveId, cancelById: (id: string) => id === liveId && (++cancelled, true) },
  } as AgentApiDeps;
  const live = await handleAgentApi(new Request(`http://localhost/api/background-tasks/${liveId}/cancel`, { method: "POST" }), new URL(`http://localhost/api/background-tasks/${liveId}/cancel`), deps);
  expect(live?.status).toBe(200);
  expect(await live?.json()).toEqual({ ok: true, cancelled: true });
  expect(cancelled).toBe(1);
  const done = await handleAgentApi(new Request(`http://localhost/api/tasks/${doneId}/cancel`, { method: "POST" }), new URL(`http://localhost/api/tasks/${doneId}/cancel`), deps);
  expect(done?.status).toBe(409);
  const listed = await handleAgentApi(new Request("http://localhost/api/tasks"), new URL("http://localhost/api/tasks"), deps);
  const row = ((await listed?.json()) as { tasks: Array<{ id: string; cancellable: boolean }> }).tasks.find((task) => task.id === liveId);
  expect(row).toMatchObject({ id: liveId, cancellable: true });
});

test("busy sandbox reset is an HTTP conflict", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  const deps = {
    repos, sandbox: { resetWorkspace: () => { throw new SandboxError("The owner sandbox workspace has a running command or snapshot operation."); } },
  } as unknown as WebAdminDeps;
  const response = await handleAdminApi(new Request("http://localhost/api/sandbox/reset", { method: "POST" }), new URL("http://localhost/api/sandbox/reset"), deps);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "SANDBOX_BUSY" });
});

test("busy temporary pruning retries without repeating daily housekeeping", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  const purges: string[] = [];
  const outcomes = [{ status: "busy" as const }, { status: "pruned" as const, deletedFiles: 1, freedBytes: 2 }];
  const runner = new Runner({
    repos, verification: { expireDue: async () => 0 }, pool: { refill: () => undefined }, timeZone: "UTC", log: silentLog,
    pruneTemporary: async () => outcomes.shift()!,
  });
  const purge = repos.pairingCodes.purgeExpired;
  repos.pairingCodes.purgeExpired = ((now: number) => { purges.push(String(now)); return purge.call(repos.pairingCodes, now); }) as typeof purge;
  const now = Date.parse("2026-12-20T05:00:00Z");
  expect(runner.housekeeping(now)).toBe(true);
  await waitForMicrotask();
  expect(runner.housekeeping(now + 10 * 60_000)).toBe(false);
  expect(purges).toHaveLength(1);
  await waitForMicrotask();
  expect(runner.housekeeping(now + 20 * 60_000)).toBe(false);
  expect(outcomes).toHaveLength(0);
});

test("provider batch probes fence stale writes and abort the live probe", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  repos.providers.upsert({ id: "p", protocol: "openai", baseUrl: "http://old.test", apiKey: "old-key", extraHeaders: {}, enabled: true });
  repos.providers.upsertModel({ providerId: "p", modelId: "chat", displayName: "chat", protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "chat" });
  const signals: AbortSignal[] = [];
  let writes = 0;
  const record = repos.providers.recordModelProbe.bind(repos.providers);
  repos.providers.recordModelProbe = (...args) => { writes++; return record(...args); };
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  let update!: Promise<Response>;
  const deps = {
    repos,
    llm: {
      probe: async (_providerId: string, _modelId: string, opts?: { signal?: AbortSignal }) => {
        signals.push(opts?.signal!);
        await ready;
        update = handleAdminApi(new Request("http://localhost/api/providers/p", {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ baseUrl: "http://new.test", apiKey: "new-key" }),
        }), new URL("http://localhost/api/providers/p"), deps as unknown as WebAdminDeps);
        await update;
        return { providerId: "p", modelId: "chat", ok: true, steps: [] };
      },
      clearCooldown: () => undefined,
    },
  } as unknown as WebAdminDeps;
  const responsePromise = handleAdminApi(new Request("http://localhost/api/providers/p/models/probe-batch", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelIds: ["chat"] }),
  }), new URL("http://localhost/api/providers/p/models/probe-batch"), deps);
  await waitForMicrotask();
  release();
  const response = await responsePromise;
  expect(response.status).toBe(200);
  expect((await response.json()).results[0]).toMatchObject({ ok: true, stale: true, reason: "provider_changed" });
  expect(writes).toBe(0);

  const abortController = new AbortController();
  const aborted = new Promise<void>((resolve) => abortController.signal.addEventListener("abort", () => resolve(), { once: true }));
  const pending = handleAdminApi(new Request("http://localhost/api/providers/p/models/probe-batch", {
    method: "POST", signal: abortController.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ modelIds: ["chat"] }),
  }), new URL("http://localhost/api/providers/p/models/probe-batch"), {
    ...deps,
    llm: { ...deps.llm, probe: async (_providerId: string, _modelId: string, opts?: { signal?: AbortSignal }) => {
      signals.push(opts?.signal!);
      await aborted;
      throw new DOMException("aborted", "AbortError");
    } },
  });
  await waitForMicrotask();
  abortController.abort();
  await pending;
  expect(signals.at(-1)?.aborted).toBe(true);
});
