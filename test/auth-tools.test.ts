import { describe, expect, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { ADMIN_ACTOR, CAPABILITIES, globalSubjectId, scopeFromKey, type Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import {
  addOwner, BOT, dmScope, FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog,
  toolCtx,
} from "./helpers";

const GROUP = scopeFromKey(GROUP_SCOPE);

function setup() {
  const repos = freshRepos();
  const fake = new FakeChannel();
  fake.admins = [
    { id: "50", status: "owner" },
    { id: "51", status: "admin" },
  ];
  const { port, channels } = makePort(repos, fake);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const passed: Array<[string, string]> = [];
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, {
    admins,
    auth,
    verification: {
      passManually: async (scopeKey: string, userId: string) => {
        passed.push([scopeKey, userId]);
        return true;
      },
    },
  });
  const ctxFor = (callerId: string, caps: Iterable<Capability>, scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps: [...caps], scopeKey, chatTitle: "Test" });
  return { repos, fake, auth, admins, owners, executor, ctxFor, passed };
}

describe("capability merging (§6.3)", () => {
  test("owner gets everything, strangers nothing", async () => {
    const { auth } = setup();
    expect([...(await auth.capabilitiesFor(OWNER_ID, GROUP))].sort()).toEqual([...CAPABILITIES].sort());
    expect([...(await auth.capabilitiesFor("7", GROUP))]).toEqual([]);
    expect([...(await auth.capabilitiesFor("7", scopeFromKey(dmScope("7"))))]).toEqual([]);
  });

  test("ownership belongs to one channel instance; the Web Admin actor owns every instance", async () => {
    const { auth, owners, repos } = setup();
    // The same user id on another channel instance is a different person.
    const elsewhere = scopeFromKey(groupScope("-100555", "other"));
    expect([...(await auth.capabilitiesFor(OWNER_ID, elsewhere))]).toEqual([]);
    expect(owners.isOwner("other", OWNER_ID)).toBe(false);
    expect(owners.isOwnerDm(OWNER_DM)).toBe(true);
    expect(owners.isOwnerDm(dmScope(OWNER_ID, "other"))).toBe(false);
    expect(owners.isOwnerDm(GROUP_SCOPE)).toBe(false);
    addOwner(repos, "2000", "other");
    expect(owners.dmScopes().map((s) => s.key).sort()).toEqual([OWNER_DM, dmScope("2000", "other")].sort());
    expect(owners.dmScopes("other").map((s) => s.key)).toEqual([dmScope("2000", "other")]);
    // Jobs created in the console run on owner authority everywhere; no platform user can carry that id.
    expect(owners.isOwner(INSTANCE, ADMIN_ACTOR)).toBe(true);
    expect(owners.isOwner("other", ADMIN_ACTOR)).toBe(true);
    for (const nobody of [null, undefined, ""]) expect(owners.isOwner(INSTANCE, nobody)).toBe(false);
  });

  test("unions global, scoped, everyone and chat_admin rules", async () => {
    const { auth, repos } = setup();
    repos.acl.grant("global", "user", globalSubjectId(INSTANCE, "7"), ["chat"], OWNER_ID);
    repos.acl.grant(GROUP.key, "user", "8", ["mod"], OWNER_ID);
    repos.acl.grant(GROUP.key, "role", "everyone", ["chat"], OWNER_ID);
    repos.acl.grant(GROUP.key, "role", "chat_admin", ["mod", "acl"], OWNER_ID);
    expect([...(await auth.capabilitiesFor("7", GROUP))].sort()).toEqual(["chat"]);
    expect([...(await auth.capabilitiesFor("8", GROUP))].sort()).toEqual(["chat", "mod"]);
    expect([...(await auth.capabilitiesFor("51", GROUP))].sort()).toEqual(["acl", "chat", "mod"]);
    // Rules of another group never apply.
    const other = scopeFromKey(groupScope("-100999"));
    expect([...(await auth.capabilitiesFor("8", other))]).toEqual([]);
    // Anonymous admins (sent as the group) are treated as chat_admin.
    expect([...(await auth.capabilitiesFor(null, GROUP))].sort()).toEqual(["acl", "chat", "mod"]);
  });

  test("a global user rule is bound to its channel instance", async () => {
    const { auth, repos } = setup();
    repos.acl.grant("global", "user", globalSubjectId(INSTANCE, "7"), ["chat"], OWNER_ID);
    expect([...(await auth.capabilitiesFor("7", scopeFromKey(dmScope("7"))))]).toEqual(["chat"]);
    // User 7 of another instance is unrelated, and a bare id (no instance) matches nobody.
    expect([...(await auth.capabilitiesFor("7", scopeFromKey(dmScope("7", "other"))))]).toEqual([]);
    repos.acl.grant("global", "user", "9", ["chat"], OWNER_ID);
    expect([...(await auth.capabilitiesFor("9", scopeFromKey(dmScope("9"))))]).toEqual([]);
  });

  test("mod is stripped outside groups and system is never granted", async () => {
    const { auth, repos } = setup();
    const dm = scopeFromKey(dmScope("7"));
    const subject = globalSubjectId(INSTANCE, "7");
    repos.acl.grant("global", "user", subject, ["chat", "mod"], OWNER_ID);
    expect([...(await auth.capabilitiesFor("7", dm))]).toEqual(["chat"]);
    repos.db.run(
      `UPDATE acl_rules SET capabilities_json = '["chat","system"]' WHERE scope_key = 'global' AND subject_id = ?`,
      [subject],
    );
    expect((await auth.capabilitiesFor("7", dm)).has("system")).toBe(false);
    expect((await auth.capabilitiesFor("7", dm)).has("chat")).toBe(true);
  });

  test("admin list is cached and can be invalidated", async () => {
    const { admins, fake } = setup();
    expect(await admins.isAdmin(GROUP, "51")).toBe(true);
    expect(await admins.isAdmin(GROUP, "52")).toBe(false);
    expect(fake.callsOf("listAdministrators").length).toBe(1);
    admins.invalidate(GROUP);
    await admins.isAdmin(GROUP, "51");
    expect(fake.callsOf("listAdministrators").length).toBe(2);
  });

  test("a channel that is not connected has no administrators (fail closed)", async () => {
    const { admins } = setup();
    expect(await admins.isAdmin(scopeFromKey(groupScope("-1", "gone")), "51")).toBe(false);
  });
});

describe("tool visibility (§6.4 line 2)", () => {
  const names = (tools: Array<{ name: string }>) => tools.map((t) => t.name).sort();

  test("plain chat users only see memory tools, their own profile and sessions, and this chat's history search", () => {
    const { executor, ctxFor } = setup();
    expect(names(executor.getVisibleTools(ctxFor("7", ["chat"])))).toEqual([
      "chat_history_search", "memory_list", "memory_profile", "memory_save", "memory_search", "session_forget", "session_search", "web_fetch_clean",
    ]);
  });

  test("reading a web page needs only chat, but is not offered where the direct-access rule would refuse the caller", () => {
    const { executor, ctxFor } = setup();
    const offered = (web: Partial<ToolContext["services"]["web"]>, callerId: string, caps: Capability[]) => {
      const ctx = ctxFor(callerId, caps);
      return names(executor.getVisibleTools({ ...ctx, services: { ...ctx.services, web: { ...ctx.services.web, ...web } } })).includes("web_fetch_clean");
    };
    // No proxy and direct access for owners only (the default): a member's call could only fail.
    const ownerOnly = { allows: (req: { byOwner?: boolean } = {}) => req.byOwner === true };
    expect(offered(ownerOnly, "7", ["chat"])).toBe(false);
    expect(offered(ownerOnly, OWNER_ID, [...CAPABILITIES])).toBe(true);
    expect(offered({ allows: () => true }, "7", ["chat"])).toBe(true);
    expect(offered({ allows: () => true }, "7", [])).toBe(false);
  });

  test("moderators see group tools but no system tools", () => {
    const { executor, ctxFor } = setup();
    const visible = names(executor.getVisibleTools(ctxFor("8", ["chat", "mod"])));
    expect(visible).toContain("mod_restrict");
    expect(visible).toContain("mod_delete_batch");
    expect(visible).toContain("memory_delete");
    expect(visible.some((n) => n.startsWith("sys_") || n.startsWith("acl_"))).toBe(false);
  });

  test("owner sees system tools only in the owner DM (persona excepted); task tools follow the task capability", () => {
    const { executor, ctxFor } = setup();
    const inGroup = names(executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES)));
    // Only the secret-free tools follow the owner into groups: the persona, the runtime budgets and the conversation's own model.
    expect(inGroup.filter((n) => n.startsWith("sys_"))).toEqual(["sys_chat_model", "sys_persona_update", "sys_runtime_config"]);
    expect(names(executor.getVisibleTools(ctxFor("8", ["chat", "mod", "acl", "task"])))).not.toContain("sys_persona_update");
    const inDm = names(executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM)));
    expect(inDm).toContain("sys_provider_upsert");
    expect(inDm).toContain("sys_inspect_chats");
    expect(inDm.some((n) => n.startsWith("mod_"))).toBe(false);
    // No platform-specific tool survives in the core.
    expect([...inDm, ...inGroup].some((n) => n.includes("sticker"))).toBe(false);
    for (const name of ["digest_generate", "channel_publish", "job_manage"]) {
      expect(inDm).toContain(name);
      expect(inGroup).toContain(name);
      expect(names(executor.getVisibleTools(ctxFor("8", ["chat", "mod"])))).not.toContain(name);
    }
    const withTask = names(executor.getVisibleTools(ctxFor("8", ["chat", "task"])));
    expect(withTask).toEqual(expect.arrayContaining(["digest_generate", "channel_publish", "web_fetch_clean", "job_manage"]));
    // A non-owner's DM offers no digest (nothing to summarize there).
    const strangerDm = names(executor.getVisibleTools(ctxFor("8", ["chat", "task"], dmScope("8"))));
    expect(strangerDm).not.toContain("digest_generate");
    expect(strangerDm).toContain("job_manage");
  });

  test("tool schemas are valid JSON Schema objects", () => {
    const { executor, ctxFor } = setup();
    for (const t of [...executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES)), ...executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM))]) {
      expect(t.parameters.type).toBe("object");
      expect(t.description.length).toBeGreaterThan(5);
    }
  });
});

describe("executor re-authorization and scope pinning (§6.4 line 3)", () => {
  const call = (name: string, args: unknown) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

  test("calls to invisible tools are refused", async () => {
    const { executor, ctxFor } = setup();
    const out = await executor.execute(call("mod_restrict", { targetUserId: "7", durationSeconds: 60 }), ctxFor("7", ["chat"]));
    expect(out.isError).toBe(true);
    expect(out.content).toContain("may not use it");
    const sys = await executor.execute(call("sys_persona_update", { persona: "x".repeat(20) }), ctxFor("8", ["chat", "mod"]));
    expect(sys.isError).toBe(true);
  });

  test("argument validation errors go back to the model", async () => {
    const { executor, ctxFor } = setup();
    // A platform id never contains a colon or whitespace: a scope key is not a user id.
    const out = await executor.execute(call("mod_restrict", { targetUserId: "main:dm:7" }), ctxFor("8", ["mod"]));
    expect(out.isError).toBe(true);
    expect(out.content).toContain("Argument validation failed");
    const bad = await executor.execute({ id: "c", name: "mod_restrict", argumentsJson: "{oops" }, ctxFor("8", ["mod"]));
    expect(bad.content).toContain("JSON");
  });

  test("model-supplied chat ids are ignored; the trusted scope is used", async () => {
    const { executor, ctxFor, fake, repos } = setup();
    repos.acl.grant(GROUP_SCOPE, "user", "8", ["mod"], OWNER_ID);
    const out = await executor.execute(
      // Models often send numeric ids as JSON numbers; both forms are accepted.
      call("mod_restrict", { targetUserId: 7, durationSeconds: 3600, chatId: "-100666", chat_id: "-100666", scopeKey: groupScope("-100666") }),
      ctxFor("8", ["mod"]),
    );
    expect(out.isError).toBe(false);
    const muted = fake.callsOf("mute");
    expect(muted.length).toBe(1);
    expect(muted[0]?.args.slice(0, 2)).toEqual([GROUP_ID, "7"]);
  });

  test("owner, bot and group admins are protected from moderation", async () => {
    const { executor, ctxFor, fake } = setup();
    for (const target of [OWNER_ID, BOT.id, "50", "51"]) {
      const out = await executor.execute(call("mod_kick_ban", { targetUserId: target, permanentBan: true }), ctxFor("8", ["mod"]));
      expect(out.isError).toBe(true);
      expect(out.content).toContain("Refused");
    }
    expect(fake.callsOf("ban").length).toBe(0);
    expect(fake.callsOf("kick").length).toBe(0);
  });

  test("kick removes without banning; delete batches skip old and owner messages", async () => {
    const { executor, ctxFor, fake, repos } = setup();
    repos.acl.grant(GROUP_SCOPE, "user", "8", ["mod"], OWNER_ID);
    const kick = await executor.execute(call("mod_kick_ban", { targetUserId: "7" }), ctxFor("8", ["mod"]));
    expect(kick.isError).toBe(false);
    expect(fake.callsOf("kick").map((c) => c.args)).toEqual([[GROUP_ID, "7"]]);
    expect(fake.callsOf("ban").length).toBe(0);
    const ban = await executor.execute(call("mod_kick_ban", { targetUserId: "7", permanentBan: true, revokeMessages: true }), ctxFor("8", ["mod"]));
    expect(ban.isError).toBe(false);
    expect(fake.callsOf("ban").map((c) => c.args)).toEqual([[GROUP_ID, "7", { revokeMessages: true }]]);
    expect(fake.callsOf("unban").length).toBe(0);

    const now = Date.now();
    const add = (messageId: string, senderId: string, ageMs: number) =>
      repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId, senderId, senderName: "s", replyToId: null, kind: "text", content: "ad", createdAt: now - ageMs });
    add("1", "7", 1000);
    add("2", "7", 1000);
    add("3", "7", 49 * 3_600_000);
    add("4", OWNER_ID, 1000);
    const ids = Array.from({ length: 150 }, (_, i) => String(i + 1));
    const out = await executor.execute(call("mod_delete_batch", { msgIds: ids }), ctxFor("8", ["mod"]));
    const result = JSON.parse(out.content);
    expect(result.skippedOlderThan48h).toBe(1);
    expect(result.skippedOwnerMessages).toBe(1);
    expect(result.submittedForDeletion).toBe(148);
    const deleted = fake.callsOf("deleteMessage");
    expect(deleted.length).toBe(148);
    expect(deleted.every((c) => c.args[0] === GROUP_ID)).toBe(true);
    expect(deleted.map((c) => c.args[1])).not.toContain("3");
    expect(deleted.map((c) => c.args[1])).not.toContain("4");
    expect(repos.messages.get(GROUP_SCOPE, "1")).toBeNull();
    expect(repos.messages.get(GROUP_SCOPE, "4")).not.toBeNull();
  });

  test("non-owner acl holders cannot escalate or leave their scope", async () => {
    const { executor, ctxFor, repos } = setup();
    const ctx = ctxFor("51", ["chat", "mod", "acl"]);
    const escalate = await executor.execute(
      call("acl_grant", { subjectType: "user", subjectId: "7", capabilities: ["acl"] }),
      ctx,
    );
    expect(escalate.isError).toBe(true);
    const elsewhere = groupScope("-100666");
    const crossScope = await executor.execute(
      call("acl_grant", { subjectType: "user", subjectId: "7", capabilities: ["chat"], targetScopeKey: elsewhere }),
      ctx,
    );
    expect(crossScope.isError).toBe(false);
    expect(repos.acl.getRule(elsewhere, "user", "7")).toBeNull();
    expect(repos.acl.getRule(GROUP.key, "user", "7")?.capabilities).toEqual(["chat"]);
    const everyoneMod = await executor.execute(
      call("acl_grant", { subjectType: "role", subjectId: "everyone", capabilities: ["mod"] }),
      ctx,
    );
    expect(everyoneMod.isError).toBe(true);
    // The owner's own permissions can never be touched through ACL rules.
    const owner = await executor.execute(call("acl_grant", { subjectType: "user", subjectId: OWNER_ID, capabilities: ["chat"] }), ctx);
    expect(owner.isError).toBe(true);
  });

  test("owner may manage any scope; a global user rule is stored with its channel instance", async () => {
    const { executor, ctxFor, repos } = setup();
    const out = await executor.execute(
      call("acl_grant", { subjectType: "role", subjectId: "chat_admin", capabilities: ["chat", "mod"], targetScopeKey: GROUP.key }),
      ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM),
    );
    expect(out.isError).toBe(false);
    expect(repos.acl.getRule(GROUP.key, "role", "chat_admin")?.capabilities).toEqual(["chat", "mod"]);
    const legacyRole = await executor.execute(
      call("acl_grant", { subjectType: "role", subjectId: "tg_admin", capabilities: ["chat"], targetScopeKey: GROUP.key }),
      ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM),
    );
    expect(legacyRole.isError).toBe(true);
    const global = await executor.execute(
      call("acl_grant", { subjectType: "user", subjectId: "7", capabilities: ["chat"], targetScopeKey: "global" }),
      ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM),
    );
    expect(global.isError).toBe(false);
    expect(repos.acl.getRule("global", "user", globalSubjectId(INSTANCE, "7"))?.capabilities).toEqual(["chat"]);
    expect(repos.acl.getRule("global", "user", "7")).toBeNull();
    const list = JSON.parse((await executor.execute(call("acl_list", { all: true }), ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM))).content);
    expect(list.count).toBe(2);
  });

  test("memories are pinned to the caller's scope", async () => {
    const { executor, ctxFor, repos } = setup();
    const foreign = groupScope("-1");
    await executor.execute(call("memory_save", { fact: "本群的吉祥物是一只柴犬", scopeKey: foreign }), ctxFor("7", ["chat"]));
    expect(repos.memories.listRecent(GROUP.key).map((m) => m.fact)).toEqual(["本群的吉祥物是一只柴犬"]);
    expect(repos.memories.listRecent(foreign)).toEqual([]);
    const search = JSON.parse((await executor.execute(call("memory_search", { keyword: "吉祥物" }), ctxFor("7", ["chat"], groupScope("-100777")))).content);
    expect(search.count).toBe(0);
  });

  test("mod_pass_verify is pinned to the current group", async () => {
    const { executor, ctxFor, passed } = setup();
    await executor.execute(call("mod_pass_verify", { targetUserId: "7", chatId: "-1", scopeKey: groupScope("-1") }), ctxFor("8", ["mod"]));
    expect(passed).toEqual([[GROUP_SCOPE, "7"]]);
  });
});
