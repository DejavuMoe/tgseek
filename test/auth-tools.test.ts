import { describe, expect, test } from "bun:test";
import { AdminCache, AuthService } from "../src/bot/middlewares/auth";
import { CAPABILITIES, scopeForChat, type Capability, type Scope } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { BOT, FakeApi, freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const GROUP: Scope = scopeForChat({ id: GROUP_ID, type: "supergroup" });

function setup() {
  const repos = freshRepos();
  const fake = new FakeApi();
  fake.admins = [
    { id: 50, status: "creator" },
    { id: 51, status: "administrator" },
  ];
  const { port } = makePort(repos, fake);
  const admins = new AdminCache(port, silentLog);
  const auth = new AuthService(repos, admins, OWNER_ID);
  const passed: Array<[number, number]> = [];
  const executor = createToolExecutor(silentLog);
  const ctxFor = (callerId: number, caps: Iterable<Capability>, scope: Scope = GROUP): ToolContext => ({
    caller: { id: callerId, displayName: `u${callerId}`, caps: new Set(caps), isOwner: callerId === OWNER_ID },
    scope,
    chatTitle: "Test",
    isOwnerDm: scope.type === "dm" && callerId === OWNER_ID,
    services: makeServices(repos, port, {
      admins,
      verification: {
        passManually: async (c: number, u: number) => {
          passed.push([c, u]);
          return true;
        },
      },
    }),
    log: silentLog,
  });
  return { repos, fake, auth, admins, executor, ctxFor, passed };
}

describe("capability merging (§6.3)", () => {
  test("owner gets everything, strangers nothing", async () => {
    const { auth } = setup();
    expect([...(await auth.capabilitiesFor(OWNER_ID, GROUP))].sort()).toEqual([...CAPABILITIES].sort());
    expect([...(await auth.capabilitiesFor(7, GROUP))]).toEqual([]);
    expect([...(await auth.capabilitiesFor(7, scopeForChat({ id: 7, type: "private" })))]).toEqual([]);
  });

  test("unions global, scoped, everyone and tg_admin rules", async () => {
    const { auth, repos } = setup();
    repos.acl.grant("global", "user", "7", ["chat"], OWNER_ID);
    repos.acl.grant(GROUP.key, "user", "8", ["mod"], OWNER_ID);
    repos.acl.grant(GROUP.key, "role", "everyone", ["chat"], OWNER_ID);
    repos.acl.grant(GROUP.key, "role", "tg_admin", ["mod", "acl"], OWNER_ID);
    expect([...(await auth.capabilitiesFor(7, GROUP))].sort()).toEqual(["chat"]);
    expect([...(await auth.capabilitiesFor(8, GROUP))].sort()).toEqual(["chat", "mod"]);
    expect([...(await auth.capabilitiesFor(51, GROUP))].sort()).toEqual(["acl", "chat", "mod"]);
    // Rules of another group never apply.
    const other = scopeForChat({ id: -100999, type: "supergroup" });
    expect([...(await auth.capabilitiesFor(8, other))]).toEqual([]);
    // Anonymous admins (sent as the group) are treated as tg_admin.
    expect([...(await auth.capabilitiesFor(null, GROUP))].sort()).toEqual(["acl", "chat", "mod"]);
  });

  test("mod is stripped outside groups and system is never granted", async () => {
    const { auth, repos } = setup();
    const dm = scopeForChat({ id: 7, type: "private" });
    repos.acl.grant("global", "user", "7", ["chat", "mod"], OWNER_ID);
    expect([...(await auth.capabilitiesFor(7, dm))]).toEqual(["chat"]);
    repos.db.run(
      `INSERT OR REPLACE INTO acl_rules VALUES ('global','user','7','["chat","system"]',1,0)`,
    );
    expect((await auth.capabilitiesFor(7, dm)).has("system")).toBe(false);
  });

  test("admin list is cached and can be invalidated", async () => {
    const { admins, fake } = setup();
    expect(await admins.isAdmin(GROUP_ID, 51)).toBe(true);
    expect(await admins.isAdmin(GROUP_ID, 52)).toBe(false);
    expect(fake.callsOf("getChatAdministrators").length).toBe(1);
    admins.invalidate(GROUP_ID);
    await admins.isAdmin(GROUP_ID, 51);
    expect(fake.callsOf("getChatAdministrators").length).toBe(2);
  });
});

describe("tool visibility (§6.4 line 2)", () => {
  const names = (tools: Array<{ name: string }>) => tools.map((t) => t.name).sort();

  test("plain chat users only see memory tools", () => {
    const { executor, ctxFor } = setup();
    expect(names(executor.getVisibleTools(ctxFor(7, ["chat"])))).toEqual(["memory_list", "memory_save", "memory_search"]);
  });

  test("moderators see group tools but no system tools", () => {
    const { executor, ctxFor } = setup();
    const visible = names(executor.getVisibleTools(ctxFor(8, ["chat", "mod"])));
    expect(visible).toContain("mod_restrict");
    expect(visible).toContain("mod_delete_batch");
    expect(visible).toContain("memory_delete");
    expect(visible.some((n) => n.startsWith("sys_") || n.startsWith("acl_"))).toBe(false);
  });

  test("owner sees system tools only in the owner DM (persona excepted); task tools follow the task capability", () => {
    const { executor, ctxFor } = setup();
    const inGroup = names(executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES)));
    // Only the secret-free persona tool follows the owner into groups.
    expect(inGroup.filter((n) => n.startsWith("sys_"))).toEqual(["sys_persona_update"]);
    expect(names(executor.getVisibleTools(ctxFor(8, ["chat", "mod", "acl", "task"])))).not.toContain("sys_persona_update");
    const dm = scopeForChat({ id: OWNER_ID, type: "private" });
    const inDm = names(executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES, dm)));
    expect(inDm).toContain("sys_provider_upsert");
    expect(inDm).toContain("sys_inspect_chats");
    expect(inDm).toContain("sys_sticker_manage");
    expect(inDm.some((n) => n.startsWith("mod_"))).toBe(false);
    for (const name of ["digest_generate", "channel_publish", "web_fetch_clean", "job_manage"]) {
      expect(inDm).toContain(name);
      expect(inGroup).toContain(name);
      expect(names(executor.getVisibleTools(ctxFor(8, ["chat", "mod"])))).not.toContain(name);
    }
    const withTask = names(executor.getVisibleTools(ctxFor(8, ["chat", "task"])));
    expect(withTask).toEqual(expect.arrayContaining(["digest_generate", "channel_publish", "web_fetch_clean", "job_manage"]));
    // A non-owner's DM offers no digest (nothing to summarize there).
    const strangerDm = names(executor.getVisibleTools(ctxFor(8, ["chat", "task"], scopeForChat({ id: 8, type: "private" }))));
    expect(strangerDm).not.toContain("digest_generate");
    expect(strangerDm).toContain("job_manage");
  });

  test("tool schemas are valid JSON Schema objects", () => {
    const { executor, ctxFor } = setup();
    const dm = scopeForChat({ id: OWNER_ID, type: "private" });
    for (const t of [...executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES)), ...executor.getVisibleTools(ctxFor(OWNER_ID, CAPABILITIES, dm))]) {
      expect(t.parameters.type).toBe("object");
      expect(t.description.length).toBeGreaterThan(5);
    }
  });
});

describe("executor re-authorization and scope pinning (§6.4 line 3)", () => {
  const call = (name: string, args: unknown) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

  test("calls to invisible tools are refused", async () => {
    const { executor, ctxFor } = setup();
    const out = await executor.execute(call("mod_restrict", { targetTgId: 7, durationSeconds: 60 }), ctxFor(7, ["chat"]));
    expect(out.isError).toBe(true);
    expect(out.content).toContain("无权");
    const sys = await executor.execute(call("sys_persona_update", { persona: "x".repeat(20) }), ctxFor(8, ["chat", "mod"]));
    expect(sys.isError).toBe(true);
  });

  test("argument validation errors go back to the model", async () => {
    const { executor, ctxFor } = setup();
    const out = await executor.execute(call("mod_restrict", { targetTgId: "abc" }), ctxFor(8, ["mod"]));
    expect(out.isError).toBe(true);
    expect(out.content).toContain("参数校验失败");
    const bad = await executor.execute({ id: "c", name: "mod_restrict", argumentsJson: "{oops" }, ctxFor(8, ["mod"]));
    expect(bad.content).toContain("JSON");
  });

  test("model-supplied chat ids are ignored; the trusted scope is used", async () => {
    const { executor, ctxFor, fake } = setup();
    const out = await executor.execute(
      call("mod_restrict", { targetTgId: 7, durationSeconds: 3600, chatId: -100666, chat_id: -100666 }),
      ctxFor(8, ["mod"]),
    );
    expect(out.isError).toBe(false);
    const restrict = fake.callsOf("restrictChatMember");
    expect(restrict.length).toBe(1);
    expect(restrict[0]?.args[0]).toBe(GROUP_ID);
  });

  test("owner, bot and group admins are protected from moderation", async () => {
    const { executor, ctxFor, fake } = setup();
    for (const target of [OWNER_ID, BOT.id, 50, 51]) {
      const out = await executor.execute(call("mod_kick_ban", { targetTgId: target, permanentBan: true }), ctxFor(8, ["mod"]));
      expect(out.isError).toBe(true);
      expect(out.content).toContain("拒绝执行");
    }
    expect(fake.callsOf("banChatMember").length).toBe(0);
  });

  test("kick bans then unbans; delete batches skip old and owner messages", async () => {
    const { executor, ctxFor, fake, repos } = setup();
    const kick = await executor.execute(call("mod_kick_ban", { targetTgId: 7 }), ctxFor(8, ["mod"]));
    expect(kick.isError).toBe(false);
    expect(fake.callsOf("banChatMember").length).toBe(1);
    expect(fake.callsOf("unbanChatMember").length).toBe(1);

    const now = Date.now();
    const add = (msgId: number, senderId: number, ageMs: number) =>
      repos.messages.upsert({ chatId: GROUP_ID, msgId, senderId, senderName: "s", replyToMsgId: null, kind: "text", content: "ad", createdAt: now - ageMs });
    add(1, 7, 1000);
    add(2, 7, 1000);
    add(3, 7, 49 * 3_600_000);
    add(4, OWNER_ID, 1000);
    const ids = Array.from({ length: 150 }, (_, i) => i + 1);
    const out = await executor.execute(call("mod_delete_batch", { msgIds: ids }), ctxFor(8, ["mod"]));
    const result = JSON.parse(out.content);
    expect(result.skippedOlderThan48h).toBe(1);
    expect(result.skippedOwnerMessages).toBe(1);
    expect(result.submittedForDeletion).toBe(148);
    const batches = fake.callsOf("deleteMessages");
    expect(batches.length).toBe(2);
    expect((batches[0]?.args[1] as number[]).length).toBe(100);
    expect(repos.messages.get(GROUP_ID, 1)).toBeNull();
  });

  test("non-owner acl holders cannot escalate or leave their scope", async () => {
    const { executor, ctxFor, repos } = setup();
    const ctx = ctxFor(51, ["chat", "mod", "acl"]);
    const escalate = await executor.execute(
      call("acl_grant", { subjectType: "user", subjectId: "7", capabilities: ["acl"] }),
      ctx,
    );
    expect(escalate.isError).toBe(true);
    const crossScope = await executor.execute(
      call("acl_grant", { subjectType: "user", subjectId: "7", capabilities: ["chat"], targetScopeKey: "chat:-100666" }),
      ctx,
    );
    expect(crossScope.isError).toBe(false);
    expect(repos.acl.getRule("chat:-100666", "user", "7")).toBeNull();
    expect(repos.acl.getRule(GROUP.key, "user", "7")?.capabilities).toEqual(["chat"]);
    const everyoneMod = await executor.execute(
      call("acl_grant", { subjectType: "role", subjectId: "everyone", capabilities: ["mod"] }),
      ctx,
    );
    expect(everyoneMod.isError).toBe(true);
  });

  test("owner may manage any scope", async () => {
    const { executor, ctxFor, repos } = setup();
    const dm = scopeForChat({ id: OWNER_ID, type: "private" });
    const out = await executor.execute(
      call("acl_grant", { subjectType: "role", subjectId: "tg_admin", capabilities: ["chat", "mod"], targetScopeKey: GROUP.key }),
      ctxFor(OWNER_ID, CAPABILITIES, dm),
    );
    expect(out.isError).toBe(false);
    expect(repos.acl.getRule(GROUP.key, "role", "tg_admin")?.capabilities).toEqual(["chat", "mod"]);
    const list = JSON.parse((await executor.execute(call("acl_list", { all: true }), ctxFor(OWNER_ID, CAPABILITIES, dm))).content);
    expect(list.count).toBe(1);
  });

  test("memories are pinned to the caller's scope", async () => {
    const { executor, ctxFor, repos } = setup();
    await executor.execute(call("memory_save", { fact: "本群的吉祥物是一只柴犬", scopeKey: "chat:-1" }), ctxFor(7, ["chat"]));
    expect(repos.memories.listRecent(GROUP.key).map((m) => m.fact)).toEqual(["本群的吉祥物是一只柴犬"]);
    expect(repos.memories.listRecent("chat:-1")).toEqual([]);
    const other = scopeForChat({ id: -100777, type: "supergroup" });
    const search = JSON.parse((await executor.execute(call("memory_search", { keyword: "吉祥物" }), ctxFor(7, ["chat"], other))).content);
    expect(search.count).toBe(0);
  });

  test("mod_pass_verify is pinned to the current group", async () => {
    const { executor, ctxFor, passed } = setup();
    await executor.execute(call("mod_pass_verify", { targetTgId: 7, chatId: -1 }), ctxFor(8, ["mod"]));
    expect(passed).toEqual([[GROUP_ID, 7]]);
  });
});
