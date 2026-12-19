/**
 * Slash commands (v0.6.4): one router in the core for every channel.
 *
 * A message that starts with `/name` is a command when the conversation
 * offers one of that name: the core's own (`/help`, `/me`, `/learned`,
 * `/forget`) or a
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
import { MULTIMODAL_SLOTS, REASONING_EFFORTS, type ModelRef, type ReasoningEffort } from "../db/repo/providers";
import { MAX_PENDING_REMINDERS } from "../features/reminders";
import { escapeHtml } from "../format/html";
import { chatLocale, t, type Key, type Locale } from "../i18n";
import { redact, type Logger } from "../logger";
import { isOwnDirectChat, type ProfileStore } from "../memory/profile";
import type { CommandInvocation, PluginCommandEntry, PluginHooks } from "../plugins/hooks";
import { GLOBAL_SCOPE_KEY, type Capability, type Scope } from "../scope";
import { PluginToolError } from "../sdk/errors";

/** The commands the core answers itself, in the order `/help` lists them. */
export const CORE_COMMANDS = ["help", "me", "learned", "forget", "new", "retry", "skill", "model", "think", "stop", "usage"] as const;
export type CoreCommand = (typeof CORE_COMMANDS)[number];
/** Commands that work only for an owner in their direct chat: left out of `/help` elsewhere and of the platform's menu. */
const OWNER_DM_COMMANDS: readonly CoreCommand[] = ["model", "think", "usage"];

const COMMAND_RE = /^\/([A-Za-z][A-Za-z0-9_]{0,31})(?:@([A-Za-z0-9_.-]{1,64}))?(?:\s+([\s\S]*))?$/;
/** Longest reply a failing plugin command may put into the chat. */
const ERROR_CHARS = 500;
/** `/learned`: items shown per section, and characters per item. */
/** How many skills `/skill` lists, and how much of each. */
export const SKILL_LIST_ITEMS = 30;
export const SKILL_LIST_CHARS = 160;
export const LEARNED_ITEMS = 8;
export const LEARNED_ITEM_CHARS = 200;
const LEARNED_FETCH = 100;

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
    /** Tools held by name through a limited access rule, for `/me`. */
    tools?: readonly string[];
    /** Bounds an access rule puts on the caller's moderation, for `/me`. */
    bounds?: { maxMuteSec?: number | null; deleteWindowMin?: number | null };
  };
  messageId: string;
  /** `/stop` only: stops the answer that was being written when the command arrived, and no later one. */
  stop?: () => boolean;
  /** Resolves after the active turn's final history write, including delivery after generation. */
  settled?: () => Promise<void>;
  /** `/retry` only: the last request carried more than words (a file, a reply), which cannot be done again from the record. */
  resend?: boolean;
  threadId?: string;
}

export interface CommandRouterDeps {
  repos: Pick<Repos, "settings" | "episodes" | "lessons" | "memories"> & Partial<Pick<Repos, "usage" | "providers">>;
  /** Ends the reply being written for a caller in their own lane (`/stop`); absent: nothing can be stopped. */
  stopTurn?: (scope: Scope, callerId: string | null, threadId?: string) => boolean;
  /** The skills enabled for a conversation (`/skill`); absent: none. */
  skills?: { activeFor(scopeKey: string): Array<{ id: string; name: string; description: string }> } | null;
  /** Starts a fresh context for a caller (`/new`, `startFreshContext`); absent: the command says it is unavailable. */
  freshContext?: (scope: Scope, callerId: string | null, threadId?: string) => { lane: boolean; conversation: boolean };
  now?: () => number;
  port: Pick<ActionPort, "sendHtml" | "sendPlain">;
  profiles: Pick<ProfileStore, "visibleTo" | "forget">;
  /** Plugin commands; absent: only the core's own exist. */
  hooks?: Pick<PluginHooks, "command" | "commandsFor" | "allCommands"> | null;
  /** Extra redaction (server details, vault secrets) applied to what `/learned` shows, before it is cut and escaped. */
  scrub?: (text: string) => string;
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

  /**
   * Plugin commands require a full capability from `anyOf`. Limited `mod` tool grants
   * (`caller.tools`, from `acl_rules.limits_json`) authorize only those named tools and never
   * escalate to arbitrary plugin `mod` commands or list them in `/help`.
   */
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
        else if (matched.name === "learned") await this.say(call, this.learned(call, locale));
        else if (matched.name === "stop") await this.say(call, this.stop(call, locale));
        // Reached only when the caller's lane holds no request: one that exists runs as a turn (`InboundPipeline`).
        else if (matched.name === "retry") await this.say(call, t(locale, call.resend ? "chat.command.retry.resend" : "chat.command.retry.none"));
        // Reached without a request, or with a skill that is not enabled here: a request for one that is runs as a turn.
        else if (matched.name === "skill") await this.say(call, this.skills(call, matched.parsed.args, locale));
        else if (matched.name === "new") await this.say(call, await this.fresh(call, locale));
        else if (matched.name === "model") await this.say(call, this.model(call, matched.parsed.args, locale));
        else if (matched.name === "think") await this.say(call, this.think(call, matched.parsed.args, locale));
        else if (matched.name === "usage") await this.say(call, this.usage(call, locale));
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
    for (const name of CORE_COMMANDS) {
      if (OWNER_DM_COMMANDS.includes(name) && !this.ownerDm(call)) continue;
      lines.push(`/${name} — ${t(locale, `chat.command.help.${name}` as Key)}`);
    }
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
   * What the caller may have the bot do to themselves in this group:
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
    // What a limited rule gives: tools by name without the capability, and bounds on what the capability allows.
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

  /** One line of `/learned`: redacted first, then flattened, bounded and made safe for HTML (a cut or an escape would hide a secret from a later scrub). */
  private item(text: string, label?: string): string {
    const once = redact(text);
    const flat = [...(this.deps.scrub ? this.deps.scrub(once) : once).replace(/\s+/g, " ").trim()];
    const body = flat.length > LEARNED_ITEM_CHARS ? `${flat.slice(0, LEARNED_ITEM_CHARS - 1).join("")}…` : flat.join("");
    return `• ${label ? `<code>${escapeHtml(label)}</code> ` : ""}${escapeHtml(body)}`;
  }

  /**
   * What the bot learned in this conversation, read only. Everyone sees what
   * it learned about and for them: the lessons about answering them here, the
   * notes of this conversation that are about them and the profile entries that
   * may be shown here. An owner also sees what it learned for the conversation
   * as a whole, and in their own direct chat the lessons that hold everywhere.
   * Another member's lessons, another conversation's items and the text of
   * what anyone said never appear. Nothing is changed here: removing what a
   * person is remembered by stays with `/forget me`, undoing a single item with
   * the owner.
   */
  private learned(call: CommandCall, locale: Locale): string {
    const { caller, scope } = call;
    if (caller.id === null) return t(locale, "chat.command.learned.anonymous");
    const { lessons, memories, episodes } = this.deps.repos;
    const ownChat = isOwnDirectChat(scope, caller.id);
    const lines = [`<b>${t(locale, "chat.command.learned.title")}</b>`];
    let shown = 0;
    const section = (title: Key, items: readonly string[]): void => {
      if (items.length === 0) return;
      shown += items.length;
      lines.push("", `<b>${t(locale, title)}</b>`, ...items.slice(0, LEARNED_ITEMS));
      if (items.length > LEARNED_ITEMS) lines.push(`<i>${t(locale, "chat.command.learned.more", { n: items.length - LEARNED_ITEMS })}</i>`);
    };

    section("chat.command.learned.answering", lessons.live({ kind: "member", scopeKey: scope.key, subject: caller.id }, LEARNED_FETCH).map((l) => this.item(l.text)));
    // In a direct chat the whole conversation is the person's own; in a group only what is about them.
    section(
      "chat.command.learned.notes",
      memories.listFiltered(scope.key, ownChat ? { limit: LEARNED_FETCH } : { targetUserId: caller.id, limit: LEARNED_FETCH }).map((m) => this.item(m.fact)),
    );
    section("chat.command.learned.profile", this.deps.profiles.visibleTo(scope, caller.id).map((entry) => this.item(entry.fact)));
    // The conversation's own lessons: for an owner, and for anyone in their own direct chat, where the conversation is theirs alone.
    if (caller.isOwner || ownChat) {
      section("chat.command.learned.conversation", [
        ...lessons.list({ scopeKey: scope.key, kind: "chat", retired: false, limit: LEARNED_FETCH }).map((l) => this.item(l.text)),
        ...lessons.list({ scopeKey: scope.key, kind: "tool", retired: false, limit: LEARNED_FETCH }).map((l) => this.item(l.text, l.subject)),
      ]);
    }
    if (caller.isOwner && !ownChat) {
      // This is posted into the group: notes about the conversation, and the owner's own, never another member's personal facts.
      const learnedNotes = memories
        .listFiltered(scope.key, { limit: LEARNED_FETCH })
        .filter((m) => (m.source === "auto" || m.source === "reflection") && (m.targetUserId === null || m.targetUserId === caller.id));
      section("chat.command.learned.recent", learnedNotes.map((m) => this.item(m.fact)));
    }
    // What holds everywhere is the owner's own business and is shown only where nobody else reads it.
    if (caller.isOwner && ownChat) {
      section("chat.command.learned.global", lessons.list({ scopeKey: GLOBAL_SCOPE_KEY, kind: "global", retired: false, limit: LEARNED_FETCH }).map((l) => this.item(l.text)));
    }
    const work = episodes.count(scope.key, caller.id);
    if (work > 0) {
      shown += work;
      lines.push("", t(locale, "chat.command.learned.work", { n: work }));
    }
    if (shown === 0) lines.push("", t(locale, "chat.command.learned.empty"));
    lines.push("", `<i>${t(locale, "chat.command.learned.footer")}</i>`);
    return lines.join("\n");
  }

  private ownerDm(call: CommandCall): boolean {
    return call.caller.isOwner && call.scope.type === "dm";
  }

  /** `/stop`: ends the answer being written for the caller; nobody stops an answer meant for someone else. */
  private stop(call: CommandCall, locale: Locale): string {
    // Admins posting as the group share one lane: one of them must not stop another's answer.
    const mine = call.scope.type === "dm" || call.caller.id !== null;
    const stopped = mine && (call.stop ? call.stop() : this.deps.stopTurn?.(call.scope, call.caller.id, call.threadId) ?? false);
    return t(locale, stopped ? "chat.command.stop.done" : "chat.command.stop.none");
  }

  /**
   * `/new`: a fresh context in the caller's own lane. In a group that is the caller's earlier tool work only, never
   * what the group said; nothing is deleted anywhere. Senders without an id share one lane, so none of them cuts it.
   */
  private async fresh(call: CommandCall, locale: Locale): Promise<string> {
    const dm = call.scope.type === "dm";
    if (!this.deps.freshContext || (!dm && call.caller.id === null)) return t(locale, "chat.command.new.unavailable");
    // An answer still being written belongs to the context that ends here: it is stopped, and the cut is made after
    // what it leaves (the kept part of the answer, its last records) has been written.
    if (call.stop) call.stop();
    else this.deps.stopTurn?.(call.scope, call.caller.id, call.threadId);
    await call.settled?.();
    this.deps.freshContext(call.scope, call.caller.id, call.threadId);
    return t(locale, dm ? "chat.command.new.dm" : "chat.command.new.group");
  }

  /** `/skill`: the skills enabled for this conversation and how to ask for one. Skills are prompt text; this grants nothing. */
  private skills(call: CommandCall, args: string, locale: Locale): string {
    const active = this.deps.skills?.activeFor(call.scope.key) ?? [];
    if (active.length === 0) return t(locale, "chat.command.skill.empty");
    const [id = ""] = args.split(/\s+/);
    const known = active.some((skill) => skill.id === id.toLowerCase());
    const lines = [id && !known ? t(locale, "chat.command.skill.unknown", { id: escapeHtml(id.slice(0, 64)) }) : t(locale, "chat.command.skill.usage")];
    for (const skill of active.slice(0, SKILL_LIST_ITEMS)) {
      lines.push(`• <code>${escapeHtml(skill.id)}</code> — ${escapeHtml(`${skill.name}: ${skill.description}`.replace(/\s+/g, " ").slice(0, SKILL_LIST_CHARS))}`);
    }
    if (active.length > SKILL_LIST_ITEMS) lines.push(t(locale, "chat.command.skill.more", { n: active.length - SKILL_LIST_ITEMS }));
    return lines.join("\n");
  }

  /**
   * The models `/model` may choose from: the chat slot's model, its own backups, and the models of the `agent` and
   * `fast` slots: what the operator already set up in the console, of enabled providers, each once. The first entry is
   * the chat slot's model whenever its provider is enabled.
   */
  private modelChoices(): ModelRef[] {
    const providers = this.deps.repos.providers;
    if (!providers) return [];
    const chat = providers.getSlot("chat");
    const refs: ModelRef[] = [];
    for (const ref of [chat, ...(chat?.fallbacks ?? []), providers.getSlot("agent"), providers.getSlot("fast")]) {
      if (!ref || !providers.get(ref.providerId)?.enabled) continue;
      if (!refs.some((seen) => seen.providerId === ref.providerId && seen.modelId === ref.modelId)) refs.push({ providerId: ref.providerId, modelId: ref.modelId });
    }
    return refs;
  }

  /**
   * `/model`: the model the owner's direct chat answers with. It shows the choice and the list, `/model <number>` or
   * `/model <provider>/<model>` picks one of that list and nothing else, `/model default` goes back to the chat slot's
   * model. No model is called and no budget changes; which model a conversation spends on stays the owner's decision.
   */
  private model(call: CommandCall, args: string, locale: Locale): string {
    const { providers, settings } = this.deps.repos;
    if (!this.ownerDm(call) || !providers) return t(locale, "chat.command.ownerDmOnly", { command: "model" });
    const slot = providers.getSlot("chat");
    const chat = settings.getChat(call.scope.key);
    if (!slot || !chat) return t(locale, "chat.command.model.none");
    const name = (ref: ModelRef) => `<code>${escapeHtml(`${ref.providerId}/${ref.modelId}`)}</code>`;
    const same = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;
    const choices = this.modelChoices();
    const list = (head: string, current: ModelRef | null): string => {
      const lines = [head];
      if (choices.length > 0) lines.push("", ...choices.map((ref, i) => `${i + 1}. ${name(ref)}${same(ref, current ?? slot) ? " ✓" : ""}`));
      lines.push("", `<i>${t(locale, "chat.command.model.usage")}</i>`);
      return lines.join("\n");
    };
    const current = (override: ModelRef | null) =>
      t(locale, override ? "chat.command.model.current" : "chat.command.model.currentDefault", { model: name(override ?? slot) });

    const wanted = args.trim();
    if (!wanted) return list(current(chat.modelOverride), chat.modelOverride);
    if (wanted.toLowerCase() === "default") {
      settings.updateChatConfig(call.scope.key, { modelOverride: null });
      this.deps.log.info("the conversation's model was reset by command", { scopeKey: call.scope.key });
      return t(locale, "chat.command.model.default", { model: name(slot) });
    }
    const picked = /^\d{1,3}$/.test(wanted) ? choices[Number(wanted) - 1] : choices.find((ref) => `${ref.providerId}/${ref.modelId}` === wanted);
    if (!picked) return list(t(locale, "chat.command.model.unknown"), chat.modelOverride);
    // The chat slot's own model is the default: no override is stored, so the conversation follows a later change of the slot.
    const override = same(picked, slot) ? null : picked;
    settings.updateChatConfig(call.scope.key, { modelOverride: override });
    this.deps.log.info("the conversation's model was chosen by command", { scopeKey: call.scope.key, providerId: picked.providerId, modelId: picked.modelId });
    return t(locale, override ? "chat.command.model.set" : "chat.command.model.default", { model: name(picked) });
  }

  /**
   * `/think`: the reasoning effort the owner's direct chat asks its model for. It shows the choice, `/think off`,
   * `low`, `medium` or `high` sets it and `/think default` goes back to the chat slot's. It is sent only to a model
   * that takes one; no model is called here and no budget changes.
   */
  private think(call: CommandCall, args: string, locale: Locale): string {
    const { providers, settings } = this.deps.repos;
    if (!this.ownerDm(call) || !providers) return t(locale, "chat.command.ownerDmOnly", { command: "think" });
    const chat = settings.getChat(call.scope.key);
    if (!chat) return t(locale, "chat.command.model.none");
    const slot = providers.getSlot("chat")?.reasoningEffort ?? null;
    const usage = `<i>${t(locale, "chat.command.think.usage")}</i>`;
    const shown = (own: ReasoningEffort | null): string => {
      if (own) return t(locale, "chat.command.think.current", { effort: own });
      return slot ? t(locale, "chat.command.think.currentDefault", { effort: slot }) : t(locale, "chat.command.think.currentNone");
    };
    const wanted = args.trim().toLowerCase();
    if (!wanted) return `${shown(chat.reasoningEffort)}\n\n${usage}`;
    if (wanted === "default") {
      settings.updateChatConfig(call.scope.key, { reasoningEffort: null });
      this.deps.log.info("the conversation's reasoning effort was reset by command", { scopeKey: call.scope.key });
      return t(locale, "chat.command.think.default");
    }
    if (!(REASONING_EFFORTS as readonly string[]).includes(wanted)) return `${t(locale, "chat.command.think.unknown")}\n\n${usage}`;
    settings.updateChatConfig(call.scope.key, { reasoningEffort: wanted as ReasoningEffort });
    this.deps.log.info("the conversation's reasoning effort was chosen by command", { scopeKey: call.scope.key, effort: wanted });
    return t(locale, "chat.command.think.set", { effort: wanted });
  }

  /** `/usage`: model calls, tokens and cost of the last 24 hours, for an owner in their direct chat. */
  private usage(call: CommandCall, locale: Locale): string {
    if (!this.ownerDm(call) || !this.deps.repos.usage) return t(locale, "chat.command.ownerDmOnly", { command: "usage" });
    const day = this.deps.repos.usage.summarize((this.deps.now?.() ?? Date.now()) - 86_400_000);
    const n = (value: number) => value.toLocaleString("en-US");
    const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(micro < 10_000 ? 4 : 2)}`;
    type Row = Pick<typeof day, "calls" | "failures" | "costMicroUsd" | "unpricedCalls">;
    const cost = (row: Row) => {
      if (!row.unpricedCalls) return usd(row.costMicroUsd);
      if (row.unpricedCalls === row.calls - row.failures && !row.costMicroUsd) return t(locale, "chat.command.usage.noPrice");
      return t(locale, "chat.command.usage.partial", { cost: usd(row.costMicroUsd), calls: n(row.unpricedCalls) });
    };
    const detail = (row: Row) =>
      t(locale, "chat.command.usage.model", { calls: n(row.calls), failures: n(row.failures), cost: cost(row) });
    const lines = [
      `<b>${t(locale, "chat.command.usage.title")}</b>`,
      t(locale, "chat.command.usage.calls", { calls: n(day.calls), failures: n(day.failures) }),
      t(locale, "chat.command.usage.tokens", { input: n(day.inputTokens), output: n(day.outputTokens), cached: n(day.cachedTokens) }),
      t(locale, "chat.command.usage.cost", { cost: cost(day) }),
    ];
    // Tokens without a price are said, not shown as free.
    if (day.unpricedTokens > 0) lines.push(t(locale, "chat.command.usage.unpriced", { tokens: n(day.unpricedTokens) }));
    const special = ["decision", ...MULTIMODAL_SLOTS] as const;
    if (day.bySlot.length) lines.push("", `<b>${t(locale, "chat.command.usage.slots")}</b>`);
    for (const row of day.bySlot) {
      const slot = special.find((name) => name === row.slot);
      const label = slot ? ` ${t(locale, `chat.command.usage.slot.${slot}`)}` : "";
      lines.push(`• <code>${escapeHtml(row.slot)}</code>${label} — ${detail(row)}`);
    }
    const busiest = [...day.byModel].sort((a, b) => b.calls - a.calls).slice(0, 5);
    if (busiest.length) lines.push("", `<b>${t(locale, "chat.command.usage.models")}</b>`);
    for (const m of busiest) {
      lines.push(`• <code>${escapeHtml(`${m.providerId}/${m.modelId}`)}</code> — ${detail(m)}`);
    }
    lines.push("", `<i>${t(locale, "chat.command.usage.footer")}</i>`);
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
   * default or switched on in a conversation of that instance. `/model`, `/think` and `/usage` work
   * only for an owner in their direct chat and are left out of a list every member sees.
   */
  menu(locale: Locale, offered: (pluginId: string) => boolean): ChannelCommand[] {
    const list: ChannelCommand[] = CORE_COMMANDS.filter((name) => !OWNER_DM_COMMANDS.includes(name)).map((name) => ({ name, description: t(locale, `chat.command.help.${name}` as Key) }));
    for (const entry of this.deps.hooks?.allCommands() ?? []) {
      if (offered(entry.pluginId)) list.push({ name: entry.name, description: this.describe(entry, locale) });
    }
    return list.slice(0, 50);
  }
}
