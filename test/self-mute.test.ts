import { describe, expect, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { SELF_MUTE_LIMIT_SEC } from "../src/db/repo/settings";
import type { Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import {
  dmScope, FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";

/**
 * A member muting themselves (`self_mute`): the one moderation action that needs
 * no `mod`, because its only possible target is the trusted speaker of the turn.
 */
const OTHER_GROUP = "-100777";
const MEMBER = "7";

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
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { admins, auth });
  for (const chatId of [GROUP_ID, OTHER_GROUP]) {
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType: "group", title: `Group ${chatId}` });
  }
  const ctxFor = (callerId: string | null, caps: readonly Capability[] = ["chat"], scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps, scopeKey, chatTitle: "Test" });
  const visible = (ctx: ToolContext) => executor.getVisibleTools(ctx).map((tool) => tool.name);
  const run = async (ctx: ToolContext, name: string, args: unknown) => {
    const out = await executor.execute({ id: "c1", name, argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, json: out.isError ? null : (JSON.parse(out.content) as Record<string, unknown>) };
  };
  const mutes = () => fake.callsOf("mute").map((c) => c.args.slice(0, 2));
  return { repos, fake, executor, ctxFor, visible, run, mutes };
}

describe("the group's limit (selfMuteMaxSec)", () => {
  test("is off by default, kept within its bounds and survives other edits", () => {
    const { repos } = setup();
    expect(repos.settings.getChat(GROUP_SCOPE)!.selfMuteMaxSec).toBe(0);
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 })!.selfMuteMaxSec).toBe(600);
    // Another setting leaves it alone.
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { streaming: "off" })!.selfMuteMaxSec).toBe(600);
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 10 * SELF_MUTE_LIMIT_SEC })!.selfMuteMaxSec).toBe(SELF_MUTE_LIMIT_SEC);
    for (const off of [0, -5, Number.NaN]) {
      repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
      expect(repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: off })!.selfMuteMaxSec).toBe(0);
    }
    expect(repos.settings.getChat(groupScope(OTHER_GROUP))!.selfMuteMaxSec).toBe(0);
  });

  test("a stored value that is not a sane number reads as off, and a direct chat never has one", () => {
    const { repos } = setup();
    for (const stored of ['"600"', "true", "null", "-1", "0.4"]) {
      repos.db.run(`UPDATE chat_configs SET agent_config_json = '{"selfMuteMaxSec":${stored}}' WHERE scope_key = ?`, [GROUP_SCOPE]);
      expect(repos.settings.getChat(GROUP_SCOPE)!.selfMuteMaxSec).toBe(0);
    }
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER, chatType: "private", title: "u7" });
    expect(repos.settings.updateChatConfig(dmScope(MEMBER), { selfMuteMaxSec: 600 })!.selfMuteMaxSec).toBe(0);
  });

  test("a moderator sets it with mod_config_chat; a member cannot", async () => {
    const { repos, ctxFor, run, visible } = setup();
    expect(visible(ctxFor(MEMBER))).not.toContain("mod_config_chat");
    expect((await run(ctxFor(MEMBER), "mod_config_chat", { selfMuteMaxSec: 600 })).isError).toBe(true);
    expect(repos.settings.getChat(GROUP_SCOPE)!.selfMuteMaxSec).toBe(0);

    const set = await run(ctxFor("8", ["chat", "mod"]), "mod_config_chat", { selfMuteMaxSec: 900 });
    expect(set.json).toMatchObject({ updated: ["selfMuteMaxSec"], config: { selfMuteMaxSec: 900 } });
    expect(repos.settings.getChat(GROUP_SCOPE)!.selfMuteMaxSec).toBe(900);
    for (const bad of [-1, SELF_MUTE_LIMIT_SEC + 1, 12.5]) {
      expect((await run(ctxFor("8", ["chat", "mod"]), "mod_config_chat", { selfMuteMaxSec: bad })).isError).toBe(true);
    }
    expect((await run(ctxFor("8", ["chat", "mod"]), "mod_config_chat", { selfMuteMaxSec: 0 })).json).toMatchObject({ config: { selfMuteMaxSec: 0 } });
  });
});

describe("self_mute", () => {
  test("is not offered until the group turns it on, and then to a member with chat only", async () => {
    const { repos, ctxFor, visible, run, mutes } = setup();
    expect(visible(ctxFor(MEMBER))).not.toContain("self_mute");
    const refused = await run(ctxFor(MEMBER), "self_mute", { durationSeconds: 60 });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("may not use it");
    expect(mutes()).toEqual([]);

    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
    expect(visible(ctxFor(MEMBER))).toContain("self_mute");
    // Still no moderation tool: the member holds no mod.
    expect(visible(ctxFor(MEMBER)).filter((name) => name.startsWith("mod_"))).toEqual([]);
    // Someone the bot does not serve gets nothing; the other group and a direct chat are unaffected.
    expect(visible(ctxFor("9", []))).not.toContain("self_mute");
    expect(visible(ctxFor(MEMBER, ["chat"], groupScope(OTHER_GROUP)))).not.toContain("self_mute");
    expect(visible(ctxFor(MEMBER, ["chat"], dmScope(MEMBER)))).not.toContain("self_mute");
  });

  test("mutes the speaker and nobody else, whatever the model sends", async () => {
    const { repos, fake, ctxFor, run, mutes } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
    const before = Date.now();
    const out = await run(ctxFor(MEMBER), "self_mute", {
      durationSeconds: 120,
      // None of these is an argument of the tool: the target is the speaker, the group is the trusted one.
      targetUserId: "8", userId: "8", user_id: "8", chatId: OTHER_GROUP, chat_id: OTHER_GROUP, scopeKey: groupScope(OTHER_GROUP),
    });
    expect(out.isError).toBe(false);
    expect(out.json).toMatchObject({ ok: true, action: "self_muted", durationSeconds: 120 });
    expect(out.json).not.toHaveProperty("shortenedToGroupLimit");
    expect(mutes()).toEqual([[GROUP_ID, MEMBER]]);
    const until = fake.callsOf("mute")[0]!.args[2] as number;
    expect(until).toBeGreaterThanOrEqual(before + 120_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 120_000);
    // Nothing else happened to anyone.
    for (const method of ["ban", "kick", "unmute", "deleteMessages"]) expect(fake.callsOf(method)).toEqual([]);
  });

  test("a longer request is shortened to the group's limit and says so", async () => {
    const { repos, fake, ctxFor, run } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 300 });
    const before = Date.now();
    const out = await run(ctxFor(MEMBER), "self_mute", { durationSeconds: 3600 });
    expect(out.json).toMatchObject({ ok: true, durationSeconds: 300, shortenedToGroupLimit: true, groupLimitSeconds: 300 });
    const until = fake.callsOf("mute")[0]!.args[2] as number;
    expect(until).toBeLessThanOrEqual(Date.now() + 300_000);
    expect(until).toBeGreaterThanOrEqual(before + 300_000);
    // The schema has its own bounds: at least 30 seconds, never above the product limit, whole seconds only.
    for (const bad of [0, 5, SELF_MUTE_LIMIT_SEC + 1, 90.5, "forever"]) {
      expect((await run(ctxFor(MEMBER), "self_mute", { durationSeconds: bad })).isError).toBe(true);
    }
    expect((await run(ctxFor(MEMBER), "self_mute", {})).isError).toBe(true);
    expect(fake.callsOf("mute")).toHaveLength(1);
  });

  test("an owner, the group's creator and its admins are never muted", async () => {
    const { repos, ctxFor, run, mutes } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
    for (const [id, caps] of [[OWNER_ID, ["chat", "mod", "system"]], ["50", ["chat", "mod"]], ["51", ["chat", "mod"]]] as const) {
      const out = await run(ctxFor(id, caps), "self_mute", { durationSeconds: 60 });
      expect(out.isError).toBe(true);
      expect(out.content).toContain("never muted");
    }
    expect(mutes()).toEqual([]);
  });

  test("an admin posting as the group has no id to mute", async () => {
    const { repos, ctxFor, visible, run, mutes } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
    const anonymous = ctxFor(null, ["chat", "mod", "acl"]);
    expect(visible(anonymous)).not.toContain("self_mute");
    expect((await run(anonymous, "self_mute", { durationSeconds: 60 })).isError).toBe(true);
    expect(mutes()).toEqual([]);
  });

  test("only the turn of the member's own message offers it: no job, goal or background task", async () => {
    const { repos, ctxFor, visible, run, mutes } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
    const live = ctxFor(MEMBER);
    const autonomous: ToolContext[] = [
      { ...live, job: { id: "job1", title: "Nightly" } },
      { ...live, goalId: "goal1" },
      { ...live, backgroundTaskId: "bg1" },
    ];
    for (const ctx of autonomous) {
      expect(visible(ctx)).not.toContain("self_mute");
      const out = await run(ctx, "self_mute", { durationSeconds: 60 });
      expect(out.isError).toBe(true);
      expect(out.content).toContain("may not use it");
    }
    expect(mutes()).toEqual([]);
    expect(visible(live)).toContain("self_mute");
  });

  test("turning it off takes effect on the next call, even for a tool list built earlier", async () => {
    const { repos, ctxFor, visible, run, mutes } = setup();
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600 });
    const ctx = ctxFor(MEMBER);
    expect(visible(ctx)).toContain("self_mute");
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 0 });
    expect((await run(ctx, "self_mute", { durationSeconds: 60 })).isError).toBe(true);
    expect(mutes()).toEqual([]);
  });
});
