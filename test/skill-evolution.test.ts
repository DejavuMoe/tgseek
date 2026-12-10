import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, migrate, MIGRATIONS } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import { ActionTokenStore } from "../src/format/action-tokens";
import { errorText } from "../src/i18n";
import { scopeFromKey } from "../src/scope";
import { DEFAULT_RUNTIME_SETTINGS, RuntimeSettings } from "../src/settings";
import { SkillManager, type SkillLearningMode } from "../src/skills/manager";
import { createSkillTools, registerSkillActions, SKILL_ACTION_APPROVE, SKILL_ACTION_REVERT } from "../src/tools/skills";
import { ToolExecutor } from "../src/tools/executor";
import { handleAgentApi } from "../src/web-admin/agent-routes";
import { FakeChannel, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog, toolCtx } from "./helpers";

const NOTES = (step = "List the merged pull requests.") => `---
name: Release Notes
description: Writes release notes from merged pull requests.
scopes: [dm]
---
# Release notes

1. ${step}
`;

/** The message of what `fn` throws, as a reader in zh-CN sees it (the default locale). */
function zhError(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return errorText(err, "zh-CN");
  }
  throw new Error("expected a throw");
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(opts: { dataDir?: string } = {}) {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  const skills = new SkillManager({ repo: repos.skills, revisions: repos.skillRevisions, drafts: repos.skillDrafts, log: silentLog, ...opts });
  return { repos, skills };
}

function toolHarness(repos: Repos, skills: SkillManager, mode: { value: SkillLearningMode }) {
  const fake = new FakeChannel();
  const { port } = makePort(repos, fake);
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  registerSkillActions(actions, skills, port, silentLog);
  const executor = new ToolExecutor(createSkillTools({ skills, learningMode: () => mode.value, actions }), silentLog);
  const services = makeServices(repos, port);
  return { fake, actions, executor, services };
}

/** The button `data` values of the last message sent through the fake channel. */
function lastButtons(fake: FakeChannel): { text: string; data?: string }[] {
  const sends = fake.calls.filter((c) => c.method === "send");
  const opts = sends.at(-1)?.args[2] as { buttons?: { text: string; data?: string }[][] } | undefined;
  return opts?.buttons?.flat() ?? [];
}

describe("schema v3", () => {
  test("v2 upgrades to the latest schema idempotently", () => {
    using db = openDatabase(":memory:");
    db.run(MIGRATIONS[0]!.sql);
    db.run(MIGRATIONS[1]!.sql);
    db.run("PRAGMA user_version = 2");
    expect(migrate(db)).toEqual({ from: 2, to: LATEST_SCHEMA_VERSION });
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'skill_*' ORDER BY name").all().map((r) => r.name);
    expect(tables).toEqual(["skill_drafts", "skill_revisions"]);
    // Re-running the migration body and the migrator changes nothing.
    db.run(MIGRATIONS[2]!.sql);
    expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
    expect(currentSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    const repos = createRepos(db);
    const rev = repos.skillRevisions.add({ skillId: "x", content: "c", scopes: ["global"], source: "agent" });
    expect(repos.skillRevisions.get(rev.id)).toMatchObject({ skillId: "x", source: "agent", scopes: ["global"], note: "" });
  });
});

describe("revisions and rollback", () => {
  test("create and update snapshot content; enable toggles do not; rollback restores and records a revision", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tgseek-skill-evo-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const { skills } = setup({ dataDir });
    skills.create({ content: NOTES() });
    expect(skills.listRevisions("release-notes")).toHaveLength(1);
    skills.update("release-notes", { enabled: false });
    expect(skills.listRevisions("release-notes")).toHaveLength(1);
    skills.update("release-notes", { content: NOTES("Group them by area."), scopes: ["global"], source: "agent", note: "owner asked" });
    const revisions = skills.listRevisions("release-notes");
    expect(revisions.map((r) => r.source)).toEqual(["agent", "admin"]);
    expect(revisions[0]).toMatchObject({ note: "owner asked", scopes: ["global"] });
    const first = revisions[1]!;
    const restored = skills.rollback("release-notes", first.id);
    expect(restored.skill.content).toBe(NOTES());
    expect(restored.skill.scopes).toEqual(["dm"]);
    expect(restored.skill.enabled).toBe(false);
    expect(readFileSync(join(dataDir, "skills", "release-notes", "SKILL.md"), "utf8")).toBe(NOTES());
    const after = skills.listRevisions("release-notes");
    expect(after).toHaveLength(3);
    expect(after[0]).toMatchObject({ source: "rollback", content: NOTES(), id: restored.revisionId! });
    // A revision of another skill or an unknown id is refused.
    skills.create({ content: NOTES().replace("Release Notes", "Other") });
    const foreign = skills.listRevisions("other")[0]!;
    expect(() => skills.rollback("release-notes", foreign.id)).toThrow("Revision not found");
    expect(zhError(() => skills.rollback("release-notes", foreign.id))).toContain("找不到这个修订版本");
    expect(zhError(() => skills.rollback("release-notes", 9_999))).toContain("找不到这个修订版本");
    // Deleting a skill drops its history.
    skills.delete("release-notes");
    expect(zhError(() => skills.listRevisions("release-notes"))).toContain("找不到这个技能");
  });

  test("a skill saved before v3 gets its old text as a baseline revision on the first update", () => {
    const { repos, skills } = setup();
    repos.skills.upsert({ id: "legacy", name: "Legacy", description: "d", contentMd: NOTES(), scopes: ["dm"] });
    skills.update("legacy", { content: NOTES("New step.") });
    const revisions = skills.listRevisions("legacy");
    expect(revisions).toHaveLength(2);
    expect(revisions[1]).toMatchObject({ content: NOTES(), note: "baseline" });
  });
});

describe("proposeOrApply and drafts", () => {
  test("auto mode applies at once, enabled, and reports the revert target", () => {
    const { skills } = setup();
    const created = skills.proposeOrApply({ content: NOTES(), source: "agent", mode: "auto", reason: "taught" });
    expect(created).toMatchObject({ applied: true, action: "create", previousRevisionId: null });
    if (!created.applied) throw new Error("expected applied");
    expect(created.skill).toMatchObject({ id: "release-notes", enabled: true, scopes: ["dm"] });
    const updated = skills.proposeOrApply({ skillId: "release-notes", content: NOTES("Changed."), source: "reflection", mode: "auto" });
    if (!updated.applied) throw new Error("expected applied");
    expect(updated.previousRevisionId).toBe(created.revisionId);
    expect(updated.revisionId).not.toBe(created.revisionId);
    expect(skills.listRevisions("release-notes")[0]!.source).toBe("reflection");
  });

  test("validation: frontmatter, byte cap, scopes and expectations", () => {
    const { skills } = setup();
    expect(() => skills.proposeOrApply({ content: "# no frontmatter", source: "agent", mode: "auto" })).toThrow("frontmatter");
    expect(() => skills.proposeOrApply({ content: NOTES() + "x".repeat(70_000), source: "agent", mode: "auto" })).toThrow("64 KiB");
    expect(zhError(() => skills.proposeOrApply({ content: NOTES(), scopes: ["nowhere"], source: "agent", mode: "confirm" }))).toContain("作用域");
    expect(zhError(() => skills.proposeOrApply({ skillId: "missing", content: NOTES(), source: "agent", mode: "auto", expect: "update" }))).toContain("找不到");
    skills.proposeOrApply({ content: NOTES(), source: "agent", mode: "auto" });
    expect(zhError(() => skills.proposeOrApply({ content: NOTES(), source: "agent", mode: "auto", expect: "create" }))).toContain("已存在");
    expect(() => skills.proposeOrApply({ content: NOTES(), source: "agent", mode: "auto", expect: "create" })).toThrow("already exists");
    expect(skills.listDrafts()).toEqual([]);
  });

  test("confirm mode stores drafts; approve applies them, reject leaves the skill alone", () => {
    const { skills } = setup();
    const proposal = skills.proposeOrApply({ content: NOTES(), source: "agent", mode: "confirm", reason: "new routine" });
    if (proposal.applied) throw new Error("expected a draft");
    expect(skills.get("release-notes")).toBeNull();
    expect(proposal.draft).toMatchObject({ skillId: "release-notes", action: "create", status: "pending", scopes: ["dm"], reason: "new routine" });
    expect(skills.listDrafts("pending")).toHaveLength(1);
    const approved = skills.approveDraft(proposal.draft.id);
    expect(approved.skill).toMatchObject({ id: "release-notes", enabled: true });
    expect(approved.draft.status).toBe("approved");
    expect(approved.draft.resolvedAt).toBeNumber();
    expect(zhError(() => skills.approveDraft(proposal.draft.id))).toContain("已经处理过");

    const change = skills.proposeOrApply({ skillId: "release-notes", content: NOTES("Rejected step."), source: "agent", mode: "confirm" });
    if (change.applied) throw new Error("expected a draft");
    expect(change.draft.action).toBe("update");
    expect(skills.rejectDraft(change.draft.id).status).toBe("rejected");
    expect(skills.get("release-notes")!.content).toBe(NOTES());
    expect(skills.listDrafts("pending")).toEqual([]);
    expect(skills.listDrafts().map((d) => d.status).sort()).toEqual(["approved", "rejected"]);
    expect(zhError(() => skills.rejectDraft("00000000-0000-0000-0000-000000000000"))).toContain("找不到这个草稿");
  });
});

describe("skill_create / skill_update tools", () => {
  test("owners only: hidden from and refused for non-owners, offered to owners in groups and DMs", async () => {
    const { repos, skills } = setup();
    const { executor, services } = toolHarness(repos, skills, { value: "auto" });
    const call = (name: string, args: unknown) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });
    const member = toolCtx(services, { callerId: "42", scopeKey: GROUP_SCOPE, caps: ["chat", "mod", "task", "code"] });
    expect(executor.visibleNames(member)).toEqual([]);
    const refused = await executor.execute(call("skill_create", { content: NOTES() }), member);
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("may not use it");
    // Even a forged `system` capability without ownership is refused.
    const forged = toolCtx(services, { callerId: "42", scopeKey: GROUP_SCOPE, caps: ["system"], isOwner: false });
    expect((await executor.execute(call("skill_update", { id: "release-notes", scopes: ["global"] }), forged)).isError).toBe(true);
    expect(skills.list()).toEqual([]);

    expect(executor.visibleNames(toolCtx(services, { scopeKey: GROUP_SCOPE })).sort()).toEqual(["skill_create", "skill_update"]);
    expect(executor.visibleNames(toolCtx(services)).sort()).toEqual(["skill_create", "skill_update"]);
    const done = await executor.execute(call("skill_create", { content: NOTES() }), toolCtx(services, { scopeKey: GROUP_SCOPE }));
    expect(done.isError).toBe(false);
    expect(JSON.parse(done.content)).toMatchObject({ applied: true, action: "create", skillId: "release-notes" });
  });

  test("auto mode: update sends a revert button that restores the previous revision", async () => {
    const { repos, skills } = setup();
    const { executor, services, actions, fake } = toolHarness(repos, skills, { value: "auto" });
    const owner = toolCtx(services);
    await executor.execute({ id: "1", name: "skill_create", argumentsJson: JSON.stringify({ content: NOTES() }) }, owner);
    const before = skills.listRevisions("release-notes")[0]!.id;
    const result = await executor.execute(
      { id: "2", name: "skill_update", argumentsJson: JSON.stringify({ id: "release-notes", content: NOTES("Better step."), reason: "correction" }) },
      owner,
    );
    expect(JSON.parse(result.content)).toMatchObject({ applied: true, action: "update" });
    const [revert] = lastButtons(fake);
    const token = actions.get(revert!.data!)!;
    expect(token).toMatchObject({ kind: SKILL_ACTION_REVERT, scopeKey: OWNER_DM, requiredCaps: "owner", allowedUserId: OWNER_ID });
    await token.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(skills.get("release-notes")!.content).toBe(NOTES());
    expect(skills.listRevisions("release-notes")[0]).toMatchObject({ source: "rollback", note: `#${before}` });
  });

  test("confirm mode: drafts come with approve / reject buttons", async () => {
    const { repos, skills } = setup();
    const { executor, services, actions, fake } = toolHarness(repos, skills, { value: "confirm" });
    const result = await executor.execute({ id: "1", name: "skill_create", argumentsJson: JSON.stringify({ content: NOTES(), reason: "routine" }) }, toolCtx(services));
    expect(JSON.parse(result.content)).toMatchObject({ applied: false, mode: "confirm", skillId: "release-notes" });
    expect(skills.get("release-notes")).toBeNull();
    const [approve, reject] = lastButtons(fake);
    expect(actions.get(approve!.data!)!.kind).toBe(SKILL_ACTION_APPROVE);
    await actions.get(approve!.data!)!.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(skills.get("release-notes")!.enabled).toBe(true);
    // Rejecting after approval only reports that the draft was handled.
    await actions.get(reject!.data!)!.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(skills.listDrafts("approved")).toHaveLength(1);
    const sent = fake.calls.filter((c) => c.method === "send").map((c) => JSON.stringify(c.args[1]));
    expect(sent.some((text) => text.includes("已经处理过"))).toBe(true);
  });
});

describe("Web Admin API", () => {
  const request = (handler: { skills: SkillManager; repos: Repos }, method: string, path: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1/api/${path}`);
    const init: RequestInit = { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) };
    return handleAgentApi(new Request(url.href, init), url, { repos: handler.repos, skills: handler.skills });
  };

  test("revisions, rollback and draft endpoints", async () => {
    const ctx = setup();
    const { skills } = ctx;
    skills.create({ content: NOTES() });
    skills.update("release-notes", { content: NOTES("Second.") });
    const list = await request(ctx, "GET", "skills/release-notes/revisions");
    expect(list!.status).toBe(200);
    const { revisions } = (await list!.json()) as { revisions: { id: number; content: string }[] };
    expect(revisions).toHaveLength(2);
    const rolled = await request(ctx, "POST", "skills/release-notes/rollback", { revisionId: revisions[1]!.id });
    expect(rolled!.status).toBe(200);
    expect(((await rolled!.json()) as { skill: { content: string } }).skill.content).toBe(NOTES());
    expect((await request(ctx, "POST", "skills/release-notes/rollback", { revisionId: 999 }))!.status).toBe(404);
    expect((await request(ctx, "POST", "skills/release-notes/rollback", { revisionId: "x" }))!.status).toBe(400);
    expect((await request(ctx, "GET", "skills/missing/revisions"))!.status).toBe(404);

    const a = skills.proposeOrApply({ skillId: "release-notes", content: NOTES("Draft A."), source: "agent", mode: "confirm" });
    const b = skills.proposeOrApply({ skillId: "release-notes", content: NOTES("Draft B."), source: "agent", mode: "confirm" });
    if (a.applied || b.applied) throw new Error("expected drafts");
    const pending = (await (await request(ctx, "GET", "skill-drafts?status=pending"))!.json()) as { drafts: { id: string }[] };
    expect(pending.drafts.map((d) => d.id).sort()).toEqual([a.draft.id, b.draft.id].sort());
    expect((await request(ctx, "GET", "skill-drafts?status=bogus"))!.status).toBe(400);
    const approved = await request(ctx, "POST", `skill-drafts/${a.draft.id}/approve`);
    expect(approved!.status).toBe(200);
    expect(skills.get("release-notes")!.content).toBe(NOTES("Draft A."));
    expect((await request(ctx, "POST", `skill-drafts/${a.draft.id}/approve`))!.status).toBe(409);
    const rejected = await request(ctx, "POST", `skill-drafts/${b.draft.id}/reject`);
    expect(((await rejected!.json()) as { draft: { status: string } }).draft.status).toBe("rejected");
    expect(skills.get("release-notes")!.content).toBe(NOTES("Draft A."));
    expect((await request(ctx, "POST", "skill-drafts/not-a-uuid/approve"))!.status).toBe(400);
    expect((await request(ctx, "POST", "skill-drafts/00000000-0000-0000-0000-000000000000/reject"))!.status).toBe(404);
    const all = (await (await request(ctx, "GET", "skill-drafts"))!.json()) as { drafts: unknown[] };
    expect(all.drafts).toHaveLength(2);
  });

  test("learning settings default to auto with extraction and reflection on", () => {
    expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject({ learningMode: "auto", autoExtractEnabled: true, reflectionEnabled: true });
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const settings = new RuntimeSettings(repos.settings);
    expect(settings.update({ learningMode: "confirm", reflectionEnabled: false })).toMatchObject({ learningMode: "confirm", reflectionEnabled: false, autoExtractEnabled: true });
    expect(new RuntimeSettings(repos.settings).values.learningMode).toBe("confirm");
    expect(() => settings.update({ learningMode: "always" as never })).toThrow("learningMode");
  });
});
