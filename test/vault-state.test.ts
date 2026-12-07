import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { openDatabase } from "../src/db/client";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, migrate } from "../src/db/migrations";
import type { Repos } from "../src/db/repo";
import type { CommitSuccessInput } from "../src/db/repo/task-states";
import { redact } from "../src/logger";
import { PrivacyGuard } from "../src/privacy";
import { scopeFromKey } from "../src/scope";
import { SecretsVault, SecretVaultError } from "../src/secrets";
import { ToolExecutor } from "../src/tools/executor";
import { createSecretManageTool } from "../src/tools/secrets";
import type { ToolContext } from "../src/tools/types";
import { freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const encryptionKey = "unit-test-vault-key";
const input = { name: "test-pat", kind: "github_pat_ro", value: "fixture credential 9349 🔐", allowedPlaybooks: ["watch"] };
let repos: Repos;

beforeEach(() => { repos = freshRepos(); });
afterEach(() => { repos.db.close(); });

test("v7 preserves v6 jobs and creates the vault and task tables", () => {
  const db = openDatabase(":memory:");
  try {
    for (const migration of MIGRATIONS.filter((m) => m.version <= 6)) db.run(migration.sql);
    db.run("PRAGMA user_version = 6");
    db.run(`INSERT INTO scheduled_jobs
      (id, scope_key, job_kind, instruction_prompt, allowed_tools_json, target_chat_id, created_by, created_at, state_json)
      VALUES ('old', 'dm:1', 'agent', 'keep', '[]', 1, 1, 0, '{"old":true}')`);
    expect(migrate(db)).toEqual({ from: 6, to: LATEST_SCHEMA_VERSION });
    expect(db.query("SELECT id, playbook_id, state_json FROM scheduled_jobs").all())
      .toEqual([{ id: "old", playbook_id: null, state_json: '{"old":true}' }]);
    expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('secrets', 'task_states', 'task_runs') ORDER BY name").all())
      .toEqual([{ name: "secrets" }, { name: "task_runs" }, { name: "task_states" }]);
    expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
  } finally {
    db.close();
  }
});

test("vault key is optional and is read from the environment", () => {
  const env = { TG_BOT_TOKEN: "12345:abcdefghijklmnopqrst", OWNER_TG_ID: "1" };
  expect(loadConfig(env).secrets.encryptionKey).toBeUndefined();
  expect(loadConfig({ ...env, SECRET_ENCRYPTION_KEY: " " }).secrets.encryptionKey).toBeUndefined();
  expect(loadConfig({ ...env, SECRET_ENCRYPTION_KEY: encryptionKey }).secrets.encryptionKey).toBe(encryptionKey);
});

describe("SecretsVault", () => {
  test("encrypts, round-trips Unicode, and uses a fresh 96-bit IV on every write", () => {
    const vault = new SecretsVault(repos.secrets, { encryptionKey });
    expect(vault.configured).toBe(true);
    const saved = vault.set(input);
    const original = repos.secrets.get(input.name)!;
    expect(Buffer.from(original.iv, "base64")).toHaveLength(12);
    expect(original.ciphertext).not.toContain(input.value);
    expect(vault.list()).toEqual([{ name: input.name, kind: input.kind, allowedPlaybooks: ["watch"], updatedAt: saved.updatedAt }]);
    const updated = vault.set(input);
    const current = repos.secrets.get(input.name)!;
    expect(current.iv).not.toBe(original.iv);
    expect(current.ciphertext).not.toBe(original.ciphertext);
    expect(Object.keys(updated).sort()).toEqual(["allowedPlaybooks", "kind", "name", "updatedAt"]);
    expect(vault.resolveForPlaybook(input.name, "watch"))
      .toEqual({ name: input.name, kind: input.kind, value: input.value });
  });

  test("restricts access to the explicit allowlist and denies malformed allowlists", () => {
    const vault = new SecretsVault(repos.secrets, { encryptionKey });
    vault.set(input);
    expect(() => vault.resolveForPlaybook(input.name, "other")).toThrow(SecretVaultError);
    expect(() => vault.resolveForPlaybook("missing", "watch")).toThrow("Secret not found");
    vault.set({ ...input, allowedPlaybooks: [] });
    expect(() => vault.resolveForPlaybook(input.name, "watch")).toThrow(SecretVaultError);
    vault.set({ ...input, allowedPlaybooks: ["*"] });
    expect(vault.resolveForPlaybook(input.name, "other").value).toBe(input.value);
    repos.db.run("UPDATE secrets SET allowed_playbooks_json = ?", ['["*", null]']);
    expect(() => vault.resolveForPlaybook(input.name, "other")).toThrow(SecretVaultError);
  });

  test("rejects both a wrong master key and an envelope moved to another name or kind", () => {
    const vault = new SecretsVault(repos.secrets, { encryptionKey });
    vault.set(input);
    const wrong = new SecretsVault(repos.secrets, { encryptionKey: "different-key" });
    expect(() => wrong.resolveForPlaybook(input.name, "watch")).toThrow(SecretVaultError);
    const envelope = repos.secrets.get(input.name)!;
    vault.set({ ...input, name: "other-pat" });
    repos.secrets.upsert({ ...envelope, name: "other-pat" });
    expect(() => vault.resolveForPlaybook("other-pat", "watch")).toThrow("Could not decrypt");
    repos.secrets.upsert({ ...envelope, kind: "http_bearer_ro" });
    expect(() => vault.resolveForPlaybook(input.name, "watch")).toThrow("Could not decrypt");
  });

  test("requires the key for plaintext operations and rejects invalid writes", () => {
    const unconfigured = new SecretsVault(repos.secrets);
    expect(unconfigured.configured).toBe(false);
    expect(unconfigured.preloadRedaction()).toEqual({ loaded: 0, failed: 0 });
    expect(() => unconfigured.set(input)).toThrow(SecretVaultError);
    expect(() => unconfigured.resolveForPlaybook(input.name, "watch")).toThrow("SECRET_ENCRYPTION_KEY");
    const configured = new SecretsVault(repos.secrets, { encryptionKey });
    expect(() => configured.set({ ...input, name: "Bad:Name" })).toThrow(SecretVaultError);
    expect(() => configured.set({ ...input, value: "" })).toThrow(SecretVaultError);
    expect(configured.list()).toEqual([]);
    configured.set(input);
    expect(unconfigured.preloadRedaction()).toEqual({ loaded: 0, failed: 1 });
  });

  test("registers plaintext on writes, resolves, and preload despite a corrupt neighboring row", () => {
    const seen: string[] = [];
    const privacy = new PrivacyGuard({ ownerId: OWNER_ID, log: silentLog, detectPublicIp: false });
    const vault = new SecretsVault(repos.secrets, { encryptionKey, privacy, onSecretPlaintext: (value) => seen.push(value) });
    const other = { ...input, name: "another-pat", value: "another fixture credential" };
    vault.set(input);
    vault.set(other);
    expect(seen.splice(0)).toEqual([input.value, other.value]);
    expect(redact(input.value)).not.toContain(input.value);
    expect(privacy.size).toBe(2);
    vault.resolveForPlaybook(input.name, "watch");
    expect(seen.splice(0)).toEqual([input.value]);
    expect(vault.preloadRedaction()).toEqual({ loaded: 2, failed: 0 });
    expect(seen.splice(0)).toEqual([other.value, input.value]);
    repos.db.run("UPDATE secrets SET auth_tag = '' WHERE name = ?", [other.name]);
    expect(vault.preloadRedaction()).toEqual({ loaded: 1, failed: 1 });
    expect(seen).toEqual([input.value]);
  });
});

function createJob() {
  return repos.jobs.create({
    title: "Watch", scopeKey: `dm:${OWNER_ID}`, jobKind: "playbook", playbookId: "watch",
    cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "", allowedTools: [], params: {},
    targetChatId: OWNER_ID, createdBy: OWNER_ID,
  });
}

function success(jobId: string, time: number): CommitSuccessInput {
  return {
    jobId, playbookId: "watch", schemaVersion: 2, nextState: { baseline: time }, lastSuccessfulRunAt: time,
    run: { status: "success", startedAt: time - 1, finishedAt: time, summary: "sent", coverageGaps: [] },
  };
}

describe("TaskStatesRepo", () => {
  test("isolates states and runs for jobs using the same playbook and snapshots prior state", () => {
    const first = createJob();
    const second = createJob();
    expect(first.playbookId).toBe("watch");
    expect(repos.jobs.update(second.id, { playbookId: "watch" })?.playbookId).toBe("watch");
    const states = repos.taskStates;
    states.commitSuccess(success(first.id, 10));
    expect(states.getState(second.id)).toBeNull();
    states.commitSuccess(success(second.id, 20));
    states.commitSuccess(success(first.id, 30));
    expect(states.getState(first.id)).toMatchObject({ schemaVersion: 2, state: { baseline: 30 }, lastSuccessfulRunAt: 30 });
    expect(states.getState(second.id)?.state).toEqual({ baseline: 20 });
    expect(states.listRuns(first.id).map((run) => [run.finishedAt, run.prevState])).toEqual([[30, { baseline: 10 }], [10, null]]);
    expect(states.listRuns(second.id, 1).map((run) => run.finishedAt)).toEqual([20]);
  });

  test("rolls back state if the run insert fails", () => {
    const { id } = createJob();
    const states = repos.taskStates;
    const first = success(id, 10);
    first.run.id = "duplicate";
    states.commitSuccess(first);
    expect(() => states.commitSuccess({ ...first, nextState: { baseline: 20 }, lastSuccessfulRunAt: 20 })).toThrow();
    expect(states.getState(id)).toMatchObject({ state: { baseline: 10 }, lastSuccessfulRunAt: 10 });
    expect(states.listRuns(id)).toHaveLength(1);
  });

  test("failure and skip keep the baseline and its timestamps, with audited coverage gaps", () => {
    const { id } = createJob();
    const states = repos.taskStates;
    states.commitSuccess(success(id, 10));
    const baseline = states.getState(id);
    states.recordFailure({ jobId: id, startedAt: 20, finishedAt: 21, error: "403", coverageGaps: [{ code: "auth" }] });
    states.recordSkipped({ jobId: id, startedAt: 30, finishedAt: 31, summary: "busy" });
    expect(states.getState(id)).toEqual(baseline);
    expect(states.listRuns(id).map((r) => r.status)).toEqual(["skipped", "failed", "success"]);
    expect(states.listRuns(id)[1]).toMatchObject({ error: "403", coverageGaps: [{ code: "auth" }] });
    expect(states.pruneRuns(21)).toBe(1);
    expect(states.resetState(id)).toBe(true);
    expect(states.getState(id)).toBeNull();
    expect(states.listRuns(id)).toHaveLength(2);
  });

  test("handles corrupt state and cascades deletion only for the removed job", () => {
    const first = createJob();
    const second = createJob();
    const states = repos.taskStates;
    states.commitSuccess(success(first.id, 10));
    states.commitSuccess(success(second.id, 20));
    repos.db.run("UPDATE task_states SET state_json = '{' WHERE job_id = ?", [first.id]);
    expect(states.getState(first.id)?.state).toEqual({});
    expect(repos.jobs.delete(first.id)).toBe(true);
    expect(states.getState(first.id)).toBeNull();
    expect(states.listRuns(first.id)).toEqual([]);
    expect(states.getState(second.id)?.state).toEqual({ baseline: 20 });
    expect(states.listRuns(second.id)).toHaveLength(1);
    expect(() => states.commitSuccess(success(first.id, 30))).toThrow();
  });
});

test("sys_secret_manage enforces owner DM and returns only write outcomes or metadata", async () => {
  const vault = new SecretsVault(repos.secrets, { encryptionKey });
  const tool = createSecretManageTool(vault);
  const executor = new ToolExecutor([tool], silentLog);
  const ctx: ToolContext = {
    caller: { id: OWNER_ID, displayName: "owner", caps: new Set(["system"]), isOwner: true },
    scope: scopeFromKey(`dm:${OWNER_ID}`), isOwnerDm: true, chatTitle: "owner",
    services: makeServices(repos, makePort(repos).port), log: silentLog,
  };
  const run = (args: object, context = ctx) => executor.execute({ id: "call", name: tool.name, argumentsJson: JSON.stringify(args) }, context);
  const set = { action: "set", ...input };
  expect(executor.getVisibleTools(ctx)).toHaveLength(1);
  expect((await run(set, { ...ctx, isOwnerDm: false })).isError).toBe(true);
  expect((await run(set, { ...ctx, scope: scopeFromKey(`chat:${GROUP_ID}`) })).isError).toBe(true);
  expect((await run(set, { ...ctx, caller: { ...ctx.caller, caps: new Set() } })).isError).toBe(true);
  expect((await run(set, { ...ctx, job: { id: "job", title: "Watch" } })).isError).toBe(true);
  expect(vault.list()).toEqual([]);
  const saved = await run(set);
  expect(saved.isError).toBe(false);
  const encrypted = repos.secrets.get(input.name)!;
  expect(encrypted.ciphertext).not.toBe(input.value);
  const metadata = { name: input.name, kind: input.kind, allowedPlaybooks: input.allowedPlaybooks, updatedAt: encrypted.updatedAt };
  expect(JSON.parse(saved.content)).toEqual(metadata);
  expect(JSON.parse((await run({ action: "list" })).content)).toEqual([metadata]);
  expect(JSON.parse((await run({ action: "delete", name: input.name })).content)).toEqual({ deleted: true });
  expect(repos.secrets.get(input.name)).toBeNull();
});
