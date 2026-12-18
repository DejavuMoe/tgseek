import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerDirectory } from "../src/auth";
import { t } from "../src/i18n";
import { PlaybookRegistry } from "../src/playbooks";
import { SandboxRunner, type SandboxSettings } from "../src/sandbox/runner";
import { MAX_SNAPSHOTS, SnapshotError } from "../src/sandbox/snapshots";
import { SecretsVault } from "../src/secrets/vault";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/settings";
import { WebAdminServer } from "../src/web-admin";
import { hashBootstrapToken } from "../src/web-admin/auth";
import { freshRepos, TEST_KEY, TEST_KEYS } from "./helpers";

const admin = { username: "admin", password: "correct horse battery" };
const passwordHash = await Bun.password.hash(admin.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function fixture(mode: "admin" | "setup" | "unavailable" = "admin") {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-snapshot-api-"));
  const settings: SandboxSettings = { ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_dm" };
  const runner = new SandboxRunner({ dataDir, settings: () => settings, platform: "darwin" });
  const repos = freshRepos();
  const token = crypto.randomUUID();
  repos.adminAuth.beginSetup(hashBootstrapToken(token));
  if (mode !== "setup") repos.adminAuth.update({ username: admin.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, owners: new OwnerDirectory(repos.owners), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    playbooks: new PlaybookRegistry(), sandbox: mode === "unavailable" ? undefined : runner,
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
  }, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => {
    server.stop();
    repos.db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.port}/api/`;
  const path = base + "sandbox/snapshots";
  expect((await fetch(path)).status).toBe(401);
  const login = await fetch(base + "auth/login", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(mode === "setup" ? { token } : admin),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await login.json() as { csrfToken: string };
  function call(method = "GET", suffix = "", body?: unknown, token = csrfToken, locale = "en") {
    return fetch(path + suffix, {
      method, headers: { cookie, "x-csrf-token": token, "x-tgseek-locale": locale, "content-type": "application/json" }, body: JSON.stringify(body),
    });
  }
  return { call, runner, settings };
}

test("a setup-only session cannot read or change snapshots", async () => {
  const { call } = await fixture("setup");
  expect((await call()).status).toBe(403);
  expect((await call("POST", "", { name: "one" })).status).toBe(403);
  expect((await call("POST", "/one/restore")).status).toBe(403);
  expect((await call("DELETE", "/one")).status).toBe(403);
});

test("admin snapshots enforce CSRF, strict inputs and exact routes", async () => {
  const { call } = await fixture();
  expect((await call("POST", "", { name: "one" }, "wrong")).status).toBe(403);
  expect((await call("POST", "/one/restore", undefined, "wrong")).status).toBe(403);
  expect((await call("DELETE", "/one", undefined, "wrong")).status).toBe(403);
  const tooLong = await call("POST", "", { name: "x".repeat(49) });
  expect(tooLong.status).toBe(400);
  expect(await tooLong.json()).toMatchObject({ code: "INVALID_INPUT", field: "name" });
  for (const body of [{}, { name: "../bad" }, { name: "one", extra: true }, { name: "one", overwrite: 1 }, { name: "one", note: "x".repeat(201) }]) {
    expect((await call("POST", "", body)).status).toBe(400);
  }
  for (const name of ["bad%2Fname", "%E0%A4%A"]) {
    expect((await call("POST", "/" + name + "/restore")).status).toBe(400);
    expect((await call("DELETE", "/" + name)).status).toBe(400);
  }
  expect((await call("POST", "/one/restore/more")).status).toBe(404);
  expect((await call("DELETE", "/one/restore")).status).toBe(404);
  expect((await call("POST", "/one/restore")).status).toBe(404);
  expect((await call("DELETE", "/one")).status).toBe(404);
});

test("snapshot errors use the request language and the typed code, never the model message", async () => {
  const { call, runner } = await fixture();
  const create = spyOn(runner.snapshots, "create");
  cleanup.push(() => create.mockRestore());
  for (const [code, status, key] of [
    ["not_found", 404, "api.sandbox.snapshotNotFound"],
    ["busy", 409, "api.sandbox.snapshotBusy"],
    ["exists", 409, "api.sandbox.snapshotExists"],
    ["limit", 409, "api.sandbox.snapshotLimit"],
    ["cap", 409, "api.sandbox.snapshotCap"],
    ["changed", 409, "api.sandbox.snapshotChanged"],
    ["invalid_name", 400, "api.sandbox.snapshotInvalidName"],
    ["links", 409, "api.sandbox.snapshotLinks"],
    ["incomplete", 409, "api.sandbox.snapshotIncomplete"],
    ["invalid", 400, "api.sandbox.snapshotInvalid"],
  ] as const) {
    for (const locale of ["en", "zh-CN"] as const) {
      create.mockRejectedValueOnce(new SnapshotError("private diagnostic", code));
      const response = await call("POST", "", { name: "one" }, undefined, locale);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        code: "SNAPSHOT_" + code.toUpperCase(), error: t(locale, key, { limit: MAX_SNAPSHOTS }),
      });
    }
  }
});

test("admin snapshots create, overwrite, restore and delete real owner files", async () => {
  const { call, runner } = await fixture();
  const file = join(runner.ensureRoot(), "document");
  writeFileSync(file, "first");
  const created = await call("POST", "", { name: "one", note: "original" });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ snapshot: { name: "one", note: "original", fileCount: 1, sizeBytes: 5 }, totalBytes: 5 });
  const duplicate = await call("POST", "", { name: "one" });
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ code: "SNAPSHOT_EXISTS", error: t("en", "api.sandbox.snapshotExists") });
  writeFileSync(file, "second");
  expect((await call("POST", "", { name: "one", overwrite: true })).status).toBe(201);
  expect(await (await call()).json()).toEqual({
    snapshots: runner.snapshots.list(), totalBytes: 6, maxBytes: runner.tools.maxBytes, maxSnapshots: MAX_SNAPSHOTS, busy: false,
  });
  writeFileSync(file, "third");
  const restored = await call("POST", "/%6Fne/restore");
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({ ok: true, restored: "one" });
  expect(readFileSync(file, "utf8")).toBe("second");
  const removed = await call("DELETE", "/one");
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({ ok: true, totalBytes: 0 });
});

test("admin snapshots report missing runner and shared capacity conflicts", async () => {
  const unavailable = await fixture("unavailable");
  expect((await unavailable.call()).status).toBe(503);
  const { call, runner, settings } = await fixture();
  writeFileSync(join(runner.ensureRoot(), "file"), "data");
  settings.sandboxToolboxMaxGiB = 0;
  expect((await call("POST", "", { name: "full" })).status).toBe(409);
  settings.sandboxToolboxMaxGiB = 1;
  for (let i = 0; i < MAX_SNAPSHOTS; i++) await runner.snapshots.create(String(i));
  expect((await call("POST", "", { name: "extra" })).status).toBe(409);
});

test.skipIf(process.platform === "win32")("a running owner command blocks all snapshot mutations", async () => {
  const { call, runner } = await fixture();
  await runner.snapshots.create("one");
  const command = runner.exec("sleep 1");
  try {
    expect(await (await call()).json()).toMatchObject({ busy: true });
    expect((await call("POST", "", { name: "two" })).status).toBe(409);
    expect((await call("POST", "/one/restore")).status).toBe(409);
    expect((await call("DELETE", "/one")).status).toBe(409);
  } finally {
    await command;
  }
});
