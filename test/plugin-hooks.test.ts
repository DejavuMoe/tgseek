/**
 * What plugins hang on the conversation flow: `PluginHooks`
 * delivers messages, member events and reactions only to plugins switched on
 * in that conversation, one plugin queue at a time, with a time limit per
 * handler and a bounded queue; it also holds the plugins' slash commands.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, PluginEngine, PluginOperationError, registerHostVirtualModules } from "../src/plugins";
import { HOOK_QUEUE_LIMIT, HOOK_STUCK_LIMIT, HOOK_TIMEOUT_MS, PluginHooks, type CommandInvocation, type PluginCommandEntry } from "../src/plugins/hooks";
import { normalizePermissions, permissionsHash, type PermissionGrant } from "../src/plugins/permissions";
import { PluginScopes } from "../src/plugins/scopes";
import { scopeFromKey } from "../src/scope";
import type { PluginMemberEvent, PluginMessage, PluginReactionEvent } from "../src/sdk/types";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_SCOPE, groupScope, OWNER_DM, silentLog, TEST_KEY } from "./helpers";
import { fullPermissions, pluginPackage, type TestPackage } from "./plugin-bundles";

registerHostVirtualModules();

const OTHER_GROUP = groupScope("-100777");
const OBSERVER = fullPermissions({ automation: ["observe:message", "event:member", "event:reaction"] });
const TOOLS_ONLY = fullPermissions({ tools: ["demo_tool"] });

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const message = (text: string, scopeKey = GROUP_SCOPE): PluginMessage => ({
  scopeKey, messageId: `m-${text}`, sender: { id: "7", name: "Alice" }, text, attachments: [], at: 1,
});

function world(opts: { timeoutMs?: number; queueLimit?: number } = {}) {
  const repos = freshRepos();
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog, ...opts });
  return { repos, scopes, hooks };
}

describe("event delivery", () => {
  test("every plugin gets its own copy of an event: what one changes, no other sees", async () => {
    const { scopes, hooks } = world();
    for (const id of ["first", "second"]) {
      scopes.declare(id, OBSERVER);
      scopes.set(id, GROUP_SCOPE, true, "1000");
    }
    const seen: string[] = [];
    const done = deferred();
    hooks.on("message", "first", (event) => {
      event.text = "rewritten";
      event.sender.name = "Mallory";
      event.attachments.push({ kind: "photo" });
    });
    hooks.on("message", "second", async (event) => {
      // Give the first plugin's handler every chance to run before this one reads.
      await Bun.sleep(5);
      seen.push(`${event.sender.name}: ${event.text} (${event.attachments.length})`);
      done.resolve();
    });
    const original = message("hello");
    hooks.emit("message", GROUP_SCOPE, original);
    await done.promise;
    expect(seen).toEqual(["Alice: hello (0)"]);
    // The core's own object is untouched too.
    expect(original).toMatchObject({ text: "hello", sender: { name: "Alice" }, attachments: [] });
  });

  test("an event reaches only the plugins switched on in its conversation", async () => {
    const { scopes, hooks } = world();
    scopes.declare("observer", OBSERVER);
    scopes.declare("tooly", TOOLS_ONLY);
    scopes.declare("switched", OBSERVER);
    scopes.set("switched", GROUP_SCOPE, true, "1000");
    // `stopped` was switched on here but is not running.
    scopes.set("stopped", GROUP_SCOPE, true, "1000");

    const got: Record<string, string[]> = { observer: [], tooly: [], switched: [], stopped: [] };
    for (const id of Object.keys(got)) hooks.on("message", id, (event) => void got[id]!.push(`${event.scopeKey}|${event.text}`));

    hooks.emit("message", GROUP_SCOPE, message("hello"));
    hooks.emit("message", OTHER_GROUP, message("elsewhere", OTHER_GROUP));
    hooks.emit("message", OWNER_DM, message("private", OWNER_DM));
    await hooks.idle();

    // Default off: the observer hears nothing anywhere it was not switched on.
    expect(got.observer).toEqual([]);
    // Default on: a plugin without reading permissions is active everywhere it subscribed.
    expect(got.tooly).toEqual([`${GROUP_SCOPE}|hello`, `${OTHER_GROUP}|elsewhere`, `${OWNER_DM}|private`]);
    expect(got.switched).toEqual([`${GROUP_SCOPE}|hello`]);
    expect(got.stopped).toEqual([]);
    expect(hooks.stats("switched")).toEqual({ delivered: 1, failed: 0, timedOut: 0, dropped: 0 });
    expect(hooks.stats("observer")).toEqual({ delivered: 0, failed: 0, timedOut: 0, dropped: 0 });
  });

  test("each kind of event goes only to the handlers of that kind", async () => {
    const { scopes, hooks } = world();
    scopes.declare("observer", OBSERVER);
    scopes.set("observer", GROUP_SCOPE, true, "1000");
    const seen: string[] = [];
    expect(hooks.has("message")).toBe(false);
    hooks.on("member", "observer", (event) => void seen.push(`member:${event.kind}:${event.user.id}`));
    hooks.on("reaction", "observer", (event) => void seen.push(`reaction:${event.added.join(",")}`));
    expect(hooks.has("member")).toBe(true);
    expect(hooks.has("reaction")).toBe(true);
    expect(hooks.has("message")).toBe(false);

    hooks.emit("message", GROUP_SCOPE, message("ignored"));
    const member: PluginMemberEvent = { kind: "joined", scopeKey: GROUP_SCOPE, user: { id: "9", name: "Bob" }, at: 1 };
    hooks.emit("member", GROUP_SCOPE, member);
    const reaction: PluginReactionEvent = { scopeKey: GROUP_SCOPE, messageId: "m1", user: { id: "9", name: "Bob" }, added: ["+1"], removed: [], at: 1 };
    hooks.emit("reaction", GROUP_SCOPE, reaction);
    await hooks.idle();
    expect(seen).toEqual(["member:joined:9", "reaction:+1"]);
  });

  test("emitting never waits for a handler and never throws because of one", async () => {
    const { scopes, hooks } = world({ timeoutMs: 10_000 });
    scopes.declare("slow", TOOLS_ONLY);
    const gate = deferred();
    let started = 0;
    hooks.on("message", "slow", async () => {
      started++;
      await gate.promise;
    });
    hooks.on("message", "slow", () => {
      throw new Error("sync failure");
    });
    // `emit` returns synchronously; the handler has not even started yet.
    expect(hooks.emit("message", GROUP_SCOPE, message("a"))).toBeUndefined();
    expect(started).toBe(0);
    await Bun.sleep(5);
    expect(started).toBe(1);
    gate.resolve();
    await hooks.idle();
    expect(hooks.stats("slow")).toEqual({ delivered: 1, failed: 1, timedOut: 0, dropped: 0 });
  });

  test("a throwing handler is counted and harms neither its other handlers nor other plugins", async () => {
    const { scopes, hooks } = world();
    scopes.declare("broken", TOOLS_ONLY);
    scopes.declare("healthy", TOOLS_ONLY);
    const got: string[] = [];
    hooks.on("message", "broken", async () => {
      throw new Error("boom");
    });
    hooks.on("message", "broken", (event) => void got.push(`broken-second:${event.text}`));
    hooks.on("message", "healthy", (event) => void got.push(`healthy:${event.text}`));

    hooks.emit("message", GROUP_SCOPE, message("one"));
    hooks.emit("message", GROUP_SCOPE, message("two"));
    await hooks.idle();

    expect(got.sort()).toEqual(["broken-second:one", "broken-second:two", "healthy:one", "healthy:two"]);
    expect(hooks.stats("broken")).toEqual({ delivered: 2, failed: 2, timedOut: 0, dropped: 0 });
    expect(hooks.stats("healthy")).toEqual({ delivered: 2, failed: 0, timedOut: 0, dropped: 0 });
  });

  test("a handler that runs out of time is aborted, counted, and the plugin's next event still runs", async () => {
    const { scopes, hooks } = world({ timeoutMs: 40 });
    scopes.declare("hung", TOOLS_ONLY);
    let signalOfFirst: AbortSignal | undefined;
    const handled: string[] = [];
    hooks.on("message", "hung", async (event, signal) => {
      if (event.text === "hang") {
        signalOfFirst = signal;
        await new Promise(() => undefined); // never settles
      }
      handled.push(event.text);
    });

    const started = performance.now();
    hooks.emit("message", GROUP_SCOPE, message("hang"));
    hooks.emit("message", GROUP_SCOPE, message("after"));
    await hooks.idle();

    expect(signalOfFirst?.aborted).toBe(true);
    expect(handled).toEqual(["after"]);
    expect(hooks.stats("hung")).toEqual({ delivered: 1, failed: 0, timedOut: 1, dropped: 0 });
    // The plugin's queue moved on after the limit, not after the handler (which never ends).
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("an event that waited is not delivered once the plugin was switched off in its conversation", async () => {
    const { scopes, hooks } = world();
    scopes.declare("reader", TOOLS_ONLY);
    const gate = deferred();
    const handled: string[] = [];
    hooks.on("message", "reader", async (event) => {
      handled.push(event.text);
      if (event.text === "first") await gate.promise;
    });
    hooks.emit("message", GROUP_SCOPE, message("first"));
    hooks.emit("message", GROUP_SCOPE, message("second"));
    await Bun.sleep(5);
    scopes.set("reader", GROUP_SCOPE, false, "test");
    gate.resolve();
    await hooks.idle();
    expect(handled).toEqual(["first"]);
    expect(hooks.stats("reader")).toEqual({ delivered: 1, failed: 0, timedOut: 0, dropped: 0 });
  });

  test("a plugin whose timed-out handlers are still running gets nothing new until one of them ends", async () => {
    const { scopes, hooks } = world({ timeoutMs: 20 });
    scopes.declare("hung", TOOLS_ONLY);
    const gates: Array<{ promise: Promise<void>; resolve: () => void }> = [];
    hooks.on("message", "hung", async () => {
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
    });
    for (let i = 0; i < HOOK_STUCK_LIMIT + 2; i++) hooks.emit("message", GROUP_SCOPE, message(`m${i}`));
    await hooks.idle();
    // Only as many handlers were started as may hang at once; the rest were dropped, not started.
    expect(gates).toHaveLength(HOOK_STUCK_LIMIT);
    expect(hooks.stats("hung")).toEqual({ delivered: 0, failed: 0, timedOut: HOOK_STUCK_LIMIT, dropped: 2 });

    gates[0]!.resolve();
    await Bun.sleep(5);
    hooks.emit("message", GROUP_SCOPE, message("again"));
    await hooks.idle();
    expect(gates).toHaveLength(HOOK_STUCK_LIMIT + 1);
    for (const gate of gates) gate.resolve();
  });

  test("the default limits are two seconds per handler and a hundred waiting events", () => {
    expect(HOOK_TIMEOUT_MS).toBe(2_000);
    expect(HOOK_QUEUE_LIMIT).toBe(100);
  });

  test("a plugin that falls behind loses its oldest waiting events, not other plugins' events", async () => {
    const { scopes, hooks } = world({ timeoutMs: 10_000, queueLimit: 2 });
    scopes.declare("laggard", TOOLS_ONLY);
    scopes.declare("quick", TOOLS_ONLY);
    const gate = deferred();
    const laggard: string[] = [];
    const quick: string[] = [];
    hooks.on("message", "laggard", async (event) => {
      if (event.text === "1") await gate.promise;
      laggard.push(event.text);
    });
    hooks.on("message", "quick", (event) => void quick.push(event.text));

    // Event 1 is running (blocked); 2 and 3 wait; 4 and 5 push the oldest waiting ones out.
    // Events arrive one by one; the quick plugin keeps up between them.
    for (const text of ["1", "2", "3", "4", "5"]) {
      hooks.emit("message", GROUP_SCOPE, message(text));
      await Bun.sleep(1);
    }
    expect(hooks.stats("laggard").dropped).toBe(2);
    gate.resolve();
    await hooks.idle();

    expect(laggard).toEqual(["1", "4", "5"]);
    expect(hooks.stats("laggard")).toEqual({ delivered: 3, failed: 0, timedOut: 0, dropped: 2 });
    expect(quick).toEqual(["1", "2", "3", "4", "5"]);
    expect(hooks.stats("quick")).toEqual({ delivered: 5, failed: 0, timedOut: 0, dropped: 0 });
  });

  test("one plugin's events are handled one at a time, in order", async () => {
    const { scopes, hooks } = world({ timeoutMs: 10_000 });
    scopes.declare("serial", TOOLS_ONLY);
    let running = 0;
    let peak = 0;
    const order: string[] = [];
    hooks.on("message", "serial", async (event) => {
      running++;
      peak = Math.max(peak, running);
      await Bun.sleep(2);
      order.push(event.text);
      running--;
    });
    for (const text of ["a", "b", "c", "d"]) hooks.emit("message", GROUP_SCOPE, message(text));
    await hooks.idle();
    expect(order).toEqual(["a", "b", "c", "d"]);
    expect(peak).toBe(1);
  });

  test("a disposed handler gets nothing more, and the kind is no longer listened to", async () => {
    const { scopes, hooks } = world();
    scopes.declare("observer", TOOLS_ONLY);
    const got: string[] = [];
    const off = hooks.on("message", "observer", (event) => void got.push(event.text));
    hooks.emit("message", GROUP_SCOPE, message("before"));
    await hooks.idle();
    off();
    off(); // twice is harmless
    expect(hooks.has("message")).toBe(false);
    hooks.emit("message", GROUP_SCOPE, message("after"));
    await hooks.idle();
    expect(got).toEqual(["before"]);
  });

  test("stats of a plugin that never got an event are zero, and are a copy", () => {
    const { hooks } = world();
    const stats = hooks.stats("nobody");
    expect(stats).toEqual({ delivered: 0, failed: 0, timedOut: 0, dropped: 0 });
    stats.delivered = 99;
    expect(hooks.stats("nobody").delivered).toBe(0);
  });
});

// ---------------------------------------------------------------- commands

function commandEntry(pluginId: string, name: string, over: Partial<PluginCommandEntry> = {}): PluginCommandEntry & { calls: CommandInvocation[] } {
  const calls: CommandInvocation[] = [];
  return {
    pluginId, name, description: `${name} command`, anyOf: ["chat"], scopes: ["chat", "dm"], ownerDmOnly: false,
    run: async (invocation) => void calls.push(invocation),
    calls,
    ...over,
  };
}

describe("slash commands", () => {
  test("a name another plugin holds is refused; the holder keeps it", () => {
    const { scopes, hooks } = world();
    scopes.declare("first", TOOLS_ONLY);
    scopes.declare("second", TOOLS_ONLY);
    const first = commandEntry("first", "hello");
    hooks.registerCommand(first);
    expect(() => hooks.registerCommand(commandEntry("second", "hello"))).toThrow(/already registered by plugin first/);
    // The same plugin cannot register a name twice either.
    expect(() => hooks.registerCommand(commandEntry("first", "hello"))).toThrow(/already registered/);
    expect(hooks.command("hello", GROUP_SCOPE)).toBe(first);
  });

  test("a command is offered only where its plugin is switched on", () => {
    const { scopes, hooks } = world();
    scopes.declare("observer", OBSERVER);
    scopes.declare("tooly", TOOLS_ONLY);
    hooks.registerCommand(commandEntry("observer", "watch"));
    hooks.registerCommand(commandEntry("tooly", "hello"));
    scopes.set("tooly", OTHER_GROUP, false, "1000");

    expect(hooks.command("watch", GROUP_SCOPE)).toBeUndefined();
    expect(hooks.command("hello", GROUP_SCOPE)?.pluginId).toBe("tooly");
    expect(hooks.command("hello", OTHER_GROUP)).toBeUndefined();
    expect(hooks.command("nonexistent", GROUP_SCOPE)).toBeUndefined();
    expect(hooks.commandsFor(GROUP_SCOPE).map((entry) => entry.name)).toEqual(["hello"]);
    expect(hooks.commandsFor(OTHER_GROUP)).toEqual([]);

    scopes.set("observer", GROUP_SCOPE, true, "1000");
    expect(hooks.command("watch", GROUP_SCOPE)?.pluginId).toBe("observer");
    // Sorted by name; every registered command is in the full list whatever its switches.
    expect(hooks.commandsFor(GROUP_SCOPE).map((entry) => entry.name)).toEqual(["hello", "watch"]);
    expect(hooks.commandsFor(OTHER_GROUP)).toEqual([]);
    expect(hooks.allCommands().map((entry) => entry.name)).toEqual(["hello", "watch"]);
  });

  test("a command that is not running is offered nowhere", () => {
    const { scopes, hooks } = world();
    const stop = scopes.declare("tooly", TOOLS_ONLY);
    hooks.registerCommand(commandEntry("tooly", "hello"));
    stop();
    expect(hooks.command("hello", GROUP_SCOPE)).toBeUndefined();
    expect(hooks.commandsFor(GROUP_SCOPE)).toEqual([]);
  });

  test("disposing removes the command, and a stale disposer cannot remove a newer holder", () => {
    const { scopes, hooks } = world();
    scopes.declare("first", TOOLS_ONLY);
    scopes.declare("second", TOOLS_ONLY);
    let changes = 0;
    hooks.onCommandsChanged(() => {
      throw new Error("menu refresh bug");
    });
    hooks.onCommandsChanged(() => void changes++);

    const dispose = hooks.registerCommand(commandEntry("first", "hello"));
    expect(changes).toBe(1);
    dispose();
    expect(changes).toBe(2);
    expect(hooks.allCommands()).toEqual([]);
    expect(hooks.command("hello", GROUP_SCOPE)).toBeUndefined();

    // The name is free again.
    const second = commandEntry("second", "hello");
    hooks.registerCommand(second);
    expect(changes).toBe(3);
    dispose();
    expect(changes).toBe(3);
    expect(hooks.command("hello", GROUP_SCOPE)).toBe(second);
  });

  test("the core's own command names cannot be declared by a plugin", () => {
    for (const name of ["pair", "help", "me", "forget", "start", "stop", "settings", "learned", "new", "retry", "skill", "model", "think", "usage"]) {
      expect(() => normalizePermissions({ automation: [`command:${name}`] }), name).toThrow();
    }
    for (const bad of ["command:Hello", "command:1x", "command:", `command:${"a".repeat(33)}`, "command:with-dash"]) {
      expect(() => normalizePermissions({ automation: [bad] }), bad).toThrow();
    }
    expect(normalizePermissions({ automation: ["command:hello", "command:x"] }).automation).toEqual(["command:hello", "command:x"]);
  });
});

// ---------------------------------------------------------------- with a real plugin bundle

/** The plugin engine over a kernel that has the host's scopes and hooks. */
function engineWorld() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-hooks-"));
  const repos = freshRepos();
  disposers.push(() => rmSync(dataDir, { recursive: true, force: true }), () => repos.db.close());
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog, timeoutMs: 1_000 });
  const channels = new ChannelRegistry(silentLog);
  const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog);
  const ctx = createKernel({
    repos, tools: new ToolExecutor([], silentLog), playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    channels, channelDrivers, http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog,
    appConfig: { timeZone: "UTC" } as AppConfig, pluginHost: { scopes, hooks },
  }, silentLog);
  const manager = createPluginManager(ctx, silentLog);
  const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: "0.6.4" });
  disposers.push(async () => {
    await manager.disposeAll();
    await channelDrivers.stopAll();
  });
  const seenOf = async (id: string, sha256: string) =>
    ((await import(pathToFileURL(engine.store.bundleFile(id, sha256)).href)) as { seen: { events: string[] } }).seen;
  return { repos, scopes, hooks, engine, seenOf };
}

const approve = (pkg: TestPackage) => ({ approval: { approved: true, permissionsHash: permissionsHash(pkg.manifest as unknown as PermissionGrant) } });

const invocation = (scopeKey: string, args: string): CommandInvocation => ({
  scope: scopeFromKey(scopeKey), chatTitle: "Test", caller: { id: "7", name: "Alice", isOwner: false, caps: new Set(["chat"]) },
  isOwnerDm: false, command: "hello", args, messageId: "41",
});

describe("hooks of an installed plugin", () => {
  test("a running plugin's command and reader follow its switch and go away when it stops", async () => {
    const w = engineWorld();
    const pkg = pluginPackage({
      risk: "elevated",
      permissions: { automation: ["command:hello", "observe:message"] },
      setup: `
    api.command({ name: "hello", description: "Says hello.", anyOf: ["chat"], async handler(c) { seen.events.push("cmd:" + c.args + "@" + c.chat.scopeKey); } });
    api.on("message", (m) => { seen.events.push("msg:" + m.text); });`,
    });
    await w.engine.install(pkg, approve(pkg));
    await w.engine.enable("demo");
    const seen = await w.seenOf("demo", pkg.sha256);

    // It reads messages, so it waits to be switched on: registered, but offered nowhere yet.
    expect(w.hooks.allCommands().map((entry) => entry.name)).toEqual(["hello"]);
    expect(w.hooks.has("message")).toBe(true);
    expect(w.scopes.defaultFor("demo")).toBe(false);
    expect(w.hooks.commandsFor(GROUP_SCOPE)).toEqual([]);
    w.hooks.emit("message", GROUP_SCOPE, message("unheard"));
    await w.hooks.idle();
    // Even called directly, the plugin's own runtime refuses a conversation it is off in.
    await expect(w.hooks.allCommands()[0]!.run(invocation(GROUP_SCOPE, "x"))).rejects.toThrow(/unavailable/);

    w.scopes.set("demo", GROUP_SCOPE, true, "1000");
    const entry = w.hooks.command("hello", GROUP_SCOPE);
    expect(entry).toMatchObject({ pluginId: "demo", name: "hello", description: "Says hello.", anyOf: ["chat"], scopes: ["chat", "dm"], ownerDmOnly: false });
    await entry!.run(invocation(GROUP_SCOPE, "world"));
    w.hooks.emit("message", GROUP_SCOPE, message("heard"));
    w.hooks.emit("message", OTHER_GROUP, message("other group", OTHER_GROUP));
    await w.hooks.idle();
    expect(seen.events.filter((e) => !e.startsWith("setup") && !e.startsWith("dispose"))).toEqual([`cmd:world@${GROUP_SCOPE}`, "msg:heard"]);

    // Switched off in the console: command and reader are gone with the fiber.
    await w.engine.disable("demo");
    expect(w.hooks.allCommands()).toEqual([]);
    expect(w.hooks.has("message")).toBe(false);
    expect(w.scopes.isEnabled("demo", GROUP_SCOPE)).toBe(false);
    // The decision itself is kept for the next start.
    await w.engine.enable("demo");
    expect(w.hooks.command("hello", GROUP_SCOPE)?.pluginId).toBe("demo");
  });

  test("a plugin that registers one of the core's command names does not start", async () => {
    const w = engineWorld();
    const pkg = pluginPackage({
      risk: "standard",
      permissions: { automation: ["command:hello"] },
      setup: `
    api.command({ name: "help", description: "Steals help.", anyOf: ["chat"], async handler() {} });`,
    });
    await w.engine.install(pkg, approve(pkg));
    const failure = await w.engine.enable("demo").catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PluginOperationError);
    expect((failure as PluginOperationError).code).toBe("PLUGIN_START_FAILED");
    expect((failure as Error).message).toContain("reserved");
    expect(w.hooks.allCommands()).toEqual([]);
  });

  test("a plugin cannot register a command its manifest does not list", async () => {
    const w = engineWorld();
    const pkg = pluginPackage({
      risk: "standard",
      permissions: { automation: ["command:hello"] },
      setup: `
    api.command({ name: "other", description: "Not approved.", anyOf: ["chat"], async handler() {} });`,
    });
    await w.engine.install(pkg, approve(pkg));
    expect(await w.engine.enable("demo").then(() => null, (err: PluginOperationError) => err.code)).toBe("PLUGIN_START_FAILED");
    expect(w.hooks.allCommands()).toEqual([]);
  });
});
