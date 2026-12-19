/**
 * Slash commands (v0.6.4): the core's command router. A message that
 * starts with `/name` is a command only when the conversation offers that
 * name; authorization is code (the caller's capabilities, a plugin command's
 * `anyOf`, `scopes` and `ownerDmOnly`); replies are notices in the reader's
 * language that are never recorded; anything else takes the ordinary path.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRouter, CORE_COMMANDS, parseCommand, type CommandCall } from "../src/agent/commands";
import { turnQueueKey } from "../src/agent/conversation";
import { startFreshContext } from "../src/agent/fresh-context";
import { commandTextOf, InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { Repos } from "../src/db/repo";
import { defaultLocale, t, type Locale } from "../src/i18n";
import type { LlmRegistry } from "../src/llm/registry";
import { Logger } from "../src/logger";
import { consolidateDeterministic } from "../src/memory/consolidator";
import { ProfileStore } from "../src/memory/profile";
import { PluginHooks, type CommandInvocation, type PluginCommandEntry } from "../src/plugins/hooks";
import { PluginScopes } from "../src/plugins/scopes";
import { scopeFromKey, type Capability, type Scope } from "../src/scope";
import { PluginToolError } from "../src/sdk/errors";
import { SkillManager } from "../src/skills/manager";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import {
  dmScope, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, sender, silentLog,
} from "./helpers";
import { closeAll, learningWorld } from "./learning-helpers";
import { fullPermissions } from "./plugin-bundles";

const ALICE = "7";
const BOB = "8";
const OTHER_GROUP_ID = "-100777";
const OTHER_GROUP = groupScope(OTHER_GROUP_ID);
const OBSERVER = fullPermissions({ automation: ["observe:message", "command:watch"] });
const TOOLS_ONLY = fullPermissions({ automation: ["command:hello"] });

interface Sent {
  kind: "html" | "plain";
  scopeKey: string;
  text: string;
  opts: Record<string, unknown>;
}

interface Entry extends PluginCommandEntry {
  calls: CommandInvocation[];
}

/** Keeps what was logged as a warning, so a test can tell a failure was logged rather than shown. */
class RecordingLogger extends Logger {
  readonly warnings: Array<{ text: string; fields: unknown }> = [];
  override warn(text: string, fields?: Record<string, unknown>): void {
    this.warnings.push({ text, fields });
    super.warn(text, fields);
  }
}

function entry(pluginId: string, name: string, over: Partial<PluginCommandEntry> = {}): Entry {
  const calls: CommandInvocation[] = [];
  return {
    pluginId, name, description: `${name} does things`, anyOf: ["chat"], scopes: ["chat", "dm"], ownerDmOnly: false,
    run: async (invocation) => void calls.push(invocation),
    calls,
    ...over,
  };
}

function world(opts: { failSend?: boolean; scrub?: (text: string) => string; stopTurn?: (scope: Scope, callerId: string | null, threadId?: string) => boolean; now?: () => number; freshContext?: (scope: Scope, callerId: string | null, threadId?: string) => { lane: boolean; conversation: boolean } } = {}) {
  const repos = freshRepos();
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog });
  const profiles = new ProfileStore(repos);
  const sent: Sent[] = [];
  const port = {
    sendHtml: async (scopeKey: string, text: string, sendOpts: Record<string, unknown> = {}) => {
      if (opts.failSend) throw new Error("platform down");
      sent.push({ kind: "html", scopeKey, text, opts: sendOpts });
      return ["900"];
    },
    sendPlain: async (scopeKey: string, text: string, sendOpts: Record<string, unknown> = {}) => {
      if (opts.failSend) throw new Error("platform down");
      sent.push({ kind: "plain", scopeKey, text, opts: sendOpts });
      return ["901"];
    },
  };
  const log = new RecordingLogger({ test: true });
  const warnings = log.warnings;
  const router = new CommandRouter({ repos, port: port as never, profiles, hooks, ...(opts.scrub ? { scrub: opts.scrub } : {}), ...(opts.stopTurn ? { stopTurn: opts.stopTurn } : {}), ...(opts.now ? { now: opts.now } : {}), ...(opts.freshContext ? { freshContext: opts.freshContext } : {}), log });
  /** Matches and runs `text` as `caller` would send it; returns what the bot said (null: not a command here). */
  const send = async (text: string, scopeKey: string, caller: Partial<Omit<CommandCall["caller"], "caps">> & { caps?: Iterable<Capability> } = {}, extra: Partial<CommandCall> = {}) => {
    const scope = scopeFromKey(scopeKey);
    const matched = router.match(text, scope, "tgseek_bot");
    if (!matched) return null;
    const before = sent.length;
    await router.run(matched, {
      scope,
      chatTitle: "Test Group",
      caller: { id: ALICE, name: "Alice", isOwner: false, isAdmin: false, ...caller, caps: new Set(caller.caps ?? ["chat"]) },
      messageId: "41",
      ...extra,
    });
    return sent.slice(before);
  };
  return { repos, scopes, hooks, profiles, sent, router, send, warnings };
}

/** A conversation the bot knows, with its own notice language. */
function knownChat(repos: Repos, scopeKey: string, locale: Locale | null): void {
  const scope = scopeFromKey(scopeKey);
  repos.settings.ensureChat({ instanceId: scope.instanceId, platform: PLATFORM, chatId: scope.chatId, chatType: scope.type === "dm" ? "private" : "group", title: "Test Group" });
  repos.settings.updateChatConfig(scopeKey, { locale });
}

describe("parseCommand", () => {
  test("reads the name, an addressed account and the arguments", () => {
    expect(parseCommand("/help")).toEqual({ name: "help", args: "" });
    expect(parseCommand("  /Help@TgSeek_Bot   some  args  ")).toEqual({ name: "help", target: "TgSeek_Bot", args: "some  args" });
    expect(parseCommand("/forget me\nplease")).toEqual({ name: "forget", args: "me\nplease" });
    expect(parseCommand("/my_cmd2 x")).toEqual({ name: "my_cmd2", args: "x" });
    expect(parseCommand(`/${"a".repeat(32)}`)?.name).toBe("a".repeat(32));
  });

  test("anything that is not a command at the start of the message is null", () => {
    for (const text of [
      "hello /help", "/", "//help", "/1abc", "/a-b", "/help@", "/help@bad/name", `/${"a".repeat(33)}`, "", "help", "/help@x!y",
    ]) {
      expect(parseCommand(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("CommandRouter.match", () => {
  test("the core's own commands are always offered; an unknown name is no command", () => {
    const w = world();
    for (const name of CORE_COMMANDS) {
      expect(w.router.match(`/${name}`, scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toMatchObject({ kind: "core", name });
    }
    expect(w.router.match("/unknown things", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toBeNull();
    expect(w.router.match("just text", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toBeNull();
  });

  test("a command addressed to another account is no command here; the bot's own handle matches in any case", () => {
    const w = world();
    const scope = scopeFromKey(GROUP_SCOPE);
    expect(w.router.match("/help@other_bot", scope, "tgseek_bot")).toBeNull();
    expect(w.router.match("/help@TGSEEK_BOT", scope, "tgseek_bot")).toMatchObject({ kind: "core", name: "help" });
    // Without a known handle of its own, the bot cannot be the one addressed.
    expect(w.router.match("/help@tgseek_bot", scope, undefined)).toBeNull();
    expect(w.router.match("/help", scope, undefined)).toMatchObject({ kind: "core", name: "help" });
  });

  test("a plugin command is offered only where its plugin is on, and only in the kinds of conversation it names", () => {
    const w = world();
    w.scopes.declare("observer", OBSERVER);
    w.scopes.declare("tooly", TOOLS_ONLY);
    w.hooks.registerCommand(entry("observer", "watch"));
    w.hooks.registerCommand(entry("tooly", "hello", { scopes: ["dm"] }));

    // Off by default (it reads messages): no command, the message goes to the model.
    expect(w.router.match("/watch", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toBeNull();
    w.scopes.set("observer", GROUP_SCOPE, true, OWNER_ID);
    expect(w.router.match("/WATCH now", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toMatchObject({ kind: "plugin", entry: { pluginId: "observer" }, parsed: { name: "watch", args: "now" } });
    expect(w.router.match("/watch", scopeFromKey(OTHER_GROUP), "tgseek_bot")).toBeNull();

    // A direct-chat-only command is no command in a group.
    expect(w.router.match("/hello", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toBeNull();
    expect(w.router.match("/hello", scopeFromKey(dmScope(ALICE)), "tgseek_bot")).toMatchObject({ kind: "plugin" });
  });

  test("a plugin entry that somehow holds a core name never replaces the core's command", () => {
    const w = world();
    w.scopes.declare("tooly", TOOLS_ONLY);
    const rogue = entry("tooly", "help");
    w.hooks.registerCommand(rogue);
    w.hooks.registerCommand(entry("tooly", "learned"));
    expect(w.router.match("/help", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toMatchObject({ kind: "core", name: "help" });
    expect(w.router.match("/learned", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toMatchObject({ kind: "core", name: "learned" });
  });
});

describe("plugin commands", () => {
  test("the handler gets the trusted caller, the conversation and the arguments", async () => {
    const w = world();
    w.scopes.declare("tooly", TOOLS_ONLY);
    const hello = entry("tooly", "hello");
    w.hooks.registerCommand(hello);
    const said = await w.send("/HELLO@tgseek_bot  big   world ", GROUP_SCOPE, { caps: ["chat", "mod"] }, { threadId: "5" });
    expect(said).toEqual([]);
    expect(hello.calls).toHaveLength(1);
    const call = hello.calls[0]!;
    expect(call).toMatchObject({ command: "hello", args: "big   world", messageId: "41", threadId: "5", chatTitle: "Test Group", isOwnerDm: false });
    expect(call.scope.key).toBe(GROUP_SCOPE);
    expect(call.caller).toMatchObject({ id: ALICE, name: "Alice", isOwner: false });
    expect([...call.caller.caps].sort()).toEqual(["chat", "mod"]);
  });

  test("a caller without any capability of anyOf is refused and the handler does not run", async () => {
    const w = world();
    w.scopes.declare("tooly", TOOLS_ONLY);
    const ban = entry("tooly", "hello", { anyOf: ["mod", "acl"] });
    w.hooks.registerCommand(ban);
    const said = await w.send("/hello", GROUP_SCOPE, { caps: ["chat"] });
    expect(ban.calls).toEqual([]);
    expect(said).toHaveLength(1);
    expect(said![0]).toMatchObject({ kind: "html", scopeKey: GROUP_SCOPE, text: t(defaultLocale(), "chat.command.denied", { command: "hello" }) });
    expect(said![0]!.opts).toMatchObject({ replyTo: "41", record: false });

    await w.send("/hello", GROUP_SCOPE, { caps: ["chat", "acl"] });
    expect(ban.calls).toHaveLength(1);
  });

  test("an owner-DM-only command runs only for an owner in a direct chat", async () => {
    const w = world();
    w.scopes.declare("tooly", TOOLS_ONLY);
    const admin = entry("tooly", "hello", { anyOf: ["system"], ownerDmOnly: true });
    w.hooks.registerCommand(admin);
    const refusal = t(defaultLocale(), "chat.command.ownerDmOnly", { command: "hello" });

    // The owner, but in a group.
    expect((await w.send("/hello", GROUP_SCOPE, { id: OWNER_ID, isOwner: true, caps: ["chat", "mod", "acl", "task", "code", "system"] }))![0]!.text).toBe(refusal);
    // A member in their own direct chat, even one who somehow holds every capability.
    expect((await w.send("/hello", dmScope(ALICE), { caps: ["chat", "mod", "acl", "task", "code", "system"] }))![0]!.text).toBe(refusal);
    expect(admin.calls).toEqual([]);

    expect(await w.send("/hello", OWNER_DM, { id: OWNER_ID, isOwner: true, caps: ["chat", "system"] })).toEqual([]);
    expect(admin.calls).toHaveLength(1);
    expect(admin.calls[0]).toMatchObject({ isOwnerDm: true, caller: { isOwner: true } });
  });

  test("what a plugin wrote for the caller is shown as plain bounded text; any other failure becomes a short notice", async () => {
    const w = world();
    w.scopes.declare("tooly", TOOLS_ONLY);
    w.hooks.registerCommand(entry("tooly", "hello", { run: async (call) => { throw new PluginToolError(`<b>${call.args}</b> ${"x".repeat(700)}`); } }));
    w.hooks.registerCommand(entry("tooly", "crash", { run: async () => { throw new Error("secret internal detail"); } }));
    w.hooks.registerCommand(entry("tooly", "blank", { run: async () => { throw new PluginToolError("   "); } }));

    const told = await w.send("/hello bad input", GROUP_SCOPE, {}, { threadId: "5" });
    expect(told).toHaveLength(1);
    expect(told![0]).toMatchObject({ kind: "plain", scopeKey: GROUP_SCOPE, opts: { replyTo: "41", threadId: "5", record: false } });
    expect(told![0]!.text.startsWith("<b>bad input</b> x")).toBe(true);
    expect(told![0]!.text).toHaveLength(500);

    const crashed = await w.send("/crash", GROUP_SCOPE);
    expect(crashed).toEqual([expect.objectContaining({ kind: "html", text: t(defaultLocale(), "chat.command.failed", { command: "crash" }) })]);
    expect(crashed![0]!.text).not.toContain("secret internal detail");
    expect(w.warnings.some((entry) => entry.text === "command failed")).toBe(true);

    // An empty PluginToolError says nothing to the caller: the general notice is used.
    const blank = await w.send("/blank", GROUP_SCOPE);
    expect(blank![0]).toMatchObject({ kind: "html", text: t(defaultLocale(), "chat.command.failed", { command: "blank" }) });
  });

  test("running a command never throws, even when the notice cannot be sent", async () => {
    const w = world({ failSend: true });
    w.scopes.declare("tooly", TOOLS_ONLY);
    w.hooks.registerCommand(entry("tooly", "hello", { anyOf: ["mod"] }));
    w.hooks.registerCommand(entry("tooly", "crash", { run: async () => { throw new Error("boom"); } }));
    await expect(w.send("/hello", GROUP_SCOPE)).resolves.toEqual([]);
    await expect(w.send("/crash", GROUP_SCOPE)).resolves.toEqual([]);
    await expect(w.send("/help", GROUP_SCOPE)).resolves.toEqual([]);
  });
});

describe("/help", () => {
  test("lists the core's commands and only the plugin commands the caller may use here, in the chat's language", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    w.scopes.declare("observer", OBSERVER);
    w.scopes.declare("tooly", TOOLS_ONLY);
    w.hooks.registerCommand(entry("tooly", "hello", { description: "Greets <you>", descriptions: { en: "Greets <you> in English" }, usage: "<name>" }));
    w.hooks.registerCommand(entry("tooly", "modonly", { anyOf: ["mod"] }));
    w.hooks.registerCommand(entry("tooly", "secret", { anyOf: ["system"], ownerDmOnly: true }));
    w.hooks.registerCommand(entry("tooly", "dmonly", { scopes: ["dm"] }));
    w.hooks.registerCommand(entry("observer", "watch"));

    const [help] = (await w.send("/help", GROUP_SCOPE))!;
    expect(help).toMatchObject({ kind: "html", opts: { replyTo: "41", record: false, markdown: false } });
    const lines = help!.text.split("\n");
    expect(lines).toEqual([
      `<b>${t("en", "chat.command.help.title")}</b>`,
      `/help — ${t("en", "chat.command.help.help")}`,
      `/me — ${t("en", "chat.command.help.me")}`,
      `/learned — ${t("en", "chat.command.help.learned")}`,
      `/forget — ${t("en", "chat.command.help.forget")}`,
      `/new — ${t("en", "chat.command.help.new")}`,
      `/retry — ${t("en", "chat.command.help.retry")}`,
      `/skill — ${t("en", "chat.command.help.skill")}`,
      `/stop — ${t("en", "chat.command.help.stop")}`,
      "/hello <code>&lt;name&gt;</code> — Greets &lt;you&gt; in English",
    ]);

    // A moderator sees the moderator's command too; the plugin switched on here appears once it is on.
    w.scopes.set("observer", GROUP_SCOPE, true, OWNER_ID);
    const mod = (await w.send("/help", GROUP_SCOPE, { caps: ["chat", "mod"] }))![0]!.text;
    expect(mod).toContain("/modonly — modonly does things");
    expect(mod).toContain("/watch — watch does things");
    expect(mod).not.toContain("/secret");
    expect(mod).not.toContain("/dmonly");

    // The owner in their own direct chat (default language) sees the owner-only and direct-chat commands, not the observer (off there).
    const owner = (await w.send("/help", OWNER_DM, { id: OWNER_ID, isOwner: true, caps: ["chat", "mod", "system"] }))![0]!.text;
    expect(owner.split("\n")[0]).toBe(`<b>${t(defaultLocale(), "chat.command.help.title")}</b>`);
    expect(owner).toContain("/secret — secret does things");
    expect(owner).toContain("/dmonly — dmonly does things");
    expect(owner).not.toContain("/watch");
  });

  test("a description in the reader's language is preferred, the plain one is the fallback", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    knownChat(w.repos, OTHER_GROUP, "zh-CN");
    w.scopes.declare("tooly", TOOLS_ONLY);
    w.hooks.registerCommand(entry("tooly", "hello", { description: "Plain description", descriptions: { en: "English description" } }));
    expect((await w.send("/help", GROUP_SCOPE))![0]!.text).toContain("/hello — English description");
    expect((await w.send("/help", OTHER_GROUP))![0]!.text).toContain("/hello — Plain description");
    expect((await w.send("/help", OTHER_GROUP))![0]!.text.split("\n")[1]).toBe(`/help — ${t("zh-CN", "chat.command.help.help")}`);
  });
});

describe("/me", () => {
  test("shows the caller's role, capabilities and, in a group, only the profile entries meant to be seen there", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    knownChat(w.repos, dmScope(ALICE), "en");
    w.profiles.save(INSTANCE, ALICE, { fact: "Call me Ali", interaction: true });
    w.profiles.save(INSTANCE, ALICE, { fact: "I live in <Berlin>", category: "fact" });
    w.profiles.save(INSTANCE, BOB, { fact: "Bob likes tea", interaction: true });

    const group = (await w.send("/me", GROUP_SCOPE, { caps: ["mod", "chat"] }))![0]!.text;
    expect(group.split("\n")).toEqual([
      `<b>${t("en", "chat.command.me.title", { name: "Alice" })}</b>`,
      t("en", "chat.command.me.role", { role: t("en", "chat.command.me.role.member") }),
      t("en", "chat.command.me.caps", { caps: "<code>chat</code> <code>mod</code>" }),
      "",
      `<b>${t("en", "chat.command.me.profile")}</b>`,
      "• Call me Ali",
      "",
      `<i>${t("en", "chat.command.me.private")}</i>`,
    ]);
    expect(group).not.toContain("Berlin");
    expect(group).not.toContain("Bob likes tea");

    const own = (await w.send("/me", dmScope(ALICE)))![0]!.text;
    expect(own).toContain("• Call me Ali");
    expect(own).toContain("• I live in &lt;Berlin&gt;");
    expect(own).not.toContain(t("en", "chat.command.me.private"));
    expect(own).not.toContain("Bob likes tea");
  });

  test("an administrator and an owner are named as such; an anonymous sender has no profile section", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    const admin = (await w.send("/me", GROUP_SCOPE, { isAdmin: true }))![0]!.text;
    expect(admin).toContain(t("en", "chat.command.me.role", { role: t("en", "chat.command.me.role.admin") }));
    expect(admin).toContain(t("en", "chat.command.me.profileEmpty"));
    const owner = (await w.send("/me", GROUP_SCOPE, { id: OWNER_ID, isOwner: true, isAdmin: true }))![0]!.text;
    expect(owner).toContain(t("en", "chat.command.me.role", { role: t("en", "chat.command.me.role.owner") }));
    const anonymous = (await w.send("/me", GROUP_SCOPE, { id: null, name: "Group <Admin>", isAdmin: true, caps: [] }))![0]!.text;
    expect(anonymous.split("\n")).toEqual([
      `<b>${t("en", "chat.command.me.title", { name: "Group &lt;Admin&gt;" })}</b>`,
      t("en", "chat.command.me.role", { role: t("en", "chat.command.me.role.admin") }),
      t("en", "chat.command.me.caps", { caps: "—" }),
    ]);
  });
});

describe("what a caller may do, in /me and /help (AD-5)", () => {
  test("lists the self-service actions the group switched on, and none that never apply to the caller", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    const selfTitle = `<b>${t("en", "chat.command.self.title")}</b>`;
    expect((await w.send("/me", GROUP_SCOPE))![0]!.text).not.toContain(selfTitle);
    expect((await w.send("/help", GROUP_SCOPE))![0]!.text).not.toContain(selfTitle);

    w.repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 600, selfKick: true, selfDeleteMaxMin: 120, selfRemind: true });
    const expected = [
      "",
      selfTitle,
      `• ${t("en", "chat.command.self.mute", { span: "10 minutes" })}`,
      `• ${t("en", "chat.command.self.kick")}`,
      `• ${t("en", "chat.command.self.delete", { span: "2 hours" })}`,
      `• ${t("en", "chat.command.self.remind", { n: 3 })}`,
    ];
    for (const command of ["/me", "/help"]) {
      const text = (await w.send(command, GROUP_SCOPE))![0]!.text;
      expect(text).toContain(expected.join("\n"));
    }
    // An admin and an owner are never muted or removed: those two lines are left out for them.
    for (const caller of [{ isAdmin: true }, { id: OWNER_ID, isOwner: true }]) {
      const text = (await w.send("/me", GROUP_SCOPE, caller))![0]!.text;
      expect(text).not.toContain(t("en", "chat.command.self.kick"));
      expect(text).not.toContain("mute you");
      expect(text).toContain(t("en", "chat.command.self.remind", { n: 3 }));
    }
    // Someone posting as the group has no self to act on; a direct chat has no such switches.
    expect((await w.send("/me", GROUP_SCOPE, { id: null, isAdmin: true }))![0]!.text).not.toContain(selfTitle);
    knownChat(w.repos, dmScope(ALICE), "en");
    expect((await w.send("/help", dmScope(ALICE)))![0]!.text).not.toContain(selfTitle);
    // A time that is not a whole minute is shown exactly.
    w.repos.settings.updateChatConfig(GROUP_SCOPE, { selfMuteMaxSec: 45, selfKick: false, selfDeleteMaxMin: 0, selfRemind: false });
    expect((await w.send("/me", GROUP_SCOPE))![0]!.text).toContain(t("en", "chat.command.self.mute", { span: "45 seconds" }));
  });

  test("/me names the tools a limited rule gives and the bounds on moderation", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    const text = (await w.send("/me", GROUP_SCOPE, { tools: ["mod_restrict", "mod_delete_batch"], bounds: { maxMuteSec: 3600, deleteWindowMin: 30 } }))![0]!.text;
    expect(text.split("\n").slice(2, 6)).toEqual([
      t("en", "chat.command.me.caps", { caps: "<code>chat</code>" }),
      t("en", "chat.command.me.tools", { tools: "<code>mod_delete_batch</code> <code>mod_restrict</code>" }),
      t("en", "chat.command.me.muteBound", { span: "1 hour" }),
      t("en", "chat.command.me.deleteBound", { span: "30 minutes" }),
    ]);
    const plain = (await w.send("/me", GROUP_SCOPE, { bounds: { maxMuteSec: null, deleteWindowMin: null } }))![0]!.text;
    expect(plain).not.toContain("Muting others");
    expect(plain).not.toContain("Also may use");
  });
});

describe("/forget", () => {
  const episode = (repos: Repos, scopeKey: string, callerId: string) => repos.episodes.insert({
    scopeKey, threadId: "", laneKey: `${scopeKey}#${callerId}`, callerId, authority: { owner: false, caps: ["chat"] }, title: "Work", request: "r",
    actions: "", result: "", outcome: "done", tools: [], turnCount: 1, firstEventId: 0, lastEventId: 0, startedAt: 1, endedAt: 2,
  });

  test("needs the word me, then deletes the caller's profile and the caller's own episodes of this conversation", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    w.profiles.save(INSTANCE, ALICE, { fact: "Call me Ali", interaction: true });
    w.profiles.save(INSTANCE, ALICE, { fact: "I am a nurse" });
    w.profiles.save(INSTANCE, BOB, { fact: "Bob likes tea" });
    episode(w.repos, GROUP_SCOPE, ALICE);
    episode(w.repos, GROUP_SCOPE, BOB);
    episode(w.repos, OTHER_GROUP, ALICE);

    expect((await w.send("/forget", GROUP_SCOPE))![0]!.text).toBe(t("en", "chat.command.forget.usage"));
    expect((await w.send("/forget everything", GROUP_SCOPE))![0]!.text).toBe(t("en", "chat.command.forget.usage"));
    expect(w.profiles.list(INSTANCE, ALICE)).toHaveLength(2);

    const done = (await w.send("/forget ME", GROUP_SCOPE))![0]!;
    expect(done.text).toBe(t("en", "chat.command.forget.done", { profile: 2, episodes: 1 }));
    expect(done.opts).toMatchObject({ record: false });
    expect(w.profiles.list(INSTANCE, ALICE)).toEqual([]);
    expect(w.repos.episodes.count(GROUP_SCOPE, ALICE)).toBe(0);
    // Nobody else's records, and not the caller's records of another conversation.
    expect(w.profiles.list(INSTANCE, BOB)).toHaveLength(1);
    expect(w.repos.episodes.count(GROUP_SCOPE, BOB)).toBe(1);
    expect(w.repos.episodes.count(OTHER_GROUP, ALICE)).toBe(1);
  });

  test("an anonymous sender has nothing to forget", async () => {
    const w = world();
    w.profiles.save(INSTANCE, ALICE, { fact: "Call me Ali" });
    expect((await w.send("/forget me", GROUP_SCOPE, { id: null }))![0]!.text).toBe(t(defaultLocale(), "chat.command.forget.anonymous"));
    expect(w.profiles.list(INSTANCE, ALICE)).toHaveLength(1);
  });
});

describe("/learned", () => {
  const lesson = (repos: Repos, over: { kind: "global" | "chat" | "member" | "tool"; scopeKey: string; subject?: string; text: string; origin?: "owner" | "moderator" | "member" }) =>
    repos.lessons.add({ ...over, origin: over.origin ?? "owner", source: "reflection", confidence: 0.7 }).lesson;
  const note = (repos: Repos, scopeKey: string, fact: string, targetUserId: string | null, source: "auto" | "tool" | "reflection" = "auto") =>
    repos.memories.save({ scopeKey, targetUserId, fact, createdBy: targetUserId ?? OWNER_ID, source });
  const work = (repos: Repos, scopeKey: string, callerId: string) => repos.episodes.insert({
    scopeKey, threadId: "", laneKey: `${scopeKey}#${callerId}`, callerId, authority: { owner: false, caps: ["chat"] }, title: "Work", request: "r",
    actions: "", result: "", outcome: "done", tools: [], turnCount: 1, firstEventId: 0, lastEventId: 0, startedAt: 1, endedAt: 2,
  });
  const counts = (repos: Repos) => ({
    lessons: repos.lessons.list({ limit: 500 }).length,
    retired: repos.lessons.list({ retired: true, limit: 500 }).length,
    memories: repos.memories.listFiltered(GROUP_SCOPE, { limit: 100, includeExpired: true }).length,
    events: repos.learningEvents.list({ limit: 500 }).length,
  });

  /** A group with items of two members, of the conversation, of another group and of the owner's everywhere. */
  function seeded() {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    lesson(w.repos, { kind: "member", scopeKey: GROUP_SCOPE, subject: ALICE, text: "Answer Alice in English, briefly", origin: "member" });
    lesson(w.repos, { kind: "member", scopeKey: GROUP_SCOPE, subject: BOB, text: "Bob wants every answer as a table", origin: "member" });
    lesson(w.repos, { kind: "member", scopeKey: OTHER_GROUP, subject: ALICE, text: "Alice's lesson of the other group", origin: "member" });
    lesson(w.repos, { kind: "chat", scopeKey: GROUP_SCOPE, text: "Use metric units in this group", origin: "moderator" });
    lesson(w.repos, { kind: "chat", scopeKey: OTHER_GROUP, text: "The other group wants emoji" });
    lesson(w.repos, { kind: "tool", scopeKey: GROUP_SCOPE, subject: "web_fetch", text: "Pass the full URL with its scheme" });
    lesson(w.repos, { kind: "global", scopeKey: "global", text: "Never answer the owner with a list of options" });
    note(w.repos, GROUP_SCOPE, "Alice runs the Berlin office", ALICE);
    note(w.repos, GROUP_SCOPE, "Bob likes oolong tea", BOB);
    note(w.repos, GROUP_SCOPE, "The group meets on Thursdays", null);
    note(w.repos, GROUP_SCOPE, "Alice asked me to remember her badge number", ALICE, "tool");
    note(w.repos, OTHER_GROUP, "Alice's note of the other group", ALICE);
    w.profiles.save(INSTANCE, ALICE, { fact: "Call me Ali", interaction: true });
    w.profiles.save(INSTANCE, ALICE, { fact: "I live in Berlin" });
    w.profiles.save(INSTANCE, BOB, { fact: "Bob is a pilot", interaction: true });
    work(w.repos, GROUP_SCOPE, ALICE);
    work(w.repos, GROUP_SCOPE, ALICE);
    work(w.repos, GROUP_SCOPE, BOB);
    work(w.repos, OTHER_GROUP, ALICE);
    return w;
  }

  test("a member sees what was learned about and for them in this conversation, and nothing of anyone else's", async () => {
    const w = seeded();
    const said = await w.send("/learned", GROUP_SCOPE);
    expect(said).toHaveLength(1);
    expect(said![0]).toMatchObject({ kind: "html", scopeKey: GROUP_SCOPE, opts: { replyTo: "41", record: false, markdown: false } });
    const text = said![0]!.text;
    expect(text.split("\n")).toEqual([
      `<b>${t("en", "chat.command.learned.title")}</b>`,
      "",
      `<b>${t("en", "chat.command.learned.answering")}</b>`,
      "• Answer Alice in English, briefly",
      "",
      `<b>${t("en", "chat.command.learned.notes")}</b>`,
      "• Alice asked me to remember her badge number",
      "• Alice runs the Berlin office",
      "",
      `<b>${t("en", "chat.command.learned.profile")}</b>`,
      "• Call me Ali",
      "",
      t("en", "chat.command.learned.work", { n: 2 }),
      "",
      `<i>${t("en", "chat.command.learned.footer")}</i>`,
    ]);
    // Read only, with the pointer to /forget me and the word that undoing is the owner's.
    expect(text).toContain("<code>/forget me</code>");
    for (const hidden of ["Bob", "oolong", "table", "other group", "pilot", "metric", "Thursdays", "web_fetch", "options", "emoji", "I live in"]) {
      expect(text, hidden).not.toContain(hidden);
    }
  });

  test("it changes nothing: no lesson, memory, ledger entry or episode is added, retired or removed", async () => {
    const w = seeded();
    const before = { ...counts(w.repos), episodes: w.repos.episodes.count(GROUP_SCOPE), profile: w.profiles.list(INSTANCE, ALICE).length };
    for (const caller of [{}, { id: OWNER_ID, isOwner: true }]) {
      await w.send("/learned", GROUP_SCOPE, caller);
      await w.send("/learned forget me please", GROUP_SCOPE, caller);
    }
    expect({ ...counts(w.repos), episodes: w.repos.episodes.count(GROUP_SCOPE), profile: w.profiles.list(INSTANCE, ALICE).length }).toEqual(before);
  });

  test("an owner also sees what was learned for the conversation as a whole, never another member's lesson, another conversation or what holds everywhere", async () => {
    const w = seeded();
    const text = (await w.send("/learned", GROUP_SCOPE, { id: OWNER_ID, isOwner: true }))![0]!.text;
    expect(text.split("\n")).toEqual([
      `<b>${t("en", "chat.command.learned.title")}</b>`,
      "",
      `<b>${t("en", "chat.command.learned.conversation")}</b>`,
      "• Use metric units in this group",
      "• <code>web_fetch</code> Pass the full URL with its scheme",
      "",
      `<b>${t("en", "chat.command.learned.recent")}</b>`,
      "• The group meets on Thursdays",
      "",
      `<i>${t("en", "chat.command.learned.footer")}</i>`,
    ].filter((line, i, all) => !(line === "" && all[i - 1] === "")));
    for (const hidden of ["table", "other group", "emoji", "options", "Call me Ali", "badge", "Bob likes", "Berlin"]) expect(text, hidden).not.toContain(hidden);
  });

  test("in their own direct chat an owner also sees the lessons that hold everywhere; a member sees only that chat's items", async () => {
    const w = seeded();
    knownChat(w.repos, OWNER_DM, "en");
    lesson(w.repos, { kind: "chat", scopeKey: OWNER_DM, text: "Keep the answers in this chat short" });
    note(w.repos, OWNER_DM, "The owner prefers the 24-hour clock", OWNER_ID);
    const owner = (await w.send("/learned", OWNER_DM, { id: OWNER_ID, isOwner: true, name: "Owner" }))![0]!.text;
    expect(owner).toContain(`<b>${t("en", "chat.command.learned.global")}</b>\n• Never answer the owner with a list of options`);
    expect(owner).toContain("• Keep the answers in this chat short");
    expect(owner).toContain("• The owner prefers the 24-hour clock");
    expect(owner).not.toContain("metric");
    expect(owner).not.toContain("Alice");

    // The same global lesson is never shown in a group, also not to the owner who wrote it.
    expect((await w.send("/learned", GROUP_SCOPE, { id: OWNER_ID, isOwner: true }))![0]!.text).not.toContain("options");

    // A member's own direct chat: the whole conversation is theirs, nothing else is.
    knownChat(w.repos, dmScope(ALICE), "en");
    note(w.repos, dmScope(ALICE), "Alice trains for a marathon", null);
    lesson(w.repos, { kind: "chat", scopeKey: dmScope(ALICE), text: "Alice likes metric units", origin: "moderator" });
    const own = (await w.send("/learned", dmScope(ALICE)))![0]!.text;
    expect(own).toContain("• Alice trains for a marathon");
    expect(own).toContain("• Alice likes metric units");
    expect(own).toContain("• I live in Berlin");
    for (const hidden of ["options", "Bob", "Use metric units in this group", "Answer Alice in English"]) expect(own, hidden).not.toContain(hidden);
  });

  test("what an owner sees in a group is posted into the group: another member's personal notes stay out, the conversation's own stay in", async () => {
    const w = seeded();
    note(w.repos, GROUP_SCOPE, "Carol's diagnosis is private", "9");
    note(w.repos, GROUP_SCOPE, "The owner takes the early meeting", OWNER_ID);
    note(w.repos, GROUP_SCOPE, "Typed by hand, not learned by the bot", null, "tool");
    const text = (await w.send("/learned", GROUP_SCOPE, { id: OWNER_ID, isOwner: true }))![0]!.text;
    // Group-level notes, the owner's own and the conversation's chat and tool lessons are shown ...
    for (const shown of ["The group meets on Thursdays", "The owner takes the early meeting", "Use metric units in this group", "Pass the full URL with its scheme"]) {
      expect(text, shown).toContain(shown);
    }
    // ... a fact about another member is not, whoever asks and however it was learned.
    for (const hidden of ["Carol", "diagnosis", "Alice runs the Berlin office", "Bob likes oolong tea", "badge", "Typed by hand"]) expect(text, hidden).not.toContain(hidden);
    // The same holds for a moderator or an admin: only the caller's own items.
    const admin = (await w.send("/learned", GROUP_SCOPE, { id: "9", name: "Carol", isAdmin: true }))![0]!.text;
    expect(admin).toContain("Carol's diagnosis is private");
    for (const hidden of ["Alice", "Bob", "The group meets", "metric"]) expect(admin, hidden).not.toContain(hidden);
  });

  test("a secret is scrubbed before the text is cut or escaped, so a cut or an escape cannot hide it from the scrub", async () => {
    const SERVER = "db&host<10.0.0.7>";
    const w = world({ scrub: (text) => text.split(SERVER).join("[server]") });
    knownChat(w.repos, GROUP_SCOPE, "en");
    const key = "sk-proj-abcdefghijklmnop1234567890";
    // The key starts a few characters before the cut at 200; the server detail holds characters HTML escaping changes.
    lesson(w.repos, { kind: "member", scopeKey: GROUP_SCOPE, subject: ALICE, text: `${"a".repeat(190)} ${key} tail`, origin: "member" });
    lesson(w.repos, { kind: "member", scopeKey: GROUP_SCOPE, subject: ALICE, text: `Connect to ${SERVER} for reports`, origin: "member" });
    const text = (await w.send("/learned", GROUP_SCOPE))![0]!.text;
    expect(text).toContain("• Connect to [server] for reports");
    expect(text).not.toContain("db&");
    expect(text).not.toContain("db&amp;host");
    expect(text).not.toContain("10.0.0.7");
    // Cut after the redaction, a long text keeps the mask and none of the key's pieces.
    expect(text).not.toContain("sk-proj");
    expect(text).not.toContain("abcdefghij");
    expect(text).toContain("a".repeat(150));
  });

  test("another member gets their own view of the same conversation, not Alice's", async () => {
    const w = seeded();
    const text = (await w.send("/learned", GROUP_SCOPE, { id: BOB, name: "Bob" }))![0]!.text;
    expect(text).toContain("• Bob wants every answer as a table");
    expect(text).toContain("• Bob likes oolong tea");
    expect(text).toContain("• Bob is a pilot");
    expect(text).toContain(t("en", "chat.command.learned.work", { n: 1 }));
    for (const hidden of ["Alice", "Ali", "Berlin", "badge"]) expect(text, hidden).not.toContain(hidden);
  });

  test("nothing learned yet: says so, still points to /forget me", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    const text = (await w.send("/learned", GROUP_SCOPE))![0]!.text;
    expect(text.split("\n")).toEqual([
      `<b>${t("en", "chat.command.learned.title")}</b>`,
      "",
      t("en", "chat.command.learned.empty"),
      "",
      `<i>${t("en", "chat.command.learned.footer")}</i>`,
    ]);
    expect(text).toContain("/forget me");
  });

  test("items are redacted, escaped, bounded and capped; an anonymous sender has nothing", async () => {
    const w = world();
    knownChat(w.repos, GROUP_SCOPE, "en");
    for (let i = 0; i < 11; i++) lesson(w.repos, { kind: "member", scopeKey: GROUP_SCOPE, subject: ALICE, text: `Lesson ${i} <b>bold</b> & ${"x".repeat(250)}`, origin: "member" });
    const text = (await w.send("/learned", GROUP_SCOPE))![0]!.text;
    const bullets = text.split("\n").filter((line) => line.startsWith("• "));
    expect(bullets).toHaveLength(8);
    expect(text).toContain(`<i>${t("en", "chat.command.learned.more", { n: 3 })}</i>`);
    for (const line of bullets) {
      expect(line).toContain("&lt;b&gt;bold&lt;/b&gt; &amp;");
      expect([...line].length).toBeLessThan(2 + 200 * 6);
    }
    expect(text).not.toContain("<b>bold</b>");

    const anonymous = (await w.send("/learned", GROUP_SCOPE, { id: null, name: "Group Admin", isAdmin: true, caps: [] }))![0]!.text;
    expect(anonymous).toBe(t("en", "chat.command.learned.anonymous"));
  });

  test("the answer is in the chat's language, in English and in Chinese", async () => {
    const w = seeded();
    knownChat(w.repos, OTHER_GROUP, "zh-CN");
    const zh = (await w.send("/learned", OTHER_GROUP))![0]!.text;
    expect(zh.split("\n")).toEqual([
      `<b>${t("zh-CN", "chat.command.learned.title")}</b>`,
      "",
      `<b>${t("zh-CN", "chat.command.learned.answering")}</b>`,
      "• Alice's lesson of the other group",
      "",
      `<b>${t("zh-CN", "chat.command.learned.notes")}</b>`,
      "• Alice's note of the other group",
      "",
      `<b>${t("zh-CN", "chat.command.learned.profile")}</b>`,
      "• Call me Ali",
      "",
      t("zh-CN", "chat.command.learned.work", { n: 1 }),
      "",
      `<i>${t("zh-CN", "chat.command.learned.footer")}</i>`,
    ]);
    expect(t("zh-CN", "chat.command.learned.footer")).toContain("/forget me");
    expect(t("en", "chat.command.learned.footer")).toContain("/forget me");
    expect(zh).not.toContain("Answer Alice in English");
    const en = (await w.send("/learned", GROUP_SCOPE))![0]!.text;
    expect(en).toContain(t("en", "chat.command.learned.answering"));
    expect(en).not.toContain(t("zh-CN", "chat.command.learned.answering"));
  });
});

describe("the command menu", () => {
  test("holds the core's commands and those of the plugins the platform should offer, at most fifty", () => {
    const w = world();
    w.scopes.declare("tooly", TOOLS_ONLY);
    w.scopes.declare("observer", OBSERVER);
    w.hooks.registerCommand(entry("tooly", "hello", { descriptions: { en: "Hello in English" } }));
    w.hooks.registerCommand(entry("observer", "watch"));
    expect(w.router.menu("en", (id) => id === "tooly")).toEqual([
      { name: "help", description: t("en", "chat.command.help.help") },
      { name: "me", description: t("en", "chat.command.help.me") },
      { name: "learned", description: t("en", "chat.command.help.learned") },
      { name: "forget", description: t("en", "chat.command.help.forget") },
      { name: "new", description: t("en", "chat.command.help.new") },
      { name: "retry", description: t("en", "chat.command.help.retry") },
      { name: "skill", description: t("en", "chat.command.help.skill") },
      { name: "stop", description: t("en", "chat.command.help.stop") },
      { name: "hello", description: "Hello in English" },
    ]);
    for (let i = 0; i < 60; i++) w.hooks.registerCommand(entry("tooly", `cmd${String(i).padStart(2, "0")}`));
    expect(w.router.menu("en", () => true)).toHaveLength(50);
  });
});

// ---------------------------------------------------------------- through the inbound pipeline

function pipeline(opts: { compaction?: boolean; onPrepare?: (repos: Repos) => void; dataDir?: string; world?: ReturnType<typeof learningWorld> } = {}) {
  const repos = opts.world?.repos ?? freshRepos();
  const skills = new SkillManager({ repo: repos.skills, dataDir: opts.dataDir, log: silentLog });
  const { port, fake, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const llm = new FakeLlm(() => ({ text: "model answer" }));
  const tasks = new TaskTracker();
  const shutdown = new AbortController();
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { llm: llm as unknown as LlmRegistry, admins, channels, tools: executor });
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog });
  const commands = new CommandRouter({
    repos, port, profiles: new ProfileStore(repos), hooks, log: silentLog,
    freshContext: (scope, callerId, threadId) => startFreshContext(repos, scope, callerId, threadId),
    skills,
  });
  const inboundPipeline = new InboundPipeline({
    learning: opts.world?.learning.pipeline,
    timeZone: "UTC", repos, port, llm, auth, admins, executor, services, tasks, shutdown: shutdown.signal, log: silentLog, commands, hooks,
    skills,
    verification: {
      startMemberVerification: async () => undefined,
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    // Read while a turn is being prepared, after its context was assembled and before the model is asked.
    runtime: () => (opts.onPrepare?.(repos), { version: "v0.0.0-test", model: "mock-model" }),
    rateLimiter: null,
    // The summary's watermark is read only where compaction exists, as in the service.
    ...(opts.compaction ? {} : { compactor: null }),
  });
  const deliver = async (text: string, from = sender(OWNER_ID, { name: "Owner" }), over: Parameters<typeof inbound>[0] extends infer M ? Partial<M> : never = {}) => {
    await inboundPipeline.handle({ type: "message", message: inbound({ text, sender: from, ...over }) });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  return { repos, fake, llm, scopes, hooks, deliver, shutdown, skills, auth };
}

describe("/new", () => {
  const said = (p: ReturnType<typeof pipeline>) => JSON.stringify(p.llm.calls.at(-1)!.messages);

  test("in a direct chat earlier talk is no longer sent; nothing is deleted", async () => {
    const p = pipeline({ compaction: true });
    await p.deliver("My code word is PINEAPPLE");
    await p.deliver("What did I just tell you?");
    expect(said(p)).toContain("PINEAPPLE");
    const calls = p.llm.calls.length;

    await p.deliver("/new");
    expect(p.llm.calls).toHaveLength(calls);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.new.dm"));

    await p.deliver("And now, what do you know?");
    expect(said(p)).toContain("And now, what do you know?");
    expect(said(p)).not.toContain("PINEAPPLE");
    expect(p.repos.messages.recent(OWNER_DM, 50).some((m) => m.content.includes("PINEAPPLE"))).toBe(true);
    // The talk after the cut is carried as usual.
    await p.deliver("One more");
    expect(said(p)).toContain("And now, what do you know?");
    expect(said(p)).not.toContain("PINEAPPLE");
    p.shutdown.abort();
  });

  test("in a group only the caller's own lane is cut: another member's lane, the group's history and its summary stay", () => {
    const repos = freshRepos();
    const group = scopeFromKey(GROUP_SCOPE)!;
    const lane = (uid: string) => turnQueueKey(group, uid, undefined);
    const work = (uid: string, turnId: string) => repos.sessionEvents.append({
      scopeKey: GROUP_SCOPE, laneKey: lane(uid), turnId, callerId: uid, seq: 0, kind: "user", content: `request of ${uid}`,
    });
    work("7", "t1");
    work("8", "t2");
    repos.sessionEvents.append({ scopeKey: GROUP_SCOPE, laneKey: lane("7"), turnId: "n1", callerId: "7", seq: 0, kind: "compaction", content: "older work of 7", meta: { throughId: 0 } });
    const last = work("7", "t3");
    repos.summaries.upsert({ scopeKey: GROUP_SCOPE, summary: "what the group said", lastMsgId: "5", msgCount: 5 });

    expect(startFreshContext(repos, group, "7", undefined)).toEqual({ lane: true, conversation: false });
    const cut = repos.sessionEvents.latestCompaction(lane("7"))!;
    expect(cut.content).toBe("");
    expect(cut.meta.throughId).toBe(last);
    expect(repos.sessionEvents.laneTurns(lane("7"), 20, last)).toEqual([]);
    expect(repos.sessionEvents.laneTurns(lane("8"), 20, 0)).toHaveLength(1);
    expect(repos.sessionEvents.latestCompaction(lane("8"))).toBeNull();
    expect(repos.summaries.get(GROUP_SCOPE)).toMatchObject({ summary: "what the group said", lastMsgId: "5" });
    // Nothing was removed: the turns before the cut are still stored.
    expect(repos.sessionEvents.laneTurns(lane("7"), 20, 0).map((turn) => turn.turnId)).toEqual(expect.arrayContaining(["t1", "t3"]));
    // A lane with nothing recorded has nothing to cut.
    expect(startFreshContext(repos, group, "9", undefined)).toEqual({ lane: false, conversation: false });
  });

  test("a turn that was running across the cut keeps nothing it recorded before it", () => {
    const repos = freshRepos();
    const dm = scopeFromKey(OWNER_DM)!;
    const event = (turnId: string, seq: number, kind: "user" | "tool_call" | "tool_result" | "assistant", content: string) => repos.sessionEvents.append({
      scopeKey: OWNER_DM, laneKey: OWNER_DM, turnId, callerId: OWNER_ID, seq, kind, content, ...(kind.startsWith("tool") ? { toolName: "web_search" } : {}),
    });
    event("t1", 0, "user", "look this up");
    event("t1", 1, "tool_call", "{}");
    event("t1", 2, "tool_result", "PINEAPPLE");
    startFreshContext(repos, dm, OWNER_ID, undefined);
    // The answer that was stopped by `/new` is recorded after the cut.
    event("t1", 3, "assistant", "half an answer");
    const through = repos.sessionEvents.latestCompaction(OWNER_DM)!.meta.throughId as number;
    const turns = repos.sessionEvents.laneTurns(OWNER_DM, 20, through);
    expect(turns.flatMap((turn) => turn.events.map((e) => e.kind))).toEqual(["assistant"]);
  });

  test("starting over while a turn is being prepared: that turn answers from the fresh context and does not undo the cut", async () => {
    let cutNow = false;
    const p = pipeline({
      compaction: true,
      onPrepare: (repos) => {
        if (!cutNow) return;
        cutNow = false;
        startFreshContext(repos, scopeFromKey(OWNER_DM)!, OWNER_ID, undefined);
      },
    });
    await p.deliver("My code word is PINEAPPLE");
    await p.deliver("Keep it in mind");
    cutNow = true;
    await p.deliver("What is my code word?");
    expect(said(p)).toContain("What is my code word?");
    expect(said(p)).not.toContain("PINEAPPLE");
    expect(p.repos.sessionEvents.latestCompaction(OWNER_DM)).toMatchObject({ content: "", meta: { fresh: true } });
    await p.deliver("And now?");
    expect(said(p)).not.toContain("PINEAPPLE");
    p.shutdown.abort();
  });

  test("senders without an id share a lane in a group, so none of them cuts it; without the service it is unavailable", async () => {
    const cut: string[] = [];
    const w = world({ freshContext: (scope, callerId) => (cut.push(`${scope.key}:${callerId}`), { lane: true, conversation: false }) });
    expect((await w.send("/new", GROUP_SCOPE, { id: null }))![0]!.text).toBe(t(defaultLocale(), "chat.command.new.unavailable"));
    expect(cut).toEqual([]);
    expect((await w.send("/new", GROUP_SCOPE))![0]!.text).toBe(t(defaultLocale(), "chat.command.new.group"));
    expect(cut).toEqual([`${GROUP_SCOPE}:${ALICE}`]);
    // A direct chat's main lane does not depend on the sender id.
    expect((await w.send("/new", OWNER_DM, { id: null }))![0]!.text).toBe(t(defaultLocale(), "chat.command.new.dm"));
    expect((await world().send("/new", GROUP_SCOPE))![0]!.text).toBe(t(defaultLocale(), "chat.command.new.unavailable"));
  });
});

describe("/retry", () => {
  const said = (p: ReturnType<typeof pipeline>) => JSON.stringify(p.llm.calls.at(-1)!.messages);
  const lastTurn = (p: ReturnType<typeof pipeline>) => p.repos.sessionEvents.laneTurns(OWNER_DM, 1)[0]!.events;

  test("runs the caller's last request again as a turn of its own, and can be repeated", async () => {
    const p = pipeline({ compaction: true });
    await p.deliver("Tell me a joke about cats");
    expect(p.llm.calls).toHaveLength(1);

    await p.deliver("/retry");
    expect(p.llm.calls).toHaveLength(2);
    expect(said(p)).toContain("the sender sent /retry");
    expect(said(p).lastIndexOf("Tell me a joke about cats")).toBeGreaterThan(said(p).indexOf("the sender sent /retry"));
    expect(p.fake.sentTexts.at(-1)).toContain("model answer");
    // The turn is recorded with the request, not with the word that repeated it.
    expect(lastTurn(p).find((e) => e.kind === "user")!.content).toBe("Tell me a joke about cats");

    await p.deliver("/retry");
    expect(p.llm.calls).toHaveLength(3);
    expect(lastTurn(p).find((e) => e.kind === "user")!.content).toBe("Tell me a joke about cats");
    p.shutdown.abort();
  });

  test("in a group it is the caller's own request only; a request that replied to a message is sent again, not guessed", async () => {
    const p = pipeline({ compaction: true });
    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    const group = { chatId: GROUP_ID, chatType: "group" as const, chatTitle: "Test Group" };
    const alice = sender(ALICE, { name: "Alice" });
    const bob = sender(BOB, { name: "Bob" });
    await p.deliver("@tgseek_bot what is the capital of France?", alice, { ...group, mentionsSelf: true });
    expect(p.llm.calls).toHaveLength(1);

    // Bob has asked nothing: Alice's request is not his to run again.
    await p.deliver("/retry", bob, group);
    expect(p.llm.calls).toHaveLength(1);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.retry.none"));
    // Senders the platform does not tell apart share a lane: none of them runs anything again.
    const anonymous = sender("0", { name: "Group", kind: "anonymous_admin" });
    await p.deliver("@tgseek_bot what is the capital of Spain?", anonymous, { ...group, mentionsSelf: true });
    expect(p.llm.calls).toHaveLength(2);
    await p.deliver("/retry", anonymous, group);
    expect(p.llm.calls).toHaveLength(2);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.retry.none"));

    await p.deliver("/retry", alice, group);
    expect(p.llm.calls).toHaveLength(3);
    expect(said(p)).toContain("what is the capital of France?");

    // A request that was a reply to someone's message: who or what it meant is not in the record.
    await p.deliver("@tgseek_bot what does this mean?", alice, { ...group, mentionsSelf: true, replyTo: { messageId: "77", fromSelf: false, sender: bob, text: "a riddle" } });
    expect(p.llm.calls).toHaveLength(4);
    await p.deliver("/retry", alice, group);
    expect(p.llm.calls).toHaveLength(4);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.retry.resend"));
    // A reply to the assistant's own answer is in the history: such a request is done again.
    await p.deliver("and of Italy?", alice, { ...group, replyTo: { messageId: "78", fromSelf: true, sender: sender("999", { isBot: true }) } });
    expect(p.llm.calls).toHaveLength(5);
    await p.deliver("/retry", alice, group);
    expect(p.llm.calls).toHaveLength(6);
    // A record made before requests were marked is not known to be words only.
    p.repos.db.run("UPDATE session_events SET meta_json = '{}' WHERE kind = 'user'");
    await p.deliver("/retry", alice, group);
    expect(p.llm.calls).toHaveLength(6);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.retry.resend"));
    p.shutdown.abort();
  });

  test("someone the bot does not serve runs nothing again", async () => {
    const p = pipeline({ compaction: true });
    const group = { chatId: GROUP_ID, chatType: "group" as const, chatTitle: "Test Group" };
    const alice = sender(ALICE, { name: "Alice" });
    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    await p.deliver("@tgseek_bot what is the capital of France?", alice, { ...group, mentionsSelf: true });
    expect(p.llm.calls).toHaveLength(1);
    p.repos.acl.revoke(GROUP_SCOPE, "role", "everyone");
    const sent = p.fake.sent.length;
    await p.deliver("/retry", alice, group);
    expect(p.llm.calls).toHaveLength(1);
    expect(p.fake.sent).toHaveLength(sent);
    p.shutdown.abort();
  });

  test("with nothing to do again it says so and asks no model: a new conversation, and after /new", async () => {
    const p = pipeline({ compaction: true });
    await p.deliver("/retry");
    expect(p.llm.calls).toHaveLength(0);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.retry.none"));

    await p.deliver("Tell me a joke about cats");
    await p.deliver("/new");
    await p.deliver("/retry");
    expect(p.llm.calls).toHaveLength(1);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.retry.none"));
    p.shutdown.abort();
  });
});

describe("/skill", () => {
  const said = (p: ReturnType<typeof pipeline>) => JSON.stringify(p.llm.calls.at(-1)!.messages);
  const notes = { id: "release-notes", content: "---\nname: Release Notes\ndescription: Writes <release> notes\n---\nWrite notes.", scopes: [OWNER_DM] };

  describe("SkillManager", () => {
    let dataDir: string;
    let p: ReturnType<typeof pipeline>;
    beforeEach(() => {
      dataDir = mkdtempSync(join(tmpdir(), "tgseek-commands-"));
      p = pipeline({ dataDir });
    });
    afterEach(() => {
      p.shutdown.abort();
      p.repos.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    async function check(chatId: string, id: string, allowed: boolean) {
      const send = (text: string) => p.deliver(text, sender(OWNER_ID), { chatId, chatType: "group" });
      const before = p.llm.calls.length;
      const sent = p.fake.sentTexts.length;
      await send("/skill");
      expect(p.llm.calls).toHaveLength(before);
      await send(`/skill ${id} summarize this`);
      const replies = p.fake.sentTexts.slice(sent);
      if (allowed) {
        expect(replies[0]).toContain(`<code>${id}</code>`);
        expect(p.llm.calls).toHaveLength(before + 1);
        expect(said(p)).toContain(`the sender sent /skill ${id}`);
      } else {
        const empty = t(defaultLocale(), "chat.command.skill.empty");
        expect(replies).toEqual([empty, empty]);
        expect(p.llm.calls).toHaveLength(before);
      }
    }

    test("a global skill is listed and accepted in both groups", async () => {
      p.skills.create({ ...notes, scopes: ["global"] });
      await check(GROUP_ID, notes.id, true);
      await check(OTHER_GROUP_ID, notes.id, true);
    });

    test("a disabled skill becomes available only in its allowed group when enabled", async () => {
      p.skills.create({ ...notes, enabled: false, scopes: [GROUP_SCOPE] });
      await check(GROUP_ID, notes.id, false);
      p.skills.update(notes.id, { enabled: true });
      await check(GROUP_ID, notes.id, true);
      await check(OTHER_GROUP_ID, notes.id, false);
    });

    test("narrowing a global skill to one group removes it from the other immediately", async () => {
      p.skills.create({ ...notes, scopes: ["global"] });
      await check(OTHER_GROUP_ID, notes.id, true);
      p.skills.update(notes.id, { scopes: [GROUP_SCOPE] });
      await check(GROUP_ID, notes.id, true);
      await check(OTHER_GROUP_ID, notes.id, false);
    });

    test("a plugin skill follows the plugin's conversation opt-in", async () => {
      p.scopes.declare("notes", OBSERVER);
      p.scopes.set("notes", GROUP_SCOPE, true, OWNER_ID);
      p.skills.registerPluginSkill("notes", {
        id: "brief", name: "Brief", description: "Summarize notes", content: "Write a summary.",
      }, (scopeKey) => p.scopes.isEnabled("notes", scopeKey));
      await check(GROUP_ID, "notes-brief", true);
      await check(OTHER_GROUP_ID, "notes-brief", false);
    });
  });

  test("a request for a skill enabled here runs as a turn that is told to read it; the request is what is recorded", async () => {
    const p = pipeline({ compaction: true });
    p.skills.create(notes);
    await p.deliver("/skill release-notes write the notes for 1.2\n- fixes first");
    expect(p.llm.calls).toHaveLength(1);
    expect(p.llm.calls[0]!.messages.some((m) => typeof m.content === "string" && m.content.includes("write the notes for 1.2\n"))).toBe(true);
    expect(said(p)).toContain("the sender sent /skill release-notes");
    expect(said(p)).toContain("skill_read");
    expect(said(p)).toContain("write the notes for 1.2");
    expect(p.repos.sessionEvents.laneTurns(OWNER_DM, 1)[0]!.events.find((e) => e.kind === "user")!.content).toBe("write the notes for 1.2\n- fixes first");
    p.shutdown.abort();
  });

  test("without a request, or for a skill that is not enabled here, code answers with the list and no model runs", async () => {
    const p = pipeline({ compaction: true });
    p.skills.create(notes);
    await p.deliver("/skill");
    expect(p.fake.sentTexts.at(-1)).toContain(t(defaultLocale(), "chat.command.skill.usage"));
    expect(p.fake.sentTexts.at(-1)).toContain("<code>release-notes</code> — Release Notes: Writes &lt;release&gt; notes");
    await p.deliver("/skill release-notes");
    expect(p.fake.sentTexts.at(-1)).toContain(t(defaultLocale(), "chat.command.skill.usage"));
    await p.deliver("/skill <b>nope</b> do something");
    expect(p.fake.sentTexts.at(-1)).toContain(t(defaultLocale(), "chat.command.skill.unknown", { id: "&lt;b&gt;nope&lt;/b&gt;" }));
    expect(p.llm.calls).toHaveLength(0);

    // The same skill is not enabled in the group: asking for it there runs nothing.
    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    await p.deliver("/skill release-notes write the notes", sender(ALICE, { name: "Alice" }), { chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group" });
    expect(p.llm.calls).toHaveLength(0);
    expect(p.fake.sentTexts.at(-1)).toBe(t(defaultLocale(), "chat.command.skill.empty"));
    p.shutdown.abort();
  });
});

describe("commands in the inbound pipeline", () => {
  test("a command is answered by code without the model; an unknown command goes to the model as ordinary text", async () => {
    const p = pipeline();
    await p.deliver("/help");
    expect(p.llm.calls).toHaveLength(0);
    expect(p.fake.sentTexts.at(-1)).toContain(t(defaultLocale(), "chat.command.help.title"));

    await p.deliver("/doesnotexist please");
    expect(p.llm.calls).toHaveLength(1);
    expect(p.fake.sentTexts.at(-1)).toContain("model answer");
    p.shutdown.abort();
  });

  test("a plugin command where its plugin is off is ordinary text; once switched on, the plugin answers it", async () => {
    const p = pipeline();
    p.scopes.declare("observer", OBSERVER);
    const watch = entry("observer", "watch");
    p.hooks.registerCommand(watch);

    await p.deliver("/watch now");
    expect(watch.calls).toEqual([]);
    expect(p.llm.calls).toHaveLength(1);

    p.scopes.set("observer", OWNER_DM, true, OWNER_ID);
    await p.deliver("/watch now");
    expect(watch.calls).toHaveLength(1);
    expect(watch.calls[0]).toMatchObject({ args: "now", isOwnerDm: true, caller: { id: OWNER_ID, isOwner: true } });
    expect(p.llm.calls).toHaveLength(1);
    p.shutdown.abort();
  });

  test("a group member the bot does not serve gets no command answer", async () => {
    const p = pipeline();
    // Nobody granted `chat` to the group's members.
    await p.deliver("/help", sender(ALICE, { name: "Alice" }), { chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group" });
    await p.deliver("/me", sender(ALICE, { name: "Alice" }), { chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group" });
    expect(p.fake.sent).toEqual([]);
    expect(p.llm.calls).toHaveLength(0);

    // Once members may talk to the bot there, the same command is answered.
    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    await p.deliver("/help", sender(ALICE, { name: "Alice" }), { chatId: GROUP_ID, chatType: "group", chatTitle: "Test Group" });
    expect(p.fake.sentTexts.at(-1)).toContain(t(defaultLocale(), "chat.command.help.title"));
    expect(p.llm.calls).toHaveLength(0);
    p.shutdown.abort();
  });

  test("someone else's command closes a member's follow-up window like any other message", async () => {
    const p = pipeline();
    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    const group = { chatId: GROUP_ID, chatType: "group" as const, chatTitle: "Test Group" };
    const alice = sender(ALICE, { name: "Alice" });
    await p.deliver("@tgseek_bot hello", alice, { ...group, messageId: "1", mentionsSelf: true });
    await p.deliver("and one more thing", alice, { ...group, messageId: "2" });
    expect(p.llm.calls).toHaveLength(2);
    await p.deliver("/help", sender(BOB, { name: "Bob" }), { ...group, messageId: "3" });
    await p.deliver("still talking to you", alice, { ...group, messageId: "4" });
    expect(p.llm.calls).toHaveLength(2);
    // Also when the command and the member's message arrive together: they pass in the order they came.
    await p.deliver("@tgseek_bot hello again", alice, { ...group, messageId: "5", mentionsSelf: true });
    await Promise.all([
      p.deliver("/help", sender(BOB, { name: "Bob" }), { ...group, messageId: "6" }),
      p.deliver("and this?", alice, { ...group, messageId: "7" }),
    ]);
    expect(p.llm.calls).toHaveLength(3);
    // Her own command said to someone else closes it as her message would; said to the bot it starts her count over.
    await p.deliver("@tgseek_bot once more", alice, { ...group, messageId: "8", mentionsSelf: true });
    await p.deliver("/help", alice, { ...group, messageId: "9", replyTo: { messageId: "6", fromSelf: false, sender: sender(BOB, { name: "Bob" }) } });
    await p.deliver("and this?", alice, { ...group, messageId: "10" });
    expect(p.llm.calls).toHaveLength(4);
    p.shutdown.abort();
  });

  test("/me of a member with a limited grant shows its tools and bounds, read from the rules", async () => {
    const p = pipeline();
    p.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Test Group" });
    p.repos.settings.updateChatConfig(GROUP_SCOPE, { locale: "en" });
    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    p.repos.acl.grant(GROUP_SCOPE, "user", ALICE, ["mod"], OWNER_ID, { mod: { only: ["mod_restrict"], maxMuteSec: 600 } });
    const group = { chatId: GROUP_ID, chatType: "group" as const, chatTitle: "Test Group" };
    await p.deliver("/me", sender(ALICE, { name: "Alice" }), group);
    const mine = p.fake.sentTexts.at(-1)!;
    expect(mine).toContain(t("en", "chat.command.me.caps", { caps: "<code>chat</code>" }));
    expect(mine).toContain(t("en", "chat.command.me.tools", { tools: "<code>mod_restrict</code>" }));
    expect(mine).toContain(t("en", "chat.command.me.muteBound", { span: "10 minutes" }));
    // Another member of the same group holds none of it.
    await p.deliver("/me", sender(BOB, { name: "Bob" }), group);
    const theirs = p.fake.sentTexts.at(-1)!;
    expect(theirs).not.toContain("mod_restrict");
    expect(theirs).not.toContain("Muting others");
    expect(p.llm.calls).toHaveLength(0);
    p.shutdown.abort();
  });

  test("/learned is answered by code without the model, and a member the bot does not serve gets nothing", async () => {
    const p = pipeline();
    const group = { chatId: GROUP_ID, chatType: "group" as const, chatTitle: "Test Group" };
    p.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Test Group" });
    p.repos.settings.updateChatConfig(GROUP_SCOPE, { locale: "en" });
    p.repos.lessons.add({ kind: "member", scopeKey: GROUP_SCOPE, subject: ALICE, text: "Answer Alice in English", origin: "member", source: "turn" });

    // Nobody granted `chat` to the group's members: no answer, no model call, nothing stored.
    await p.deliver("/learned", sender(ALICE, { name: "Alice" }), group);
    expect(p.fake.sent).toEqual([]);
    expect(p.llm.calls).toHaveLength(0);

    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    await p.deliver("/learned", sender(ALICE, { name: "Alice" }), group);
    expect(p.fake.sentTexts.at(-1)).toContain("• Answer Alice in English");
    expect(p.fake.sentTexts.at(-1)).toContain("/forget me");
    await p.deliver("/learned", sender(BOB, { name: "Bob" }), group);
    expect(p.fake.sentTexts.at(-1)).not.toContain("Answer Alice in English");
    expect(p.llm.calls).toHaveLength(0);
    p.shutdown.abort();
  });

  test("a direct message from a stranger gets no /learned answer", async () => {
    const p = pipeline();
    await p.deliver("/learned", sender(BOB, { name: "Bob" }), { messageId: "stranger-3" });
    expect(p.fake.sent).toEqual([]);
    expect(p.llm.calls).toHaveLength(0);
    p.shutdown.abort();
  });

  test("a direct message from a stranger is dropped before any command runs", async () => {
    const p = pipeline();
    await p.deliver("/help", sender(BOB, { name: "Bob" }), { messageId: "stranger-1" });
    await p.deliver("/forget me", sender(BOB, { name: "Bob" }), { messageId: "stranger-2" });
    expect(p.fake.sent).toEqual([]);
    expect(p.repos.messages.get(dmScope(BOB), "stranger-1")).toBeNull();
    expect(p.repos.messages.get(dmScope(BOB), "stranger-2")).toBeNull();
    // The owner's own command in their direct chat is stored like any message they send.
    await p.deliver("/help", undefined, { messageId: "owner-1" });
    expect(p.repos.messages.get(OWNER_DM, "owner-1")).not.toBeNull();
    p.shutdown.abort();
  });
});

describe("/stop", () => {
  test("ends the answer of the caller's own lane and says so; nothing to stop is said too", async () => {
    const asked: Array<[string, string | null, string | undefined]> = [];
    let writing = true;
    const w = world({ stopTurn: (scope, callerId, threadId) => { asked.push([scope.key, callerId, threadId]); return writing; } });
    knownChat(w.repos, GROUP_SCOPE, "en");
    expect((await w.send("/stop", GROUP_SCOPE, {}, { threadId: "t9" }))![0]!.text).toBe(t("en", "chat.command.stop.done"));
    writing = false;
    expect((await w.send("/stop", GROUP_SCOPE))![0]!.text).toBe(t("en", "chat.command.stop.none"));
    // Always the caller's own id and topic: there is no argument that names someone else.
    expect((await w.send("/stop 99", GROUP_SCOPE, { id: "8" }))![0]!.text).toBe(t("en", "chat.command.stop.none"));
    expect(asked).toEqual([[GROUP_SCOPE, ALICE, "t9"], [GROUP_SCOPE, ALICE, undefined], [GROUP_SCOPE, "8", undefined]]);
  });

  test("a caller without an id stops nothing in a group; a router without the hook stops nothing", async () => {
    let asked = 0;
    const w = world({ stopTurn: () => { asked += 1; return true; } });
    knownChat(w.repos, GROUP_SCOPE, "en");
    expect((await w.send("/stop", GROUP_SCOPE, { id: null }))![0]!.text).toBe(t("en", "chat.command.stop.none"));
    expect(asked).toBe(0);
    const bare = world();
    knownChat(bare.repos, GROUP_SCOPE, "en");
    expect((await bare.send("/stop", GROUP_SCOPE))![0]!.text).toBe(t("en", "chat.command.stop.none"));
  });
});

describe("/usage", () => {
  const NOW = 1_800_000_000_000;

  test("zero-token media calls without a price are counted even beside a known zero price", async () => {
    const w = world({ now: () => NOW });
    knownChat(w.repos, OWNER_DM, "en");
    const base = { slot: "video", providerId: "p", modelId: "clip", createdAt: NOW };
    const report = async () => (await w.send("/usage", OWNER_DM, { id: OWNER_ID, isOwner: true }))![0]!.text;
    w.repos.usage.record(base);
    w.repos.usage.record(base);
    const all = await report();
    expect(all).toContain("Estimated cost · no price");
    expect(all).not.toContain("$");
    expect(w.repos.usage.summarize(0)).toMatchObject({ unpricedCalls: 2, unpricedTokens: 0 });
    w.repos.usage.record({ ...base, costMicroUsd: 0 });
    const mixed = await report();
    expect(mixed.match(/\$0\.0000 · Unpriced calls 2/g)).toHaveLength(3);
  });

  test("an owner in their direct chat gets the last 24 hours; nobody else gets a number", async () => {
    const w = world({ now: () => NOW });
    knownChat(w.repos, OWNER_DM, "en");
    knownChat(w.repos, GROUP_SCOPE, "en");
    knownChat(w.repos, dmScope(ALICE), "en");
    const base = { slot: "chat", providerId: "p1", scopeKey: GROUP_SCOPE };
    w.repos.usage.record({ ...base, createdAt: NOW - 3_600_000, modelId: "big <model>", inputTokens: 1200, outputTokens: 300, cachedTokens: 1000, costMicroUsd: 2_500_000 });
    w.repos.usage.record({ ...base, createdAt: NOW - 7_200_000, modelId: "big <model>", ok: false });
    w.repos.usage.record({ ...base, createdAt: NOW - 60_000, modelId: "small", inputTokens: 50, outputTokens: 5, costMicroUsd: 1_200 });
    // A model without a price is said to have none; its tokens are not shown as free.
    w.repos.usage.record({ ...base, createdAt: NOW - 30_000, modelId: "unlisted", inputTokens: 700, outputTokens: 80 });
    w.repos.usage.record({ ...base, createdAt: NOW - 20_000, modelId: "unlisted", inputTokens: 200, outputTokens: 20 });
    w.repos.usage.record({ ...base, createdAt: NOW - 10_000, modelId: "unlisted", inputTokens: 0, outputTokens: 0, ok: false });
    // Older than a day: not counted.
    w.repos.usage.record({ ...base, createdAt: NOW - 90_000_000, modelId: "small", inputTokens: 9_999_999, costMicroUsd: 99_000_000 });

    const refusal = t("en", "chat.command.ownerDmOnly", { command: "usage" });
    expect((await w.send("/usage", GROUP_SCOPE, { id: OWNER_ID, isOwner: true }))![0]!.text).toBe(refusal);
    expect((await w.send("/usage", dmScope(ALICE)))![0]!.text).toBe(refusal);
    expect((await w.send("/usage", GROUP_SCOPE, { caps: ["chat", "mod", "acl"], isAdmin: true }))![0]!.text).toBe(refusal);

    const text = (await w.send("/usage", OWNER_DM, { id: OWNER_ID, isOwner: true }))![0]!.text;
    const partial = t("en", "chat.command.usage.partial", { cost: "$2.50", calls: "2" });
    expect(text.split("\n")).toEqual([
      `<b>${t("en", "chat.command.usage.title")}</b>`,
      t("en", "chat.command.usage.calls", { calls: "6", failures: "2" }),
      t("en", "chat.command.usage.tokens", { input: "2,150", output: "405", cached: "1,000" }),
      t("en", "chat.command.usage.cost", { cost: partial }),
      t("en", "chat.command.usage.unpriced", { tokens: "1,000" }),
      "",
      `<b>${t("en", "chat.command.usage.slots")}</b>`,
      `• <code>chat</code> — ${t("en", "chat.command.usage.model", { calls: "6", failures: "2", cost: partial })}`,
      "",
      `<b>${t("en", "chat.command.usage.models")}</b>`,
      `• <code>p1/unlisted</code> — ${t("en", "chat.command.usage.model", { calls: "3", failures: "1", cost: t("en", "chat.command.usage.noPrice") })}`,
      `• <code>p1/big &lt;model&gt;</code> — ${t("en", "chat.command.usage.model", { calls: "2", failures: "1", cost: "$2.50" })}`,
      `• <code>p1/small</code> — ${t("en", "chat.command.usage.model", { calls: "1", failures: "0", cost: "$0.0012" })}`,
      "",
      `<i>${t("en", "chat.command.usage.footer")}</i>`,
    ]);

    // The help lists it only where it works.
    expect((await w.send("/help", OWNER_DM, { id: OWNER_ID, isOwner: true }))![0]!.text).toContain("/usage — ");
    expect((await w.send("/help", GROUP_SCOPE, { id: OWNER_ID, isOwner: true }))![0]!.text).not.toContain("/usage");
    expect((await w.send("/help", dmScope(ALICE)))![0]!.text).not.toContain("/usage");
  });
});

describe("/think", () => {
  const OWNER = { id: OWNER_ID, isOwner: true } as const;

  function thinkWorld(slotEffort: "off" | "low" | "medium" | "high" | null = null) {
    const w = world();
    knownChat(w.repos, OWNER_DM, "en");
    knownChat(w.repos, GROUP_SCOPE, "en");
    knownChat(w.repos, dmScope(ALICE), "en");
    w.repos.providers.upsert({ id: "main", protocol: "openai" as const, baseUrl: "https://main.example/v1", apiKey: "k", extraHeaders: {}, enabled: true });
    w.repos.providers.assignSlot({ slot: "chat", providerId: "main", modelId: "big", temperature: 1, maxTokens: 1024, timeoutMs: 1000, reasoningEffort: slotEffort });
    const effort = (scopeKey = OWNER_DM) => w.repos.settings.getChat(scopeKey)!.reasoningEffort;
    const say = async (text: string) => (await w.send(text, OWNER_DM, OWNER))![0]!.text;
    return { ...w, effort, say };
  }
  const usage = `<i>${t("en", "chat.command.think.usage")}</i>`;

  test("shows the choice, sets one of the four efforts, and default goes back to the chat slot's", async () => {
    const w = thinkWorld();
    expect(await w.say("/think")).toBe(`${t("en", "chat.command.think.currentNone")}\n\n${usage}`);
    expect(await w.say("/think HIGH")).toBe(t("en", "chat.command.think.set", { effort: "high" }));
    expect(w.effort()).toBe("high");
    expect(await w.say("/think")).toBe(`${t("en", "chat.command.think.current", { effort: "high" })}\n\n${usage}`);
    for (const effort of ["off", "low", "medium"] as const) {
      await w.say(`/think ${effort}`);
      expect(w.effort()).toBe(effort);
    }
    // The model the chat chose with /model is kept beside it.
    w.repos.settings.updateChatConfig(OWNER_DM, { modelOverride: { providerId: "main", modelId: "other" } });
    expect(w.effort()).toBe("medium");
    expect(await w.say("/think default")).toBe(t("en", "chat.command.think.default"));
    expect(w.effort()).toBeNull();
    expect(w.repos.settings.getChat(OWNER_DM)!.modelOverride).toEqual({ providerId: "main", modelId: "other" });
    // Only the owner's direct chat was ever touched.
    expect(w.effort(GROUP_SCOPE)).toBeNull();
    expect(w.effort(dmScope(ALICE))).toBeNull();

    const slotted = thinkWorld("low");
    expect(await slotted.say("/think")).toBe(`${t("en", "chat.command.think.currentDefault", { effort: "low" })}\n\n${usage}`);
  });

  test("anything else changes nothing", async () => {
    const w = thinkWorld();
    await w.say("/think low");
    for (const wanted of ["max", "1", "high please", "<b>", "none"]) {
      expect(await w.say(`/think ${wanted}`)).toBe(`${t("en", "chat.command.think.unknown")}\n\n${usage}`);
      expect(w.effort()).toBe("low");
    }
  });

  test("only an owner in their direct chat", async () => {
    const w = thinkWorld();
    const refusal = t("en", "chat.command.ownerDmOnly", { command: "think" });
    for (const text of ["/think", "/think high", "/think default"]) {
      expect((await w.send(text, GROUP_SCOPE, OWNER))![0]!.text).toBe(refusal);
      expect((await w.send(text, dmScope(ALICE)))![0]!.text).toBe(refusal);
      expect((await w.send(text, GROUP_SCOPE, { caps: ["chat", "mod", "acl"], isAdmin: true }))![0]!.text).toBe(refusal);
    }
    for (const scopeKey of [OWNER_DM, GROUP_SCOPE, dmScope(ALICE)]) expect(w.effort(scopeKey)).toBeNull();
    expect((await w.send("/help", OWNER_DM, OWNER))![0]!.text).toContain("/think — ");
    expect((await w.send("/help", GROUP_SCOPE, OWNER))![0]!.text).not.toContain("/think");
    expect(w.router.menu("en", () => true).map((c) => c.name)).not.toContain("think");
  });
});

describe("/model", () => {
  const OWNER = { id: OWNER_ID, isOwner: true } as const;
  const provider = (id: string, enabled = true) => ({ id, protocol: "openai" as const, baseUrl: `https://${id}.example/v1`, apiKey: "k", extraHeaders: {}, enabled });
  const slot = { temperature: 1, maxTokens: 1024, timeoutMs: 1000 };

  function modelWorld() {
    const w = world();
    knownChat(w.repos, OWNER_DM, "en");
    knownChat(w.repos, GROUP_SCOPE, "en");
    knownChat(w.repos, dmScope(ALICE), "en");
    w.repos.providers.upsert(provider("main"));
    w.repos.providers.upsert(provider("side"));
    w.repos.providers.upsert(provider("off", false));
    w.repos.providers.assignSlot({
      slot: "chat", providerId: "main", modelId: "big", ...slot,
      fallbacks: [{ providerId: "side", modelId: "org/backup <b>" }, { providerId: "off", modelId: "hidden" }, { providerId: "main", modelId: "big" }],
    });
    w.repos.providers.assignSlot({ slot: "agent", providerId: "main", modelId: "worker", ...slot });
    w.repos.providers.assignSlot({ slot: "fast", providerId: "side", modelId: "org/backup <b>", ...slot });
    const override = (scopeKey = OWNER_DM) => w.repos.settings.getChat(scopeKey)!.modelOverride;
    const say = async (text: string) => (await w.send(text, OWNER_DM, OWNER))![0]!.text;
    return { ...w, override, say };
  }
  const usage = `<i>${t("en", "chat.command.model.usage")}</i>`;

  test("lists the chat model, its backups and the agent and fast models once each, enabled providers only", async () => {
    const w = modelWorld();
    expect((await w.say("/model")).split("\n")).toEqual([
      t("en", "chat.command.model.currentDefault", { model: "<code>main/big</code>" }),
      "",
      "1. <code>main/big</code> ✓",
      "2. <code>side/org/backup &lt;b&gt;</code>",
      "3. <code>main/worker</code>",
      "",
      usage,
    ]);
    expect(w.override()).toBeNull();
  });

  test("a number or a provider/model of the list sets it, default and the chat slot's own model clear it", async () => {
    const w = modelWorld();
    expect(await w.say("/model 3")).toBe(t("en", "chat.command.model.set", { model: "<code>main/worker</code>" }));
    expect(w.override()).toEqual({ providerId: "main", modelId: "worker" });
    expect((await w.say("/model")).split("\n").slice(0, 5)).toEqual([
      t("en", "chat.command.model.current", { model: "<code>main/worker</code>" }),
      "",
      "1. <code>main/big</code>",
      "2. <code>side/org/backup &lt;b&gt;</code>",
      "3. <code>main/worker</code> ✓",
    ]);

    expect(await w.say("/model side/org/backup <b>")).toBe(t("en", "chat.command.model.set", { model: "<code>side/org/backup &lt;b&gt;</code>" }));
    expect(w.override()).toEqual({ providerId: "side", modelId: "org/backup <b>" });

    expect(await w.say("/model DEFAULT")).toBe(t("en", "chat.command.model.default", { model: "<code>main/big</code>" }));
    expect(w.override()).toBeNull();

    await w.say("/model 2");
    expect(await w.say("/model 1")).toBe(t("en", "chat.command.model.default", { model: "<code>main/big</code>" }));
    expect(w.override()).toBeNull();
    // Only the owner's direct chat was ever touched.
    expect(w.override(GROUP_SCOPE)).toBeNull();
    expect(w.override(dmScope(ALICE))).toBeNull();
  });

  test("anything outside the list changes nothing", async () => {
    const w = modelWorld();
    await w.say("/model 3");
    const refused = t("en", "chat.command.model.unknown");
    for (const wanted of ["0", "4", "99", "off/hidden", "main/other", "side/hidden", "main/big extra", "-1", "1.5", "worker"]) {
      expect((await w.say(`/model ${wanted}`)).split("\n")[0]).toBe(refused);
      expect(w.override()).toEqual({ providerId: "main", modelId: "worker" });
    }
    // A provider switched off later leaves the list.
    w.repos.providers.upsert(provider("side", false));
    expect((await w.say("/model 2")).split("\n")[0]).toBe(t("en", "chat.command.model.set", { model: "<code>main/worker</code>" }).split("\n")[0]);
    expect((await w.say("/model side/org/backup <b>")).split("\n")[0]).toBe(refused);
  });

  test("only an owner in their direct chat: nobody else reads the list or changes a model", async () => {
    const w = modelWorld();
    const refusal = t("en", "chat.command.ownerDmOnly", { command: "model" });
    for (const text of ["/model", "/model 3", "/model default", "/model main/worker"]) {
      expect((await w.send(text, GROUP_SCOPE, OWNER))![0]!.text).toBe(refusal);
      expect((await w.send(text, dmScope(ALICE)))![0]!.text).toBe(refusal);
      expect((await w.send(text, GROUP_SCOPE, { caps: ["chat", "mod", "acl"], isAdmin: true }))![0]!.text).toBe(refusal);
    }
    for (const scopeKey of [OWNER_DM, GROUP_SCOPE, dmScope(ALICE)]) expect(w.override(scopeKey)).toBeNull();

    expect((await w.send("/help", OWNER_DM, OWNER))![0]!.text).toContain("/model — ");
    expect((await w.send("/help", GROUP_SCOPE, OWNER))![0]!.text).not.toContain("/model");
    expect((await w.send("/help", dmScope(ALICE)))![0]!.text).not.toContain("/model");
    expect(w.router.menu("en", () => true).map((c) => c.name)).not.toContain("model");
  });

  test("without a chat model there is nothing to choose", async () => {
    const w = world();
    knownChat(w.repos, OWNER_DM, "en");
    expect((await w.send("/model", OWNER_DM, OWNER))![0]!.text).toBe(t("en", "chat.command.model.none"));
    expect((await w.send("/model 1", OWNER_DM, OWNER))![0]!.text).toBe(t("en", "chat.command.model.none"));
  });
});

describe("a command after a mention of the assistant (DU-60)", () => {
  test("is read only from what the driver reported, for a message it marked as a mention", () => {
    const of = (text: string, over: Partial<Parameters<typeof commandTextOf>[0]> = {}) => commandTextOf({ text, mentionsSelf: true, ...over });
    expect(of("@Seek Bot /stop", { textAfterMention: "/stop" })).toBe("/stop");
    expect(of("  @Seek Bot   /forget me \n", { textAfterMention: " /forget me \n" })).toBe("/forget me");
    expect(of("<@4242> /help@tgseek_bot", { textAfterMention: "/help@tgseek_bot" })).toBe("/help@tgseek_bot");
    // The core never reads the mention out of the text itself.
    expect(of("@tgseek_bot /stop")).toBe("@tgseek_bot /stop");
    // Not marked as a mention, or forwarded (someone else's words): the message's own text.
    expect(of("@Seek Bot /stop", { textAfterMention: "/stop", mentionsSelf: false })).toBe("@Seek Bot /stop");
    expect(commandTextOf({ text: "@Seek Bot /stop", textAfterMention: "/stop" })).toBe("@Seek Bot /stop");
    expect(of("@Seek Bot /stop", { textAfterMention: "/stop", forwardedFrom: { kind: "user", userId: BOB, name: "Bob" } })).toBe("@Seek Bot /stop");
    // Only a slash command is taken, and only one the message really ends with.
    expect(of("@Seek Bot please /stop", { textAfterMention: "please /stop" })).toBe("@Seek Bot please /stop");
    expect(of("@Seek Bot hello", { textAfterMention: "/forget me" })).toBe("@Seek Bot hello");
    expect(of("@Seek Bot /stop now", { textAfterMention: "/stop" })).toBe("@Seek Bot /stop now");
    expect(of("@Seek Bot", { textAfterMention: "" })).toBe("@Seek Bot");
    expect(of("@Seek Bot /stop", { textAfterMention: 7 as never })).toBe("@Seek Bot /stop");
  });

  test("runs as the command in the pipeline; without the driver's field the message is an ordinary one", async () => {
    const p = pipeline();
    p.repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
    const group = { chatId: GROUP_ID, chatType: "group" as const, chatTitle: "Test Group" };
    const alice = sender(ALICE, { name: "Alice" });
    const title = t(defaultLocale(), "chat.command.help.title");
    await p.deliver("@Seek Bot /help", alice, { ...group, messageId: "1", mentionsSelf: true, textAfterMention: "/help" });
    expect(p.fake.sentTexts.at(-1)).toContain(title);
    expect(p.llm.calls).toHaveLength(0);
    // A command for another bot after the mention is that bot's: no command here.
    let before = p.fake.sentTexts.length;
    await p.deliver("@Seek Bot /help@other_bot", alice, { ...group, messageId: "2", mentionsSelf: true, textAfterMention: "/help@other_bot" });
    expect(p.fake.sentTexts.slice(before).some((x) => x.includes(title))).toBe(false);
    expect(p.llm.calls).toHaveLength(0);
    // Forwarded words are not the forwarder's command: an ordinary message that mentions the assistant.
    before = p.fake.sentTexts.length;
    await p.deliver("@Seek Bot /help", alice, { ...group, messageId: "3", mentionsSelf: true, textAfterMention: "/help", forwardedFrom: { kind: "user", userId: BOB, name: "Bob" } });
    expect(p.fake.sentTexts.slice(before).some((x) => x.includes(title))).toBe(false);
    expect(p.llm.calls).toHaveLength(1);
    // The same text without the field: the core does not guess, the mention starts a turn.
    await p.deliver("@Seek Bot /help", alice, { ...group, messageId: "4", mentionsSelf: true });
    expect(p.fake.sentTexts.slice(before).some((x) => x.includes(title))).toBe(false);
    expect(p.llm.calls).toHaveLength(2);
    p.shutdown.abort();
  });
});

test("every command of the core is a name no plugin may declare", async () => {
  const { RESERVED_COMMANDS } = await import("../src/sdk/contract/manifest");
  for (const name of CORE_COMMANDS) expect(RESERVED_COMMANDS, name).toContain(name);
});

test("a literal resend is replayable text", async () => {
  const p = pipeline({ compaction: true });
  await p.deliver("resend");
  await p.deliver("/retry");
  expect(p.llm.calls).toHaveLength(2);
  expect(JSON.stringify(p.llm.calls[1]!.messages)).toContain("resend");
  p.shutdown.abort();
});

test("a DM reset in A leaves B's request and tool work available", async () => {
  const p = pipeline({ compaction: true });
  const b = { threadId: "B" };
  const laneB = turnQueueKey(scopeFromKey(OWNER_DM), OWNER_ID, b.threadId);
  await p.deliver("find the book", undefined, b);
  const [turn] = p.repos.sessionEvents.laneTurns(laneB, 1);
  p.repos.sessionEvents.append({
    scopeKey: OWNER_DM, laneKey: laneB, ...b, callerId: OWNER_ID, turnId: turn!.turnId,
    seq: 99, kind: "tool_result", toolName: "lookup", content: "BookMarker",
  });
  p.repos.summaries.upsert({ scopeKey: OWNER_DM, threadId: "B", summary: "B summary", lastMsgId: "0", msgCount: 1 });
  await p.deliver("/new", undefined, { threadId: "A" });
  expect(p.repos.summaries.get(OWNER_DM, "B")?.summary).toBe("B summary");
  await p.deliver("/retry", undefined, b);
  expect(p.llm.calls).toHaveLength(2);
  expect(JSON.stringify(p.llm.calls.at(-1)!.messages)).toContain("BookMarker");
  await p.deliver("/retry", undefined, { threadId: "A" });
  expect(p.llm.calls).toHaveLength(2);
  // Legacy resets covered every topic even when issued in a specific topic.
  p.repos.sessionEvents.append({
    scopeKey: OWNER_DM, laneKey: OWNER_DM, callerId: OWNER_ID, threadId: "A", turnId: "legacy-topic", seq: 0,
    kind: "compaction", content: "", meta: { fresh: true, throughId: p.repos.sessionEvents.lastId(laneB) },
  });
  await p.deliver("/retry", undefined, b);
  expect(p.llm.calls).toHaveLength(2);
  await p.deliver("find another book", undefined, b);
  // Old unthreaded cuts still cover every topic.
  p.repos.sessionEvents.append({
    scopeKey: OWNER_DM, laneKey: OWNER_DM, callerId: OWNER_ID, turnId: "legacy", seq: 0,
    kind: "compaction", content: "", meta: { fresh: true, throughId: p.repos.sessionEvents.lastId(laneB) },
  });
  await p.deliver("/retry", undefined, b);
  expect(p.llm.calls).toHaveLength(3);
  p.shutdown.abort();
});

test("explicit retry marks a short skill request once even without enough words for rephrase detection", async () => {
  const world = learningWorld({ slots: () => false });
  const p = pipeline({ world, compaction: true });
  try {
    p.skills.create({ id: "brief", content: "---\nname: Brief\ndescription: Summarize\n---\nWrite a summary." });
    await p.deliver("/skill brief hi");
    const [first] = p.repos.sessionEvents.laneTurns(OWNER_DM, 1);
    await p.deliver("/retry");
    expect(p.repos.outcomes.get(first!.turnId)?.retried).toBe(true);
    expect(p.repos.traces.recent({ limit: 10 }).filter(t => t.kind === "retry" && t.turnId === first!.turnId)).toHaveLength(1);
  } finally {
    p.shutdown.abort();
    await world.tasks.idle(2000);
    closeAll();
  }
});

test("retry rechecks the original skill before asking for it again", async () => {
  const p = pipeline({ compaction: true });
  p.skills.create({ id: "brief", content: "---\nname: Brief\ndescription: Summarize\n---\nWrite a summary." });
  await p.deliver("/skill brief summarize this");
  await p.deliver("/retry");
  expect(JSON.stringify(p.llm.calls.at(-1)!.messages)).toContain("the sender sent /skill brief");
  p.skills.update("brief", { enabled: false });
  await p.deliver("/retry");
  expect(p.llm.calls).toHaveLength(3);
  expect(p.fake.sentTexts).toContain(t(defaultLocale(), "chat.command.retry.disabledSkill"));
  expect(JSON.stringify(p.llm.calls.at(-1)!.messages)).not.toContain("the sender sent /skill brief");
  p.shutdown.abort();
});

test("retry drops a skill disabled between command admission and the queued turn's live access check", async () => {
  const p = pipeline({ compaction: true });
  try {
    p.skills.create({ id: "brief", content: "---\nname: Brief\ndescription: Summarize\n---\nWrite a summary." });
    await p.deliver("/skill brief summarize this");
    const access = p.auth.accessFor.bind(p.auth);
    let checks = 0;
    p.auth.accessFor = (...args) => {
      if (++checks === 2) p.skills.update("brief", { enabled: false });
      return access(...args);
    };
    await p.deliver("/retry");
    expect(p.llm.calls).toHaveLength(2);
    expect(JSON.stringify(p.llm.calls.at(-1)!.messages)).not.toContain("the sender sent /skill brief");
    expect(p.fake.sentTexts).toContain(t(defaultLocale(), "chat.command.retry.disabledSkill"));
  } finally {
    p.shutdown.abort();
  }
});

test("only speaker facts shown in the prompt survive aging without extra recall counts", async () => {
  const p = pipeline();
  const { repos } = p;
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  const save = (fact: string, targetUserId = ALICE) => repos.memories.save({
    scopeKey: GROUP_SCOPE, targetUserId, fact, createdBy: OWNER_ID, confidence: 0.5,
  });
  const unrelated = save("unrelated", BOB);
  const omitted = save("omitted" + "a".repeat(6100));
  const shown = save("likes pears");
  repos.db.query("UPDATE memories SET created_at = ?").run(Date.now() - 181 * 86_400_000);
  await p.deliver("@tgseek_bot hello", sender(ALICE), { chatId: GROUP_ID, chatType: "group", mentionsSelf: true });
  const prompt = JSON.stringify(p.llm.calls.at(-1)!.messages);
  expect(prompt).toContain("likes pears");
  expect(prompt).not.toContain("omittedaaaa");
  consolidateDeterministic(repos, { now: Date.now() });
  expect(repos.memories.get(GROUP_SCOPE, shown.id)).toMatchObject({ useCount: 0 });
  for (const m of [unrelated, omitted]) expect(repos.memories.get(GROUP_SCOPE, m.id)).toBeNull();
  p.shutdown.abort();
});
