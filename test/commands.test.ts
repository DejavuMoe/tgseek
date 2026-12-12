/**
 * Slash commands (v0.6.4, PL-3): the core's command router. A message that
 * starts with `/name` is a command only when the conversation offers that
 * name; authorization is code (the caller's capabilities, a plugin command's
 * `anyOf`, `scopes` and `ownerDmOnly`); replies are notices in the reader's
 * language that are never recorded; anything else takes the ordinary path.
 */
import { describe, expect, test } from "bun:test";
import { CommandRouter, CORE_COMMANDS, parseCommand, type CommandCall } from "../src/agent/commands";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { Repos } from "../src/db/repo";
import { defaultLocale, t, type Locale } from "../src/i18n";
import type { LlmRegistry } from "../src/llm/registry";
import { Logger } from "../src/logger";
import { ProfileStore } from "../src/memory/profile";
import { PluginHooks, type CommandInvocation, type PluginCommandEntry } from "../src/plugins/hooks";
import { PluginScopes } from "../src/plugins/scopes";
import { scopeFromKey, type Capability } from "../src/scope";
import { PluginToolError } from "../src/sdk/errors";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import {
  dmScope, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, sender, silentLog,
} from "./helpers";
import { fullPermissions } from "./plugin-bundles";

const ALICE = "7";
const BOB = "8";
const OTHER_GROUP = groupScope("-100777");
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

function world(opts: { failSend?: boolean } = {}) {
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
  const router = new CommandRouter({ repos, port: port as never, profiles, hooks, log });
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
    expect(w.router.match("/help", scopeFromKey(GROUP_SCOPE), "tgseek_bot")).toMatchObject({ kind: "core", name: "help" });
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
      `/forget — ${t("en", "chat.command.help.forget")}`,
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
      { name: "forget", description: t("en", "chat.command.help.forget") },
      { name: "hello", description: "Hello in English" },
    ]);
    for (let i = 0; i < 60; i++) w.hooks.registerCommand(entry("tooly", `cmd${String(i).padStart(2, "0")}`));
    expect(w.router.menu("en", () => true)).toHaveLength(50);
  });
});

// ---------------------------------------------------------------- through the inbound pipeline

function pipeline() {
  const repos = freshRepos();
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
  const commands = new CommandRouter({ repos, port, profiles: new ProfileStore(repos), hooks, log: silentLog });
  const inboundPipeline = new InboundPipeline({
    timeZone: "UTC", repos, port, llm, auth, admins, executor, services, tasks, shutdown: shutdown.signal, log: silentLog, commands, hooks,
    verification: {
      startMemberVerification: async () => undefined,
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    runtime: () => ({ version: "v0.0.0-test", model: "mock-model" }),
    rateLimiter: null,
    compactor: null,
  });
  const deliver = async (text: string, from = sender(OWNER_ID, { name: "Owner" }), over: Parameters<typeof inbound>[0] extends infer M ? Partial<M> : never = {}) => {
    await inboundPipeline.handle({ type: "message", message: inbound({ text, sender: from, ...over }) });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  return { repos, fake, llm, scopes, hooks, deliver, shutdown };
}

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
