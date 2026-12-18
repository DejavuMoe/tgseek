import { afterEach, expect, spyOn, test } from "bun:test";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { log, registerSecret } from "../src/logger";
import { SandboxRunner, type SandboxSettings } from "../src/sandbox/runner";
import { GIB } from "../src/sandbox/toolbox";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { createSandboxTools } from "../src/tools/sandbox";
import { freshRepos, GROUP_SCOPE, makePort, makeServices, silentLog, toolCtx } from "./helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-snapshots-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const settings: SandboxSettings = { ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_dm" };
  const runner = new SandboxRunner({ dataDir, settings: () => settings, platform: "darwin" });
  const root = runner.ensureRoot();
  return { runner, root, settings, snapshots: runner.snapshots, store: join(dataDir, "sandbox", "snapshots") };
}

test("round trip preserves transient directories, nested files and the workspace's own manifest", async () => {
  const { snapshots, root, store } = fixture();
  const transient = [".inbox", ".jobs", ".cache"];
  for (const dir of [...transient, "project/.cache"]) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "file"), "old");
  }
  writeFileSync(join(root, ".meta.json"), "orig");
  registerSecret("snapshot-test-sensitive-value");
  const first = await snapshots.create("one", { note: "snapshot-test-sensitive-value" });
  expect(first.note).not.toContain("snapshot-test-sensitive-value");
  expect(first).toMatchObject({ name: "one", sizeBytes: 7, fileCount: 2 });
  expect(snapshots.list()).toEqual([first]);
  expect(existsSync(join(store, "one", ".meta.json"))).toBe(true);
  expect(existsSync(join(root, "snapshots"))).toBe(false);
  for (const dir of transient) writeFileSync(join(root, dir, "file"), "new");
  rmSync(join(root, "project"), { recursive: true });
  writeFileSync(join(root, ".meta.json"), "changed");
  writeFileSync(join(root, "extra"), "new");
  await snapshots.restore("one");
  expect(readFileSync(join(root, "project/.cache/file"), "utf8")).toBe("old");
  expect(readFileSync(join(root, ".meta.json"), "utf8")).toBe("orig");
  expect(existsSync(join(root, "extra"))).toBe(false);
  for (const dir of transient) expect(readFileSync(join(root, dir, "file"), "utf8")).toBe("new");
  await expect(snapshots.create("one")).rejects.toThrow(/exists/);
  await snapshots.create("one", { overwrite: true, note: "replacement" });
  expect(snapshots.list()).toMatchObject([{ note: "replacement" }]);
  await snapshots.delete("one");
  expect(snapshots.list()).toEqual([]);
  await expect(snapshots.restore("one")).rejects.toThrow();
});

test("strict names, notes, count and stale staging cleanup", async () => {
  const { snapshots, store } = fixture();
  for (const name of ["../escape", ".hidden", "UPPER", "two words", "a..b", "a/b", "a\\b", "a".repeat(49), ""]) {
    await expect(snapshots.create(name)).rejects.toThrow(/name/);
    await expect(snapshots.restore(name)).rejects.toThrow(/name/);
    await expect(snapshots.delete(name)).rejects.toThrow(/name/);
  }
  await expect(snapshots.create("ok", { note: "a".repeat(201) })).rejects.toThrow(/note/);
  for (let i = 0; i < 10; i++) await snapshots.create(String(i));
  await expect(snapshots.create("full")).rejects.toThrow(/10/);
  await snapshots.create("0", { overwrite: true });
  mkdirSync(join(store, ".tmp-stale"));
  expect(snapshots.list()).toHaveLength(10);
  expect(existsSync(join(store, ".tmp-stale"))).toBe(false);
});

test("refuses symlinks and leaves the previous snapshot intact", async () => {
  const { snapshots, root, store } = fixture();
  await snapshots.create("safe");
  symlinkSync(tmpdir(), join(root, "outside"), "dir");
  await expect(snapshots.create("safe", { overwrite: true })).rejects.toThrow(/link/);
  expect(snapshots.list()[0]?.fileCount).toBe(0);
  expect(existsSync(join(store, "safe", "payload", "outside"))).toBe(false);
  await snapshots.restore("safe");
  expect(existsSync(join(root, "outside"))).toBe(false);
  expect(existsSync(tmpdir())).toBe(true);
});

test("toolbox totals, cached reads, cap and overwrite credit agree", async () => {
  const { snapshots, runner, root, settings } = fixture();
  const base = (await runner.tools.scan()).totalBytes;
  settings.sandboxToolboxMaxGiB = (base + 6) / GIB;
  writeFileSync(join(root, "file"), "1234");
  await snapshots.create("a");
  expect(await runner.tools.list()).toMatchObject({ snapshotsBytes: 4, totalBytes: base + 4, over: false });
  expect(runner.tools.summary().totalBytes).toBe(base + 4);
  if (process.platform !== "win32") {
    const cap = await runner.exec("echo $TGSEEK_TOOLBOX_MAX_BYTES");
    expect(Number(cap.stdout)).toBe(base + 2);
  }
  expect(() => runner.tools.assertRoom(3)).toThrow();
  await expect(snapshots.create("b")).rejects.toThrow(/cap.*usage/i);
  await snapshots.create("a", { overwrite: true });
  settings.sandboxToolboxMaxGiB = base / GIB;
  expect((await runner.tools.scan()).over).toBe(true);
  expect(runner.tools.overCap()?.total).toBe(base + 4);
  await snapshots.delete("a");
  expect((await runner.tools.list()).totalBytes).toBe(base);
});

test("an abandoned rollback keeps the original files and charges them to the shared cap", async () => {
  const { runner, snapshots, store, settings, root } = fixture();
  const base = (await runner.tools.scan()).totalBytes;
  const old = join(store, ".restore-old-zz");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "original"), Buffer.alloc(5000));
  symlinkSync(root, join(old, "link"), "dir");
  writeFileSync(join(root, "a"), "a");
  expect(snapshots.list()).toEqual([]);
  expect(snapshots.totalBytes).toBe(5000);
  expect((await runner.tools.list()).totalBytes).toBe(base + 5000);
  settings.sandboxToolboxMaxGiB = (base + 5000) / GIB;
  await expect(snapshots.create("full")).rejects.toThrow(/cap/i);
  expect(readFileSync(join(old, "original"))).toHaveLength(5000);
  writeFileSync(join(store, ".replace-BAD"), "xx");
  settings.sandboxToolboxMaxGiB = (base + 5002) / GIB;
  await expect(snapshots.create("still-full")).rejects.toThrow(/cap/i);
});

test("stray entries count toward usage without blocking owner commands, jobs or valid snapshots", async () => {
  const { runner, snapshots, root, store } = fixture();
  writeFileSync(join(root, "a"), "owner");
  const first = await snapshots.create("first");
  mkdirSync(join(store, "stray"));
  writeFileSync(join(store, "stray", "file"), "abc");
  mkdirSync(join(store, "broken"));
  writeFileSync(join(store, "broken", ".meta.json"), "{");
  writeFileSync(join(store, "BAD"), "xx");
  writeFileSync(join(store, "plain"), "y");
  symlinkSync(root, join(store, "external"), "dir");
  const warn = spyOn(log, "warn").mockImplementation(() => {});
  cleanup.push(() => warn.mockRestore());
  expect(snapshots.list()).toEqual([first]);
  expect(warn).toHaveBeenCalled();
  expect(snapshots.totalBytes).toBe(5 + 7);
  expect((await runner.exec("echo ok")).stdout.trim()).toBe("ok");
  const job = await runner.startJob("echo ok", { jobId: "job_11111111", timeoutSec: 60 });
  expect((await job.done).exitCode).toBe(0);
  await expect(snapshots.create("stray", { overwrite: true })).rejects.toThrow();
  await expect(snapshots.restore("broken")).rejects.toThrow();
  await expect(snapshots.delete("broken")).rejects.toThrow();
  await snapshots.create("second");
  await snapshots.delete("first");
  expect(snapshots.list().map(entry => entry.name)).toEqual(["second"]);
  expect(snapshots.totalBytes).toBe(5 + 7);
});

test("interrupted overwrite restores the previous snapshot and rejects tampered payloads", async () => {
  const { snapshots, root, store } = fixture();
  writeFileSync(join(root, "a"), "original");
  const entry = await snapshots.create("before");
  fs.renameSync(join(store, "before"), join(store, ".replace-before"));
  expect(snapshots.list()).toEqual([entry]);
  writeFileSync(join(root, "a"), "current");
  rmSync(join(store, "before", "payload", "a"));
  await expect(snapshots.restore("before")).rejects.toThrow(/Incomplete/);
  expect(readFileSync(join(root, "a"), "utf8")).toBe("current");
});

test.skipIf(process.platform === "win32")("owner commands and jobs exclude snapshot changes in both directions", async () => {
  const { runner, snapshots } = fixture();
  await snapshots.create("old");
  const blocked = async () => {
    await expect(snapshots.create("new")).rejects.toThrow(/busy/);
    await expect(snapshots.restore("old")).rejects.toThrow(/busy/);
    await expect(snapshots.delete("old")).rejects.toThrow(/busy/);
  };
  const command = runner.exec("sleep 1");
  await blocked();
  await command;
  const starting = runner.startJob("sleep 1", { jobId: "job_aabbccdd", timeoutSec: 60 });
  await blocked();
  const job = await starting;
  await blocked();
  await job.done;
  const saving = snapshots.create("new");
  expect(() => runner.writeFile("x", "x")).toThrow();
  await expect(runner.exec("true")).rejects.toThrow();
  await saving;
});

test("a failed restore after one replacement rolls back every original entry", async () => {
  const { root, snapshots } = fixture();
  for (const file of ["a", "b"]) writeFileSync(join(root, file), "old");
  await snapshots.create("before");
  for (const file of ["a", "b", "c"]) writeFileSync(join(root, file), "current");
  const rename = fs.renameSync;
  let installed = 0;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (dirname(String(to)) === root && ++installed === 2) throw new Error("injected failure");
    rename(from, to);
  });
  try {
    await expect(snapshots.restore("before")).rejects.toThrow("injected failure");
  } finally {
    spy.mockRestore();
  }
  for (const file of ["a", "b", "c"]) expect(readFileSync(join(root, file), "utf8")).toBe("current");
});

test("owner tool is mutating and limited to eligible live and background turns", async () => {
  const { runner, settings } = fixture();
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const tools = createSandboxTools(runner);
  const name = "sandbox_snapshot";
  expect(tools.find(t => t.name === name)?.readOnly).toBe(false);
  const executor = new ToolExecutor(tools, silentLog);
  const services = makeServices(repos, makePort(repos).port, { tools: executor });
  const owner = toolCtx(services);
  const group = toolCtx(services, { scopeKey: GROUP_SCOPE });
  const call = { id: "c", name, argumentsJson: JSON.stringify({ action: "create", name: "one" }) };
  for (const ctx of [group, toolCtx(services, { isOwner: false, callerId: "member", caps: ["code"] }),
    { ...owner, job: { id: "id", title: "job" } }, { ...owner, goalId: "goal" }, { ...owner, untrustedInput: true }]) {
    expect(executor.visibleNames(ctx)).not.toContain(name);
    expect((await executor.execute(call, ctx)).isError).toBe(true);
  }
  expect((await executor.execute(call, owner)).isError).toBe(false);
  expect(executor.visibleNames({ ...owner, backgroundTaskId: "bg" })).toContain(name);
  settings.sandboxMode = "owner_anywhere";
  expect(executor.visibleNames(group)).toContain(name);
  settings.sandboxMode = "off";
  expect(executor.visibleNames(owner)).not.toContain(name);
});
