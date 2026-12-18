/**
 * The plugin facade acts only where the plugin is switched on (AGENTS.md §3, invariant 7): chat history, memory, a
 * model call bound to a conversation and a learning signal are checked against the trusted conversation when the call
 * is made, a malformed conversation key is refused, and a handle kept from a mount that has since stopped refuses
 * too. Buttons under a plugin's message are bounded and bound to their conversation, and a press is ignored once the
 * plugin is switched off there.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { ActionTokenStore } from "../src/format/action-tokens";
import { createKernel, PluginManager } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { PluginHooks, PluginScopes } from "../src/plugins";
import type { PluginHost } from "../src/plugins/host";
import { scopeFromKey } from "../src/scope";
import { definePlugin, PluginScopeError, PluginToolError, type PluginApi, type PluginButton, type PluginPermissions } from "../src/sdk";
import { BUTTON_LIMITS, toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_ID, groupScope, makePort, silentLog, TEST_KEY } from "./helpers";

const GROUP = groupScope(GROUP_ID);
const OTHER = groupScope("-100888");
const MALFORMED = ["", "global", "not a scope", "main:chat:", "main:user:7", "main:nope:1"];

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

type Api = PluginApi<Record<string, never>>;

const PERMISSIONS: Partial<PluginPermissions> = {
  storage: ["chat", "chat-history", "memory"],
  automation: ["llm", "learning-signal", "notify"],
};

/** A kernel whose plugin host records what reached it; `mounts` holds the api of every mount, oldest first. */
function world(permissions: Partial<PluginPermissions> = PERMISSIONS) {
  const repos = freshRepos({ owner: true });
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog, timeoutMs: 200 });
  const { port, fake } = makePort(repos);
  const actions = new ActionTokenStore();
  const reached: string[] = [];
  const host: PluginHost = {
    scopes, hooks, port, actions,
    history: (scopeKey, limit) => {
      reached.push(`history:${scopeKey}:${limit}`);
      return [];
    },
    memory: {
      search: async (scopeKey, query) => {
        reached.push(`memory.search:${scopeKey}:${query}`);
        return [];
      },
      save: async (_pluginId, scopeKey, fact) => {
        reached.push(`memory.save:${scopeKey}:${fact}`);
        return { status: "saved", id: "m1" } as never;
      },
    },
    llm: {
      generate: async (_pluginId: string, request: { scopeKey?: string }, _signal: AbortSignal, stillAllowed?: () => boolean) => {
        if (stillAllowed?.() === false) throw new PluginToolError("The plugin is not active here any more.");
        reached.push(`llm:${request.scopeKey ?? "-"}`);
        return { text: "ok" };
      },
      budget: () => ({ limit: 1_000, used: 0, remaining: 1_000 }),
    } as never,
    learning: {
      onPluginSignal: (signal: { scopeKey: string; outcome: string }) => {
        reached.push(`learning:${signal.scopeKey}:${signal.outcome}`);
        return true;
      },
    } as never,
  };
  const ctx = createKernel({
    repos, tools: new ToolExecutor([], silentLog), playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig, pluginHost: host,
  }, silentLog);
  const mounts: Api[] = [];
  const pressed: Array<{ action: string; data: string; scopeKey: string; user: string }> = [];
  const plugin = definePlugin({
    id: "probe", name: "Probe", description: "probe", version: "1.0.0", risk: "elevated", permissions, configSchema: z.object({}),
    setup(api) {
      mounts.push(api);
      if (permissions.automation?.includes("notify")) {
        api.on("action", (event) => { pressed.push({ action: event.action, data: event.data, scopeKey: event.scopeKey, user: event.user.id }); });
      }
    },
  });
  const manager = new PluginManager(ctx, [toPluginDefinition(plugin)], silentLog);
  disposers.push(async () => {
    await manager.disposeAll();
    repos.db.close();
  });
  const api = () => mounts.at(-1)!;
  const sentButtons = () => fake.calls.filter((call) => call.method === "send").map((call) => (call.args[2] as { buttons?: unknown } | undefined)?.buttons);
  return { repos, scopes, hooks, port, fake, actions, manager, mounts, api, reached, pressed, sentButtons };
}

/** Each facade call that reaches a conversation, run against one scope key. */
const calls = (api: Api, scopeKey: string) => ({
  history: async () => api.history.recent(scopeKey, 5),
  memorySearch: () => api.memory.search(scopeKey, "query"),
  llm: () => api.llm.generate({ scopeKey, system: "s", prompt: "p" } as never),
});

describe("a plugin's reach into a conversation", () => {
  test("history, memory, a model call and a learning signal work where the plugin is on and throw PluginScopeError where it is off", async () => {
    const w = world();
    await w.manager.enable("probe");
    w.scopes.set("probe", GROUP, true, "test");
    w.scopes.set("probe", OTHER, false, "test");
    const api = w.api();

    const here = calls(api, GROUP);
    expect(await here.history()).toEqual([]);
    expect(await here.memorySearch()).toEqual([]);
    expect(await api.memory.save(GROUP, "likes tea")).toMatchObject({ status: "saved" });
    expect(await here.llm()).toMatchObject({ text: "ok" });
    expect(api.learning.signal({ scopeKey: GROUP, outcome: "success" })).toBe(true);
    expect(w.reached).toEqual([`history:${GROUP}:5`, `memory.search:${GROUP}:query`, `memory.save:${GROUP}:likes tea`, `llm:${GROUP}`, `learning:${GROUP}:success`]);

    w.reached.length = 0;
    const there = calls(api, OTHER);
    await expect(there.history()).rejects.toBeInstanceOf(PluginScopeError);
    await expect(there.memorySearch()).rejects.toBeInstanceOf(PluginScopeError);
    await expect(api.memory.save(OTHER, "likes tea")).rejects.toBeInstanceOf(PluginScopeError);
    await expect(there.llm()).rejects.toBeInstanceOf(PluginScopeError);
    // A signal is evidence only: where the plugin is off it is not passed on.
    expect(api.learning.signal({ scopeKey: OTHER, outcome: "failure" })).toBe(false);
    // A conversation nobody decided on: a plugin that reads conversations is off there.
    await expect(calls(api, groupScope("-100777")).history()).rejects.toBeInstanceOf(PluginScopeError);
    expect(w.reached).toEqual([]);

    // Switched off where it was on: the next call is refused, with nothing reaching the host.
    w.scopes.set("probe", GROUP, false, "test");
    await expect(here.history()).rejects.toBeInstanceOf(PluginScopeError);
    await expect(here.memorySearch()).rejects.toBeInstanceOf(PluginScopeError);
    await expect(here.llm()).rejects.toBeInstanceOf(PluginScopeError);
    expect(api.learning.signal({ scopeKey: GROUP, outcome: "success" })).toBe(false);
    expect(w.reached).toEqual([]);
  });

  test("a malformed conversation key is a PluginToolError, before anything reaches the host", async () => {
    const w = world();
    await w.manager.enable("probe");
    const api = w.api();
    for (const bad of [...MALFORMED, 42 as unknown as string]) {
      const at = calls(api, bad);
      await expect(at.history(), String(bad)).rejects.toBeInstanceOf(PluginToolError);
      await expect(at.memorySearch(), String(bad)).rejects.toBeInstanceOf(PluginToolError);
      await expect(api.memory.save(bad, "fact"), String(bad)).rejects.toBeInstanceOf(PluginToolError);
      await expect(at.llm(), String(bad)).rejects.toBeInstanceOf(PluginToolError);
      if (typeof bad === "string") expect(() => api.learning.signal({ scopeKey: bad, outcome: "success" })).toThrow(PluginToolError);
      expect(api.conversations.isEnabled(bad)).toBe(false);
    }
    // A signal without a valid outcome is ignored, not an error.
    expect(api.learning.signal({ scopeKey: GROUP, outcome: "maybe" as never })).toBe(false);
    expect(w.reached).toEqual([]);
  });

  test("a handle kept from a mount that stopped refuses, even where the plugin is on again after a reload", async () => {
    const w = world();
    await w.manager.enable("probe");
    w.scopes.set("probe", GROUP, true, "test");
    const old = w.api();
    await w.manager.reload("probe");
    expect(w.mounts).toHaveLength(2);
    const current = w.api();
    expect(current).not.toBe(old);
    // The new mount works in the conversation.
    expect(await calls(current, GROUP).history()).toEqual([]);
    w.reached.length = 0;

    const kept = calls(old, GROUP);
    await expect(kept.history()).rejects.toBeInstanceOf(PluginToolError);
    await expect(kept.memorySearch()).rejects.toBeInstanceOf(PluginToolError);
    expect(await old.memory.save(GROUP, "fact")).toMatchObject({ status: "refused" });
    await expect(kept.llm()).rejects.toBeInstanceOf(PluginToolError);
    expect(old.learning.signal({ scopeKey: GROUP, outcome: "success" })).toBe(false);
    expect(await old.notify.sendMarkdown(GROUP, "still here?")).toBe(false);
    expect(w.reached).toEqual([]);

    // Disabled: nothing of either mount reaches a conversation.
    await w.manager.disable("probe");
    await expect(calls(current, GROUP).history()).rejects.toThrow();
    await expect(calls(current, GROUP).llm()).rejects.toThrow();
    expect(current.learning.signal({ scopeKey: GROUP, outcome: "success" })).toBe(false);
    expect(w.reached).toEqual([]);
  });
});

describe("buttons under a plugin's message", () => {
  const button = (over: Partial<PluginButton> = {}): PluginButton => ({ text: "OK", action: "confirm", ...over });
  const rows = (count: number, perRow: number) => Array.from({ length: count }, () => Array.from({ length: perRow }, () => button()));

  async function enabled() {
    const w = world();
    await w.manager.enable("probe");
    w.scopes.set("probe", GROUP, true, "test");
    return w;
  }

  test("are bounded in number, text and data, and a link must be http(s)", async () => {
    const w = await enabled();
    const send = (buttons: PluginButton[][]) => w.api().notify.sendMarkdown(GROUP, "pick one", { buttons });

    expect(await send(rows(BUTTON_LIMITS.rows, BUTTON_LIMITS.perRow))).toBe(true);
    for (const bad of [
      rows(BUTTON_LIMITS.rows + 1, 1),
      rows(1, BUTTON_LIMITS.perRow + 1),
      [[]],
      [[button({ text: "   " })]],
      [[button({ data: "x".repeat(BUTTON_LIMITS.dataChars + 1) })]],
      [[button({ data: 7 as never })]],
      [[button({ action: "Not An Action" })]],
      [[{ text: "no action" } as PluginButton]],
      [[{ text: "script", url: "javascript:alert(1)" }]],
      [[{ text: "file", url: "file:///etc/passwd" }]],
      [[{ text: "ftp", url: "ftp://example.com/x" }]],
      [[{ text: "junk", url: "not a url" }]],
      "rows" as never,
    ]) {
      await expect(send(bad)).rejects.toBeInstanceOf(PluginToolError);
    }
    // Only the first, valid message went out.
    expect(w.sentButtons()).toHaveLength(1);

    expect(await send([[
      { text: "Docs", url: "https://example.com/a b" },
      { text: "Plain", url: "http://example.com/" },
      button({ text: "y".repeat(BUTTON_LIMITS.textChars + 20), data: "d".repeat(BUTTON_LIMITS.dataChars) }),
    ]])).toBe(true);
    const [links] = w.sentButtons().at(-1) as Array<Array<{ text: string; url?: string; data?: string }>>;
    expect(links![0]).toEqual({ text: "Docs", url: "https://example.com/a%20b" });
    expect(links![1]).toEqual({ text: "Plain", url: "http://example.com/" });
    expect(links![2]!.text).toBe("y".repeat(BUTTON_LIMITS.textChars));
    expect(links![2]!.data).toStartWith("act:");
  });

  test("a press token is bound to the conversation, the plugin's own kind and, with onlyFor, one person", async () => {
    const w = await enabled();
    expect(await w.api().notify.sendMarkdown(GROUP, "for Bob", { buttons: [[button({ data: "42", onlyFor: "8" }), button({ action: "skip" })]] })).toBe(true);
    const [row] = w.sentButtons().at(-1) as Array<Array<{ data: string }>>;
    const bound = w.actions.get(row![0]!.data)!;
    expect(bound).toMatchObject({ kind: "plugin:probe", scopeKey: GROUP, allowedUserId: "8", requiredCaps: ["chat"], payload: { a: "confirm", d: "42" } });
    expect(w.actions.get(row![1]!.data)).toMatchObject({ kind: "plugin:probe", scopeKey: GROUP, allowedUserId: undefined, payload: { a: "skip", d: "" } });
  });

  test("a press reaches the handler where the plugin is on and is ignored once it is switched off there", async () => {
    const w = await enabled();
    expect(await w.api().notify.sendMarkdown(GROUP, "press", { buttons: [[button({ data: "first" })]] })).toBe(true);
    const [row] = w.sentButtons().at(-1) as Array<Array<{ data: string }>>;
    const token = w.actions.get(row![0]!.data)!;
    await token.run(scopeFromKey(GROUP), "7");
    expect(w.pressed).toEqual([{ action: "confirm", data: "first", scopeKey: GROUP, user: "7" }]);

    w.scopes.set("probe", GROUP, false, "test");
    await token.run(scopeFromKey(GROUP), "7");
    expect(w.pressed).toHaveLength(1);
    // Nor can a message with buttons be sent there now.
    expect(await w.api().notify.sendMarkdown(GROUP, "again", { buttons: [[button()]] })).toBe(false);

    w.scopes.set("probe", GROUP, true, "test");
    await token.run(scopeFromKey(GROUP), "7");
    expect(w.pressed).toHaveLength(2);
    // After the plugin stopped, a press of a token it issued earlier does nothing.
    await w.manager.disable("probe");
    expect(() => token.run(scopeFromKey(GROUP), "7")).toThrow("not registered");
    expect(w.pressed).toHaveLength(2);
  });
});
