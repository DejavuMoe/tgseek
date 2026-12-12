import { describe, expect, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { accessOf, boundOf, parseRuleLimits, serializeRuleLimits } from "../src/auth/limits";
import type { Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { Caller, ToolContext } from "../src/tools/types";
import {
  addOwner, dmScope, FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";

/**
 * Grants narrower than a capability (AD-2): a rule that names some tools of
 * `mod` gives those tools and not the capability, and a bound on a rule is
 * applied by the tool, from the rules as they are when it runs.
 */
const HELPER = "7";
const MOD = "8";
const TARGET = "9";

function setup() {
  const repos = freshRepos();
  addOwner(repos);
  const fake = new FakeChannel();
  fake.admins = [{ id: "50", status: "owner" }, { id: "51", status: "admin" }];
  const { port, channels } = makePort(repos, fake);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { admins, auth, tools: executor });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  const scope = toolCtx(services, { callerId: HELPER, scopeKey: GROUP_SCOPE }).scope;
  /** The context of a live turn, built the way the inbound pipeline builds it: from the rules. */
  const ctxOf = async (callerId: string | null, scopeKey = GROUP_SCOPE): Promise<ToolContext> => {
    const base = toolCtx(services, { callerId, scopeKey, chatTitle: "Group" });
    const access = await auth.accessFor(callerId, base.scope);
    const caller: Caller = { ...base.caller, caps: access.caps, tools: access.tools };
    return { ...base, caller };
  };
  const visible = (ctx: ToolContext) => executor.getVisibleTools(ctx).map((tool) => tool.name);
  const run = async (ctx: ToolContext, name: string, args: unknown) => {
    const out = await executor.execute({ id: "c1", name, argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, json: out.isError ? null : (JSON.parse(out.content) as Record<string, any>) };
  };
  const grant = (subjectId: string, capabilities: Array<"chat" | "mod" | "acl">, limits = {}, type: "user" | "role" = "user") =>
    repos.acl.grant(GROUP_SCOPE, type, subjectId, capabilities, OWNER_ID, limits);
  return { repos, fake, auth, executor, scope, ctxOf, visible, run, grant };
}

describe("stored limits", () => {
  test("a value that cannot be read grants no tool at all", () => {
    expect(parseRuleLimits(null)).toEqual({});
    expect(parseRuleLimits('{"mod":{"only":["mod_restrict"],"maxMuteSec":600}}')).toEqual({ mod: { only: ["mod_restrict"], maxMuteSec: 600 } });
    for (const damaged of ["", "{", '"mod"', '{"mod":{"only":"mod_restrict"}}', '{"mod":{"maxMuteSec":-1}}', '{"mod":{"surprise":1}}', '{"task":{}}']) {
      expect(parseRuleLimits(damaged)).toEqual({ mod: { only: [] } });
    }
    expect(serializeRuleLimits({})).toBeNull();
    expect(serializeRuleLimits({ mod: {} })).toBeNull();
    expect(serializeRuleLimits({ mod: { only: ["mod_restrict", "mod_delete_batch", "mod_restrict"] } })).toBe('{"mod":{"only":["mod_delete_batch","mod_restrict"]}}');
  });

  test("the widest rule wins, per tool", () => {
    const whole = { capabilities: ["mod" as Capability], limits: {} };
    const muteOnly = { capabilities: ["mod" as Capability], limits: { mod: { only: ["mod_restrict"], maxMuteSec: 600 } } };
    const pinOnly = { capabilities: ["mod" as Capability], limits: { mod: { only: ["mod_pin_message"] } } };
    const longer = { capabilities: ["mod" as Capability], limits: { mod: { maxMuteSec: 3_600 } } };
    expect([...accessOf([muteOnly, pinOnly]).full]).toEqual([]);
    expect([...accessOf([muteOnly, pinOnly]).tools.get("mod")!].sort()).toEqual(["mod_pin_message", "mod_restrict"]);
    expect([...accessOf([muteOnly, whole]).full]).toEqual(["mod"]);
    expect(accessOf([muteOnly, whole]).tools.size).toBe(0);
    // A rule that does not carry the tool says nothing about its bound.
    expect(boundOf([muteOnly, pinOnly], "mod", "mod_restrict", "maxMuteSec")).toBe(600);
    expect(boundOf([muteOnly, longer], "mod", "mod_restrict", "maxMuteSec")).toBe(3_600);
    expect(boundOf([muteOnly, whole], "mod", "mod_restrict", "maxMuteSec")).toBeNull();
    expect(boundOf([pinOnly], "mod", "mod_restrict", "maxMuteSec")).toBeNull();
  });

  test("a limit goes with its capability in the repository", () => {
    const { repos, grant } = setup();
    expect(grant(HELPER, ["chat", "mod"], { mod: { only: ["mod_restrict"], maxMuteSec: 600 } }).limits).toEqual({ mod: { only: ["mod_restrict"], maxMuteSec: 600 } });
    // Another capability granted later leaves the limit alone.
    expect(grant(HELPER, ["acl"]).limits).toEqual({ mod: { only: ["mod_restrict"], maxMuteSec: 600 } });
    // A limit named for a capability the call does not grant is not stored.
    expect(grant(MOD, ["chat"], { mod: { maxMuteSec: 600 } }).limits).toEqual({});
    // Granting the capability plainly lifts the limit; revoking it takes the limit with it.
    expect(grant(HELPER, ["mod"]).limits).toEqual({});
    grant(HELPER, ["mod"], { mod: { deleteWindowMin: 30 } });
    expect(repos.acl.revoke(GROUP_SCOPE, "user", HELPER, ["mod"]).remaining).toMatchObject({ capabilities: ["acl", "chat"], limits: {} });
    expect(repos.db.query<{ limits_json: string | null }, []>("SELECT limits_json FROM acl_rules").all().map((row) => row.limits_json)).toEqual([null, null]);
  });
});

describe("a rule limited to some tools of mod", () => {
  test("gives those tools and not the capability", async () => {
    const { auth, scope, ctxOf, visible, run, grant, fake } = setup();
    grant(HELPER, ["chat", "mod"], { mod: { only: ["mod_restrict", "mod_delete_batch"] } });
    expect([...(await auth.capabilitiesFor(HELPER, scope))].sort()).toEqual(["chat"]);
    const helper = await ctxOf(HELPER);
    expect(helper.caller.caps.has("mod")).toBe(false);
    const tools = visible(helper);
    expect(tools).toContain("mod_restrict");
    expect(tools).toContain("mod_delete_batch");
    for (const withheld of ["mod_kick_ban", "mod_config_chat", "mod_pin_message", "user_resolve", "chat_history_query", "plugin_scope"]) expect(tools).not.toContain(withheld);
    expect((await run(helper, "mod_restrict", { targetUserId: TARGET, durationSeconds: 120 })).json).toMatchObject({ action: "restricted", durationSeconds: 120 });
    expect(fake.callsOf("mute")).toHaveLength(1);
    // The rest of the bundle does not exist for them, whatever the model calls.
    for (const [name, args] of [["mod_kick_ban", { targetUserId: TARGET }], ["mod_config_chat", { selfMuteMaxSec: 600 }]] as const) {
      const refused = await run(helper, name, args);
      expect(refused.isError).toBe(true);
      expect(refused.content).toContain("does not exist");
    }
    expect(fake.callsOf("kick")).toHaveLength(0);
    // The hard target protection is the tool's own and still holds.
    expect((await run(helper, "mod_restrict", { targetUserId: "51", durationSeconds: 120 })).isError).toBe(true);
    expect((await run(helper, "mod_restrict", { targetUserId: OWNER_ID, durationSeconds: 120 })).isError).toBe(true);
  });

  test("names nothing outside a group, and a whole grant beside it wins", async () => {
    const { repos, auth, ctxOf, visible, grant } = setup();
    repos.acl.grant("global", "user", `${INSTANCE}:${HELPER}`, ["chat", "mod"], OWNER_ID, { mod: { only: ["mod_restrict"] } });
    const inDm = await ctxOf(HELPER, dmScope(HELPER));
    expect(inDm.caller.tools?.mod).toBeUndefined();
    expect(visible(inDm)).not.toContain("mod_restrict");
    expect((await ctxOf(HELPER)).caller.tools?.mod).toEqual(new Set(["mod_restrict"]));
    grant(HELPER, ["mod"]);
    const whole = await auth.accessFor(HELPER, (await ctxOf(HELPER)).scope);
    expect(whole.caps.has("mod")).toBe(true);
    expect(whole.tools.mod).toBeUndefined();
  });

  test("a tool list a caller was not given by the rules does nothing: the name must belong to the capability", async () => {
    const { ctxOf, visible } = setup();
    const base = await ctxOf(HELPER);
    // Someone hands a context a tool of another capability under `mod`: the tool needs `system`, so it stays hidden.
    const forged: ToolContext = { ...base, caller: { ...base.caller, caps: new Set<Capability>(["chat"]), tools: { mod: new Set(["sys_persona_update", "acl_grant", "job_manage"]) } } };
    for (const name of ["sys_persona_update", "acl_grant", "job_manage"]) expect(visible(forged)).not.toContain(name);
  });
});

describe("bounds", () => {
  test("a retained runner cannot turn a revoked tool into unlimited moderation", async () => {
    const { ctxOf, grant, executor, repos, fake } = setup();
    grant(HELPER, ["chat", "mod"], { mod: { only: ["mod_restrict"], maxMuteSec: 60 } });
    const runner = executor.runner(await ctxOf(HELPER), undefined, { lane: "retained" });
    repos.acl.revoke(GROUP_SCOPE, "user", HELPER, ["mod"]);
    const result = await runner.run({ name: "mod_restrict", id: "call", argumentsJson: JSON.stringify({ targetUserId: TARGET, durationSeconds: 600 }) });
    expect(result.isError).toBe(true);
    expect(fake.callsOf("mute")).toHaveLength(0);
  });

  test.each(["mod", "chat"] as const)("revoking %s while checking a target blocks moderation", async (revoked) => {
    const { repos, ctxOf, grant, executor, fake } = setup();
    grant(HELPER, ["chat", "mod"], { mod: { only: ["mod_restrict"], maxMuteSec: 60 } });
    const runner = executor.runner(await ctxOf(HELPER));
    fake.handlers.getMember = () => {
      repos.acl.revoke(GROUP_SCOPE, "user", HELPER, [revoked]);
      return { id: TARGET, status: "member" };
    };
    const result = await runner.run({ id: "a", name: "mod_restrict", argumentsJson: JSON.stringify({ targetUserId: TARGET, durationSeconds: 3600 }) });
    expect(result.isError).toBe(true);
    expect(fake.callsOf("mute")).toHaveLength(0);
  });

  test("a retained runner rechecks chat access for ordinary tools too", async () => {
    const { repos, ctxOf, grant, executor } = setup();
    grant(HELPER, ["chat"]);
    const runner = executor.runner(await ctxOf(HELPER));
    expect(runner.definitions().some((tool) => tool.name === "memory_search")).toBe(true);
    repos.acl.revoke(GROUP_SCOPE, "user", HELPER, ["chat"]);
    const result = await runner.run({ id: "a", name: "memory_search", argumentsJson: '{"keyword":"hello"}' });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("may not use");
  });

  test("a mute longer than the grant allows is shortened, and the result says so", async () => {
    const { ctxOf, run, grant, fake } = setup();
    grant(HELPER, ["chat", "mod"], { mod: { only: ["mod_restrict"], maxMuteSec: 600 } });
    const helper = await ctxOf(HELPER);
    const short = (await run(helper, "mod_restrict", { targetUserId: TARGET, durationSeconds: 300 })).json!;
    expect(short).toMatchObject({ durationSeconds: 300 });
    expect(short.shortenedToGrantLimit).toBeUndefined();
    for (const asked of [3_600, 31_536_000]) {
      const before = Date.now();
      const out = (await run(helper, "mod_restrict", { targetUserId: TARGET, durationSeconds: asked })).json!;
      expect(out).toMatchObject({ durationSeconds: 600, shortenedToGrantLimit: true, grantLimitSeconds: 600 });
      const until = fake.callsOf("mute").at(-1)!.args[2] as number;
      expect(until).toBeGreaterThanOrEqual(before + 600_000);
      expect(until).toBeLessThanOrEqual(Date.now() + 600_000);
    }
    // Lifting a mute is not bounded.
    expect((await run(helper, "mod_restrict", { targetUserId: TARGET, durationSeconds: 0 })).json).toMatchObject({ action: "unrestricted" });
  });

  test("the bound is read when the tool runs, and an unbounded rule beside it lifts it", async () => {
    const { ctxOf, run, grant, repos } = setup();
    grant(MOD, ["chat", "mod"], { mod: { maxMuteSec: 600 } });
    const mod = await ctxOf(MOD);
    expect(mod.caller.caps.has("mod")).toBe(true);
    expect((await run(mod, "mod_restrict", { targetUserId: TARGET, durationSeconds: 7_200 })).json).toMatchObject({ durationSeconds: 600 });
    // The same context, after the owner changed the rule: no stale bound, in either direction.
    grant(MOD, ["mod"], { mod: { maxMuteSec: 60 } });
    expect((await run(mod, "mod_restrict", { targetUserId: TARGET, durationSeconds: 7_200 })).json).toMatchObject({ durationSeconds: 60 });
    repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    expect((await run(mod, "mod_restrict", { targetUserId: TARGET, durationSeconds: 7_200 })).json).toMatchObject({ durationSeconds: 60 });
    grant(MOD, ["mod"]);
    expect((await run(mod, "mod_restrict", { targetUserId: TARGET, durationSeconds: 7_200 })).json).toMatchObject({ durationSeconds: 7_200 });
  });

  test("a legacy record without a platform timestamp cannot bypass the age limit", async () => {
    const { ctxOf, run, grant, repos, fake } = setup();
    grant(MOD, ["chat", "mod"]);
    repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: "legacy", senderId: TARGET, senderName: "t",
      replyToId: null, kind: "text", content: "old", createdAt: Date.now() - 72 * 3_600_000 });
    repos.db.run("UPDATE messages SET sent_at = NULL WHERE message_id = 'legacy'");
    const out = await run(await ctxOf(MOD), "mod_delete_batch", { msgIds: ["legacy"] });
    expect(out.json).toMatchObject({ submittedForDeletion: 0 });
    expect(fake.callsOf("deleteMessage")).toHaveLength(0);
  });

  test("only recent messages are deleted, and a member's history is not cleared", async () => {
    const { ctxOf, run, grant, repos, fake } = setup();
    grant(MOD, ["chat", "mod"], { mod: { deleteWindowMin: 30 } });
    const now = Date.now();
    const store = (messageId: string, ageMin: number) => repos.messages.upsert({
      scopeKey: GROUP_SCOPE, messageId, senderId: TARGET, senderName: "t", replyToId: null, kind: "text", content: "spam", createdAt: now - ageMin * 60_000,
    });
    store("m-new", 5);
    store("m-old", 90);
    const mod = await ctxOf(MOD);
    const out = (await run(mod, "mod_delete_batch", { msgIds: ["m-new", "m-old", "m-unknown"] })).json!;
    expect(out).toMatchObject({ requested: 3, submittedForDeletion: 1, skippedOutsideGrantWindow: 2, grantWindowMinutes: 30 });
    expect(fake.callsOf("deleteMessage").map((c) => c.args[1])).toEqual(["m-new"]);
    expect(repos.messages.get(GROUP_SCOPE, "m-old")).not.toBeNull();
    const refused = await run(mod, "mod_kick_ban", { targetUserId: TARGET, permanentBan: true, revokeMessages: true });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("recent messages");
    expect(fake.callsOf("ban")).toHaveLength(0);
    expect((await run(mod, "mod_kick_ban", { targetUserId: TARGET, permanentBan: true, revokeMessages: false })).json).toMatchObject({ action: "banned" });
  });

  test("an owner is never bounded", async () => {
    const { ctxOf, run, grant, repos } = setup();
    grant(OWNER_ID, ["chat"]);
    repos.acl.grant(GROUP_SCOPE, "role", "chat_admin", ["chat", "mod"], OWNER_ID, { mod: { maxMuteSec: 60 } });
    const owner = await ctxOf(OWNER_ID);
    expect((await run(owner, "mod_restrict", { targetUserId: TARGET, durationSeconds: 7_200 })).json).toMatchObject({ durationSeconds: 7_200 });
    // A group admin gets the role's rule, bound included; so does an anonymous admin.
    for (const admin of ["51", null]) {
      expect((await run(await ctxOf(admin), "mod_restrict", { targetUserId: TARGET, durationSeconds: 7_200 })).json).toMatchObject({ durationSeconds: 60 });
    }
  });
});

describe("granting", () => {
  test("acl_grant hands out part of mod and says what the grant includes", async () => {
    const { ctxOf, run, repos } = setup();
    const owner = await ctxOf(OWNER_ID);
    const out = (await run(owner, "acl_grant", {
      subjectType: "user", subjectId: HELPER, capabilities: ["chat", "mod"], only: ["mod_restrict", "mod_delete_batch"], maxMuteSec: 600, deleteWindowMin: 60,
    })).json!;
    expect(out.rule.limits).toEqual({ mod: { only: ["mod_delete_batch", "mod_restrict"], maxMuteSec: 600, deleteWindowMin: 60 } });
    expect(out.includes.mod).toMatchObject({ limitedTo: ["mod_delete_batch", "mod_restrict"], longestMuteSeconds: 600, deletesOnlyMessagesOfLastMinutes: 60 });
    expect(repos.acl.getRule(GROUP_SCOPE, "user", HELPER)!.limits.mod?.only).toEqual(["mod_delete_batch", "mod_restrict"]);
    // A whole grant lists the bundle from the tool registry.
    const whole = (await run(owner, "acl_grant", { subjectType: "user", subjectId: MOD, capabilities: ["mod"] })).json!;
    expect(whole.includes.mod.tools).toEqual(expect.arrayContaining(["mod_restrict", "mod_kick_ban", "mod_config_chat", "chat_history_query"]));
    expect(whole.includes.mod.tools).not.toContain("memory_save");
    expect((await run(owner, "acl_list", {})).json!.rules.find((rule: { subject: string }) => rule.subject === `user:${HELPER}`).limits.mod.maxMuteSec).toBe(600);
  });

  test("limits are checked against the tools mod really has", async () => {
    const { ctxOf, run, repos } = setup();
    const owner = await ctxOf(OWNER_ID);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ capabilities: ["mod"], only: ["sys_persona_update"] }, "Not tools of the mod capability"],
      [{ capabilities: ["mod"], only: ["memory_delete"] }, "Not tools of the mod capability"],
      [{ capabilities: ["chat"], only: ["mod_restrict"] }, "include 'mod'"],
      [{ capabilities: ["chat"], maxMuteSec: 600 }, "include 'mod'"],
      [{ capabilities: ["mod"], only: ["mod_pin_message"], maxMuteSec: 600 }, "bounds mod_restrict"],
      [{ capabilities: ["mod"], maxMuteSec: 5 }, "Argument validation failed"],
    ];
    for (const [args, message] of cases) {
      const out = await run(owner, "acl_grant", { subjectType: "user", subjectId: HELPER, ...args });
      expect([args, out.isError]).toEqual([args, true]);
      expect(out.content).toContain(message);
    }
    expect(repos.acl.getRule(GROUP_SCOPE, "user", HELPER)).toBeNull();
  });

  test("mod never goes to everyone, not even in part, and the refusal names the switches", async () => {
    const { ctxOf, run, repos } = setup();
    const owner = await ctxOf(OWNER_ID);
    for (const extra of [{}, { only: ["mod_pin_message"] }]) {
      const out = await run(owner, "acl_grant", { subjectType: "role", subjectId: "everyone", capabilities: ["mod"], ...extra });
      expect(out.isError).toBe(true);
      for (const part of ["selfMuteMaxSec", "selfKick", "selfDeleteMaxMin", "selfRemind"]) expect(out.content).toContain(part);
    }
    expect(repos.acl.getRule(GROUP_SCOPE, "role", "everyone")).toBeNull();
  });

  test("someone whose own moderation is limited cannot pass it on", async () => {
    const { ctxOf, run, grant, repos } = setup();
    // Bounded: holds mod as a whole, but not without a limit.
    grant(MOD, ["chat", "mod", "acl"], { mod: { maxMuteSec: 600 } });
    const bounded = await ctxOf(MOD);
    const denied = await run(bounded, "acl_grant", { subjectType: "user", subjectId: TARGET, capabilities: ["mod"] });
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain("Not allowed to grant: mod");
    expect((await run(bounded, "acl_grant", { subjectType: "user", subjectId: TARGET, capabilities: ["chat"] })).isError).toBe(false);
    expect((await run(bounded, "acl_revoke", { subjectType: "user", subjectId: HELPER, capabilities: ["mod"] })).isError).toBe(true);
    // Limited to tools: does not hold mod at all.
    grant(HELPER, ["chat", "mod", "acl"], { mod: { only: ["mod_restrict"] } });
    const limited = await ctxOf(HELPER);
    expect((await run(limited, "acl_grant", { subjectType: "user", subjectId: TARGET, capabilities: ["mod"], only: ["mod_restrict"] })).isError).toBe(true);
    expect(repos.acl.getRule(GROUP_SCOPE, "user", TARGET)!.capabilities).toEqual(["chat"]);
    // With the limit lifted they may, and may also hand out less than they hold.
    grant(MOD, ["mod"]);
    const free = await ctxOf(MOD);
    const narrowed = (await run(free, "acl_grant", { subjectType: "user", subjectId: TARGET, capabilities: ["mod"], only: ["mod_pin_message"] })).json!;
    expect(narrowed.rule.limits).toEqual({ mod: { only: ["mod_pin_message"] } });
  });
});
