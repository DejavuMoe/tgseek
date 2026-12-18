import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ChannelDriverRegistry, type InstanceBase } from "../src/channels/drivers";
import { ChannelManager } from "../src/channels/manager";
import { ChannelRegistry } from "../src/channels/registry";
import type { InboundEvent, InboundSink } from "../src/channels/types";
import { GoalEngine } from "../src/goals/engine";
import { EmbeddingIndexer, SemanticIndex } from "../src/memory/semantic";
import { PrivacyGuard } from "../src/privacy";
import { download, PkgError } from "../src/sandbox/tgseek-pkg";
import { defineChannelTool, type ChannelInstanceContext } from "../src/sdk";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { FAKE_CAPABILITIES, FakeChannel, FakeLlm, freshRepos, GROUP_SCOPE, inbound, makePort, makeServices, silentLog } from "./helpers";
import { storeEpisode } from "./learning-helpers";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function database() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  return repos;
}

test("CV-01 HTTP download rejects open and write failures and removes partial files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pkg-download-"));
  const data = Buffer.alloc(512 * 1024, 42);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      switch (new URL(req.url).pathname) {
        case "/stall": return new Response(new ReadableStream({
          start(controller) { controller.enqueue(data); },
        }));
        case "/404": return new Response(null, { status: 404 });
        case "/503": return new Response(null, { status: 503 });
        case "/chunked": return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(data);
            setImmediate(() => { controller.enqueue(data); controller.close(); });
          },
        }));
        default: return new Response(data);
      }
    },
  });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => server.stop(true));
  const file = join(dir, "out");
  const get = (path: string, dest = file, maxBytes = data.length) =>
    download(new URL(path, server.url).href, {}, { file: dest, maxBytes });
  expect(await get("/404")).toBeNull();
  await expect(get("/503")).rejects.toThrow("HTTP 503");
  await expect(get("/", file, data.length - 1)).rejects.toThrow("larger than");
  await expect(get("/chunked")).rejects.toThrow("larger than");
  expect(existsSync(file)).toBe(false);
  await expect(get("/", join(dir, "bad\0path"))).rejects.toBeInstanceOf(PkgError);
  await expect(get("/stall", join(dir, "missing", "out"))).rejects.toBeInstanceOf(PkgError);
  if (process.platform === "linux") {
    symlinkSync("/dev/full", file);
    await expect(get("/")).rejects.toBeInstanceOf(PkgError);
    expect(existsSync(file)).toBe(false);
  }
  expect(await get("/")).toEqual({ bytes: null, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  expect(readFileSync(file).equals(data)).toBe(true);
}, 3000);

test("CV-02 a registry restart invalidates the previous start even with the same adapter and handler", async () => {
  const channels = new ChannelRegistry();
  const adapter = new FakeChannel();
  const sinks: InboundSink[] = [];
  adapter.start = async (sink) => { sinks.push(sink); };
  channels.register(adapter);
  let delivered = 0;
  const handler = () => { delivered++; };
  await channels.startAll(handler);
  await channels.stopAll();
  await sinks[0]!(message);
  expect(channels.health(adapter.instanceId)!.lastInboundAt).toBeUndefined();
  await channels.startAll(handler);
  await sinks[0]!(message);
  await sinks[1]!(message);
  await channels.remove(adapter.instanceId);
  await sinks[1]!(message);
  expect(delivered).toBe(1);
});

const instance = { id: "alpha", name: "Alpha", platform: "demo", enabled: true };
const message: InboundEvent = { type: "message", message: inbound({ instanceId: instance.id, text: "hi" }) };

async function channel(opts: { report?: string; invalid?: boolean } = {}) {
  const repos = database();
  const channels = new ChannelRegistry(silentLog);
  const executor = createToolExecutor(silentLog);
  const drivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog, {}, executor);
  cleanup.push(() => drivers.stopAll());
  const manager = new ChannelManager({ drivers, repo: repos.channels, channels, log: silentLog });
  const sinks: InboundSink[] = [];
  const bases: InstanceBase[] = [];
  let received = 0;
  let stops = 0;
  let starts = 0;
  channels.onStarted(() => { throw new Error("listener"); });
  channels.onStarted(() => { starts++; });
  await channels.startAll(() => { received++; });
  drivers.register({
    pluginId: "demo-plugin", hosts: [], toolPermissions: ["demo_action"],
    context(base) {
      bases.push(base);
      return { ...base, instanceId: base.instance.id } as unknown as ChannelInstanceContext;
    },
    driver: {
      platform: instance.platform, name: "Demo", description: "Test channel", capabilities: { ...FAKE_CAPABILITIES, richFormat: "plain" },
      instanceConfigSchema: z.object({}),
      createInstance(ctx: ChannelInstanceContext) {
        const tool = defineChannelTool({
          name: "demo_action", description: "Demo action", schema: z.object({}), scopes: ["chat"], anyOf: ["chat"],
          async execute() { return {}; },
        });
        return {
          port: { identity: { platform: "demo", id: "bot", name: "Bot" }, async send() { return "1"; } },
          tools: opts.invalid ? [tool, tool] : [tool],
          isRunning: () => false,
          async start(sink: InboundSink) {
            sinks.push(sink);
            if (opts.report) ctx.reportStatus({ state: opts.report, qr: "scan" });
            await sink(message);
          },
          async stop() { stops++; throw new Error("secondary teardown error"); },
        };
      },
    },
  });
  return { manager, channels, repos, sinks, bases, executor, counts: () => ({ received, starts, stops }) };
}

test("CV-02 startup delivery and listeners survive restart, stale sinks cannot deliver", async () => {
  const h = await channel();
  await h.manager.create(instance);
  expect(h.counts()).toMatchObject({ received: 1, starts: 1 });
  await h.manager.restart(instance.id);
  await h.sinks[0]!(message);
  await h.sinks[1]!(message);
  expect(h.counts()).toMatchObject({ received: 3, starts: 2 });
  expect(await h.bases[0]!.inbound.dispatch(message)).toBe(false);
  await h.channels.stopAll();
  const last = h.channels.health(instance.id)!.lastInboundAt;
  await h.sinks[1]!(message);
  expect(h.counts().received).toBe(3);
  expect(h.channels.health(instance.id)!.lastInboundAt).toBe(last);
});

for (const report of ["awaiting_qr", "connecting", undefined]) {
  test(`CV-04 pending driver startup report: ${report ?? "silent"}`, async () => {
    const h = await channel({ report });
    const view = await h.manager.create(instance);
    const status = report ? { state: report, qr: "scan" } : { state: "registered" };
    expect(h.repos.channels.get(instance.id)!.status).toMatchObject(status);
    expect(view).toMatchObject({ running: false, state: report === "awaiting_qr" ? report : "registered", status });
  });
}

for (const invalid of [true, false]) {
  test(`CV-05 failed ${invalid ? "validation" : "registration"} tears down once and can retry`, async () => {
    const opts = { invalid };
    const h = await channel(opts);
    if (!invalid) h.channels.register(new FakeChannel(instance.id));
    const failed = await h.manager.create(instance);
    expect(failed.status.error).toContain(invalid ? "twice" : "already registered");
    expect(h.counts().stops).toBe(1);
    expect(h.bases[0]!.disposed.aborted).toBe(true);
    expect(h.executor.has("demo_action")).toBe(false);
    if (!invalid) await h.channels.remove(instance.id);
    opts.invalid = false;
    expect(await h.manager.restart(instance.id)).toMatchObject({ tools: ["demo_action"] });
    expect(h.counts().stops).toBe(1);
  });
}

for (const edit of ["cancelled", "completed", "deleted", "schedule", "budget", "budget-edit"] as const) {
  test(`CV-03 capability lookup respects concurrent edits: ${edit}`, async () => {
    const repos = database();
    const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
    const { port } = makePort(repos, undefined, privacy);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { privacy, tools: executor });
    const gate = Promise.withResolvers<void>();
    const now = Date.now();
    const engine = new GoalEngine({
      repos, port, executor, privacy, owners: services.owners, services: () => services,
      timeZone: "UTC", log: silentLog, now: () => now, llm: new FakeLlm(() => ({ text: "unused" })),
      auth: { async capabilitiesFor() { await gate.promise; return new Set(edit.startsWith("budget") ? ["task"] : []); } },
      budget: { admit: () => ({ kind: "global", subject: null, limit: { usd: 0, tokens: 1 }, spent: { tokens: 1, costMicroUsd: 0 } }) },
    });
    cleanup.push(() => engine.drain());
    const goal = engine.create({ scopeKey: GROUP_SCOPE, ownerId: "77", byOwner: false, title: "Check", objective: "Watch", cadenceMin: 60, nextWakeAt: now });
    const run = engine.runGoal(goal, "heartbeat");
    if (edit === "deleted") engine.delete(goal.id);
    else if (edit === "schedule" || edit === "budget-edit") engine.update(goal.id, { nextWakeAt: now + 123456 });
    else if (edit !== "budget") engine.update(goal.id, { status: edit });
    const chosen = engine.store.get(goal.id);
    gate.resolve();
    const result = await run;
    if (edit === "budget") {
      expect(result?.status).toBe("skipped");
      expect(engine.store.get(goal.id)).toMatchObject({ status: "active", nextWakeAt: now + 3600000 });
    } else {
      expect(engine.store.get(goal.id)).toEqual(chosen);
      expect(result).toBeNull();
    }
  });
}

for (const kind of ["episodes", "lessons"] as const) {
  for (const action of ["unchanged", "changed", "failed", "switched"] as const) {
    test(`CV-06 ${kind} during embedding: ${action}`, async () => {
      const repos = database();
      const tasks = new TaskTracker();
      const gate = Promise.withResolvers<void>();
      const calls: string[] = [];
      let model = "first";
      const index = new SemanticIndex({
        repos, tasks, signal: new AbortController().signal, scrub: (text) => text,
        embedder: () => ({
          model, async embed(text) {
            calls.push(text);
            await gate.promise;
            if (calls.length === 1 && action === "failed") throw new Error("offline");
            return Float32Array.of(1);
          },
        }),
      });
      const saved = spyOn(repos[kind], "saveEmbedding");
      index.attach();
      const row = kind === "episodes" ? storeEpisode(repos, { title: "Original" })
        : repos.lessons.add({ kind: "global", scopeKey: "global", origin: "owner", source: "turn", text: "Original" }).lesson;
      expect(calls).toHaveLength(1);
      if (action === "changed") {
        for (const text of ["Revision", "Final"]) {
          if (kind === "lessons") repos.lessons.update(row.id, { text });
          else {
            repos.db.run("UPDATE episodes SET title = ? WHERE id = ?", [text, row.id]);
            repos.episodes.onChange!({ id: row.id, scopeKey: GROUP_SCOPE });
          }
        }
      }
      if (action === "switched") model = "second";
      index.tick(1);
      const pending = index[kind].pending;
      gate.resolve();
      expect(await tasks.idle(2000)).toBe(true);
      expect(pending).toBe(0);
      if (action === "failed" || action === "switched") {
        expect(saved).not.toHaveBeenCalled();
        index.tick(action === "switched" ? 2 : 3600001);
        expect(await tasks.idle(2000)).toBe(true);
      }
      expect(calls).toHaveLength(action === "unchanged" ? 1 : 2);
      if (action === "changed") expect(calls[1]).toContain("Final");
      expect(saved).toHaveBeenCalledTimes(1);
      expect(saved.mock.calls[0]![1]).toBe(model);
    });
  }
}

test("CV-07 a partially full queue stops mid-page and resumes on the next tick", async () => {
  const tasks = new TaskTracker();
  const gate = Promise.withResolvers<void>();
  const items = Array.from({ length: 5100 }, (_, i) => ({ id: i + 1 }));
  const saved = new Set<number>();
  const index = new EmbeddingIndexer({
    label: "test", tasks, signal: new AbortController().signal, scrub: (text) => text,
    embedder: () => ({ model: "first", async embed() { await gate.promise; return Float32Array.of(1); } }),
    get: (id) => items[id - 1]!, textOf: (item) => String(item.id),
    pending: (_, cursor, limit) => items.filter(({ id }) => id > cursor && !saved.has(id)).slice(0, limit),
    save: ({ id }) => { saved.add(id); return true; },
  });
  for (let id = 5051; id <= 5100; id++) index.enqueue(id);
  for (let id = 1; id <= 4950; id++) index.enqueue(id);
  expect(index.pending).toBe(4999);
  index.tick(1);
  const peak = index.pending;
  gate.resolve();
  expect(await tasks.idle(2000)).toBe(true);
  expect(peak).toBe(5000);
  index.tick(2);
  expect(await tasks.idle(2000)).toBe(true);
  expect(saved.size).toBe(items.length);
});
