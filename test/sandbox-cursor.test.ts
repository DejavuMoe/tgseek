import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDatabase, type Db } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { redact, registerSecret } from "../src/logger";
import { SANDBOX_READ_PAGE_BYTES, SandboxRunner } from "../src/sandbox/runner";
import { RuntimeSettings } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { createSandboxTools } from "../src/tools/sandbox";
import { addOwner, GROUP_SCOPE, makePort, makeServices, silentLog, toolCtx } from "./helpers";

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
    return { runner, file, services, owner, read, call, restart: start };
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
  writeFileSync(file, "new");
  expect(await read()).toMatchObject({ cursorReset: true, reason: "file_shrank", cursorStart: 0, content: "new" });
  renameSync(file, file + ".old");
  writeFileSync(file, "replacement");
  expect(await read()).toMatchObject({ cursorReset: true, reason: "file_replaced", cursorStart: 0, content: "replacement" });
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
  writeFileSync(file, "owner");
  runner.writeFile("other", "separate");
  expect(await read({ path: "other" })).toMatchObject({ cursorStart: 0, cursorNext: 8 });
  for (const ctx of [owner, toolCtx(services), toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "222" }),
    { ...owner, turn: { threadId: "1" } }, { ...owner, turn: { threadId: "2" } },
    { ...owner, job: { id: "a", title: "job" } }, { ...owner, job: { id: "b", title: "job" } },
    { ...owner, goalId: "a" }, { ...owner, backgroundTaskId: "a" }]) {
    expect(await read({}, ctx)).toMatchObject({ cursorStart: 0, content: "owner" });
    expect(await read({}, ctx)).toMatchObject({ cursorStart: 5, unchanged: true });
  }
  const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "333", caps: ["code"] });
  runner.writeFile("log", "member", member);
  expect(await read({}, member)).toMatchObject({ cursorStart: 0, content: "member" });
  for (const path of ["@workspace/log", "../owner/log"]) expect((await call({ path }, member)).isError).toBe(true);
});

test("cursor storage evicts the oldest of more than 200 entries", async () => {
  const { file, owner, read } = fixture();
  writeFileSync(file, "log");
  const job = (id: number) => read({}, { ...owner, job: { id: String(id), title: "job" } });
  for (let id = 0; id <= 200; id++) await job(id);
  expect((await job(1)).unchanged).toBe(true);
  expect((await job(0)).cursorStart).toBe(0);
});
