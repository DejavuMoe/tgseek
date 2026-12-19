import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRuntimeSnapshot } from "../src/agent/runtime-snapshot";
import { OwnerDirectory } from "../src/auth";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { SandboxRunner } from "../src/sandbox/runner";
import { Runner } from "../src/scheduler/runner";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { WebAdminServer } from "../src/web-admin";
import { hashBootstrapToken } from "../src/web-admin/auth";
import { freshRepos, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";

const admin = { username: "admin", password: "correct horse battery" };
const passwordHash = await Bun.password.hash(admin.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const day = 86_400_000;
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function fixture(setup = false) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), "tgseek-files-"));
  const base = join(dataDir, "sandbox");
  const repos = freshRepos();
  const runtimeSettings = new RuntimeSettings(repos.settings);
  runtimeSettings.update({ sandboxMode: "owner_dm" });
  const clock = { now: Date.now() };
  const runner = new SandboxRunner({ dataDir, settings: () => runtimeSettings.values, platform: "darwin", now: () => clock.now });
  const token = crypto.randomUUID();
  repos.adminAuth.beginSetup(hashBootstrapToken(token));
  if (!setup) repos.adminAuth.update({ username: admin.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, runtimeSettings, owners: new OwnerDirectory(repos.owners), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    playbooks: new PlaybookRegistry(), sandbox: runner,
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
  }, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => {
    server.stop();
    repos.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:" + server.port + "/api/";
  const login = await fetch(url + "auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(setup ? { token } : admin),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await login.json() as { csrfToken: string };
  function request(path: string, method = "GET", body?: unknown, csrf = csrfToken) {
    return fetch(url + path, {
      method, headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify(body),
    });
  }
  const files = "sandbox/files";
  async function list(query = "") {
    const res = await request(files + query);
    expect(res.status).toBe(200);
    return await res.json() as ReturnType<SandboxRunner["browse"]>;
  }
  function post(action: string, values = {}, csrf?: string) {
    return request(files + "/" + action, "POST", { area: "owner", ...values }, csrf);
  }
  const file = (rel: string) => join(runner.root, rel);
  const write = (rel: string, content = "abc") => {
    const path = file(rel);
    fs.mkdirSync(join(path, ".."), { recursive: true });
    fs.writeFileSync(path, content);
    fs.utimesSync(path, clock.now / 1000, clock.now / 1000);
  };
  return { base, repos, clock, runner, request, post, list, file, write, url: url + files, audit: join(base, ".sandbox-admin-audit.jsonl") };
}

test("settings and owner listing distinguish system, masked, persistent, managed and read-only areas", async () => {
  const { runner, clock, request, list, file, write } = await fixture();
  expect((await list()).summary).toMatchObject({ tmpState: "missing", retentionDays: 7 });
  for (const value of [-1, 366, 1.5]) expect((await request("settings", "PUT", { sandboxTmpRetentionDays: value })).status).toBe(400);
  expect((await request("settings", "PUT", { sandboxTmpRetentionDays: 365 })).status).toBe(200);
  expect(await (await request("settings")).json()).toMatchObject({ settings: { sandboxTmpRetentionDays: 365 } });
  runner.ensureRoot();
  registerSecret("sensitive-name-58831");
  write("sensitive-name-58831");
  write(".gitignore");
  write("tmp/a");
  const root = await list();
  expect(root.summary).toEqual({
    area: "owner", writable: true, tmpState: "managed", retentionDays: 365, dotCount: 3, systemDotCount: 2, totalListed: 5,
    tmpStats: { fileCount: 1, totalBytes: 3, expiredCount: 0, expiredBytes: 0 },
  });
  const entry = (name: string) => root.entries.find(e => e.name === name);
  expect(entry("tmp")).toMatchObject({ tier: "temp", isSystem: false, movable: false, deletable: false, expiresAt: null });
  expect(entry(".tmp")).toMatchObject({ tier: "system", isDot: true, isSystem: true, deletable: false, movable: false });
  expect(entry(".gitignore")).toMatchObject({ tier: "persistent", isDot: true, isSystem: false, deletable: true, movable: true, expiresAt: null });
  expect(root.entries.find(e => e.masked)).toMatchObject({ relPath: null, isSystem: true, tier: "system", deletable: false, movable: false });
  expect(JSON.stringify(root)).not.toContain("sensitive-name-58831");
  const temp = (await list("?path=tmp")).entries[0]!;
  const tempStat = fs.statSync(file("tmp/a"));
  expect(temp).toMatchObject({ relPath: "tmp/a", tier: "temp", movable: true, deletable: true,
    expiresAt: Math.max(Math.round(tempStat.mtimeMs), Math.round(tempStat.ctimeMs), clock.now) + day * 365 });
  expect(temp.etag).toMatch(/^[a-f0-9]{24}$/);
  const all = await list("?area=all&path=owner/tmp");
  expect(all.summary).toMatchObject({ area: "all", writable: false });
  expect(all.entries[0]).toMatchObject({ relPath: "owner/tmp/a", tier: "temp", movable: false, deletable: false });
});

test("all four POST actions enforce login, CSRF, area and strict request bodies", async () => {
  const { post, url } = await fixture();
  for (const action of ["adopt-tmp", "clean-temp", "delete", "move"]) {
    const body = action === "clean-temp" ? { mode: "all" } : action === "delete" ? { paths: ["a"] } :
      action === "move" ? { paths: ["a"], destination: "temp" } : {};
    expect((await fetch(url + "/" + action, { method: "POST" })).status).toBe(401);
    expect((await post(action, body, "wrong")).status).toBe(403);
    expect((await post(action, { ...body, area: "all" })).status).toBe(400);
    expect((await post(action, { ...body, unknown: true })).status).toBe(400);
  }
  expect((await (await fixture(true)).post("adopt-tmp")).status).toBe(403);
});

test("delete validates the entire selection, including hidden descendants, links, duplicates and etags", async () => {
  const { post, runner, file, write, list, base } = await fixture();
  runner.ensureRoot();
  write("good");
  write("dir/.jobs/log");
  fs.symlinkSync(base, file("link"));
  fs.linkSync(file("good"), file("hard"));
  expect((await post("delete", { paths: ["hard"] })).status).toBe(400);
  fs.unlinkSync(file("hard"));
  for (const bad of ["", ".", "..", "../a", "a/../b", "/abs", "C:/abs", "a\\b", "\\\\host", "a\0b", "x\n", "a//b", "@workspace/f",
    "good", "./good", "link", "link/owner/good", ".inbox", ".jobs", ".layout-v2", ".sandbox-meta-v1.json", ".sandbox-admin-audit.jsonl",
    ".sandbox-write-1", ".tmp", ".cache", "tmp", ".secret_key", "toolbox", "snapshots", "scopes", "skills", "dir", "missing"]) {
    expect((await post("delete", { paths: ["good", bad], allowNonEmptyDirs: true })).status).toBe(400);
    expect(fs.readFileSync(file("good"), "utf8")).toBe("abc");
  }
  const expectedEtags = { good: (await list()).entries.find(e => e.name === "good")!.etag };
  write("good", "new version");
  expect((await post("delete", { paths: ["good"], expectedEtags })).status).toBe(409);
  expect(fs.existsSync(file("good"))).toBe(true);
  expect((await post("delete", { paths: [] })).status).toBe(400);
  expect((await post("delete", { paths: Array(101).fill("good") })).status).toBe(400);
});

test("delete handles one file, a batch, empty directories and explicit recursion without traversing links", async () => {
  const { post, runner, file, write, list, base } = await fixture();
  runner.ensureRoot();
  write("one");
  write("two");
  write("tree/sub/data");
  fs.mkdirSync(file("empty"));
  const outside = join(base, "keep");
  fs.writeFileSync(outside, "keep");
  fs.symlinkSync(outside, file("tree/sub/link"));
  const expectedEtags = { one: (await list()).entries.find(e => e.name === "one")!.etag };
  expect(await (await post("delete", { paths: ["one"], expectedEtags })).json()).toEqual({ ok: true, deleted: ["one"], failed: [], freedBytes: 3 });
  expect((await post("delete", { paths: ["two", "empty", "tree"] })).status).toBe(409);
  expect(fs.existsSync(file("two"))).toBe(true);
  expect(await (await post("delete", { paths: ["two", "empty", "tree"], allowNonEmptyDirs: true })).json()).toEqual({
    ok: true, deleted: ["two", "empty", "tree"], failed: [], freedBytes: 6,
  });
  expect(fs.readFileSync(outside, "utf8")).toBe("keep");
  expect(fs.existsSync(file("tree"))).toBe(false);
});

test("missing tmp is created only after preflight and moves refuse linked parents and existing targets", async () => {
  const { runner, file, base, post, list, write } = await fixture();
  runner.ensureRoot();
  fs.rmdirSync(file("tmp"));
  write("source/a");
  expect((await post("move", { paths: ["source/a", "missing"], destination: "temp" })).status).toBe(400);
  expect(fs.existsSync(file("tmp"))).toBe(false);
  expect((await post("move", { paths: ["source/a"], destination: "temp" })).status).toBe(200);
  expect((await list()).summary.tmpState).toBe("managed");
  write("source/a", "keep");
  expect((await post("move", { paths: ["tmp/source/a"], destination: "persistent" })).status).toBe(409);
  expect(fs.readFileSync(file("source/a"), "utf8")).toBe("keep");
  fs.symlinkSync(base, file("tmp/other"));
  write("other/new");
  expect((await post("move", { paths: ["other/new"], destination: "temp" })).status).toBe(400);
  expect(fs.existsSync(join(base, "new"))).toBe(false);
  expect((await post("clean-temp", { mode: "all" })).status).toBe(200);
  expect(fs.readdirSync(file("tmp"))).toEqual([]);
  expect(fs.existsSync(file("other/new"))).toBe(true);
});

test("adoption initializes missing layout and refuses a symlink as tmp", async () => {
  const { runner, file, base, post, list } = await fixture();
  expect((await post("adopt-tmp")).status).toBe(200);
  expect((await list()).summary.tmpState).toBe("managed");
  fs.rmdirSync(file("tmp"));
  fs.symlinkSync(base, file("tmp"));
  expect((await post("adopt-tmp")).status).toBe(400);
  expect(runner.files.managed()).toBe(false);
});

test("over-depth preflight refuses the batch and leaves earlier items intact", async () => {
  const { runner, post, write, file } = await fixture();
  runner.ensureRoot();
  write("a");
  write("deep/" + "d/".repeat(33) + "b");
  expect((await post("delete", { paths: ["a", "deep"], allowNonEmptyDirs: true })).status).toBe(400);
  expect(fs.existsSync(file("a"))).toBe(true);
});

test("scratch guidance is specific to the owner and the live retention period", () => {
  const snapshot = (isOwner: boolean, tmpRetentionDays?: number) => buildRuntimeSnapshot({
    callerIsOwner: isOwner, sandbox: { isOwner, tmpRetentionDays, available: true, networkAllowed: true, timeoutMaxSec: 20, mountEnabled: false },
  });
  expect(snapshot(true, 9)).toContain("Put scratch scripts and intermediate outputs in tmp/ (auto-cleaned after 9 days). Save requested deliverables outside tmp/. Never move the user's existing files into tmp/ without permission.");
  expect(snapshot(false, 9)).not.toContain("auto-cleaned");
  expect(snapshot(true, 0)).not.toContain("auto-cleaned");
  expect(snapshot(true)).not.toContain("auto-cleaned");
});

test("legacy tmp stays unmanaged through initialization and housekeeping until explicit adoption", async () => {
  const { base, runner, clock, list, post, file } = await fixture();
  fs.mkdirSync(join(base, "tmp"), { recursive: true });
  fs.writeFileSync(join(base, "tmp/legacy"), "keep");
  fs.writeFileSync(join(base, "report"), "report");
  runner.ensureRoot();
  clock.now += 10 * day;
  expect((await list()).summary.tmpState).toBe("unmanaged_existing");
  expect((await list("?path=tmp")).entries[0]).toMatchObject({ tier: "persistent", expiresAt: null });
  expect((await post("move", { paths: ["report"], destination: "temp" })).status).toBe(409);
  expect((await post("clean-temp", { mode: "all" })).status).toBe(409);
  expect(await runner.files.pruneTemporary(clock.now)).toEqual({ status: "skipped" });
  expect(await (await post("adopt-tmp")).json()).toEqual({ ok: true, tmpState: "managed", tmpAdoptedAt: clock.now });
  expect((await list("?path=tmp")).entries[0]!.expiresAt).toBe(clock.now + 7 * day);
  expect(fs.readFileSync(file("tmp/legacy"), "utf8")).toBe("keep");
});

test("move never overwrites, preserves directory structure, and renews TTL before expired and all cleanup", async () => {
  const { runner, clock, list, post, file, write, base } = await fixture();
  runner.ensureRoot();
  write("tmp/old/expired");
  write("tmp/conflict", "keep");
  write("conflict");
  write("outputs/old");
  write("tree/sub/old");
  clock.now += 8 * day;
  write("tmp/fresh");
  expect((await post("move", { paths: ["outputs/old", "conflict"], destination: "temp" })).status).toBe(409);
  expect(fs.existsSync(file("outputs/old"))).toBe(true);
  expect(fs.readFileSync(file("tmp/conflict"), "utf8")).toBe("keep");
  expect(await (await post("move", { paths: ["outputs/old", "tree"], destination: "temp" })).json()).toEqual({
    ok: true, moved: [{ from: "outputs/old", to: "tmp/outputs/old" }, { from: "tree", to: "tmp/tree" }], failed: [],
  });
  const movedAt = () => JSON.parse(fs.readFileSync(join(base, ".sandbox-meta-v1.json"), "utf8")).movedAt;
  expect(movedAt()["tmp/outputs/old"]).toBe(clock.now);
  expect((await list("?path=tmp/tree/sub")).entries[0]!.expiresAt).toBe(clock.now + 7 * day);
  expect((await list()).summary.tmpStats).toEqual({ fileCount: 5, totalBytes: 16, expiredCount: 2, expiredBytes: 7 });
  const expired = { mode: "expired", deletedFiles: 2, deletedDirs: 1, freedBytes: 7, ok: true };
  expect(await (await post("clean-temp", { mode: "expired", dryRun: true })).json()).toEqual({ ...expired, dryRun: true });
  expect(fs.existsSync(file("tmp/old/expired"))).toBe(true);
  expect(await (await post("clean-temp", { mode: "expired" })).json()).toEqual({ ...expired, dryRun: false });
  expect(fs.existsSync(file("tmp/old"))).toBe(false);
  expect(fs.existsSync(file("tmp/fresh"))).toBe(true);
  expect(await (await post("move", { paths: ["tmp/outputs/old"], destination: "persistent" })).json()).toEqual({
    ok: true, moved: [{ from: "tmp/outputs/old", to: "outputs/old" }], failed: [],
  });
  expect(movedAt()["tmp/outputs/old"]).toBeUndefined();
  expect(await (await post("clean-temp", { mode: "all" })).json()).toMatchObject({ deletedFiles: 2, deletedDirs: 3, freedBytes: 6 });
  expect(fs.readdirSync(file("tmp"))).toEqual([]);
  expect(movedAt()).toEqual({});
  expect(fs.existsSync(file("outputs/old"))).toBe(true);
});

test("foreground, background and snapshot locks block changes, preview remains available", async () => {
  const { runner, post, write, clock } = await fixture();
  runner.ensureRoot();
  write("keep");
  const busy = async () => {
    expect((await post("delete", { paths: ["keep"] })).status).toBe(409);
    expect((await post("move", { paths: ["keep"], destination: "temp" })).status).toBe(409);
    expect((await post("clean-temp", { mode: "all" })).status).toBe(409);
    expect((await post("clean-temp", { mode: "all", dryRun: true })).status).toBe(200);
    expect((await post("adopt-tmp")).status).toBe(409);
    expect(await runner.files.pruneTemporary(clock.now)).toEqual({ status: "busy" });
  };
  const signal = new AbortController();
  const cmd = runner.exec("sleep 10", { signal: signal.signal }).catch(() => {});
  try { await busy(); } finally { signal.abort(); await cmd; }
  const job = await runner.startJob("sleep 10", { jobId: "job_12345678", timeoutSec: 60 });
  try { await busy(); } finally { job.stop(); await job.done; }
  const pending = runner.snapshots.create("busy");
  expect(await runner.files.pruneTemporary(clock.now)).toEqual({ status: "busy" });
  expect(() => runner.files.delete({ paths: ["keep"] })).toThrow("busy");
  await pending;
});

test("housekeeping respects zero retention, protects runtime dirs and records only counts and hashes", async () => {
  const { runner, clock, request, file, write, repos, audit, base, list, post } = await fixture();
  clock.now -= 10 * day;
  runner.ensureRoot();
  write("tmp/private-report", "secret-content");
  write(".tmp/keep");
  write(".cache/keep");
  const settings = (sandboxTmpRetentionDays: number) => request("settings", "PUT", { sandboxTmpRetentionDays });
  expect((await settings(0)).status).toBe(200);
  expect((await list()).summary.tmpState).toBe("disabled");
  expect((await list("?path=tmp")).entries[0]!.expiresAt).toBeNull();
  expect((await post("clean-temp", { mode: "expired" })).status).toBe(409);
  expect(await runner.files.pruneTemporary(clock.now)).toEqual({ status: "skipped" });
  expect((await settings(7)).status).toBe(200);
  expect(await runner.files.pruneTemporary(Date.now() + 8 * day)).toMatchObject({ status: "pruned", deletedFiles: 1 });
  const daily = new Runner({
    repos, verification: { expireDue: async () => 0 }, pool: { refill: () => undefined }, timeZone: "UTC", log: silentLog,
    pruneTemporary: async () => null,
  });
  expect(daily.housekeeping(clock.now)).toBe(true);
  expect(daily.housekeeping(clock.now)).toBe(false);
  expect(fs.existsSync(file("tmp/private-report"))).toBe(false);
  expect(fs.existsSync(file(".tmp/keep")) && fs.existsSync(file(".cache/keep"))).toBe(true);
  write("private-report", "secret-content");
  expect((await post("delete", { paths: ["private-report"] })).status).toBe(200);
  const raw = fs.readFileSync(audit, "utf8");
  expect(raw).not.toContain("private-report");
  expect(raw).not.toContain("secret-content");
  const records = raw.trim().split("\n").map(row => JSON.parse(row));
  expect(records.map(r => r.outcome)).toEqual(["pending", "success", "pending", "success"]);
  expect(records[1]).toMatchObject({ actor: "scheduler", opId: records[0].opId, deletedCount: 1, freedBytes: 14 });
  expect(records[3]).toMatchObject({ actor: "admin", opId: records[2].opId, deletedCount: 1, freedBytes: 14 });
  expect(records[3].pathHashes[0]).toMatch(/^[0-9a-f]{24}$/);
  expect(JSON.stringify(await list("?area=all"))).not.toContain(".sandbox-");
  for (const path of [".sandbox-admin-audit.jsonl", ".sandbox-meta-v1.json"]) {
    expect(fs.statSync(join(base, path)).mode & 0o777).toBe(0o600);
    expect((await request("sandbox/files/download?area=all&path=" + path)).status).toBe(400);
    await expect(runner.exec("cat ../" + path)).rejects.toThrow("protected");
  }
});

test("temporary TTL uses creation time when mtime was preserved", async () => {
  const { runner, clock, file } = await fixture();
  clock.now = Date.now() - 7.5 * day;
  runner.ensureRoot();
  const createdAt = Date.now();
  fs.writeFileSync(file("tmp/unpacked"), "old mtime");
  fs.utimesSync(file("tmp/unpacked"), (createdAt - 400 * day) / 1000, (createdAt - 400 * day) / 1000);
  clock.now = createdAt + 0.1 * day;
  expect(await runner.files.pruneTemporary(clock.now)).toMatchObject({ status: "pruned", deletedFiles: 0 });
  expect(fs.existsSync(file("tmp/unpacked"))).toBe(true);
  clock.now = createdAt + 15 * day;
  expect(await runner.files.pruneTemporary(clock.now)).toMatchObject({ status: "pruned", deletedFiles: 1 });
  expect(fs.existsSync(file("tmp/unpacked"))).toBe(false);
});

test("temporary cleanup makes bounded progress past the entry cap", async () => {
  const { runner, post, file } = await fixture();
  runner.ensureRoot();
  for (let i = 0; i < 5_001; i++) fs.writeFileSync(file(`tmp/${i}`), "x");
  const first = await (await post("clean-temp", { mode: "all" })).json() as { deletedFiles: number };
  expect(first.deletedFiles).toBe(5_000);
  expect(fs.readdirSync(file("tmp"))).toHaveLength(1);
  const second = await (await post("clean-temp", { mode: "all" })).json() as { deletedFiles: number };
  expect(second.deletedFiles).toBe(1);
  expect(fs.readdirSync(file("tmp"))).toEqual([]);
});

test("audit rotates and a failed pending write refuses mutation", async () => {
  const { runner, audit, post, file, write } = await fixture();
  runner.ensureRoot();
  fs.writeFileSync(audit, "x".repeat(512 * 1024), { mode: 0o600 });
  write("a");
  write("b");
  expect((await post("delete", { paths: ["a"] })).status).toBe(200);
  expect(fs.statSync(audit + ".1").size).toBe(512 * 1024);
  fs.unlinkSync(audit);
  fs.mkdirSync(audit);
  expect((await post("delete", { paths: ["b"] })).status).toBe(500);
  expect(fs.existsSync(file("b"))).toBe(true);
});

test("restore, replacement, corrupt metadata and reset never inherit an old pruning authorization", async () => {
  const { runner, clock, file, write, list, post, base } = await fixture();
  runner.ensureRoot();
  write("tmp/save");
  await runner.snapshots.create("save");
  runner.resetWorkspace();
  expect(runner.files.managed()).toBe(true);
  await runner.snapshots.restore("save");
  clock.now += 10 * day;
  expect((await list()).summary.tmpState).toBe("unmanaged_existing");
  expect(await runner.files.pruneTemporary(clock.now)).toEqual({ status: "skipped" });
  expect(fs.existsSync(file("tmp/save"))).toBe(true);
  expect((await post("adopt-tmp")).status).toBe(200);
  fs.renameSync(file("tmp"), file("old"));
  write("tmp/replacement");
  expect(await runner.files.pruneTemporary(clock.now + 10 * day)).toEqual({ status: "skipped" });
  expect((await post("adopt-tmp")).status).toBe(200);
  fs.writeFileSync(join(base, ".sandbox-meta-v1.json"), "{");
  expect(await runner.files.pruneTemporary(clock.now + 10 * day)).toEqual({ status: "skipped" });
  expect(fs.existsSync(file("tmp/replacement"))).toBe(true);
});
