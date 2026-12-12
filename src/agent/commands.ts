/**
 * Slash commands (v0.6.4, PL-3): one router in the core for every channel.
 *
 * A message that starts with `/name` is a command when the conversation
 * offers one of that name: the core's own (`/help`, `/me`, `/forget`) or a
 * plugin's that is switched on there. `/pair` is not here: a pairing code is
 * redeemed before the inbound gate, because a stranger must be able to send it.
 *
 * Authorization is code, never wording: the caller's capabilities come from
 * the channel event, a command of a plugin states the capabilities it needs
 * (`anyOf`), and a caller the bot does not serve gets no answer at all. A
 * command runs no model and writes nothing to the chat history; its reply is
 * a notice, like a rate-limit note.
 */
import type { ActionPort } from "../channels/action-port";
import type { ChannelCommand } from "../channels/types";
import type { Repos } from "../db/repo";
import { MAX_PENDING_REMINDERS } from "../features/reminders";
import { escapeHtml } from "../format/html";
import { chatLocale, t, type Key, type Locale } from "../i18n";
import type { Logger } from "../logger";
import { isOwnDirectChat, type ProfileStore } from "../memory/profile";
import type { CommandInvocation, PluginCommandEntry, PluginHooks } from "../plugins/hooks";
import type { Capability, Scope } from "../scope";
import { PluginToolError } from "../sdk/errors";

/** The commands the core answers itself, in the order `/help` lists them. */
export const CORE_COMMANDS = ["help", "me", "forget"] as const;
export type CoreCommand = (typeof CORE_COMMANDS)[number];

const COMMAND_RE = /^\/([A-Za-z][A-Za-z0-9_]{0,31})(?:@([A-Za-z0-9_.-]{1,64}))?(?:\s+([\s\S]*))?$/;
/** Longest reply a failing plugin command may put into the chat. */
const ERROR_CHARS = 500;

export interface ParsedCommand {
  /** Lower-cased, without the slash. */
  name: string;
  /** The account the command was addressed to (`/help@name`), without `@`. */
  target?: string;
  args: string;
}

/** Reads `/name[@account] args` from the start of a message; null for anything else. */
export function parseCommand(text: string): ParsedCommand | null {
  const match = COMMAND_RE.exec(text.trim());
  if (!match) return null;
  return { name: match[1]!.toLowerCase(), ...(match[2] ? { target: match[2] } : {}), args: (match[3] ?? "").trim() };
}

/** A command the conversation offers, before anyone was authorized. */
export type MatchedCommand =
  | { kind: "core"; name: CoreCommand; parsed: ParsedCommand }
  | { kind: "plugin"; entry: PluginCommandEntry; parsed: ParsedCommand };

export interface CommandCall {
  scope: Scope;
  chatTitle: string;
  caller: {
    id: string | null;
    name: string;
    isOwner: boolean;
    isAdmin: boolean;
    caps: ReadonlySet<Capability>;
    /** Tools held by name through a limited access rule (AD-2), for `/me`. */
    tools?: readonly string[];
    /** Bounds an access rule puts on the caller's moderation (AD-2), for `/me`. */
    bounds?: { maxMuteSec?: number | null; deleteWindowMin?: number | null };
  };
  messageId: string;
  threadId?: string;
}

export interface CommandRouterDeps {
  repos: Pick<Repos, "settings" | "episodes">;
  port: Pick<ActionPort, "sendHtml" | "sendPlain">;
  profiles: Pick<ProfileStore, "visibleTo" | "forget">;
  /** Plugin commands; absent: only the core's own exist. */
  hooks?: Pick<PluginHooks, "command" | "commandsFor" | "allCommands"> | null;
  log: Logger;
}

export class CommandRouter {
  constructor(private readonly deps: CommandRouterDeps) {}

  /**
   * The command a message asks for, when this conversation offers it. A
   * command addressed to another account, an unknown name and a plugin command
   * that does not run in this kind of conversation are no commands here: the
   * message then takes the ordinary path.
   */
  match(text: string, scope: Scope, selfUsername: string | undefined): MatchedCommand | null {
    const parsed = parseCommand(text);
    if (!parsed) return null;
    if (parsed.target && parsed.target.toLowerCase() !== (selfUsername ?? "").toLowerCase()) return null;
    if ((CORE_COMMANDS as readonly string[]).includes(parsed.name)) return { kind: "core", name: parsed.name as CoreCommand, parsed };
    const entry = this.deps.hooks?.command(parsed.name, scope.key);
    if (!entry || !entry.scopes.includes(scope.type)) return null;
    return { kind: "plugin", entry, parsed };
  }

  private locale(scopeKey: string): Locale {
    return chatLocale(this.deps.repos.settings, scopeKey);
  }

  private async say(call: CommandCall, html: string): Promise<void> {
    await this.deps.port.sendHtml(call.scope.key, html, {
      replyTo: call.messageId,
      ...(call.threadId ? { threadId: call.threadId } : {}),
      record: false,
      markdown: false,
    });
  }

  private mayUse(entry: PluginCommandEntry, call: CommandCall): boolean {
    if (entry.ownerDmOnly && !(call.caller.isOwner && call.scope.type === "dm")) return false;
    return entry.anyOf.some((cap) => call.caller.caps.has(cap));
  }

  /**
   * Runs a matched command for a caller who may talk to the bot here. Never
   * throws: a failure becomes a short notice in the caller's language.
   */
  async run(matched: MatchedCommand, call: CommandCall): Promise<void> {
    const locale = this.locale(call.scope.key);
    const name = matched.parsed.name;
    try {
      if (matched.kind === "core") {
        if (matched.name === "help") await this.say(call, this.help(call, locale));
        else if (matched.name === "me") await this.say(call, this.me(call, locale));
        else await this.say(call, this.forget(call, matched.parsed.args, locale));
        return;
      }
      const { entry } = matched;
      if (!this.mayUse(entry, call)) {
        await this.say(call, t(locale, entry.ownerDmOnly ? "chat.command.ownerDmOnly" : "chat.command.denied", { command: escapeHtml(name) }));
        return;
      }
      const invocation: CommandInvocation = {
        scope: call.scope,
        chatTitle: call.chatTitle,
        caller: { id: call.caller.id, name: call.caller.name, isOwner: call.caller.isOwner, caps: call.caller.caps },
        isOwnerDm: call.caller.isOwner && call.scope.type === "dm",
        command: name,
        args: matched.parsed.args,
        messageId: call.messageId,
        ...(call.threadId ? { threadId: call.threadId } : {}),
      };
      await entry.run(invocation);
    } catch (err) {
      // What a plugin wrote for the caller is shown as plain text; anything else stays in the log.
      const said = err instanceof PluginToolError && err.message.trim() ? err.message.trim().slice(0, ERROR_CHARS) : null;
      if (!said) this.deps.log.warn("command failed", { command: name, scopeKey: call.scope.key, plugin: matched.kind === "plugin" ? matched.entry.pluginId : undefined, err });
      try {
        if (said) await this.deps.port.sendPlain(call.scope.key, said, { replyTo: call.messageId, ...(call.threadId ? { threadId: call.threadId } : {}), record: false });
        else await this.say(call, t(locale, "chat.command.failed", { command: escapeHtml(name) }));
      } catch (sendErr) {
        this.deps.log.debug("command notice failed", { scopeKey: call.scope.key, err: sendErr });
      }
    }
  }

  private describe(entry: PluginCommandEntry, locale: Locale): string {
    return entry.descriptions?.[locale] ?? entry.description;
  }

  private help(call: CommandCall, locale: Locale): string {
    const lines = [`<b>${t(locale, "chat.command.help.title")}</b>`];
    for (const name of CORE_COMMANDS) lines.push(`/${name} — ${t(locale, `chat.command.help.${name}` as Key)}`);
    for (const entry of this.deps.hooks?.commandsFor(call.scope.key) ?? []) {
      if (!entry.scopes.includes(call.scope.type) || !this.mayUse(entry, call)) continue;
      const usage = entry.usage ? ` <code>${escapeHtml(entry.usage)}</code>` : "";
      lines.push(`/${entry.name}${usage} — ${escapeHtml(this.describe(entry, locale))}`);
    }
    lines.push(...this.selfService(call, locale));
    return lines.join("\n");
  }

  /** A length of time in the reader's words, exact: whole hours, else whole minutes, else seconds. */
  private span(locale: Locale, seconds: number): string {
    if (seconds % 3600 === 0) return t(locale, "chat.span.hours", { n: seconds / 3600 });
    if (seconds % 60 === 0) return t(locale, "chat.span.minutes", { n: seconds / 60 });
    return t(locale, "chat.span.seconds", { n: seconds });
  }

  /**
   * What the caller may have the bot do to themselves in this group (AD-1, AD-5):
   * the switches that are on, read now. Empty outside a group and for an admin
   * posting as the group; muting and removing are left out for those they never apply to.
   */
  private selfService(call: CommandCall, locale: Locale): string[] {
    const { caller, scope } = call;
    if (scope.type !== "chat" || caller.id === null) return [];
    const chat = this.deps.repos.settings.getChat(scope.key);
    if (!chat) return [];
    const moderatable = !caller.isOwner && !caller.isAdmin;
    const actions: string[] = [];
    if (moderatable && chat.selfMuteMaxSec > 0) actions.push(t(locale, "chat.command.self.mute", { span: this.span(locale, chat.selfMuteMaxSec) }));
    if (moderatable && chat.selfKick) actions.push(t(locale, "chat.command.self.kick"));
    if (chat.selfDeleteMaxMin > 0) actions.push(t(locale, "chat.command.self.delete", { span: this.span(locale, chat.selfDeleteMaxMin * 60) }));
    if (chat.selfRemind) actions.push(t(locale, "chat.command.self.remind", { n: MAX_PENDING_REMINDERS }));
    if (actions.length === 0) return [];
    return ["", `<b>${t(locale, "chat.command.self.title")}</b>`, ...actions.map((action) => `• ${action}`)];
  }

  private me(call: CommandCall, locale: Locale): string {
    const { caller, scope } = call;
    const role = caller.isOwner ? "owner" : caller.isAdmin ? "admin" : "member";
    const caps = [...caller.caps].sort();
    const lines = [
      `<b>${t(locale, "chat.command.me.title", { name: escapeHtml(caller.name) })}</b>`,
      t(locale, "chat.command.me.role", { role: t(locale, `chat.command.me.role.${role}` as Key) }),
      t(locale, "chat.command.me.caps", { caps: caps.length ? caps.map((cap) => `<code>${cap}</code>`).join(" ") : "—" }),
    ];
    // What a limited rule gives (AD-2): tools by name without the capability, and bounds on what the capability allows.
    if (caller.tools?.length) lines.push(t(locale, "chat.command.me.tools", { tools: [...caller.tools].sort().map((name) => `<code>${escapeHtml(name)}</code>`).join(" ") }));
    if (caller.bounds?.maxMuteSec) lines.push(t(locale, "chat.command.me.muteBound", { span: this.span(locale, caller.bounds.maxMuteSec) }));
    if (caller.bounds?.deleteWindowMin) lines.push(t(locale, "chat.command.me.deleteBound", { span: this.span(locale, caller.bounds.deleteWindowMin * 60) }));
    lines.push(...this.selfService(call, locale));
    if (caller.id === null) return lines.join("\n");
    const entries = this.deps.profiles.visibleTo(scope, caller.id);
    if (entries.length === 0) {
      lines.push("", t(locale, "chat.command.me.profileEmpty"));
    } else {
      lines.push("", `<b>${t(locale, "chat.command.me.profile")}</b>`);
      for (const entry of entries.slice(0, 20)) lines.push(`• ${escapeHtml(entry.fact.replace(/\s+/g, " ").trim())}`);
    }
    if (!isOwnDirectChat(scope, caller.id)) lines.push("", `<i>${t(locale, "chat.command.me.private")}</i>`);
    return lines.join("\n");
  }

  private forget(call: CommandCall, args: string, locale: Locale): string {
    const { caller, scope } = call;
    if (caller.id === null) return t(locale, "chat.command.forget.anonymous");
    if (args.toLowerCase() !== "me") return t(locale, "chat.command.forget.usage");
    const profile = this.deps.profiles.forget(scope.instanceId, caller.id);
    const episodes = this.deps.repos.episodes.clear(scope.key, caller.id);
    this.deps.log.info("a person asked to be forgotten", { scopeKey: scope.key, profile, episodes });
    return t(locale, "chat.command.forget.done", { profile, episodes });
  }

  /**
   * The list a platform may show in its command menu for one channel
   * instance: the core's own commands, and those of plugins that are on by
   * default or switched on in a conversation of that instance.
   */
  menu(locale: Locale, offered: (pluginId: string) => boolean): ChannelCommand[] {
    const list: ChannelCommand[] = CORE_COMMANDS.map((name) => ({ name, description: t(locale, `chat.command.help.${name}` as Key) }));
    for (const entry of this.deps.hooks?.allCommands() ?? []) {
      if (offered(entry.pluginId)) list.push({ name: entry.name, description: this.describe(entry, locale) });
    }
    return list.slice(0, 50);
  }
}
