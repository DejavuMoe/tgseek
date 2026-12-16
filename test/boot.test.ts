import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_VERSION, DB_FILE_NAME } from "../src/config";
import { closeDatabase, openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, MIGRATIONS } from "../src/db/migrations";

/**
 * The real entrypoint, started as a child process on an empty data directory:
 * no channel, no model provider, nothing in the environment but the five
 * supported variables.
 */

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const TOKEN_RE = /ADMIN_AUTH_TOKEN: (\S+)/g;
const dirs: string[] = [];
const children: Array<ReturnType<typeof Bun.spawn>> = [];

afterAll(() => {
  for (const child of children) child.kill();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}

function envFor(dataDir: string, port: number): Record<string, string> {
  // Only what the process needs to run at all, plus the supported configuration.
  const base: Record<string, string> = {};
  for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const value = process.env[name];
    if (value !== undefined) base[name] = value;
  }
  return { ...base, DATA_DIR: dataDir, ADMIN_WEB_BIND: "127.0.0.1", ADMIN_WEB_PORT: String(port), TZ: "UTC" };
}

/** Runs the entrypoint with a flag to completion. */
async function run(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn([process.execPath, "run", ENTRY, ...args], { env, stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const stdout = await new Response(child.stdout as ReadableStream).text();
  return { code: await child.exited, stdout };
}

/** Starts the service and waits until the console answers. */
async function start(env: Record<string, string>, port: number) {
  const child = Bun.spawn([process.execPath, "run", ENTRY], { env, stdout: "pipe", stderr: "pipe" });
  children.push(child);
  let stdout = "";
  const pump = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) stdout += decoder.decode(chunk, { stream: true });
  })();
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      if ((await fetch(`${base}/api/healthz`, { signal: AbortSignal.timeout(1000) })).ok) {
        ready = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await Bun.sleep(100);
  }
  if (!ready) {
    child.kill();
    await pump.catch(() => undefined);
    throw new Error(`tgseek did not start (exit ${child.exitCode}):\n${stdout}`);
  }
  // "tgseek ready" follows the listener; give the remaining startup steps a moment to log.
  const logged = Date.now() + 5_000;
  while (!stdout.includes("tgseek ready") && Date.now() < logged) await Bun.sleep(50);
  return {
    base,
    output: () => stdout,
    async stop(): Promise<number> {
      child.kill("SIGTERM");
      const code = await child.exited;
      await pump.catch(() => undefined);
      return code;
    },
  };
}

test("the real service upgrades v0.5.9 (schema 5) and preserves stored settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-upgrade-"));
  dirs.push(dir);
  const dbPath = join(dir, DB_FILE_NAME);
  const old = openDatabase(dbPath);
  try {
    for (const migration of MIGRATIONS.slice(0, 5)) old.run(migration.sql);
    old.run("PRAGMA user_version = 5");
    old.run("INSERT INTO kv_settings (key, value, updated_at) VALUES ('upgrade_fixture', 'kept', 1)");
  } finally {
    closeDatabase(old);
  }
  const port = await freePort();
  const service = await start(envFor(dir, port), port);
  await service.stop();
  const upgraded = openDatabase(dbPath);
  try {
    expect(currentSchemaVersion(upgraded)).toBe(LATEST_SCHEMA_VERSION);
    expect(upgraded.query("SELECT value FROM kv_settings WHERE key = 'upgrade_fixture'").get()).toEqual({ value: "kept" });
    expect(upgraded.query("SELECT count(*) AS n FROM reminders").get()).toEqual({ n: 0 });
  } finally {
    closeDatabase(upgraded);
  }
}, 40_000);

test("v0.6.5 to today: real boot upgrades schema 10 to the latest without losing earlier work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-upgrade-"));
  dirs.push(dir);
  const path = join(dir, DB_FILE_NAME);
  const old = openDatabase(path);
  const fixtures = [
    ["skills", "id = 'sort-report'", { files_json: "{}" }],
    ["lessons", "id = 31", { corrected_count: 0, praised_count: 0, subject_version: "" }],
    ["turn_outcomes", "turn_id = 'report'", { run_kind: "live", creator_user_id: null, creator_origin: "", feedback_counted: 0 }],
    ["episodes", "id = 42", {}],
    ["kv_settings", "key = 'defaultLocale'", {}],
  ] as const;
  const snapshot = (db: typeof old) => fixtures.map(([table, where]) =>
    db.query<Record<string, unknown>, []>(`SELECT * FROM ${table} WHERE ${where}`).get()!);
  let before;
  try {
    for (const migration of MIGRATIONS.slice(0, 10)) {
      old.run(migration.sql);
      migration.apply?.(old);
      old.run(`PRAGMA user_version = ${migration.version}`);
    }
    expect(currentSchemaVersion(old)).toBe(10);
    const now = Date.now();
    old.run(`
      INSERT INTO skills (id, name, description, content_md, updated_at)
        VALUES ('sort-report', 'sort-report', 'Sort rows', '# Sort rows', ${now});
      INSERT INTO lessons (id, kind, scope_key, text, origin, use_count, created_at, updated_at)
        VALUES (31, 'chat', 'alpha:chat:g1', 'Sort reports by date.', 'owner', 4, ${now}, ${now});
      INSERT INTO turn_outcomes (turn_id, scope_key, lane_key, caller_id, tool_calls, feedback, lessons_json, started_at, ended_at)
        VALUES ('report', 'alpha:chat:g1', 'lane', '9002', 3, 1, '[31]', ${now}, ${now});
      INSERT INTO episodes (id, scope_key, lane_key, caller_id, title, result, started_at, ended_at, created_at)
        VALUES (42, 'alpha:chat:g1', 'lane', '9002', 'Monthly report', 'Sorted rows', ${now}, ${now}, ${now});
      INSERT INTO kv_settings (key, value, updated_at) VALUES ('defaultLocale', '"en"', ${now});
    `);
    before = snapshot(old);
    for (const row of before) expect(row).not.toBeNull();
  } finally {
    closeDatabase(old);
  }
  const port = await freePort();
  const env = envFor(dir, port);
  const service = await start(env, port);
  expect((await run(["--healthcheck"], env)).code).toBe(0);
  const code = await service.stop();
  if (process.platform !== "win32") {
    expect(code).toBe(0);
    expect(service.output()).toContain("shutdown complete");
  }
  const upgraded = openDatabase(path);
  try {
    expect(currentSchemaVersion(upgraded)).toBe(LATEST_SCHEMA_VERSION);
    // v12: the new columns are there and empty.
    expect(upgraded.query("SELECT count(*) AS n FROM sandbox_runs WHERE changes_json <> '{}'").get()).toEqual({ n: 0 });
    expect(upgraded.query("SELECT count(*) AS n FROM goals WHERE settings_json <> '{}'").get()).toEqual({ n: 0 });
    expect(snapshot(upgraded)).toEqual(fixtures.map(([, , defaults], i) => ({ ...before[i], ...defaults })));
    for (const table of ["durable_tasks", "sandbox_runs", "episode_embeddings", "lesson_embeddings"]) {
      expect(upgraded.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
  } finally {
    closeDatabase(upgraded);
  }
}, 40_000);

const tokensIn = (text: string) => [...text.matchAll(TOKEN_RE)].map((m) => m[1]!);

describe("process entrypoint", () => {
  test("--version prints the version and touches nothing", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tgseek-boot-")), "data");
    dirs.push(join(dir, ".."));
    const out = await run(["--version"], envFor(dir, 1));
    expect(out.code).toBe(0);
    expect(out.stdout.trim()).toStartWith(APP_VERSION);
    expect(existsSync(dir)).toBe(false);
  });

  test("an invalid environment stops the start with a readable error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-boot-"));
    dirs.push(dir);
    const out = await run([], { ...envFor(dir, 1), ADMIN_WEB_PORT: "not-a-port" });
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("ADMIN_WEB_PORT");
    expect(tokensIn(out.stdout)).toEqual([]);
  });

  test(
    "first boot with zero channels and providers: banner once, console up, forced setup, restart silent, --reset-admin",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "tgseek-boot-"));
      dirs.push(dir);
      const port = await freePort();
      const env = envFor(dir, port);

      // The liveness probe fails while nothing is running.
      expect((await run(["--healthcheck"], env)).code).toBe(1);

      // ---- first boot ---------------------------------------------------------
      const first = await start(env, port);
      const tokens = tokensIn(first.output());
      expect(tokens).toHaveLength(1);
      const token = tokens[0]!;
      expect(token.length).toBeGreaterThanOrEqual(32);
      expect(first.output()).toContain("tgseek ready");
      expect(first.output()).toContain('"channels":0');
      expect(first.output()).toContain('"providers":0');

      // The token is printed in the banner only: no JSON log line carries it.
      const logLines = first.output().split("\n").filter((line) => line.startsWith("{"));
      expect(logLines.length).toBeGreaterThan(3);
      expect(logLines.some((line) => line.includes(token))).toBe(false);

      // Key file and database were created inside DATA_DIR.
      const keyfile = join(dir, ".secret_key");
      expect(readFileSync(keyfile, "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
      if (process.platform !== "win32") expect(statSync(keyfile).mode & 0o777).toBe(0o600);
      expect(existsSync(join(dir, "tgseek.sqlite"))).toBe(true);

      expect(await (await fetch(`${first.base}/api/healthz`)).json()).toEqual({ ok: true, version: APP_VERSION, setupRequired: true });
      expect((await run(["--healthcheck"], env)).code).toBe(0);

      // Nothing but the health endpoint is open without a session.
      expect((await fetch(`${first.base}/api/settings`)).status).toBe(401);
      expect((await fetch(`${first.base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "wrong-token" }) })).status).toBe(401);

      // The token signs in to a setup-only session: everything else answers 403 ADMIN_SETUP_REQUIRED.
      const login = await fetch(`${first.base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
      expect(login.status).toBe(200);
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      expect(cookie).toContain("=");
      const blocked = await fetch(`${first.base}/api/settings`, { headers: { cookie } });
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toEqual({ error: "ADMIN_SETUP_REQUIRED", code: "ADMIN_SETUP_REQUIRED" });
      expect((await fetch(`${first.base}/api/auth/me`, { headers: { cookie } })).status).toBe(200);

      const exit = await first.stop();
      // PID 1 behaviour: SIGTERM is a clean shutdown (Windows has no SIGTERM; the process is simply ended there).
      if (process.platform !== "win32") {
        expect(exit).toBe(0);
        expect(first.output()).toContain("shutdown complete");
      }

      // ---- restart ------------------------------------------------------------
      const second = await start(env, port);
      expect(tokensIn(second.output())).toEqual([]);
      expect(second.output()).not.toContain(token);
      expect(await (await fetch(`${second.base}/api/healthz`)).json()).toMatchObject({ ok: true, setupRequired: true });
      await second.stop();

      // ---- --reset-admin ------------------------------------------------------
      const reset = await run(["--reset-admin"], env);
      expect(reset.code).toBe(0);
      const fresh = tokensIn(reset.stdout);
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).not.toBe(token);

      const third = await start(env, port);
      expect(tokensIn(third.output())).toEqual([]);
      const post = (body: object) => fetch(`${third.base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post({ token })).status).toBe(401); // the old token is gone
      expect((await post({ token: fresh[0] })).status).toBe(200);
      await third.stop();
    },
    90_000,
  );
});
