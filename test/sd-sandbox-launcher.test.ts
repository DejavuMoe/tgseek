import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { detectArtifactMedia } from "../src/sandbox/artifact";
import { SandboxJobManager } from "../src/sandbox/jobs";
import { SandboxRunner, SANDBOX_CODE_DISK_BYTES, type SandboxActor } from "../src/sandbox/runner";
import { removeTree } from "../src/sandbox/skill-scripts";
import { CLI_FOOTER, hasPendingPackageTransaction, readDebState, readManifest, reapStaleLock, runCli, withToolboxLock } from "../src/sandbox/tgseek-pkg";
import { ToolboxError, ToolboxManager } from "../src/sandbox/toolbox";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/settings";
import { scopeFromKey } from "../src/scope";
import { buildRepo, haveSigningTools, makeKey, tempDir, type DebSpec, type Repo } from "./deb-repo";
import { freshRepos, GROUP_SCOPE, makePort, silentLog } from "./helpers";

const root = tempDir("sd-sandbox-");
const fresh = () => fs.mkdtempSync(join(root.dir, "case-"));
const launcher = join(root.dir, "exec");
const linux = process.platform === "linux";
const owner: SandboxActor = { scope: scopeFromKey(GROUP_SCOPE), isOwnerDm: false, caller: { isOwner: true, id: "123", caps: new Set() } };
const job = { jobId: "job_12345678", timeoutSec: 30 };
function runner(dataDir = fresh(), exe = launcher, script = () => "") {
  return new SandboxRunner({ dataDir, launcher: exe, settings: () => ({ ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_anywhere" }),
    skillScripts: () => [{ id: "demo", files: { "a.sh": script() } }] });
}
beforeAll(() => {
  if (linux) {
    const cc = Bun.spawnSync(["cc", "-Wall", "-Wextra", "-Werror", "-O2", "-o", launcher, "src/sandbox/exec-linux.c"]);
    if (!cc.success) throw new Error(cc.stderr.toString());
  }
});
afterAll(() => removeTree(root.dir));

describe.skipIf(!linux || !haveSigningTools())("signed packages", () => {
  let repo: Repo;
  const pkg = (name: string, version = "1", extra: Partial<DebSpec> = {}): DebSpec =>
    ({ name, version, files: [{ path: "usr/lib/" + name, content: version }], ...extra });
  beforeAll(() => {
    repo = buildRepo(fresh(), { suite: "testing", key: makeKey(root.dir, "sandbox test"), packages: [
      pkg("slow"), pkg("fast"), pkg("dep"), pkg("app", "1", { depends: "dep" }),
      pkg("dep-aged", "1"), pkg("dep-aged", "2"), pkg("app-pinned", "1", { depends: "dep-aged (= 1)" }),
      pkg("impl", "1", { provides: "virt (= 1)" }), pkg("impl", "2", { provides: "virt (= 2)" }),
      pkg("consumer", "1", { depends: "virt (= 1)" }),
    ] });
  }, 60000);
  function env(box: string, mirror = repo.url) {
    return { PATH: process.env.PATH, TGSEEK_TOOLBOX: box, TGSEEK_DEB_MIRROR: mirror, TGSEEK_DEB_SUITES: "testing",
      TGSEEK_DEB_KEYRING: repo.keyring, TGSEEK_DEB_CACHE: fresh(), TGSEEK_DEB_STATUS: "/dev/null",
      TGSEEK_DEB_ARCH: "amd64", TGSEEK_DEB_EXTRACTOR: "js" };
  }
  async function run(box: string, ...args: string[]) {
    expect(await runCli(args, env(box), { out() {}, err: console.error })).toBe(0);
  }
  test("SD-05 reverse download order across helper processes", async () => {
    const r = runner();
    r.ensureRoot();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const file = new URL(req.url).pathname;
      if (file.endsWith(repo.files.debs.slow!)) { ready.resolve(); await release.promise; }
      const data = Bun.file(join(repo.dir, file));
      return await data.exists() ? new Response(data) : new Response(null, { status: 404 });
    } });
    const install = (name: string) => Bun.spawn([join(r.toolbox, "bin/tgseek-pkg"), "install", name],
      { env: env(r.toolbox, server.url.origin), stderr: "inherit" }).exited;
    const slow = install("slow");
    try {
      await Promise.race([ready.promise, slow.then(() => { throw Error("early exit"); })]);
      expect(await install("fast")).toBe(0);
      release.resolve();
      expect(await slow).toBe(0);
      expect(Object.keys(readDebState(r.toolbox)).sort()).toEqual(["fast", "slow"]);
      expect(readManifest(r.toolbox).entries.map(e => e.name).sort()).toEqual(["fast", "slow"]);
    } finally { release.resolve(); server.stop(true); }
  }, 15000);

  test("SD-06 failure publishing installed.json restores payload and metadata", async () => {
    const box = fresh();
    await run(box, "install", "dep");
    const before = readManifest(box);
    const state = readDebState(box);
    const source = fs.readFileSync("src/sandbox/tgseek-pkg.ts", "utf8").replace("renameSync,", "renameSync as rename,");
    const helper = join(fresh(), "fail.ts");
    fs.writeFileSync(helper, source + `
let fail = true;
function renameSync(a, b) {
  if (fail && b === process.env.TGSEEK_TOOLBOX + "/deb/installed.json") {
    fail = false;
    throw Error("injected state failure");
  }
  rename(a,b);
}
` + CLI_FOOTER);
    const result = Bun.spawnSync([process.execPath, helper, "install", "app"], { env: env(box) });
    expect(result.stderr.toString()).toContain("injected state failure");
    expect(fs.existsSync(join(box, "usr/lib/app"))).toBe(false);
    expect(readDebState(box)).toEqual(state);
    expect(readManifest(box)).toEqual(before);

    fs.writeFileSync(join(box, "usr/lib/dep"), "prior content");
    const reinstall = Bun.spawnSync([process.execPath, helper, "install", "--reinstall", "dep"], { env: env(box) });
    expect(reinstall.stderr.toString()).toContain("injected state failure");
    expect(fs.readFileSync(join(box, "usr/lib/dep"), "utf8")).toBe("prior content");
    expect(readManifest(box)).toEqual(before);
    expect(readDebState(box)).toEqual(state);

    // A killed remover cannot run finally. The next helper must acquire the abandoned lock and replay the journal.
    await run(box, "install", "app");
    const warnings: string[] = [];
    const manager = new ToolboxManager({ toolbox: box, maxBytes: () => 10 * 1024 ** 3, log: { warn: (m) => warnings.push(m) } });
    await manager.scan();
    const installed = readManifest(box);
    const graph = readDebState(box);
    fs.writeFileSync(helper, fs.readFileSync(helper, "utf8").replace('throw Error("injected state failure")', "process.exit(77)"));
    expect(Bun.spawnSync([process.execPath, helper, "remove", "app"], { env: env(box) }).exitCode).toBe(77);
    expect(hasPendingPackageTransaction(box)).toBe(true);
    // Unconfined ToolboxManager must never replay, delete, or overwrite over a pending transaction.
    await manager.scan();
    manager.noteUse("app");
    await Bun.sleep(20);
    await expect(manager.remove("deb:app")).rejects.toMatchObject({ code: "busy", message: expect.stringContaining("tgseek-pkg") });
    expect(fs.existsSync(join(box, "deb/.transaction/pending"))).toBe(true);
    expect(warnings.some(w => w.includes("pending package transaction"))).toBe(true);
    // Running tgseek-pkg itself still replays and recovers cleanly.
    await run(box, "list");
    expect(hasPendingPackageTransaction(box)).toBe(false);
    expect(readManifest(box)).toEqual(installed);
    expect(readDebState(box)).toEqual(graph);
    expect(fs.readFileSync(join(box, "usr/lib/app"), "utf8")).toBe("1");
    await manager.scan();
  });
  test("SD-19 only qualifying provider versions", async () => {
    const box = fresh();
    await run(box, "install", "consumer");
    expect(readDebState(box).impl?.version).toBe("1");
  });
  test("SD-20 promote an automatic dependency except in dry run", async () => {
    const box = fresh();
    await run(box, "install", "app");
    await run(box, "install", "--dry-run", "dep");
    expect(readDebState(box).dep?.explicit).toBe(false);
    await run(box, "install", "dep");
    expect(readDebState(box).dep?.explicit).toBe(true);
    expect(readManifest(box).entries.find(e => e.name === "dep")?.auto).toBeFalsy();
    await run(box, "remove", "app");
    await run(box, "autoremove");
    expect(fs.existsSync(join(box, "usr/lib/dep"))).toBe(true);
  });
  test("SD-20 promote older automatic dependency when archive has newer version", async () => {
    const box = fresh();
    await run(box, "install", "app-pinned");
    expect(readDebState(box)["dep-aged"]).toMatchObject({ version: "1", explicit: false });
    await run(box, "install", "--dry-run", "dep-aged");
    expect(readDebState(box)["dep-aged"]?.explicit).toBe(false);
    expect(readManifest(box).entries.find(e => e.name === "dep-aged")?.auto).toBe(true);
    await run(box, "install", "dep-aged");
    expect(readDebState(box)["dep-aged"]).toMatchObject({ version: "1", explicit: true });
    expect(readManifest(box).entries.find(e => e.name === "dep-aged")?.auto).toBeFalsy();
    await run(box, "remove", "app-pinned");
    await run(box, "autoremove");
    expect(fs.existsSync(join(box, "usr/lib/dep-aged"))).toBe(true);
    expect(readDebState(box)["dep-aged"]?.explicit).toBe(true);
  });
});

test("ToolboxManager never replays, deletes or follows a planted deb/.transaction journal", async () => {
  const box = fresh();
  const warnings: string[] = [];
  const manager = new ToolboxManager({ toolbox: box, maxBytes: () => 10 * 1024 ** 3, log: { warn: (m) => warnings.push(m) } });
  manager.ensure();
  fs.writeFileSync(join(box, "bin/probe-tool"), "#!/bin/sh\n", { mode: 0o755 });
  fs.mkdirSync(join(box, "usr/lib"), { recursive: true });
  fs.writeFileSync(join(box, "usr/lib/victim"), "keep");
  await manager.scan();
  const manifestBefore = fs.readFileSync(join(box, "manifest.json"), "utf8");

  // Plant a pending transaction journal that would delete usr/lib/victim if replayed.
  const txDir = join(box, "deb/.transaction");
  fs.mkdirSync(txDir, { recursive: true });
  fs.writeFileSync(join(txDir, "pending"), JSON.stringify({ saved: [], added: ["usr/lib/victim"] }));
  expect(hasPendingPackageTransaction(box)).toBe(true);

  await manager.scan();
  manager.noteUse("probe-tool --flag");
  await Bun.sleep(20);
  await expect(manager.remove("binary:probe-tool")).rejects.toBeInstanceOf(ToolboxError);
  await expect(manager.remove("binary:probe-tool")).rejects.toMatchObject({ code: "busy", message: expect.stringContaining("tgseek-pkg") });
  expect(fs.existsSync(join(txDir, "pending"))).toBe(true);
  expect(fs.readFileSync(join(box, "usr/lib/victim"), "utf8")).toBe("keep");
  expect(fs.readFileSync(join(box, "manifest.json"), "utf8")).toBe(manifestBefore);
  expect(warnings.some(w => w.includes("pending package transaction"))).toBe(true);

  if (linux) {
    // Also verify a symlink planted as deb/.transaction is never followed or deleted.
    fs.rmSync(txDir, { recursive: true, force: true });
    const outside = fresh();
    fs.writeFileSync(join(outside, "secret"), "untouched");
    fs.symlinkSync(outside, txDir);
    expect(hasPendingPackageTransaction(box)).toBe(true);
    await manager.scan();
    await expect(manager.remove("binary:probe-tool")).rejects.toMatchObject({ code: "busy" });
    expect(fs.lstatSync(txDir).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(join(outside, "secret"), "utf8")).toBe("untouched");
  }
});

test("non-Linux stale exclusive lock reaps dead PIDs and keeps live ones", async () => {
  const dir = fresh();
  const lock = join(dir, ".lock-exclusive");
  fs.writeFileSync(lock, JSON.stringify({ pid: 99999999, createdAt: Date.now() }) + "\n");
  expect(reapStaleLock(lock)).toBe(true);
  expect(fs.existsSync(lock)).toBe(false);

  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n");
  expect(reapStaleLock(lock)).toBe(false);
  expect(fs.existsSync(lock)).toBe(true);

  fs.writeFileSync(lock, "");
  const st = fs.statSync(lock);
  expect(reapStaleLock(lock, st.mtimeMs + 100)).toBe(false);
  expect(reapStaleLock(lock, st.mtimeMs + 5_000)).toBe(true);
  expect(fs.existsSync(lock)).toBe(false);

  if (!linux) {
    const box = fresh();
    fs.mkdirSync(join(box, "deb"), { recursive: true });
    fs.writeFileSync(join(box, "deb/.lock-exclusive"), JSON.stringify({ pid: 99999999, createdAt: Date.now() }) + "\n");
    expect(await withToolboxLock(box, () => "recovered", { recover: false })).toBe("recovered");
    expect(fs.existsSync(join(box, "deb/.lock-exclusive"))).toBe(false);
  }
});

test.skipIf(!linux)("SD-21 preserve replacement and regular binaries", async () => {
  const r = runner();
  r.ensureRoot();
  for (const name of ["aaa", "bbb"]) {
    const dir = join(r.toolbox, "lib/node_modules", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1", bin: { common: "cli", plain: "cli" } }));
    fs.writeFileSync(join(dir, "cli"), name);
  }
  fs.symlinkSync("../lib/node_modules/bbb/cli", join(r.toolbox, "bin/common"));
  fs.writeFileSync(join(r.toolbox, "bin/plain"), "other");
  await r.tools.scan();
  await r.tools.remove("npm:aaa");
  expect(fs.readFileSync(join(r.toolbox, "bin/common"), "utf8")).toBe("bbb");
  expect(fs.readFileSync(join(r.toolbox, "bin/plain"), "utf8")).toBe("other");
});

test("SD-18 restart after each move rolls back, committed swap stays", () => {
  for (let step = 1; step <= 5; step++) {
    const data = fresh();
    const dir = runner(data).ensureRoot();
    const stage = join(data, "sandbox/snapshots/.restore");
    for (const name of ["old", "next"]) fs.mkdirSync(join(stage, name), { recursive: true });
    for (const name of [".jobs", ".inbox", ".cache"]) {
      fs.mkdirSync(join(dir, name), { recursive: true });
      fs.writeFileSync(join(dir, name, "keep"), "yes");
    }
    for (const name of ["a", "b"]) {
      fs.writeFileSync(join(dir, name), "old");
      fs.writeFileSync(join(stage, "next", name), "new");
    }
    fs.renameSync(join(dir, "a"), join(stage, "old/a"));
    if (step >= 2) fs.renameSync(join(dir, "b"), join(stage, "old/b"));
    if (step >= 3) {
      fs.writeFileSync(join(stage, "installing"), "");
      fs.renameSync(join(stage, "next/a"), join(dir, "a"));
    }
    if (step >= 4) fs.renameSync(join(stage, "next/b"), join(dir, "b"));
    if (step >= 5) fs.writeFileSync(join(stage, "committed"), "");
    const next = runner(data);
    next.snapshots.list();
    for (const name of ["a", "b"]) expect(next.readFile(name).content).toBe(step === 5 ? "new" : "old");
    for (const name of [".jobs", ".inbox", ".cache"]) expect(fs.existsSync(join(dir, name, "keep"))).toBe(true);
  }
});

test.skipIf(!linux)("SD-22 job log ENOSPC differs from child exit", async () => {
  const wrapper = join(fresh(), "full");
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec "' + launcher + '" "$@" >/dev/full\n', { mode: 0o755 });
  const r = runner(fresh(), wrapper);
  const result = await (await r.startJob("echo data", job)).done;
  expect(result.notice).toMatch(/log.*failed/i);
  expect(result.notice).not.toContain("tgseek-limit-");
  expect(result.exitCode).toBeNull();
  expect((await (await runner().startJob("exit 125", job)).done).exitCode).toBe(125);
});

test.skipIf(!linux)("job mode preserves redacted launcher setup diagnostics in log and notice", async () => {
  const wrapper = join(fresh(), "fail-setup");
  fs.writeFileSync(wrapper, '#!/bin/sh\nprintf "Sandbox requires Linux Landlock: Operation not supported (CUSTOM_TOKEN_98765)\\n%s limit=memory\\n" "$TGSEEK_SANDBOX_REPORT" >&2\nexit 125\n', { mode: 0o755 });
  const r = new SandboxRunner({
    dataDir: fresh(),
    launcher: wrapper,
    settings: () => ({ ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_anywhere" }),
    scrub: (s) => s.replaceAll("CUSTOM_TOKEN_98765", "[REDACTED]"),
  });
  const result = await (await r.startJob("echo data", job)).done;
  expect(result.exitCode).toBe(125);
  expect(result.limitExceeded).toBe("memory");
  expect(result.notice).toContain("Sandbox requires Linux Landlock: Operation not supported ([REDACTED])");
  expect(result.notice).not.toContain("CUSTOM_TOKEN_98765");
  expect(result.notice).not.toContain("tgseek-limit-");
  const log = r.jobLog(job.jobId, 4096, 4096);
  expect(log?.head).toContain("Sandbox requires Linux Landlock: Operation not supported ([REDACTED])");
  expect(log?.head).not.toContain("CUSTOM_TOKEN_98765");
  expect(log?.head).not.toContain("tgseek-limit-");
});

async function waitForFile(file: string) {
  const end = Date.now() + 5000;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw Error("missing " + file);
    await Bun.sleep(10);
  }
}
const gate = "touch started; while [ ! -e go ]; do sleep 0.02; done";
test.skipIf(!linux)("SD-23 short overlapping job invalidates attribution", async () => {
  const r = runner();
  const foreground = r.exec(gate);
  await waitForFile(join(r.root, "started"));
  const handle = await r.startJob("touch job-file", job);
  expect((await handle.done).exitCode).toBe(0);
  fs.writeFileSync(join(r.root, "go"), "");
  expect((await foreground).changes?.unknown).toBe(true);
}, 10000);
test.skipIf(!linux)("SD-24 refresh preserves pinned scripts", async () => {
  let text = "old";
  const r = runner(fresh(), launcher, () => text);
  const read = 'cat "$TGSEEK_SKILLS_DIR/demo/a.sh"';
  const handle = await r.startJob(gate + "; " + read, job, owner);
  await waitForFile(join(r.root, "started"));
  text = "new";
  expect((await r.exec(read, {}, owner)).stdout).toContain("new");
  fs.writeFileSync(join(r.root, "go"), "");
  expect((await handle.done).exitCode).toBe(0);
  expect(r.jobLog(job.jobId, 100, 0)?.head).toContain("old");
}, 10000);

test("SD-26 other callers cannot crowd out group jobs", () => {
  const repos = freshRepos();
  try {
    const tasks = repos.durableTasks;
    const jobs = new SandboxJobManager({ runner: runner(), tasks, port: makePort(repos).port, log: silentLog });
    for (let i = 0; i < 102; i++) tasks.insert({ id: "job_" + String(i).padStart(8, "0"), kind: "sandbox_job",
      scopeKey: GROUP_SCOPE, instanceId: "test", chatId: "1", title: "job", payload: {},
      caller: { id: i ? "other" : "123", name: "", isOwner: true, caps: [] } });
    expect(jobs.list(owner).map(j => j.id)).toEqual(["job_00000000"]);
    expect(jobs.list()).toHaveLength(20);
  } finally { repos.db.close(); }
});
test.skipIf(!linux)("SD-27 duplicate upload needs zero quota", () => {
  const member: SandboxActor = { ...owner, caller: { id: "42", caps: new Set(["code"]), isOwner: false } };
  const r = runner();
  const bytes = Buffer.alloc(1024 * 1024);
  const name = r.stageUpload("same", bytes, member);
  const file = join(r.ensureRoot(member), "large");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, SANDBOX_CODE_DISK_BYTES - bytes.length - 32768);
  expect(r.stageUpload("same", bytes, member)).toBe(name);
  expect(() => r.stageUpload("different", bytes, member)).toThrow(/quota/);
});
test.skipIf(!linux)("SD-28 multibyte names leave room for collision suffixes", () => {
  const r = runner();
  const name = "文".repeat(100) + ".txt";
  for (const n of [1, 2]) {
    const file = r.stageUpload(name, Buffer.from([n])).split("/").pop()!;
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(255);
    expect(file).toEndWith(".txt");
  }
});
test.skipIf(!linux)("SD-29 live deleted suffix and genuinely unlinked descriptor", async () => {
  const r = runner();
  const file = join(r.ensureRoot(), "unlinked");
  const cc = Bun.spawnSync(["cc", "-x", "c", "-", "-o", file], { stdin: Buffer.from(`
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
int main(void) {
  int fd = open("gone", O_CREAT | O_WRONLY, 0600);
  if (fd < 0 || unlink("gone")) return 1;
  return fchmod(fd, 0600) == -1 && errno == ENOENT ? 0 : 2;
}
`) });
  expect(cc.success).toBe(true);
  const result = await r.exec("set -e; f='report (deleted)'; touch \"$f\"; chmod 600 \"$f\"; touch -t 200001010000 \"$f\"; ./unlinked");
  expect(result.exitCode).toBe(0);
  expect(fs.statSync(join(r.root, "report (deleted)")).mode & 0o777).toBe(0o600);
});
test("SD-31 BMFF dispatch", () => {
  const media = (brand: string) => detectArtifactMedia("x.mp4", Buffer.from("0000ftyp" + brand));
  for (const brand of ["avif", "avis"]) expect(media(brand)).toEqual({ kind: "document", mime: "image/avif" });
  expect(media("xxxx").kind).toBe("document");
  expect(media("isom").kind).toBe("video");
});
test("SD-32 prototype keys are not MIME types", () => {
  expect(detectArtifactMedia("x.constructor", new Uint8Array()).mime).toBe("application/octet-stream");
});
