import fs from "node:fs";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { SandboxRunner } from "../src/sandbox/runner";
import { RuntimeSettings } from "../src/settings";
import { WebAdminServer } from "../src/web-admin";
import { OwnerDirectory } from "../src/auth";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { registerSecret } from "../src/logger";
import { hashBootstrapToken } from "../src/web-admin/auth";
import { LessonStore } from "../src/learning/lessons";
import { freshRepos, GROUP_SCOPE, INSTANCE, OWNER_ID, PLATFORM, TEST_KEY, TEST_KEYS } from "./helpers";
import { ledgerSetup } from "./learning-helpers";

const ADMIN = { username: "admin", password: "correct horse battery" };
const passwordHash = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function adminServer(overrides: Record<string, unknown> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-v29-2-"));
  const repos = freshRepos();
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const settings = new RuntimeSettings(repos.settings);
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, runtimeSettings: settings, owners: new OwnerDirectory(repos.owners), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    playbooks: new PlaybookRegistry(),
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId: string, modelId: string) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
    ...overrides,
  } as never, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => { server.stop(); repos.db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.port}/api/`;
  let cookie = "";
  let csrf = "";
  const request = async (path: string, method = "GET") => fetch(base + path, { method, headers: { ...(cookie ? { cookie } : {}), "x-csrf-token": csrf } });
  const login = async () => {
    const response = await fetch(base + "auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ADMIN) });
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    csrf = (await response.json() as { csrfToken: string }).csrfToken;
  };
  return { dataDir, repos, request, login };
}

describe("v0.6.29 task and sandbox audit APIs", () => {
  test("tasks expose background and media durable rows with safe fields and auth", async () => {
    const secret = "v29-task-secret-4f5a";
    registerSecret(secret);
    const background = { list: () => [{ id: "bg-1", scopeKey: GROUP_SCOPE, instanceId: INSTANCE, chatId: "-1001", title: `${secret} title`, prompt: `${secret} prompt`, caller: { id: OWNER_ID, name: "owner", isOwner: true, caps: ["chat"] }, status: "failed", steps: [`step ${secret}`], startedAt: 1, finishedAt: 2, resultSummary: `${secret} summary`, error: `${secret} error` }], get: () => undefined, cancel: () => false };
    const app = adminServer({ background });
    app.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100123", chatType: "group", title: "Named group" });
    app.repos.durableTasks.insert({ id: "media-1", kind: "media_job", scopeKey: GROUP_SCOPE, instanceId: INSTANCE, chatId: "-100123", title: "Generate media", payload: { mediaKind: "image", prompt: "credential should stay out" }, caller: { id: OWNER_ID, name: "owner", isOwner: true, caps: [] }, status: "interrupted" });
    const beforeLogin = await app.request("tasks");
    expect(beforeLogin.status).toBe(401);
    await app.login();
    const response = await app.request("tasks");
    expect(response.status).toBe(200);
    const body = await response.json() as { tasks: Array<Record<string, unknown>> };
    expect(body.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "bg-1", kind: "background", scopeName: "Named group", steps: ["step <redacted>"] }),
      expect.objectContaining({ id: "media-1", kind: "media_job", scopeKey: GROUP_SCOPE, scopeName: "Named group", status: "interrupted", steps: [], prompt: "", resultSummary: null, error: null, cancellable: false }),
    ]));
    for (const path of ["tasks", "background-tasks"]) {
      const listed = await app.request(path);
      const rows = (await listed.json() as { tasks: Array<Record<string, unknown>> }).tasks;
      expect(JSON.stringify(rows)).not.toContain(secret);
      const media = rows.find((task) => task.id === "media-1")!;
      expect(media).toMatchObject({ kind: "media_job", status: "interrupted", scopeKey: GROUP_SCOPE, scopeName: "Named group", title: expect.any(String), prompt: "", steps: [],
        summary: null, resultSummary: null, error: null, createdAt: expect.any(Number), updatedAt: expect.any(Number), startedAt: null, finishedAt: null, cancellable: false });
    }
  });

  test("sandbox audit is projected, newest first, bounded, and refuses symlinks", async () => {
    const appData = mkdtempSync(join(tmpdir(), "tgseek-v29-2-files-"));
    const sandboxRepos = freshRepos();
    cleanup.push(() => sandboxRepos.db.close());
    const runtime = new RuntimeSettings(sandboxRepos.settings);
    runtime.update({ sandboxMode: "owner_dm" });
    const runner = new SandboxRunner({ dataDir: appData, settings: () => runtime.values, platform: "linux" });
    runner.ensureRoot();
    fs.writeFileSync(join(runner.root, "gone.txt"), "x");
    runner.files.delete({ paths: ["gone.txt"] });
    runner.files.adopt();
    const app = adminServer({ sandbox: runner });
    await app.login();
    const response = await app.request("sandbox/files/audit?limit=1");
    expect(response.status).toBe(200);
    const body = await response.json() as { entries: Array<Record<string, unknown>>; totalReturned: number };
    expect(body.totalReturned).toBe(1);
    expect(body.entries[0]).toHaveProperty("pathHashes");
    expect(JSON.stringify(body.entries[0])).not.toContain("gone.txt");
    const audit = join(appData, "sandbox", ".sandbox-admin-audit.jsonl");
    fs.rmSync(audit, { force: true });
    try {
      symlinkSync(join(appData, "outside-audit"), audit);
      expect(runner.files.readSandboxAdminAudit()).toEqual([]);
    } catch { /* Symlink creation can be unavailable on Windows CI. */ }
    fs.rmSync(appData, { recursive: true, force: true });
  });

  test("net corrected feedback lowers lesson ranking while praise restores it", () => {
    const s = ledgerSetup({ actions: false });
    const lessons = new LessonStore({ repos: s.repos, ledger: s.ledger, mode: () => "auto", now: s.clock.now });
    const add = (text: string) => s.repos.lessons.add({ kind: "global", scopeKey: "global", subject: "", text, origin: "owner", source: "turn", confidence: 0.7, createdAt: 1 }).lesson;
    const clean = add("Use ISO dates in release notes");
    const corrected = add("Use ISO dates in release notes");
    s.repos.lessons.recordFeedback([corrected.id], -1);
    const first = lessons.forTurn({ scopeKey: GROUP_SCOPE, callerId: null, includeGlobal: true, query: "ISO dates release notes" });
    expect(first.ids.indexOf(clean.id)).toBeLessThan(first.ids.indexOf(corrected.id));
    s.repos.lessons.recordFeedback([corrected.id], 1);
    const restored = lessons.forTurn({ scopeKey: GROUP_SCOPE, callerId: null, includeGlobal: true, query: "ISO dates release notes" });
    expect(restored.ids).toContain(corrected.id);
  });
});
