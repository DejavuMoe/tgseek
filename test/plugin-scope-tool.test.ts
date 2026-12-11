/**
 * `plugin_scope` (PL-2): a moderator decides whether a running plugin acts in
 * their own conversation. The tool grants nothing and writes only the switch
 * of the trusted conversation, never one named by the model.
 */
import { describe, expect, test } from "bun:test";
import { PluginScopes } from "../src/plugins/scopes";
import { scopeKeyOf } from "../src/scope";
import { createPluginScopeTool, type SwitchablePlugin } from "../src/tools/plugins";
import { ToolExecutor } from "../src/tools/executor";
import { ANONYMOUS_ADMIN_ACTOR, type ToolContext } from "../src/tools/types";
import { dmScope, freshRepos, GROUP_SCOPE, groupScope, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog, toolCtx } from "./helpers";
import { fullPermissions } from "./plugin-bundles";

const MEMBER = "7";
const OTHER_GROUP = groupScope("-100777");
const OBSERVER = fullPermissions({ automation: ["observe:message"] });
const TOOLS_ONLY = fullPermissions({ tools: ["demo_tool"] });

const PLUGINS: SwitchablePlugin[] = [
  { id: "observer", name: "Chat Observer", description: "Reads messages.", uses: ["observe:message"] },
  { id: "tooly", name: "Tooly", description: "Adds a tool.", uses: [] },
];

function world(running: SwitchablePlugin[] = PLUGINS) {
  const repos = freshRepos();
  const scopes = new PluginScopes(repos.pluginScopes);
  scopes.declare("observer", OBSERVER);
  scopes.declare("tooly", TOOLS_ONLY);
  const list = { running };
  const executor = new ToolExecutor([createPluginScopeTool({ scopes, running: () => list.running })], silentLog);
  const services = makeServices(repos, makePort(repos).port, { tools: executor });
  /** A moderator (not an owner) in the test group. */
  const modCtx = (over: Partial<ToolContext> = {}): ToolContext => ({
    ...toolCtx(services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, caps: ["chat", "mod"] }),
    ...over,
  });
  const run = async (ctx: ToolContext, args: Record<string, unknown>) => {
    const result = await executor.execute({ id: "c1", name: "plugin_scope", argumentsJson: JSON.stringify(args) }, ctx);
    return result.isError ? { error: result.content } : (JSON.parse(result.content) as Record<string, unknown>);
  };
  return { repos, scopes, executor, services, list, modCtx, run };
}

const visible = (w: ReturnType<typeof world>, ctx: ToolContext) => w.executor.visibleNames(ctx).includes("plugin_scope");

describe("who may use plugin_scope", () => {
  test("a member without mod neither sees nor runs it", async () => {
    const w = world();
    const member = toolCtx(w.services, { callerId: MEMBER, scopeKey: GROUP_SCOPE, caps: ["chat", "task"] });
    expect(visible(w, member)).toBe(false);
    const result = await w.run(member, { action: "enable", plugin: "observer" });
    expect(result.error).toContain("may not use it");
    expect(w.repos.pluginScopes.all()).toEqual([]);
    expect(w.scopes.isEnabled("observer", GROUP_SCOPE)).toBe(false);
  });

  test("a moderator in a group and the owner in a group or their own direct chat may use it", () => {
    const w = world();
    expect(visible(w, w.modCtx())).toBe(true);
    expect(visible(w, toolCtx(w.services, { scopeKey: GROUP_SCOPE }))).toBe(true);
    expect(visible(w, toolCtx(w.services, { scopeKey: OWNER_DM }))).toBe(true);
  });

  test("a direct chat that is not the owner's is not a place to switch plugins, even for a moderator", async () => {
    const w = world();
    const ctx = toolCtx(w.services, { callerId: MEMBER, scopeKey: dmScope(MEMBER), caps: ["chat", "mod"] });
    expect(ctx.isOwnerDm).toBe(false);
    expect(visible(w, ctx)).toBe(false);
    expect((await w.run(ctx, { action: "enable", plugin: "observer" })).error).toContain("may not use it");
    expect(w.repos.pluginScopes.all()).toEqual([]);
  });

  test("scheduled jobs, goal wakeups and background tasks never change where a plugin acts", async () => {
    const w = world();
    for (const autonomous of [{ job: { id: "j1", title: "Nightly" } }, { goalId: "g1" }, { backgroundTaskId: "b1" }]) {
      // Even under the owner's full authority.
      const ctx = { ...toolCtx(w.services, { scopeKey: GROUP_SCOPE }), ...autonomous };
      expect(visible(w, ctx), JSON.stringify(autonomous)).toBe(false);
      expect((await w.run(ctx, { action: "enable", plugin: "observer" })).error, JSON.stringify(autonomous)).toContain("may not use it");
    }
    expect(w.repos.pluginScopes.all()).toEqual([]);
  });

  test("a broadcast channel is not a conversation the tool works in", () => {
    const w = world();
    const channel = toolCtx(w.services, { scopeKey: scopeKeyOf("main", "channel", "-100555") });
    expect(visible(w, channel)).toBe(false);
  });

  test("with no running plugin there is nothing to offer", () => {
    const w = world([]);
    expect(visible(w, w.modCtx())).toBe(false);
    w.list.running = PLUGINS;
    expect(visible(w, w.modCtx())).toBe(true);
  });
});

describe("what plugin_scope does", () => {
  test("list shows each running plugin's state in this conversation", async () => {
    const w = world();
    w.scopes.set("tooly", GROUP_SCOPE, false, OWNER_ID);
    w.scopes.set("observer", OTHER_GROUP, true, OWNER_ID);
    expect(await w.run(w.modCtx(), { action: "list" })).toEqual({
      plugins: [
        { id: "observer", name: "Chat Observer", description: "Reads messages.", uses: ["observe:message"], enabledHere: false, enabledByDefault: false, decidedHere: false },
        { id: "tooly", name: "Tooly", description: "Adds a tool.", uses: [], enabledHere: false, enabledByDefault: true, decidedHere: true },
      ],
    });
  });

  test("enable, disable and default switch the plugin in the caller's conversation only", async () => {
    const w = world();
    const ctx = w.modCtx();

    expect(await w.run(ctx, { action: "enable", plugin: "observer" })).toMatchObject({ ok: true, plugin: { id: "observer", enabledHere: true, decidedHere: true } });
    expect(w.scopes.isEnabled("observer", GROUP_SCOPE)).toBe(true);
    expect(w.scopes.isEnabled("observer", OTHER_GROUP)).toBe(false);
    expect(w.repos.pluginScopes.all()).toMatchObject([{ pluginId: "observer", scopeKey: GROUP_SCOPE, enabled: true, updatedBy: MEMBER }]);

    expect(await w.run(ctx, { action: "disable", plugin: "tooly" })).toMatchObject({ ok: true, plugin: { id: "tooly", enabledHere: false, enabledByDefault: true } });
    expect(w.scopes.isEnabled("tooly", GROUP_SCOPE)).toBe(false);
    expect(w.scopes.isEnabled("tooly", OTHER_GROUP)).toBe(true);

    expect(await w.run(ctx, { action: "default", plugin: "observer" })).toMatchObject({ ok: true, plugin: { id: "observer", enabledHere: false, decidedHere: false } });
    expect(w.repos.pluginScopes.listFor("observer")).toEqual([]);
  });

  test("a scope the model puts into the arguments is ignored: the trusted conversation is switched", async () => {
    const w = world();
    const result = await w.run(w.modCtx(), {
      action: "enable", plugin: "observer", scope: OTHER_GROUP, scopeKey: OTHER_GROUP, scope_key: OTHER_GROUP, chat_id: "-100777",
    });
    expect(result).toMatchObject({ ok: true });
    expect(w.scopes.isEnabled("observer", OTHER_GROUP)).toBe(false);
    expect(w.scopes.isEnabled("observer", GROUP_SCOPE)).toBe(true);
    expect(w.repos.pluginScopes.all().map((row) => row.scopeKey)).toEqual([GROUP_SCOPE]);
  });

  test("a plugin can be named by id or by name, in any case", async () => {
    const w = world();
    expect(await w.run(w.modCtx(), { action: "enable", plugin: "  OBSERVER " })).toMatchObject({ ok: true, plugin: { id: "observer" } });
    expect(await w.run(w.modCtx(), { action: "disable", plugin: "chat observer" })).toMatchObject({ ok: true, plugin: { id: "observer", enabledHere: false } });
  });

  test("only a running plugin can be switched; a missing plugin argument is refused", async () => {
    const w = world([PLUGINS[1]!]);
    // `observer` is installed and declared, but not in the running list the tool was given.
    expect((await w.run(w.modCtx(), { action: "enable", plugin: "observer" })).error).toContain("No running plugin");
    expect((await w.run(w.modCtx(), { action: "enable", plugin: "ghost" })).error).toContain("No running plugin");
    for (const action of ["enable", "disable", "default"]) {
      expect((await w.run(w.modCtx(), { action })).error, action).toContain("needs plugin");
    }
    expect((await w.run(w.modCtx(), { action: "purge", plugin: "tooly" })).error).toContain("Argument validation failed");
    expect(w.repos.pluginScopes.all()).toEqual([]);
  });

  test("the owner's switch in their own direct chat is recorded under their id; an anonymous admin under the fixed actor", async () => {
    const w = world();
    await w.run(toolCtx(w.services, { scopeKey: OWNER_DM }), { action: "enable", plugin: "observer" });
    expect(w.repos.pluginScopes.listFor("observer")).toMatchObject([{ scopeKey: OWNER_DM, enabled: true, updatedBy: OWNER_ID }]);

    const anonymous = toolCtx(w.services, { callerId: null, scopeKey: GROUP_SCOPE, caps: ["chat", "mod"], isOwner: false });
    expect(await w.run(anonymous, { action: "disable", plugin: "tooly" })).toMatchObject({ ok: true });
    expect(w.repos.pluginScopes.listFor("tooly")).toMatchObject([{ scopeKey: GROUP_SCOPE, enabled: false, updatedBy: ANONYMOUS_ADMIN_ACTOR }]);
  });
});
