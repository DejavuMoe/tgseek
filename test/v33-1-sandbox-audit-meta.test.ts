import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerDirectory } from "../src/auth";
import { PlaybookRegistry } from "../src/playbooks";
import { SandboxRunner } from "../src/sandbox/runner";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { WebAdminServer } from "../src/web-admin";
import { freshRepos, TEST_KEY, TEST_KEYS } from "./helpers";

const ADMIN = { username: "admin", password: "correct horse battery" };
const passwordHash = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const DAY = 86_400_000;
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-v33-1-files-"));
  const repos = freshRepos();
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const settings = new RuntimeSettings(repos.settings);
  settings.update({ sandboxMode: "owner_dm" });
  const clock = { now: Date.now() };
  const runner = new SandboxRunner({ dataDir, settings: () => settings.values, platform: "linux", now: () => clock.now });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, runtimeSettings: settings, owners: new OwnerDirectory(repos.owners), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    playbooks: new PlaybookRegistry(), sandbox: runner,
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId: string, modelId: string) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
  }, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => { server.stop(); repos.db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.port}/api/`;
  let cookie = "";
  let csrf = "";
  const request = (path: string) => fetch(base + path, { headers: { ...(cookie ? { cookie } : {}), "x-csrf-token": csrf } });
  const login = async () => {
    const response = await fetch(base + "auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ADMIN) });
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    csrf = (await response.json() as { csrfToken: string }).csrfToken;
  };
  const file = (rel: string) => join(runner.root, rel);
  const write = (rel: string, content = "abc") => {
    const path = file(rel);
    fs.mkdirSync(join(path, ".."), { recursive: true });
    fs.writeFileSync(path, content);
    fs.utimesSync(path, clock.now / 1000, clock.now / 1000);
  };
  return { clock, runner, request, login, write, audit: join(dataDir, "sandbox", ".sandbox-admin-audit.jsonl") };
}

test("sandbox file audit records bounded operation metadata and projects legacy rows safely", async () => {
  const app = await fixture();
  app.runner.ensureRoot();
  app.runner.files.adopt();

  app.write("move-temp-secret.txt", "temp");
  app.runner.files.move({ paths: ["move-temp-secret.txt"], destination: "temp" });
  app.runner.files.move({ paths: ["tmp/move-temp-secret.txt"], destination: "persistent" });

  app.write("expired-secret.txt", "expired");
  app.runner.files.move({ paths: ["expired-secret.txt"], destination: "temp" });
  app.clock.now += 8 * DAY;
  app.runner.files.clean({ mode: "expired" });
  app.write("all-secret.txt", "all");
  app.runner.files.move({ paths: ["all-secret.txt"], destination: "temp" });
  app.runner.files.clean({ mode: "all" });

  app.write("delete-secret.txt", "del");
  app.runner.files.delete({ paths: ["delete-secret.txt"] });

  const legacy = { opId: "legacy", ts: 1, actor: "admin", action: "move", area: "owner", count: 1, pathHashes: [] as string[], outcome: "success" };
  const invalidMove = { ...legacy, opId: "invalid-move", phase: "x", destination: "../secret", cleanMode: "evil", movedCount: 99 };
  const invalidClean = { ...legacy, opId: "invalid-clean", action: "clean-temp", phase: "x", destination: "../secret", cleanMode: "evil" };
  fs.appendFileSync(app.audit, [legacy, invalidMove, invalidClean].map(row => JSON.stringify(row) + "\n").join(""));

  const rows = app.runner.files.readSandboxAdminAudit(200);
  const operation = (action: string) => rows.filter(row => row.action === action);
  const pair = (action: string, extra: Record<string, unknown> = {}) => {
    const found = operation(action).filter(row => row.opId !== "legacy" && !String(row.opId).startsWith("invalid"));
    expect(found).toHaveLength(2);
    expect(new Set(found.map(row => row.opId)).size).toBe(1);
    expect(found.map(row => row.phase).sort()).toEqual(["end", "start"]);
    expect(found).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "start", outcome: "pending", movedCount: 0, deletedCount: 0, freedBytes: 0, ...extra }),
      expect.objectContaining({ phase: "end", outcome: "success", ...extra }),
    ]));
    return found;
  };

  const moves = rows.filter(row => row.action === "move" && row.opId !== "legacy" && !String(row.opId).startsWith("invalid"));
  expect(moves).toHaveLength(8);
  for (const [destination, count] of [["temp", 6], ["persistent", 2]] as const) {
    const found = moves.filter(row => row.destination === destination);
    expect(found).toHaveLength(count);
    expect(found.filter(row => row.phase === "start")).toHaveLength(count / 2);
    expect(found.filter(row => row.phase === "end")).toHaveLength(count / 2);
    expect(found.filter(row => row.movedCount === 0)).toHaveLength(count / 2);
    expect(found.filter(row => row.movedCount === 1)).toHaveLength(count / 2);
    expect(found.every(row => row.cleanMode === "")).toBe(true);
  }
  expect(operation("clean-temp")).toEqual(expect.arrayContaining([
    expect.objectContaining({ phase: "start", outcome: "pending", movedCount: 0, destination: "", cleanMode: "expired" }),
    expect.objectContaining({ phase: "end", outcome: "success", deletedCount: 1, freedBytes: 7, movedCount: 0, destination: "", cleanMode: "expired" }),
    expect.objectContaining({ phase: "start", outcome: "pending", movedCount: 0, destination: "", cleanMode: "all" }),
    expect.objectContaining({ phase: "end", outcome: "success", deletedCount: 1, freedBytes: 3, movedCount: 0, destination: "", cleanMode: "all" }),
  ]));
  for (const action of ["delete", "adopt-tmp"]) {
    pair(action, { destination: "", cleanMode: "", movedCount: 0 });
  }

  const legacyRow = rows.find(row => row.opId === "legacy")!;
  expect(legacyRow).toMatchObject({ phase: "", movedCount: 0, destination: "", cleanMode: "" });
  expect(rows.find(row => row.opId === "invalid-move")).toMatchObject({ phase: "", movedCount: 99, destination: "", cleanMode: "" });
  expect(rows.find(row => row.opId === "invalid-clean")).toMatchObject({ phase: "", movedCount: 0, destination: "", cleanMode: "" });

  const raw = fs.readFileSync(app.audit, "utf8");
  expect(raw).not.toContain("move-temp-secret.txt");
  expect(raw).not.toContain("expired-secret.txt");
  expect(raw).not.toContain("all-secret.txt");
  await app.login();
  const response = await app.request("sandbox/files/audit?limit=200");
  expect(response.status).toBe(200);
  const body = await response.json() as { entries: Array<Record<string, unknown>>; totalReturned: number };
  expect(body.totalReturned).toBe(rows.length);
  expect(JSON.stringify(body)).not.toMatch(/(?:move-temp|expired|all|delete)-secret\.txt/);
  expect(body.entries.find(row => row.opId === "invalid-move")).toMatchObject({ phase: "", destination: "", cleanMode: "" });
});

test("sandbox file audit endpoint remains admin-only", async () => {
  const app = await fixture();
  expect((await app.request("sandbox/files/audit")).status).toBe(401);
});
