import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { scaffold } from "../packages/create-tgseek-plugin/src/scaffold";
import { buildPlugin, uploadPlugin } from "../packages/sdk/src/build-plugin";
import type { ReadOnlyHttpClient } from "../src/connectors";
import { ActionTokenStore } from "../src/format/action-tokens";
import { type AnyPlaybookDefinition, PlaybookRegistry, PlaybookRunner, type PlaybookRunnerDeps, validateTemplateParams } from "../src/playbooks";
import { scopeFromKey } from "../src/scope";
import { FakeLlm, freshRepos, GROUP_SCOPE, OWNER_ID, silentLog } from "./helpers";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture(overrides: Partial<AnyPlaybookDefinition> = {}) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const registry = new PlaybookRegistry();
  const def: AnyPlaybookDefinition = {
    id: "watch", title: "Watch", description: "Watch", schemaVersion: 1,
    paramsSchema: z.object({}), stateSchema: z.unknown(),
    collect: async () => ({ collected: 1, coverageGaps: [] }),
    render: () => ({ outcome: "deliver", summary: " report ", markdown: " \n", nextState: { n: 1 } }),
    ...overrides,
  };
  registry.register(def, "watch-plugin");
  const job = repos.jobs.create({
    title: def.title, scopeKey: GROUP_SCOPE, jobKind: "playbook", playbookId: def.id, cronExpr: null, runAt: Date.now(),
    instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
  });
  const sent: string[] = [];
  const actions = new ActionTokenStore();
  const deps: PlaybookRunnerDeps = {
    registry, taskStates: repos.taskStates, actions, jobs: { runNow: () => false },
    port: {
      sendRichMarkdown: async (_, text) => { sent.push(text); return ["id"]; },
      sendHtml: async () => ["notice"], sendDocumentBuffer: async () => "file",
    },
    llm: new FakeLlm(() => ({ text: "" })), http: {} as ReadOnlyHttpClient,
    timeZone: "UTC", owners: { isOwner: () => true }, log: silentLog,
  };
  const run = (signal?: AbortSignal) => new PlaybookRunner(deps).run(job, { signal });
  return { def, deps, job, sent, run, actions, states: repos.taskStates };
}

test("FP-01 blank markdown uses the trimmed summary", async () => {
  const f = fixture();
  await f.run();
  expect(f.sent).toEqual(["report"]);
});

test("FP-01 an empty receipt cannot advance a real baseline", async () => {
  const f = fixture();
  await f.run();
  const baseline = f.states.getState(f.job.id);
  f.deps.port.sendRichMarkdown = async () => [];
  expect((await f.run()).status).toBe("failed");
  expect(f.states.lastRun(f.job.id)?.status).toBe("failed");
  expect(f.states.getState(f.job.id)).toEqual(baseline);
});

test("FP-02 JSON values survive both the baseline and history", async () => {
  for (const nextState of [["a"], 0, false, "s"]) {
    const f = fixture({ render: () => ({ outcome: "deliver", summary: "ok", nextState }) });
    await f.run();
    expect(f.states.getState(f.job.id)?.state).toEqual(nextState);
    await f.run();
    expect(f.states.lastRun(f.job.id)?.prevState).toEqual(nextState);
  }
});

for (const stage of ["before", "collect", "analyze", "render", "send"]) {
  test("FP-05 cancellation at " + stage + " stops subsequent stages", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const step = (name: string) => {
      calls.push(name);
      if (stage === name) controller.abort();
    };
    const f = fixture({
      collect: async () => { step("collect"); return { collected: 1, coverageGaps: [] }; },
      analyze: async () => step("analyze"),
      render: () => { step("render"); return { outcome: "deliver", summary: "ok", nextState: {} }; },
    });
    f.deps.port.sendRichMarkdown = async () => { step("send"); return ["sent"]; };
    f.deps.port.sendHtml = async () => { step("notice"); return []; };
    step("before");
    const result = await f.run(controller.signal);
    expect(calls.at(-1)).toBe(stage);
    expect(result.status).toBe("failed");
    expect(result.messageIds).toEqual(stage === "send" ? ["sent"] : []);
    expect(f.states.lastRun(f.job.id)?.status).toBe("failed");
    expect(f.states.getState(f.job.id)).toBeNull();
  });
}

test("FP-06 reject unserializable and lossy state before sending", async () => {
  const circular = {};
  Object.assign(circular, { circular });
  for (const nextState of [{ n: 1n }, circular, NaN, Infinity, new Date(), new Map(), new Set(), [undefined]]) {
    const f = fixture({ render: () => ({ outcome: "deliver", summary: "ok", nextState }) });
    expect((await f.run()).reason?.key).toBe("jobs.playbook.stateRejected");
    expect(f.sent).toEqual([]);
    expect(f.states.lastRun(f.job.id)?.status).toBe("failed");
  }
});

test("FP-06 optional object keys set to undefined commit without those keys", async () => {
  const stateSchema = z.object({ seen: z.array(z.string()), etag: z.string().optional() });
  const f = fixture({
    stateSchema,
    render: () => ({ outcome: "deliver", summary: "ok", nextState: { seen: ["a"], etag: undefined } }),
  });
  expect((await f.run()).status).toBe("success");
  expect(f.sent).toEqual(["ok"]);
  expect(f.states.getState(f.job.id)?.state).toEqual({ seen: ["a"] });
  expect("etag" in (f.states.getState(f.job.id)?.state as Record<string, unknown>)).toBe(false);
});

test("FP-06 delivery cannot mutate the validated snapshot", async () => {
  const nextState = { n: 1 };
  const f = fixture({ render: () => ({ outcome: "deliver", summary: "ok", nextState }) });
  f.deps.port.sendRichMarkdown = async () => { nextState.n++; return ["id"]; };
  await f.run();
  expect(f.states.getState(f.job.id)?.state).toEqual({ n: 1 });
});

test("FP-07 a reset during delivery wins over a stale commit", async () => {
  const f = fixture();
  await f.run();
  f.deps.port.sendRichMarkdown = async () => { f.states.resetState(f.job.id); return ["sent"]; };
  expect(await f.run()).toMatchObject({ status: "failed", messageIds: ["sent"] });
  expect(f.states.getState(f.job.id)).toBeNull();
});

test("FP-07 a dry-run preview ignores concurrent state resets", async () => {
  const f = fixture();
  await f.run();
  f.deps.dryRun = true;
  f.deps.taskStates = {
    getState: (id) => f.states.getState(id),
    commitSuccess: () => {},
    recordFailure: () => {},
    recordSkipped: () => {},
  };
  f.deps.port.sendRichMarkdown = async () => { f.states.resetState(f.job.id); return []; };
  expect(await f.run()).toMatchObject({ status: "success", summary: " report " });
  expect(f.states.getState(f.job.id)).toBeNull();
});

test("FP-08 template parameters are transformed once and strip unknown keys", async () => {
  let name = "";
  const f = fixture({
    paramsSchema: z.object({ name: z.string().transform(value => "@" + value) }),
    collect: async ctx => { name = ctx.params.name; return { collected: 1, coverageGaps: [] }; },
  });
  f.job.params = validateTemplateParams(f.def, { name: "Ada", extra: "ignore" }, { isOwner: true, vault: undefined });
  expect(f.job.params).toEqual({ name: "Ada" });
  await f.run();
  expect(name).toBe("@Ada");
});

test("FP-08 raw params stripping respects loose objects and piped object transforms", () => {
  const piped = fixture({
    paramsSchema: z.object({ name: z.string() }).transform(v => ({ name: "@" + v.name })),
  });
  expect(validateTemplateParams(piped.def, { name: "Ada", extra: 1 }, { isOwner: true, vault: undefined })).toEqual({ name: "Ada" });
  const loose = fixture({
    paramsSchema: z.looseObject({ name: z.string() }),
  });
  expect(validateTemplateParams(loose.def, { name: "Ada", extra: 1 }, { isOwner: true, vault: undefined })).toEqual({ name: "Ada", extra: 1 });
});

test("FP-08 state transforms must be stable after storage", async () => {
  const f = fixture({ stateSchema: z.object({ n: z.number().transform(n => n + 1) }) });
  expect((await f.run()).reason?.key).toBe("jobs.playbook.stateRejected");
  expect(f.sent).toEqual([]);
});

test("FP-28 a refused re-run reports failure", async () => {
  const f = fixture();
  let token = "";
  f.deps.port.sendRichMarkdown = async (_, __, opts) => {
    token = opts!.buttons![0]![1]!.data!;
    return ["sent"];
  };
  await f.run();
  const action = f.actions.get(token)!;
  expect(action.kind).toBe("playbook:rerun");
  expect(() => action.run(scopeFromKey(GROUP_SCOPE), OWNER_ID)).toThrow("This task cannot run right now.");
});

function project() {
  const cwd = mkdtempSync(resolve(".fp-test-"));
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "src"));
  const write = (size: number) => writeFileSync(join(cwd, "src/index.ts"), [
    'import { z } from "zod";',
    'export default { id: "sample", name: "Sample", version: "1.0.0", description: "Example",',
    'schemaVersion: 2, sdk: 2, permissions: {}, setup() {}, configSchema: z.object({',
    'field: z.string().describe("字".repeat(' + size + ')) }) };',
  ].join("\n"));
  write(1);
  return { cwd, write, author: "Test" };
}

test("FP-19 watch mode refuses nested output before the first build", async () => {
  const { cwd } = project();
  const proc = Bun.spawn([process.execPath, resolve("packages/sdk/src/cli.ts"), "dev", "--outdir", "src/generated",
    "--author", "Test", "--url", "http://127.0.0.1:1"], {
    cwd, env: { ...process.env, TGSEEK_DEV_TOKEN: "test" }, stdout: "pipe", stderr: "pipe", timeout: 2000,
  });
  expect(await proc.exited).toBe(1);
  expect(await new Response(proc.stderr).text()).toContain("--outdir");
  expect(existsSync(join(cwd, "src/generated"))).toBe(false);
});

test("FP-20 only a matching development upload receipt succeeds", async () => {
  const options = project();
  const build = await buildPlugin(options);
  let body = "<html>login</html>";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body) });
  cleanup.push(() => server.stop(true));
  const upload = () => uploadPlugin(build, { url: server.url.href, token: "test" });
  const once = async () => {
    const proc = Bun.spawn([process.execPath, resolve("packages/sdk/src/cli.ts"), "dev", "--once", "--outdir", "src/generated",
      "--author", options.author, "--url", server.url.href], {
      cwd: options.cwd, env: { ...process.env, TGSEEK_DEV_TOKEN: "test" }, stdout: "ignore", stderr: "pipe",
    });
    return { code: await proc.exited, error: await new Response(proc.stderr).text() };
  };
  expect((await upload()).ok).toBe(false);
  expect(await once()).toMatchObject({ code: 1, error: expect.stringContaining("Invalid upload response") });
  const plugin = { id: "sample", enabled: true, active: true, version: "1.0.0", sha256: build.bundleSha256 };
  for (const override of [{ id: "other" }, { sha256: "wrong" }, { enabled: 1 }]) {
    body = JSON.stringify({ plugin: { ...plugin, ...override } });
    expect((await upload()).ok).toBe(false);
  }
  body = JSON.stringify({ plugin });
  expect((await upload()).ok).toBe(true);
  // The CLI builds with a different working directory. Echo the digest of its own output.
  const cliBuild = await Bun.file(join(options.cwd, "src/generated/build.json")).json();
  body = JSON.stringify({ plugin: { ...plugin, sha256: cliBuild.bundleSha256 } });
  expect(await once()).toEqual({ code: 0, error: "" });
});

test("FP-21 oversized UTF-8 manifests leave the previous bundle intact", async () => {
  const options = project();
  const build = await buildPlugin(options);
  const before = await Bun.file(build.bundleFile).text();
  options.write(90000);
  await expect(buildPlugin(options)).rejects.toThrow(/manifest/i);
  expect(await Bun.file(build.bundleFile).text()).toBe(before);
});

test("FP-26 reserved names fail before writing the project", () => {
  const { cwd } = project();
  for (const id of ["core", "dev", "sdk"]) {
    const dir = join(cwd, id);
    expect(() => scaffold({ template: "tool", dir })).toThrow("--id");
    expect(existsSync(dir)).toBe(false);
  }
});
