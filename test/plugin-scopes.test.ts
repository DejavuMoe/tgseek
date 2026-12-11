/**
 * Where a plugin is switched on (PL-2): `PluginScopes` over the real
 * `plugin_scopes` table. A plugin that reads what people write (messages,
 * member or reaction events, learning signals, history, memory) is on nowhere
 * until someone switches it on; any other running plugin is on everywhere
 * until someone switches it off. A row overrides the default either way.
 */
import { describe, expect, test } from "bun:test";
import { purgeDepartedChat } from "../src/db/repo/chat-purge";
import { needsConversationOptIn } from "../src/sdk/contract/manifest";
import { PluginScopes } from "../src/plugins/scopes";
import { dmScope, freshRepos, GROUP_SCOPE, groupScope, OWNER_DM } from "./helpers";
import { fullPermissions } from "./plugin-bundles";

const OTHER_GROUP = groupScope("-100777");
const OTHER_INSTANCE_GROUP = groupScope("-100123", "second");

/** A plugin that only adds tools and a command. */
const TOOLS_ONLY = fullPermissions({ tools: ["demo_tool"], automation: ["command:demo", "interval"], storage: ["plugin", "chat"] });
/** A plugin that reads every message. */
const OBSERVER = fullPermissions({ automation: ["observe:message"] });

function world() {
  const repos = freshRepos();
  const scopes = new PluginScopes(repos.pluginScopes);
  return { repos, scopes };
}

describe("needsConversationOptIn", () => {
  test("a plugin that reads messages, member or reaction events, sends learning signals, or reads history or memory waits to be switched on", () => {
    for (const automation of ["observe:message", "event:member", "event:reaction", "learning-signal"]) {
      expect(needsConversationOptIn(fullPermissions({ automation: [automation] })), automation).toBe(true);
    }
    for (const storage of ["chat-history", "memory"]) {
      expect(needsConversationOptIn(fullPermissions({ storage: [storage] })), storage).toBe(true);
    }
    // One reading permission among harmless ones is enough.
    expect(needsConversationOptIn(fullPermissions({ tools: ["a_tool"], automation: ["interval", "event:member"] }))).toBe(true);
  });

  test("a plugin that only adds tools, commands, timers, playbooks, providers or its own storage is on everywhere", () => {
    expect(needsConversationOptIn(fullPermissions())).toBe(false);
    expect(needsConversationOptIn(TOOLS_ONLY)).toBe(false);
    expect(needsConversationOptIn(fullPermissions({
      network: ["api.example.com"], secrets: ["github_pat"],
      automation: ["webhook", "notify", "llm", "provider:search", "provider:kb-import", "skills", "playbook:demo-watch", "command:hello"],
      storage: ["plugin", "chat"],
    }))).toBe(false);
  });
});

describe("PluginScopes", () => {
  test("a plugin that reads what people write is on nowhere by default, a tools-only plugin everywhere", () => {
    const { scopes } = world();
    scopes.declare("observer", OBSERVER);
    scopes.declare("tooly", TOOLS_ONLY);

    for (const scopeKey of [GROUP_SCOPE, OTHER_GROUP, OWNER_DM, OTHER_INSTANCE_GROUP]) {
      expect(scopes.isEnabled("observer", scopeKey), scopeKey).toBe(false);
      expect(scopes.isEnabled("tooly", scopeKey), scopeKey).toBe(true);
    }
    expect(scopes.defaultFor("observer")).toBe(false);
    expect(scopes.defaultFor("tooly")).toBe(true);
    expect(scopes.state("observer", GROUP_SCOPE)).toEqual({ enabled: false, byDefault: false, override: null });
    expect(scopes.state("tooly", GROUP_SCOPE)).toEqual({ enabled: true, byDefault: true, override: null });
  });

  test("a row switches a plugin on or off in exactly one conversation, and is stored", () => {
    const { repos, scopes } = world();
    scopes.declare("observer", OBSERVER);
    scopes.declare("tooly", TOOLS_ONLY);

    scopes.set("observer", GROUP_SCOPE, true, "1000");
    scopes.set("tooly", GROUP_SCOPE, false, "admin");

    expect(scopes.isEnabled("observer", GROUP_SCOPE)).toBe(true);
    expect(scopes.isEnabled("tooly", GROUP_SCOPE)).toBe(false);
    // The other conversations keep the default: another group, a direct chat, the same chat id on another instance.
    for (const scopeKey of [OTHER_GROUP, OWNER_DM, OTHER_INSTANCE_GROUP]) {
      expect(scopes.isEnabled("observer", scopeKey), scopeKey).toBe(false);
      expect(scopes.isEnabled("tooly", scopeKey), scopeKey).toBe(true);
    }
    expect(scopes.state("observer", GROUP_SCOPE)).toEqual({ enabled: true, byDefault: false, override: true });
    expect(scopes.state("tooly", GROUP_SCOPE)).toEqual({ enabled: false, byDefault: true, override: false });

    expect(repos.pluginScopes.all()).toMatchObject([
      { pluginId: "observer", scopeKey: GROUP_SCOPE, enabled: true, updatedBy: "1000" },
      { pluginId: "tooly", scopeKey: GROUP_SCOPE, enabled: false, updatedBy: "admin" },
    ]);
    expect(scopes.overridesFor("observer")).toMatchObject([{ scopeKey: GROUP_SCOPE, enabled: true }]);
    expect(scopes.enabledOverrides("observer")).toEqual([GROUP_SCOPE]);
    // A row that switches a plugin off is not an "enabled override".
    expect(scopes.enabledOverrides("tooly")).toEqual([]);

    // Switching again updates the same row.
    scopes.set("observer", GROUP_SCOPE, false, "2000");
    expect(scopes.isEnabled("observer", GROUP_SCOPE)).toBe(false);
    expect(repos.pluginScopes.listFor("observer")).toMatchObject([{ scopeKey: GROUP_SCOPE, enabled: false, updatedBy: "2000" }]);
  });

  test("the decisions survive a restart", () => {
    const { repos, scopes } = world();
    scopes.declare("observer", OBSERVER);
    scopes.set("observer", GROUP_SCOPE, true, "1000");
    scopes.set("observer", OTHER_GROUP, false, "1000");

    const restarted = new PluginScopes(repos.pluginScopes);
    // Nothing runs yet after a restart: a plugin that is not running is on nowhere, whatever was decided.
    expect(restarted.isEnabled("observer", GROUP_SCOPE)).toBe(false);
    restarted.declare("observer", OBSERVER);
    expect(restarted.isEnabled("observer", GROUP_SCOPE)).toBe(true);
    expect(restarted.isEnabled("observer", OTHER_GROUP)).toBe(false);
    expect(restarted.enabledOverrides("observer")).toEqual([GROUP_SCOPE]);
  });

  test("resetting a conversation returns the plugin to its default and deletes the row", () => {
    const { repos, scopes } = world();
    scopes.declare("observer", OBSERVER);
    scopes.declare("tooly", TOOLS_ONLY);
    scopes.set("observer", GROUP_SCOPE, true, "1000");
    scopes.set("tooly", GROUP_SCOPE, false, "1000");

    scopes.set("observer", GROUP_SCOPE, null, "1000");
    scopes.set("tooly", GROUP_SCOPE, null, "1000");

    expect(scopes.state("observer", GROUP_SCOPE)).toEqual({ enabled: false, byDefault: false, override: null });
    expect(scopes.state("tooly", GROUP_SCOPE)).toEqual({ enabled: true, byDefault: true, override: null });
    expect(repos.pluginScopes.all()).toEqual([]);
    expect(scopes.enabledOverrides("observer")).toEqual([]);
    // Resetting where nothing was decided is harmless.
    expect(() => scopes.set("observer", OTHER_GROUP, null, "1000")).not.toThrow();
  });

  test("a plugin that is not running is on nowhere, even where it was switched on", () => {
    const { scopes } = world();
    // Never declared: neither the default nor a decision makes it active.
    expect(scopes.isEnabled("ghost", GROUP_SCOPE)).toBe(false);
    expect(scopes.defaultFor("ghost")).toBe(false);
    scopes.set("ghost", GROUP_SCOPE, true, "1000");
    expect(scopes.isEnabled("ghost", GROUP_SCOPE)).toBe(false);
    expect(scopes.state("ghost", GROUP_SCOPE)).toEqual({ enabled: false, byDefault: false, override: true });

    // Once it runs, the stored decision applies; when it stops, it is off again.
    const stop = scopes.declare("ghost", OBSERVER);
    expect(scopes.isEnabled("ghost", GROUP_SCOPE)).toBe(true);
    stop();
    expect(scopes.isEnabled("ghost", GROUP_SCOPE)).toBe(false);

    // The same holds for a tools-only plugin: stopped means off everywhere.
    const stopTools = scopes.declare("tooly", TOOLS_ONLY);
    expect(scopes.isEnabled("tooly", OWNER_DM)).toBe(true);
    stopTools();
    expect(scopes.isEnabled("tooly", OWNER_DM)).toBe(false);
    expect(scopes.defaultFor("tooly")).toBe(false);
  });

  test("an upgrade that starts reading messages makes the plugin wait to be switched on where nobody decided", () => {
    const { scopes } = world();
    const v1 = scopes.declare("demo", TOOLS_ONLY);
    scopes.set("demo", OTHER_GROUP, true, "1000");
    expect(scopes.isEnabled("demo", GROUP_SCOPE)).toBe(true);
    v1();
    scopes.declare("demo", fullPermissions({ ...TOOLS_ONLY, automation: [...TOOLS_ONLY.automation, "observe:message"] }));
    expect(scopes.isEnabled("demo", GROUP_SCOPE)).toBe(false);
    // An explicit decision is kept across the upgrade.
    expect(scopes.isEnabled("demo", OTHER_GROUP)).toBe(true);
  });

  test("only conversation scope keys can be switched", () => {
    const { repos, scopes } = world();
    scopes.declare("observer", OBSERVER);
    for (const bad of ["global", "main:user:7", "", "main:chat:", "main:group:-100", "Main:chat:1", "global:chat:1", "main:chat:a b", "main:chat:1\n"]) {
      expect(() => scopes.set("observer", bad, true, "1000"), JSON.stringify(bad)).toThrow(RangeError);
    }
    expect(() => scopes.set("observer", "main:chat:1", null, "1000")).not.toThrow();
    expect(() => scopes.set("observer", "global", null, "1000")).toThrow(RangeError);
    expect(repos.pluginScopes.all()).toEqual([]);
  });

  test("uninstalling purges every decision about that plugin and no other", () => {
    const { repos, scopes } = world();
    scopes.declare("demo", OBSERVER);
    scopes.declare("demo-two", OBSERVER);
    scopes.set("demo", GROUP_SCOPE, true, "1000");
    scopes.set("demo", OTHER_GROUP, true, "1000");
    scopes.set("demo-two", GROUP_SCOPE, true, "1000");

    scopes.purge("demo");

    expect(repos.pluginScopes.listFor("demo")).toEqual([]);
    expect(scopes.isEnabled("demo", GROUP_SCOPE)).toBe(false);
    expect(scopes.enabledOverrides("demo")).toEqual([]);
    // A plugin whose id merely starts the same keeps its rows.
    expect(repos.pluginScopes.listFor("demo-two")).toMatchObject([{ scopeKey: GROUP_SCOPE, enabled: true }]);
    expect(scopes.isEnabled("demo-two", GROUP_SCOPE)).toBe(true);

    // A reinstall starts from the default again.
    const fresh = new PluginScopes(repos.pluginScopes);
    fresh.declare("demo", OBSERVER);
    expect(fresh.isEnabled("demo", GROUP_SCOPE)).toBe(false);
  });

  test("a conversation removed with its data leaves no stale switch behind", () => {
    const { repos, scopes } = world();
    scopes.declare("observer", OBSERVER);
    scopes.declare("tooly", TOOLS_ONLY);
    scopes.set("observer", GROUP_SCOPE, true, "1000");
    scopes.set("tooly", GROUP_SCOPE, false, "1000");
    scopes.set("observer", OTHER_GROUP, true, "1000");

    // The console deletes the rows with the chat, then tells the cache to forget the conversation.
    expect(purgeDepartedChat(repos.db, GROUP_SCOPE, { removeChat: true })).not.toBeNull();
    expect(repos.pluginScopes.all().map((row) => row.scopeKey)).toEqual([OTHER_GROUP]);
    scopes.forgetScope(GROUP_SCOPE);

    expect(scopes.state("observer", GROUP_SCOPE)).toEqual({ enabled: false, byDefault: false, override: null });
    expect(scopes.state("tooly", GROUP_SCOPE)).toEqual({ enabled: true, byDefault: true, override: null });
    // Other conversations keep their decisions.
    expect(scopes.isEnabled("observer", OTHER_GROUP)).toBe(true);
    expect(scopes.enabledOverrides("observer")).toEqual([OTHER_GROUP]);
  });

  test("forgetting one conversation does not touch a conversation whose key ends the same way", () => {
    const { scopes } = world();
    scopes.declare("observer", OBSERVER);
    const near = groupScope("-100123", "xmain");
    scopes.set("observer", GROUP_SCOPE, true, "1000");
    scopes.set("observer", near, true, "1000");
    scopes.forgetScope(GROUP_SCOPE);
    expect(scopes.isEnabled("observer", GROUP_SCOPE)).toBe(false);
    expect(scopes.isEnabled("observer", near)).toBe(true);
  });

  test("listeners hear of starts, stops and switches, and a throwing listener harms nobody", () => {
    const { scopes } = world();
    const heard: string[] = [];
    scopes.onChange(() => {
      throw new Error("listener bug");
    });
    const off = scopes.onChange((id) => heard.push(id));
    const stop = scopes.declare("observer", OBSERVER);
    scopes.set("observer", GROUP_SCOPE, true, "1000");
    scopes.set("observer", GROUP_SCOPE, null, "1000");
    stop();
    expect(heard).toEqual(["observer", "observer", "observer", "observer"]);
    off();
    scopes.declare("observer", OBSERVER);
    expect(heard).toHaveLength(4);
  });

  test("a direct chat is switched like any other conversation", () => {
    const { scopes } = world();
    scopes.declare("observer", OBSERVER);
    scopes.set("observer", dmScope("7"), true, "1000");
    expect(scopes.isEnabled("observer", dmScope("7"))).toBe(true);
    expect(scopes.isEnabled("observer", dmScope("8"))).toBe(false);
  });
});
