import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase, type Db } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { redact, registerSecret } from "../src/logger";
import { SANDBOX_READ_PAGE_BYTES, SandboxRunner } from "../src/sandbox/runner";
import { JobRunner } from "../src/scheduler/job-runner";
import { RuntimeSettings } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { createSandboxTools } from "../src/tools/sandbox";
import { addOwner, FakeLlm, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx } from "./helpers";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "tgseek-cursor-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  let db: Db | undefined;
  cleanup.push(() => db?.close());
  function start() {
    db?.close();
    db = openDatabase(path.join(dataDir, "tgseek.sqlite"));
    migrate(db);
    const repos = createRepos(db);
    if (!repos.owners.list().length) {
      addOwner(repos);
      addOwner(repos, "222");
    }
    const settings = new RuntimeSettings(repos.settings);
    settings.update({ sandboxMode: "owner_anywhere" });
    const runner = new SandboxRunner({ dataDir, settings: () => settings.values });
    const executor = new ToolExecutor(createSandboxTools(runner), silentLog);
    const services = makeServices(repos, makePort(repos).port, { tools: executor });
    const owner = toolCtx(services, { scopeKey: GROUP_SCOPE });
    const file = path.join(runner.ensureRoot(owner), "log");
    const call = (args = {}, ctx = owner) => executor.execute({
      id: "read", name: "sandbox_read_file", argumentsJson: JSON.stringify({ path: "log", since_last: true, ...args }),
    }, ctx);
    async function read(args = {}, ctx = owner) {
      const result = await call(args, ctx);
      expect(result.isError).toBe(false);
      return JSON.parse(result.content.split("\n").at(-1)!);
    }
    return { runner, file, services, owner, read, call, executor, restart: start };
  }
  return start();
}

test("resume after restart, no advance on error, manual reset, shrink and larger replacement", async () => {
  const first = fixture();
  writeFileSync(first.file, "1\n2\n3\n");
  expect(await first.read()).toMatchObject({ content: "1\n2\n3\n", cursorStart: 0, cursorNext: 6 });
  const { file, read, call } = first.restart();
  renameSync(file, file + ".old");
  expect((await call({ cursor_reset: true })).isError).toBe(true);
  renameSync(file + ".old", file);
  appendFileSync(file, "4\n5\n");
  const ordinary = await read({ since_last: false, offset: 2 });
  expect(ordinary.content).toBe("2\n3\n4\n5\n");
  expect(ordinary).not.toHaveProperty("cursorNext");
  expect(await read({ path: "./log" })).toMatchObject({ content: "4\n5\n", cursorStart: 6, cursorNext: 10 });
  expect(await read()).toMatchObject({ content: "", unchanged: true, cursorStart: 10, cursorNext: 10 });
  expect(await read({ cursor_reset: true, length: 2 })).toMatchObject({ cursorReset: true, cursorNext: 2, content: "1\n" });
  for (const args of [{ offset: 0 }, { tail: 2 }]) expect((await call(args)).isError).toBe(true);
  expect(await read()).toMatchObject({ cursorStart: 2, cursorNext: 10 });
  writeFileSync(file, "new\n");
  expect(await read()).toMatchObject({ cursorReset: true, reason: "file_shrank", cursorStart: 0, content: "new\n" });
  renameSync(file, file + ".old");
  writeFileSync(file, "replacement\n");
  expect(await read()).toMatchObject({ cursorReset: true, reason: "file_replaced", cursorStart: 0, content: "replacement\n" });
});

test("appended pages keep whole lines and mask a protected value crossing the page edge", async () => {
  const { file, read } = fixture();
  const secret = "du116-test-value-34568";
  registerSecret(secret);
  writeFileSync(file, "old\n");
  await read();
  const added = "x".repeat(SANDBOX_READ_PAGE_BYTES - 5) + secret + "\n" + "项目\n".repeat(6000);
  appendFileSync(file, added);
  let offset = 4;
  let content = "";
  for (let i = 0; i < 10; i++) {
    const page = await read();
    expect(page.cursorStart).toBe(offset);
    expect(page.cursorNext).toBeGreaterThan(offset);
    if (i > 0) expect(page.content.endsWith("\n")).toBe(true);
    offset = page.cursorNext;
    content += page.content;
    if (page.nextOffset === null) break;
  }
  expect(offset).toBe(4 + Buffer.byteLength(added));
  expect(content).toBe(redact(added));
  expect(content).not.toContain(secret.slice(0, 5));
});

test("callers, conversations, threads and autonomous lanes each keep a separate cursor", async () => {
  const { file, runner, owner, read, call, services } = fixture();
  writeFileSync(file, "owner\n");
  runner.writeFile("other", "separate\n");
  expect(await read({ path: "other" })).toMatchObject({ cursorStart: 0, cursorNext: 9 });
  for (const ctx of [owner, toolCtx(services), toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "222" }),
    { ...owner, turn: { threadId: "1" } }, { ...owner, turn: { threadId: "2" } },
    { ...owner, job: { id: "a", title: "job" } }, { ...owner, job: { id: "b", title: "job" } },
    { ...owner, goalId: "a" }, { ...owner, backgroundTaskId: "a" }]) {
    expect(await read({}, ctx)).toMatchObject({ cursorStart: 0, content: "owner\n" });
    expect(await read({}, ctx)).toMatchObject({ cursorStart: 6, unchanged: true });
  }
  const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "333", caps: ["code"] });
  runner.writeFile("log", "member\n", member);
  expect(await read({}, member)).toMatchObject({ cursorStart: 0, content: "member\n" });
  for (const path of ["@workspace/log", "../owner/log"]) expect((await call({ path }, member)).isError).toBe(true);
});

test("appending only a protected prefix leaves the cursor unchanged until the value settles", async () => {
  const { file, read } = fixture();
  const secret = "held-tail-only-123456";
  registerSecret(secret);
  writeFileSync(file, "old\n");
  await read();
  appendFileSync(file, "held-tail-only-");
  expect(await read()).toMatchObject({ content: "", unchanged: true, cursorStart: 4, cursorNext: 4, nextOffset: 4 });
  appendFileSync(file, "123456\n");
  expect(await read()).toMatchObject({ content: redact(secret) + "\n", unchanged: false, cursorStart: 4 });
});

test("the cursor waits for an unfinished secret at EOF, including across a page edge", async () => {
  const { file, read } = fixture();
  const secret = "probe-secret-value-123";
  registerSecret(secret);
  writeFileSync(file, "old\n");
  await read();
  appendFileSync(file, "新 token=probe-secret-val");
  const start = Buffer.byteLength("old\n新 token=");
  expect(await read()).toMatchObject({ content: "新 token=", nextOffset: start, cursorNext: start });
  for (const args of [{}, { length: 5 }]) {
    expect(await read(args)).toMatchObject({ content: "", nextOffset: start, cursorStart: start, cursorNext: start, unchanged: true });
  }
  appendFileSync(file, "ue-123\n");
  expect(await read()).toMatchObject({ content: redact(secret) + "\n", cursorStart: start, cursorNext: start + secret.length + 1 });
  expect((await read()).unchanged).toBe(true);
});

test("a cursor read alone leaves a scheduled [SKIP] skipped", async () => {
  const { runner, file, services, executor } = fixture();
  expect(createSandboxTools(runner).find((s) => s.name === "sandbox_read_file")?.readOnly).toBe(true);
  writeFileSync(file, "entry\n");
  const { repos, port, auth, owners, digest, web, timeZone } = services;
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "owner" });
  const llm = new FakeLlm((_, i) => i ? { text: "[SKIP]" } : {
    toolCalls: [{ id: "r", name: "sandbox_read_file", argumentsJson: JSON.stringify({ path: "log", since_last: true }) }],
  });
  const jobs = new JobRunner({ repos, port, auth, owners, digest, web, timeZone, services, executor, llm, log: silentLog });
  const job = repos.jobs.create({
    title: "watch", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null,
    instructionPrompt: "Read the log", allowedTools: ["sandbox_read_file"], params: {}, createdBy: OWNER_ID,
    requires: [{ tool: "sandbox_read_file", args: { path: "log" } }],
  });
  expect(await jobs.run(job)).toMatchObject({ status: "skipped", outcome: "skipped", facts: { toolCalls: 1, toolErrors: 0 } });
});

test("a member cannot evict the owner's cursor", async () => {
  const { file, runner, services, read } = fixture();
  writeFileSync(file, "entry\n");
  await read();
  const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "333", caps: ["code"] });
  for (let i = 0; i < 205; i++) {
    const name = "log-" + i;
    runner.writeFile(name, "entry\n", member);
    await read({ path: name }, member);
  }
  expect((await read()).unchanged).toBe(true);
  expect((await read({ path: "log-0" }, member)).cursorStart).toBe(0);
  const { settings, db } = services.repos;
  for (let i = 0; i < 130; i++) settings.sandboxCursors(false, String(i)).save("[]");
  expect(db.query("SELECT count(*) AS n FROM kv_settings WHERE key GLOB 'sandbox.read_cursors.member.*'").get()).toEqual({ n: 128 });
  expect((await read()).unchanged).toBe(true);
});

test("corrupt cursor state recovers on a read or explicit reset and warns only once", async () => {
  const { file, services, owner, read } = fixture();
  writeFileSync(file, "entry\n");
  await read();
  const { db, settings } = services.repos;
  const row = db.query<{ key: string }, []>("SELECT key FROM kv_settings WHERE key GLOB 'sandbox.read_cursors*'").get()!;
  const warn = spyOn(owner.log, "warn");
  try {
    for (const cursor_reset of [false, true]) {
      settings.set(row.key, "{broken");
      expect(await read({ cursor_reset })).toMatchObject({ content: "entry\n", cursorStart: 0 });
      expect((await read()).unchanged).toBe(true);
    }
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test("each caller and conversation keeps its own most recent 64 cursors", async () => {
  const { file, owner, read } = fixture();
  writeFileSync(file, "log\n");
  const job = (id: number) => read({}, { ...owner, job: { id: String(id), title: "job" } });
  await read({}, toolCtx(owner.services));
  for (let id = 0; id <= 64; id++) await job(id);
  expect((await read({}, toolCtx(owner.services))).unchanged).toBe(true);
  expect((await job(1)).unchanged).toBe(true);
  expect((await job(0)).cursorStart).toBe(0);
});
