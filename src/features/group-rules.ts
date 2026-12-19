/**
 * Group rules that need no model (DU-92): flood control, locks by kind of message, a blocklist, a welcome that
 * removes itself, notices removed after a while, a call for the admins, a raid switch, and for platforms that report
 * them, service messages, posts sent as another chat and the pins of a linked channel.
 *
 * Everything here is decided by code from the channel event: no model reads a message for a rule and no model
 * writes a rule (the console does, `PUT /api/chats/<key>/rules`). Every rule is off until a group switches it on.
 * Owners and the group's administrators are never acted on: a member is acted on only when the platform confirms
 * that they are not an administrator (the live member status, else a successful listing). Every action is a
 * `moderation_actions` record a moderator of the group can read.
 */
import { z } from "zod";
import type { AdminCache } from "../auth";
import type { ActionPort } from "../channels/action-port";
import { SERVICE_MESSAGE_KINDS, type InboundMessage, type InboundSender, type InboundService } from "../channels/types";
import type { Repos } from "../db/repo";
import type { NewModerationAction } from "../db/repo/moderation";
import { escapeHtml, mention } from "../format/html";
import { chatLocale, t, type Key } from "../i18n";
import { redact, type Logger } from "../logger";

export const LOCK_KINDS = ["links", "forwards", "stickers", "media", "botCommands"] as const;
export type LockKind = (typeof LOCK_KINDS)[number];
export const SENDER_CHAT_MODES = ["off", "delete", "ban"] as const;

const flag = z.boolean().default(false);
const unique = <T>(list: T[]) => [...new Set(list)];

/** One group's rules. The console sends the whole object; every field has an "off" default. */
export const groupRulesSchema = z.strictObject({
  /** Too many messages from one member in a short time: mute them for a while. */
  flood: z.strictObject({
    enabled: flag,
    messages: z.number().int().min(3).max(50).default(6),
    seconds: z.number().int().min(2).max(120).default(10),
    muteMin: z.number().int().min(1).max(1440).default(10),
    /** Also remove the messages that made up the flood. */
    deleteMessages: flag,
  }).prefault({}),
  /** Kinds of message members who are not administrators may not send; such a message is removed. */
  locks: z.strictObject({
    links: flag,
    forwards: flag,
    stickers: flag,
    media: flag,
    botCommands: flag,
    /** Say in the group why the message was removed. */
    warn: flag,
  }).prefault({}),
  /** Words or phrases a message may not contain (case and width ignored); such a message is removed. */
  blocklist: z.strictObject({
    enabled: flag,
    words: z.array(z.string().trim().min(1).max(64)).max(200).default([]).transform(unique),
    warn: flag,
  }).prefault({}),
  /** A greeting when someone joins (after the join quiz, where there is one). `{name}` and `{group}` are filled in. */
  welcome: z.strictObject({
    enabled: flag,
    text: z.string().trim().max(1000).default(""),
    /** Minutes after which the greeting is removed; 0 keeps it. */
    deleteAfterMin: z.number().int().min(0).max(1440).default(0),
  }).prefault({}),
  /** Seconds after which the notices these rules post are removed; 0 keeps them. */
  noticeDeleteAfterSec: z.number().int().min(0).max(86_400).default(0),
  /** `@admin` or `@admins` in a member's message mentions the group's administrators. */
  callAdmins: flag,
  /** Many joins in a short time: everyone who joins in the next minutes is muted for that long. */
  raid: z.strictObject({
    enabled: flag,
    joins: z.number().int().min(3).max(200).default(10),
    seconds: z.number().int().min(5).max(600).default(60),
    muteMin: z.number().int().min(1).max(1440).default(30),
  }).prefault({}),
  /** Service messages to remove, where the platform reports them (Telegram). */
  serviceMessages: z.array(z.enum(SERVICE_MESSAGE_KINDS)).max(SERVICE_MESSAGE_KINDS.length).default([]).transform(unique),
  /** A message sent as a channel or another chat (not the group itself, not its linked channel). */
  senderChats: z.enum(SENDER_CHAT_MODES).default("off"),
  /** Unpin the posts of the linked channel that the platform pins in the group by itself. */
  unpinChannelPosts: flag,
});
export type GroupRules = z.output<typeof groupRulesSchema>;

export const DEFAULT_GROUP_RULES: GroupRules = groupRulesSchema.parse({});

/** Reads stored rules field by field: a field that no longer reads (an older or newer layout) is off. */
export function readGroupRules(json: string | null | undefined): GroupRules {
  let raw: unknown = {};
  try {
    raw = json ? JSON.parse(json) : {};
  } catch {
    raw = {};
  }
  const stored = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(groupRulesSchema.shape)) {
    const parsed = (field as z.ZodType).safeParse(stored[key]);
    out[key] = parsed.success ? parsed.data : (DEFAULT_GROUP_RULES as Record<string, unknown>)[key];
  }
  return out as GroupRules;
}

/** Whether any rule of the group is on. */
export function anyRuleOn(rules: GroupRules): boolean {
  return rules.flood.enabled || LOCK_KINDS.some((kind) => rules.locks[kind]) || (rules.blocklist.enabled && rules.blocklist.words.length > 0)
    || (rules.welcome.enabled && rules.welcome.text !== "") || rules.callAdmins || rules.raid.enabled || rules.serviceMessages.length > 0
    || rules.senderChats !== "off" || rules.unpinChannelPosts;
}

/** A link written in the text: an address with a scheme, `www.`, a Telegram link, or a host name of a common domain. */
const LINK = /(?:\bhttps?:\/\/|\bwww\.)\S|(?:^|[^\p{L}\p{N}@./-])(?:t\.me|telegram\.(?:me|dog))\/\S|(?:^|[^\p{L}\p{N}@./-])[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9-]{1,63})*\.(?:com|net|org|io|me|co|info|xyz|top|cn|ru|app|dev|link|site|online|club|vip|cc|ly|gg|tv|biz|shop|live|pro)(?![\p{L}\p{N}_-])/iu;
/** A slash command with an `@account`, by the widest syntax a platform allows. */
const ADDRESSED_COMMAND = /^\s*\/[A-Za-z0-9_]{1,64}@([A-Za-z0-9_.-]{1,64})(?=\s|$)/;
const CALL_ADMINS = /(?:^|[\s(\uFF08,\uFF0C])@admins?(?=$|[\s.,!?)\uFF09\uFF0C\u3002\uFF01\uFF1F])/iu;

export function hasLink(text: string): boolean {
  return LINK.test(text);
}

/** A slash command addressed to an account other than the assistant's own. */
export function commandForOtherBot(text: string, own: string | undefined): boolean {
  const target = ADDRESSED_COMMAND.exec(text)?.[1];
  return target !== undefined && target.toLowerCase() !== own?.replace(/^@/, "").toLowerCase();
}

const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The blocklist as matchers: a word of letters and digits only matches as a whole word, anything else anywhere. */
function compileBlocklist(words: readonly string[]): Array<{ entry: string; test: (folded: string) => boolean }> {
  return words.map((entry) => {
    const word = fold(entry);
    if (/^[a-z0-9]+(?: [a-z0-9]+)*$/.test(word)) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(word)}(?![\\p{L}\\p{N}])`, "u");
      return { entry, test: (folded: string) => re.test(folded) };
    }
    return { entry, test: (folded: string) => folded.includes(word) };
  });
}

/** What a message did against the rules, decided without awaiting anything. */
export type RuleHit =
  | { rule: "flood"; messageIds: string[] }
  | { rule: "lock"; kind: LockKind }
  | { rule: "blocklist"; entry: string }
  | { rule: "sender_chat"; mode: "delete" | "ban" }
  | { rule: "call_admins" }
  | { rule: "unpin" };

/** The hits that remove a member's message or silence the member: the message then wakes no one. */
export const removesMessage = (hit: RuleHit) => hit.rule === "flood" || hit.rule === "lock" || hit.rule === "blocklist";

/** What a message is, as far as the locks are concerned (the first that applies). */
export function lockedKind(msg: InboundMessage, rules: GroupRules, ownUsername: string | undefined): LockKind | null {
  const { locks } = rules;
  if (locks.forwards && msg.forwardedFrom !== undefined) return "forwards";
  const attachments = msg.attachments ?? [];
  if (locks.stickers && attachments.some((a) => a.kind === "sticker")) return "stickers";
  if (locks.media && ((msg.images?.length ?? 0) > 0 || attachments.some((a) => a.kind !== "sticker"))) return "media";
  if (locks.links) {
    // Ignore media placeholder text, but always honor explicit platform targets.
    if (msg.kind !== "media" && hasLink(msg.text)) return "links";
    if (Array.isArray(msg.links) && msg.links.slice(0, 50).some((link) => typeof link === "string" && link.trim() !== "")) return "links";
  }
  if (locks.botCommands && commandForOtherBot(msg.text, ownUsername)) return "botCommands";
  return null;
}

const FLOOD_TRACKED = 5_000;
const RAID_TRACKED = 1_000;
const CALL_ADMINS_TRACKED = 1_000;
const CALL_ADMINS_COOLDOWN_MS = 5 * 60_000;
const MAX_ADMINS_CALLED = 20;
/** A deletion whose channel is away is tried again this much later. */
const DELETION_RETRY_MS = 60_000;
const DELETION_RETRY_MEDIUM_MS = 5 * 60_000;
const DELETION_RETRY_SLOW_MS = 30 * 60_000;
/** A deletion asked for longer ago than this (a day of delay at most, plus a day) is given up. */
export const DELETION_GIVE_UP_MS = 2 * 86_400_000;
/** How long a message waits for the platform to say whether its sender administers the group. */
const ROLE_WAIT_MS = 2_000;
/** One welcome per member and group in this time, however often they join. */
const WELCOME_REPEAT_MS = 10 * 60_000;
const COMPILED_KEPT = 200;
/** How long the platform's answer about a sender's role is reused, so a flood is not asked about message by message. */
const ROLE_KEPT_MS = 60_000;
/** A mute ending sooner than this is not sent: Telegram reads an end under 30 s away as "forever". */
const MIN_MUTE_MS = 30_000;

export interface GroupRuleDeps {
  repos: Pick<Repos, "moderation" | "messages" | "settings">;
  port: ActionPort;
  admins: Pick<AdminCache, "knownAdmin">;
  isOwner(instanceId: string, userId: string): boolean;
  log: Pick<Logger, "warn" | "info" | "debug">;
  now?: () => number;
}

interface ChatTarget {
  scopeKey: string;
  instanceId: string;
  chatId: string;
}

/** What `enforce` decided at once, and the work that carries it out. */
export interface Enforcement {
  /** The message is removed or its sender muted: it wakes no one. */
  silenced: boolean;
  /** Deleting, muting and notices; settles when they are done (never rejects). */
  done: Promise<void>;
}

/** A raid noted by `noteJoin`: until when it holds, and who joined in its window before it started. */
export interface RaidHold {
  until: number;
  earlier: InboundSender[];
}

export class GroupRuleEngine {
  /** Recent messages per member: `<scopeKey>\n<userId>`. */
  private readonly floods = new Map<string, Array<{ at: number; id: string }>>();
  /** Recent joins per group, and until when a raid holds. */
  private readonly joins = new Map<string, Array<{ at: number; user: InboundSender }>>();
  private readonly raids = new Map<string, number>();
  private readonly calledAdmins = new Map<string, number>();
  private readonly welcomed = new Map<string, number>();
  /** Recent answers about who administers a group: `<scopeKey>\n<userId>`. */
  private readonly roles = new Map<string, { role: "admin" | "member"; at: number }>();
  /** Compiled blocklists by their words, so groups with different lists do not compile each other's again. */
  private readonly compiled = new Map<string, ReturnType<typeof compileBlocklist>>();

  constructor(private readonly deps: GroupRuleDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  rules(scopeKey: string): GroupRules {
    return readGroupRules(this.deps.repos.moderation.rulesJson(scopeKey));
  }

  /**
   * The rules a group message meets, decided at once (counting it for flood control). Owners, anonymous
   * administrators and bots meet none; whether the sender administers the group is asked when a hit is enforced.
   */
  inspect(chat: ChatTarget, msg: InboundMessage, rules: GroupRules = this.rules(chat.scopeKey)): RuleHit[] {
    const { sender } = msg;
    if (sender.kind === "chat") {
      if (sender.linkedChannel === true || msg.automaticForward === true) {
        return rules.unpinChannelPosts && msg.automaticForward === true && !msg.isEdit ? [{ rule: "unpin" }] : [];
      }
      // Only a driver that can ban a sender chat (SDK 2.3.0) also says which chat is the linked channel; with an older
      // one the linked channel's posts would look like a stranger's. The group itself is never a stranger.
      const reportsLinked = this.canBanSenderChat(chat.scopeKey);
      return rules.senderChats !== "off" && !msg.isEdit && reportsLinked && sender.id !== msg.chatId
        ? [{ rule: "sender_chat", mode: rules.senderChats }] : [];
    }
    if (sender.kind === "anonymous_admin" || sender.isBot || (sender.kind !== "anonymous_member" && this.deps.isOwner(chat.instanceId, sender.id))) return [];
    const hits: RuleHit[] = [];
    const own = this.deps.port.identity(chat.instanceId)?.username;
    const locked = lockedKind(msg, rules, own);
    if (locked) hits.push({ rule: "lock", kind: locked });
    else if (rules.blocklist.enabled && rules.blocklist.words.length && msg.kind !== "media") {
      const entry = this.blocked(rules, msg.text);
      if (entry !== null) hits.push({ rule: "blocklist", entry });
    }
    if (rules.flood.enabled && !msg.isEdit) {
      const key = sender.kind === "anonymous_member" ? `anonymous:${sender.id}` : sender.id;
      const flood = this.countFlood(chat.scopeKey, key, msg.messageId, rules);
      if (flood) hits.push({ rule: "flood", messageIds: flood });
    }
    if (rules.callAdmins && !msg.isEdit && !hits.some(removesMessage) && msg.forwardedFrom === undefined && CALL_ADMINS.test(msg.text)) {
      hits.push({ rule: "call_admins" });
    }
    return hits;
  }

  private canBanSenderChat(scopeKey: string): boolean {
    try {
      return typeof this.deps.port.moderation(scopeKey).moderation.banSenderChat === "function";
    } catch {
      return false;
    }
  }

  private blocked(rules: GroupRules, text: string): string | null {
    const json = JSON.stringify(rules.blocklist.words);
    let matchers = this.compiled.get(json);
    if (!matchers) {
      matchers = compileBlocklist(rules.blocklist.words);
      this.compiled.set(json, matchers);
      while (this.compiled.size > COMPILED_KEPT) this.compiled.delete(this.compiled.keys().next().value!);
    }
    const folded = fold(text);
    return matchers.find((m) => m.test(folded))?.entry ?? null;
  }

  /** The member's messages of the window when this one reaches the limit (the count then starts over). */
  private countFlood(scopeKey: string, userId: string, messageId: string, rules: GroupRules): string[] | null {
    const key = `${scopeKey}\n${userId}`;
    const now = this.now();
    const since = now - rules.flood.seconds * 1000;
    const recent = (this.floods.get(key) ?? []).filter((entry) => entry.at > since);
    recent.push({ at: now, id: messageId });
    this.floods.delete(key);
    if (recent.length >= rules.flood.messages) return recent.map((entry) => entry.id);
    this.floods.set(key, recent);
    while (this.floods.size > FLOOD_TRACKED) this.floods.delete(this.floods.keys().next().value!);
    return null;
  }

  /**
   * Decides whether the hits of one message silence it: only after the platform confirmed that the sender does not
   * administer the group, waiting at most `ROLE_WAIT_MS` for that (else nothing is done). Deleting, muting and
   * notices are left to `done`, so a channel that delivers events one by one is not held up by them.
   */
  async enforce(chat: ChatTarget, msg: InboundMessage, hits: readonly RuleHit[], rules: GroupRules = this.rules(chat.scopeKey)): Promise<Enforcement> {
    const personal = hits.filter(removesMessage);
    let confirmed = false;
    if (personal.length) {
      const role = msg.sender.kind === "anonymous_member" ? "member" : await this.roleOf(chat, msg.sender.id, ROLE_WAIT_MS);
      if (role === "unknown") {
        for (const hit of personal) this.record({ ...this.base(chat, hit, msg), action: hit.rule === "flood" ? "mute" : "delete", outcome: "skipped", error: "could not confirm that the sender is not an administrator" });
      }
      confirmed = role === "member";
    }
    const work = async () => {
      if (confirmed && msg.sender.kind === "anonymous_member") {
        // One deletion even when a lock or the blocklist coincides with a flood. No user id to mute or mention.
        const flood = personal.find((hit) => hit.rule === "flood");
        const ids = flood && rules.flood.deleteMessages ? flood.messageIds : [msg.messageId];
        const deleted = await this.remove(chat, ids).catch(() => false);
        for (const hit of personal) this.record({ ...this.base(chat, hit, msg), outcome: deleted ? "done" : "failed" });
      } else if (confirmed) for (const hit of personal) await this.act(chat, msg, hit, rules);
      for (const hit of hits) {
        if (removesMessage(hit)) continue;
        if (hit.rule === "sender_chat") await this.senderChat(chat, msg, hit.mode);
        else if (hit.rule === "unpin") await this.unpin(chat, msg);
        else if (hit.rule === "call_admins") await this.callAdmins(chat, msg, rules);
      }
    };
    const done = work().catch((err: unknown) => this.deps.log.warn("group rule failed", { scopeKey: chat.scopeKey, err }));
    return { silenced: confirmed, done };
  }

  /**
   * `admin` for the group's creator and administrators; `unknown` when neither the platform nor a listing says, or
   * when they did not answer within `waitMs`.
   */
  private async roleOf(chat: ChatTarget, userId: string, waitMs?: number): Promise<"admin" | "member" | "unknown"> {
    if (!waitMs) return this.askRole(chat, userId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"unknown">((resolve) => { timer = setTimeout(() => resolve("unknown"), waitMs); });
    try {
      return await Promise.race([this.askRole(chat, userId), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async askRole(chat: ChatTarget, userId: string): Promise<"admin" | "member" | "unknown"> {
    if (this.deps.isOwner(chat.instanceId, userId)) return "admin";
    const key = `${chat.scopeKey}\n${userId}`;
    const kept = this.roles.get(key);
    if (kept && this.now() - kept.at < ROLE_KEPT_MS) return kept.role;
    const role = await this.lookupRole(chat, userId);
    if (role !== "unknown") {
      this.roles.delete(key);
      this.roles.set(key, { role, at: this.now() });
      while (this.roles.size > FLOOD_TRACKED) this.roles.delete(this.roles.keys().next().value!);
    }
    return role;
  }

  /** The group's administrators changed: the roles kept for it are asked again. */
  forgetRoles(scopeKey: string): void {
    const prefix = `${scopeKey}\n`;
    for (const key of [...this.roles.keys()]) if (key.startsWith(prefix)) this.roles.delete(key);
  }

  private async lookupRole(chat: ChatTarget, userId: string): Promise<"admin" | "member" | "unknown"> {
    let status: string | null = null;
    try {
      status = (await this.deps.port.directory(chat.instanceId)?.getMember?.(chat.chatId, userId))?.status ?? null;
    } catch {
      status = null;
    }
    if (status === "owner" || status === "admin") return "admin";
    if (status !== null) return "member";
    const known = await this.deps.admins.knownAdmin({ instanceId: chat.instanceId, chatId: chat.chatId }, userId);
    return known === null ? "unknown" : known ? "admin" : "member";
  }

  private base(chat: ChatTarget, hit: RuleHit, msg: InboundMessage): NewModerationAction {
    const detail = hit.rule === "lock" ? hit.kind : hit.rule === "blocklist" ? hit.entry : hit.rule === "flood" ? `${hit.messageIds.length} messages` : "";
    return {
      scopeKey: chat.scopeKey,
      rule: hit.rule,
      action: "delete",
      targetId: msg.sender.kind === "anonymous_member" ? null : msg.sender.id,
      targetName: redact(msg.sender.name),
      messageId: msg.messageId,
      detail: redact(detail),
    };
  }

  private record(action: NewModerationAction): void {
    try {
      this.deps.repos.moderation.record({ ...action, ...(action.targetName ? { targetName: redact(action.targetName) } : {}) }, this.now());
    } catch (err) {
      this.deps.log.warn("moderation record not saved", { scopeKey: action.scopeKey, rule: action.rule, err });
    }
  }

  private failure(err: unknown): string {
    return redact(err instanceof Error ? err.message : String(err)).slice(0, 200);
  }

  /** Removes a member's messages (and drops those removed from the stored history the model reads). */
  private async remove(chat: ChatTarget, messageIds: readonly string[]): Promise<boolean> {
    const removed = messageIds.length === 1
      ? (await this.deps.port.deleteMessage(chat.scopeKey, messageIds[0]!) ? [messageIds[0]!] : [])
      : (await this.deps.port.deleteMessages(chat.scopeKey, [...messageIds])).submitted;
    if (removed.length) {
      try {
        this.deps.repos.messages.deleteMany(chat.scopeKey, removed);
      } catch {
        // The platform removed it; the archive keeps a copy, which is no worse than before.
      }
    }
    return removed.length > 0;
  }

  private async act(chat: ChatTarget, msg: InboundMessage, hit: RuleHit, rules: GroupRules): Promise<boolean> {
    const base = this.base(chat, hit, msg);
    const who = mention(msg.sender.id, msg.sender.name);
    if (hit.rule === "flood") {
      const minutes = rules.flood.muteMin;
      try {
        const { chatId, moderation } = this.deps.port.moderation(chat.scopeKey);
        await moderation.mute(chatId, msg.sender.id, this.now() + minutes * 60_000);
        this.record({ ...base, action: "mute", detail: `${minutes} min, ${hit.messageIds.length} messages` });
      } catch (err) {
        this.record({ ...base, action: "mute", outcome: "failed", error: this.failure(err) });
        return false;
      }
      if (rules.flood.deleteMessages) {
        const deleted = await this.remove(chat, hit.messageIds).catch(() => false);
        this.record({ ...base, action: "delete", detail: `${hit.messageIds.length} messages`, outcome: deleted ? "done" : "failed" });
      }
      await this.notice(chat, rules, "rules.notice.flood", { user: who, minutes: String(minutes) }, { threadId: msg.threadId });
      return true;
    }
    const deleted = await this.remove(chat, [msg.messageId]).catch(() => false);
    this.record({ ...base, outcome: deleted ? "done" : "failed", ...(deleted ? {} : { error: "the platform did not remove the message" }) });
    if (!deleted) return false;
    const warn = hit.rule === "lock" ? rules.locks.warn : rules.blocklist.warn;
    if (warn) await this.notice(chat, rules, hit.rule === "lock" ? (`rules.notice.lock.${(hit as { kind: LockKind }).kind}` as Key) : "rules.notice.blocklist", { user: who }, { threadId: msg.threadId });
    return true;
  }

  private async senderChat(chat: ChatTarget, msg: InboundMessage, mode: "delete" | "ban"): Promise<void> {
    const base: NewModerationAction = { scopeKey: chat.scopeKey, rule: "sender_chat", action: "delete", targetId: msg.sender.id, targetName: msg.sender.name, messageId: msg.messageId };
    const deleted = await this.remove(chat, [msg.messageId]).catch(() => false);
    this.record({ ...base, outcome: deleted ? "done" : "failed" });
    if (mode !== "ban") return;
    try {
      const { chatId, moderation } = this.deps.port.moderation(chat.scopeKey);
      if (typeof moderation.banSenderChat !== "function") {
        this.record({ ...base, action: "ban", outcome: "failed", error: "this channel cannot ban a chat" });
        return;
      }
      await moderation.banSenderChat(chatId, msg.sender.id);
      this.record({ ...base, action: "ban" });
    } catch (err) {
      this.record({ ...base, action: "ban", outcome: "failed", error: this.failure(err) });
    }
  }

  private async unpin(chat: ChatTarget, msg: InboundMessage): Promise<void> {
    const base: NewModerationAction = { scopeKey: chat.scopeKey, rule: "unpin", action: "unpin", targetId: msg.sender.id, targetName: msg.sender.name, messageId: msg.messageId };
    try {
      const { chatId, moderation } = this.deps.port.moderation(chat.scopeKey);
      if (typeof moderation.unpin !== "function") throw new Error("this channel cannot unpin a message");
      await moderation.unpin(chatId, msg.messageId);
      this.record(base);
    } catch (err) {
      this.record({ ...base, outcome: "failed", error: this.failure(err) });
    }
  }

  private async callAdmins(chat: ChatTarget, msg: InboundMessage, rules: GroupRules): Promise<void> {
    const now = this.now();
    for (const [scopeKey, at] of this.calledAdmins) if (now - at >= CALL_ADMINS_COOLDOWN_MS) this.calledAdmins.delete(scopeKey);
    while (this.calledAdmins.size > CALL_ADMINS_TRACKED) this.calledAdmins.delete(this.calledAdmins.keys().next().value!);
    const last = this.calledAdmins.get(chat.scopeKey) ?? 0;
    if (now - last < CALL_ADMINS_COOLDOWN_MS) return;
    this.calledAdmins.set(chat.scopeKey, now);
    while (this.calledAdmins.size > CALL_ADMINS_TRACKED) this.calledAdmins.delete(this.calledAdmins.keys().next().value!);
    let names: string[] | null = null;
    try {
      const list = await this.deps.port.directory(chat.instanceId)?.listAdministrators?.(chat.chatId);
      names = list ? list.filter((admin) => !admin.isBot).slice(0, MAX_ADMINS_CALLED).map((admin) => mention(admin.id, admin.name)) : null;
    } catch {
      names = null;
    }
    const who = msg.sender.kind === "anonymous_member" ? escapeHtml(msg.sender.name) : mention(msg.sender.id, msg.sender.name);
    const sent = names && names.length
      ? await this.notice(chat, rules, "rules.notice.callAdmins", { user: who, admins: names.join(" ") }, { replyTo: msg.messageId, threadId: msg.threadId })
      : await this.notice(chat, rules, "rules.notice.callAdminsUnknown", { user: who }, { replyTo: msg.messageId, threadId: msg.threadId });
    this.record({ ...this.base(chat, { rule: "call_admins" }, msg), action: "notice", outcome: sent ? "done" : "failed" });
  }

  /** Posts a notice of the rules and schedules its removal; false when it could not be sent. */
  private async notice(chat: ChatTarget, rules: GroupRules, key: Key, params: Record<string, string>, at: { replyTo?: string; threadId?: string } = {}): Promise<boolean> {
    try {
      const locale = chatLocale(this.deps.repos.settings, chat.scopeKey);
      const ids = await this.deps.port.sendHtml(chat.scopeKey, t(locale, key, params), {
        record: false, markdown: false, ...(at.replyTo ? { replyTo: at.replyTo } : {}), ...(at.threadId ? { threadId: at.threadId } : {}),
      });
      this.removeLater(chat.scopeKey, ids, rules.noticeDeleteAfterSec * 1000);
      return ids.length > 0;
    } catch (err) {
      this.deps.log.warn("group rule notice not sent", { scopeKey: chat.scopeKey, key, err });
      return false;
    }
  }

  /** Removes the bot's own messages after `afterMs` (nothing when 0); kept in the database across a restart. */
  removeLater(scopeKey: string, messageIds: readonly string[], afterMs: number): void {
    if (afterMs <= 0) return;
    const due = this.now() + afterMs;
    for (const id of messageIds) {
      try {
        this.deps.repos.moderation.scheduleDeletion(scopeKey, id, due, this.now());
      } catch (err) {
        this.deps.log.warn("message removal not scheduled", { scopeKey, err });
      }
    }
  }

  /** A notice of the core in a group (a rate limit, an access notice): removed like the rules' own, if the group says so. */
  removeNoticeLater(scopeKey: string, messageIds: readonly string[]): void {
    const after = this.rules(scopeKey).noticeDeleteAfterSec;
    if (after > 0) this.removeLater(scopeKey, messageIds, after * 1000);
  }

  /**
   * Removes the messages whose time came (called every few seconds by the runner). A row stays until it was tried;
   * one whose channel is away is tried again a minute later, and one asked for more than two days ago is given up.
   */
  async sweepDeletions(): Promise<number> {
    const { moderation } = this.deps.repos;
    const now = this.now();
    let done = 0;
    for (const item of moderation.dueDeletions(now)) {
      if (item.createdAt < now - DELETION_GIVE_UP_MS) {
        moderation.dropDeletion(item.id);
        continue;
      }
      if (!this.deps.port.isAvailable(item.scopeKey)) {
        moderation.postponeDeletion(item.id, now + DELETION_RETRY_MS);
        continue;
      }
      const deleted = await this.deps.port.deleteMessage(item.scopeKey, item.messageId).catch(() => false);
      if (deleted) {
        done += 1;
        moderation.dropDeletion(item.id);
      } else {
        const age = Math.max(0, now - item.dueAt);
        const retry = age < 5 * 60_000 ? DELETION_RETRY_MS : age < 60 * 60_000 ? DELETION_RETRY_MEDIUM_MS : DELETION_RETRY_SLOW_MS;
        moderation.postponeDeletion(item.id, now + retry);
      }
    }
    return done;
  }

  /** A service message the platform posted in the group. */
  async onService(chat: ChatTarget, event: InboundService): Promise<void> {
    const rules = this.rules(chat.scopeKey);
    if (!rules.serviceMessages.includes(event.kind)) return;
    const deleted = await this.deps.port.deleteMessage(chat.scopeKey, event.messageId).catch(() => false);
    this.record({ scopeKey: chat.scopeKey, rule: "service", action: "delete", messageId: event.messageId, detail: event.kind, outcome: deleted ? "done" : "failed" });
  }

  /**
   * Someone joined who is not exempt (not a bot, not an owner, not added by an administrator, not an approved join
   * request). Counts the join for the raid switch without awaiting anything; null when no raid holds. When this join
   * starts one, the notice goes out on its own and `earlier` names who joined in its window before. The caller mutes
   * (`raidMute`) the newcomers the join quiz does not already hold.
   */
  noteJoin(chat: ChatTarget, user: InboundSender): RaidHold | null {
    const rules = this.rules(chat.scopeKey);
    if (!rules.raid.enabled) return null;
    const now = this.now();
    for (const [scopeKey, until] of this.raids) if (until <= now) this.raids.delete(scopeKey);
    while (this.raids.size > RAID_TRACKED) this.raids.delete(this.raids.keys().next().value!);
    const until = this.raids.get(chat.scopeKey) ?? 0;
    if (until > now) return { until, earlier: [] };
    const since = now - rules.raid.seconds * 1000;
    const recent = (this.joins.get(chat.scopeKey) ?? []).filter((entry) => entry.at > since);
    recent.push({ at: now, user });
    this.joins.delete(chat.scopeKey);
    if (recent.length < rules.raid.joins) {
      this.joins.set(chat.scopeKey, recent);
      while (this.joins.size > RAID_TRACKED) this.joins.delete(this.joins.keys().next().value!);
      return null;
    }
    const end = now + rules.raid.muteMin * 60_000;
    this.raids.set(chat.scopeKey, end);
    while (this.raids.size > RAID_TRACKED) this.raids.delete(this.raids.keys().next().value!);
    this.deps.log.info("raid switch on", { scopeKey: chat.scopeKey, joins: recent.length });
    this.record({ scopeKey: chat.scopeKey, rule: "raid", action: "notice", detail: `${recent.length} joins in ${rules.raid.seconds} s` });
    void this.notice(chat, rules, "rules.notice.raid", { minutes: String(rules.raid.muteMin) });
    return { until: end, earlier: recent.filter((entry) => entry.user.id !== user.id).map((entry) => entry.user) };
  }

  /** Whether a raid holds in the group now (a welcome waits it out). */
  raidActive(scopeKey: string): boolean {
    const now = this.now();
    for (const [key, until] of this.raids) if (until <= now) this.raids.delete(key);
    while (this.raids.size > RAID_TRACKED) this.raids.delete(this.raids.keys().next().value!);
    return (this.raids.get(scopeKey) ?? 0) > now;
  }

  /** When the raid holding in the group now ends; null when none holds. */
  raidUntil(scopeKey: string): number | null {
    const now = this.now();
    for (const [key, until] of this.raids) if (until <= now) this.raids.delete(key);
    while (this.raids.size > RAID_TRACKED) this.raids.delete(this.raids.keys().next().value!);
    const until = this.raids.get(scopeKey) ?? 0;
    return until > now ? until : null;
  }

  /** Mutes a newcomer until the raid ends (never an administrator). */
  async raidMute(chat: ChatTarget, user: InboundSender, until: number): Promise<void> {
    const base: NewModerationAction = { scopeKey: chat.scopeKey, rule: "raid", action: "mute", targetId: user.id, targetName: user.name };
    if ((await this.roleOf(chat, user.id)) === "admin") return;
    if (until - this.now() < MIN_MUTE_MS) {
      this.record({ ...base, outcome: "skipped", error: "the raid ends in less than 30 seconds" });
      return;
    }
    try {
      const { chatId, moderation } = this.deps.port.moderation(chat.scopeKey);
      await moderation.mute(chatId, user.id, until);
      this.record({ ...base, detail: `until ${new Date(until).toISOString()}` });
    } catch (err) {
      this.record({ ...base, outcome: "failed", error: this.failure(err) });
    }
  }

  /** Greets a member who joined and passed what stood between them and the group. */
  async welcome(chat: ChatTarget, user: InboundSender, groupTitle: string): Promise<void> {
    const rules = this.rules(chat.scopeKey);
    if (!rules.welcome.enabled || rules.welcome.text === "" || user.isBot || this.raidActive(chat.scopeKey)) return;
    // Joining and leaving again does not post a greeting every time.
    const key = `${chat.scopeKey}\n${user.id}`;
    const now = this.now();
    if (now - (this.welcomed.get(key) ?? -Infinity) < WELCOME_REPEAT_MS) return;
    this.welcomed.delete(key);
    this.welcomed.set(key, now);
    while (this.welcomed.size > FLOOD_TRACKED) this.welcomed.delete(this.welcomed.keys().next().value!);
    // The operator's text is shown as written: escaped, with the two names filled in. A function as the replacement,
    // so a name with `$'` or `$&` in it is text, not a replacement pattern.
    const name = mention(user.id, user.name);
    const group = escapeHtml(groupTitle);
    const html = escapeHtml(rules.welcome.text).replaceAll("{name}", () => name).replaceAll("{group}", () => group);
    try {
      const ids = await this.deps.port.sendHtml(chat.scopeKey, html, { record: false, markdown: false });
      this.removeLater(chat.scopeKey, ids, rules.welcome.deleteAfterMin * 60_000);
    } catch (err) {
      this.deps.log.warn("welcome not sent", { scopeKey: chat.scopeKey, err });
    }
  }
}
