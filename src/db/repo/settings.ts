import { isContextBudgetPreset, type ContextBudgetPreset } from "../../agent/context";
import { DEFAULT_WAKE_KEYWORDS } from "../../config";
import { isLocale, type Locale } from "../../i18n";
import { chatTypeForScope, parseScopeKey, scopeForChat, type ChatType } from "../../scope";
import type { Db } from "../client";
import { escapeLike } from "./acl";
import { REASONING_EFFORTS, type ModelRef, type ReasoningEffort } from "./providers";

export interface QuietHours {
  enabled: boolean;
  /** "HH:MM" in the configured time zone. */
  start: string;
  end: string;
}

export const SPAM_REVIEW_MODES = ["off", "log", "delete", "ban"] as const;
export type SpamReviewMode = (typeof SPAM_REVIEW_MODES)[number];

export const KB_ANSWER_MODES = ["assist", "strict"] as const;
export type KbAnswerMode = (typeof KB_ANSWER_MODES)[number];

/** How a group wakes the agent: `strict` needs an address every time, `followup` also follows the member it just answered. */
export const ENGAGEMENT_MODES = ["strict", "followup"] as const;
export type EngagementMode = (typeof ENGAGEMENT_MODES)[number];
export const DEFAULT_ENGAGEMENT: EngagementMode = "followup";
export const FOLLOWUP_WINDOW_DEFAULT_SEC = 180;
export const FOLLOWUP_WINDOW_MIN_SEC = 30;
export const FOLLOWUP_WINDOW_MAX_SEC = 900;

/**
 * The longest time a member may have the bot mute them at their own request
 * (`self_mute`), in seconds. A group's own limit is at most this; 0 turns the
 * tool off there, which is the default.
 */
export const SELF_MUTE_LIMIT_SEC = 86_400;

/**
 * How old a message may be, in minutes, for a member to have the bot delete it
 * at their own request (`self_delete`). A group's own window is at most this;
 * 0 turns the tool off there, which is the default.
 */
export const SELF_DELETE_LIMIT_MIN = 2_880;

/** Whether an answer is shown while it is written: `auto` where the channel can, `off` never. */
export const STREAMING_MODES = ["auto", "off"] as const;
export type StreamingMode = (typeof STREAMING_MODES)[number];

/**
 * A message that arrives while its sender's own turn is running: `queue` (default) answers it as the next turn,
 * `steer` hands its words to the running turn at the next step, as that person's own addition.
 */
export const BUSY_MODES = ["queue", "steer"] as const;
export type BusyMode = (typeof BUSY_MODES)[number];

/**
 * Whether an answer is also sent as a voice message (the `tts` slot): `off` (default), `voice` when the request
 * itself was a voice message, `always` for every answer that was asked for. The text is always sent as well.
 */
export const VOICE_REPLY_MODES = ["off", "voice", "always"] as const;
export type VoiceReplyMode = (typeof VOICE_REPLY_MODES)[number];

export interface ChatConfig {
  scopeKey: string;
  instanceId: string;
  platform: string;
  chatId: string;
  chatType: ChatType;
  title: string;
  /** Public handle without the "@", as the platform reports it; null when the chat has none. */
  username: string | null;
  /** False once the bot left or was removed, and for chats known only from a forward or lookup. */
  isMember: boolean;
  sessionUuid: string;
  verifyEnabled: boolean;
  verifyTimeoutSec: number;
  /** Inspect a newcomer's avatar and bio for spam before the join quiz (default false). */
  profileCheckEnabled: boolean;
  spamReview: SpamReviewMode;
  spamReviewRevision: number;
  wakeKeywords: string[];
  randomReplyProb: number;
  randomCooldownSec: number;
  /** Engagement mode of a group; a chat that never chose one follows up. */
  engagement: EngagementMode;
  /** How long after an answer the same member's next messages wake the agent, in seconds. */
  followupWindowSec: number;
  quietHours: QuietHours;
  /** Per-chat persona override (opaque JSON object); null uses the base persona. */
  personaOverride: Record<string, unknown> | null;
  /** Per-chat context budget preset (`compact` / `balanced` / `generous`); null follows the runtime setting. */
  contextBudget: ContextBudgetPreset | null;
  /**
   * How the knowledge base is used here: `assist` (it helps the answer) or
   * `strict` (answer only from it, otherwise say it is not covered).
   */
  kbAnswerMode: KbAnswerMode;
  /**
   * Whether the agent learns from this conversation (facts, lessons, skill
   * drafts). Off stops learning here; what was learned before stays in use.
   */
  learningEnabled: boolean;
  /** Language of the notices the core writes here; null follows the installation's default. */
  locale: Locale | null;
  /** Whether answers are shown while they are written. */
  streaming: StreamingMode;
  /** What happens to a message sent while its sender's turn is running. */
  whileBusy: BusyMode;
  /** Whether answers are also spoken. */
  voiceReply: VoiceReplyMode;
  /**
   * Groups only: the longest time, in seconds, a member may have the bot mute
   * them at their own request (`self_mute`). 0 (the default) means members
   * cannot.
   */
  selfMuteMaxSec: number;
  /** Invalidates outstanding owner choices after a self-service setting changes. */
  selfRevision?: number;
  /** Groups only: a member may ask the bot to remove them from the group (`self_kick`). Off by default. */
  selfKick: boolean;
  /**
   * Groups only: how old, in minutes, a member's own message (or the bot's
   * answer to them) may be for the bot to delete it at their request
   * (`self_delete`). 0 (the default) means members cannot.
   */
  selfDeleteMaxMin: number;
  /** Groups only: a member may ask the bot to remind them of something later (`self_remind`). Off by default. */
  selfRemind: boolean;
  /**
   * Groups only: a member may ask the group's moderators for a moderation action (`mod_request`), which runs only
   * once a moderator approves it by button. Off by default.
   */
  allowModRequests?: boolean;
  allowMemberMusic?: boolean;
  allowMemberVideo?: boolean;
  /** The model this conversation answers with instead of the `chat` slot's; null for the slot's. */
  modelOverride: ModelRef | null;
  /** The reasoning effort this conversation's answers ask for instead of the `chat` slot's; null for the slot's. */
  reasoningEffort: ReasoningEffort | null;
  /** Epoch milliseconds. */
  lastMessageAt: number;
  updatedAt: number;
}

export interface ChatConfigPatch {
  verifyEnabled?: boolean;
  verifyTimeoutSec?: number;
  profileCheckEnabled?: boolean;
  spamReview?: SpamReviewMode;
  wakeKeywords?: string[];
  randomReplyProb?: number;
  randomCooldownSec?: number;
  engagement?: EngagementMode;
  followupWindowSec?: number;
  quietHours?: QuietHours;
  personaOverride?: Record<string, unknown> | null;
  contextBudget?: ContextBudgetPreset | null;
  kbAnswerMode?: KbAnswerMode;
  learningEnabled?: boolean;
  locale?: Locale | null;
  streaming?: StreamingMode;
  whileBusy?: BusyMode;
  voiceReply?: VoiceReplyMode;
  selfMuteMaxSec?: number;
  selfKick?: boolean;
  selfDeleteMaxMin?: number;
  selfRemind?: boolean;
  allowModRequests?: boolean;
  allowMemberMusic?: boolean;
  allowMemberVideo?: boolean;
  modelOverride?: ModelRef | null;
  reasoningEffort?: ReasoningEffort | null;
}

/** Identity of a conversation as a channel reports it. */
export interface ChatIdentity {
  instanceId: string;
  platform: string;
  chatId: string;
  chatType: ChatType;
  title: string;
  /** `undefined` keeps the stored handle; `null` clears it. */
  username?: string | null;
}

interface ChatConfigRow {
  scope_key: string;
  channel_instance_id: string;
  platform: string;
  chat_id: string;
  chat_type: string;
  title: string;
  username: string | null;
  is_member: number;
  session_uuid: string;
  verify_config_json: string;
  persona_override_json: string | null;
  wake_config_json: string;
  quiet_hours_json: string;
  /** Agent options of the conversation (schema v6): `{ contextBudget?, kbAnswerMode?, learning?, locale?, streaming?, whileBusy?, voiceReply?, selfMuteMaxSec?, selfKick?, selfDeleteMaxMin?, selfRemind?, modRequests?, allowMemberMusic?, allowMemberVideo?, model? }`. */
  agent_config_json: string | null;
  last_message_at: number;
  updated_at: number;
}

interface VerifyConfig {
  enabled: boolean;
  timeoutSec: number;
  /** Absent in rows written before v0.4.3; read as false. */
  profileCheck?: boolean;
  spamReview?: SpamReviewMode;
  spamReviewRevision?: number;
}

interface WakeConfig {
  keywords: string[];
  randomReplyProb: number;
  randomCooldownSec: number;
  /** Absent until a mode other than the default was chosen. */
  engagement?: EngagementMode;
  followupWindowSec?: number;
}

const DEFAULT_QUIET_HOURS: QuietHours = { enabled: false, start: "01:00", end: "08:00" };
const DEFAULT_VERIFY: VerifyConfig = { enabled: true, timeoutSec: 120 };
const DEFAULT_WAKE: WakeConfig = { keywords: [], randomReplyProb: 0, randomCooldownSec: 300 };

function parseObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toChatConfig(row: ChatConfigRow): ChatConfig {
  const verify = parseObject(row.verify_config_json);
  const wake = parseObject(row.wake_config_json);
  const quiet = parseObject(row.quiet_hours_json) as Partial<QuietHours>;
  const agent = parseObject(row.agent_config_json);
  const scopeType = parseScopeKey(row.scope_key)?.type;
  return {
    scopeKey: row.scope_key,
    instanceId: row.channel_instance_id,
    platform: row.platform,
    chatId: row.chat_id,
    chatType: scopeType ? chatTypeForScope(scopeType) : (row.chat_type as ChatType),
    title: row.title,
    username: row.username,
    isMember: row.is_member === 1,
    sessionUuid: row.session_uuid,
    verifyEnabled: typeof verify.enabled === "boolean" ? verify.enabled : DEFAULT_VERIFY.enabled,
    verifyTimeoutSec: typeof verify.timeoutSec === "number" ? verify.timeoutSec : DEFAULT_VERIFY.timeoutSec,
    profileCheckEnabled: verify.profileCheck === true,
    spamReviewRevision: typeof verify.spamReviewRevision === "number" ? verify.spamReviewRevision : 0,
    spamReview: scopeType === "chat" ? SPAM_REVIEW_MODES.find((m) => m === verify.spamReview) ?? "off" : "off",
    wakeKeywords: Array.isArray(wake.keywords) ? wake.keywords.filter((k): k is string => typeof k === "string") : [],
    randomReplyProb: typeof wake.randomReplyProb === "number" ? wake.randomReplyProb : DEFAULT_WAKE.randomReplyProb,
    randomCooldownSec: typeof wake.randomCooldownSec === "number" ? wake.randomCooldownSec : DEFAULT_WAKE.randomCooldownSec,
    engagement: wake.engagement === "strict" ? "strict" : DEFAULT_ENGAGEMENT,
    followupWindowSec: followupWindow(wake.followupWindowSec),
    quietHours: { ...DEFAULT_QUIET_HOURS, ...quiet },
    personaOverride: row.persona_override_json ? parseObject(row.persona_override_json) : null,
    contextBudget: isContextBudgetPreset(agent.contextBudget) ? agent.contextBudget : null,
    kbAnswerMode: agent.kbAnswerMode === "strict" ? "strict" : "assist",
    learningEnabled: agent.learning !== false,
    locale: isLocale(agent.locale) ? agent.locale : null,
    streaming: agent.streaming === "off" ? "off" : "auto",
    whileBusy: agent.whileBusy === "steer" ? "steer" : "queue",
    voiceReply: agent.voiceReply === "voice" || agent.voiceReply === "always" ? agent.voiceReply : "off",
    selfRevision: typeof agent.selfRevision === "number" ? agent.selfRevision : 0,
    selfMuteMaxSec: scopeType === "chat" ? selfMuteLimit(agent.selfMuteMaxSec) : 0,
    selfKick: scopeType === "chat" && agent.selfKick === true,
    selfDeleteMaxMin: scopeType === "chat" ? selfDeleteWindow(agent.selfDeleteMaxMin) : 0,
    selfRemind: scopeType === "chat" && agent.selfRemind === true,
    allowMemberMusic: scopeType === "chat" && agent.allowMemberMusic === true,
    allowMemberVideo: scopeType === "chat" && agent.allowMemberVideo === true,
    allowModRequests: scopeType === "chat" && agent.modRequests === true,
    modelOverride: modelRef(agent.model),
    reasoningEffort: reasoningEffort(agent.reasoning),
    lastMessageAt: row.last_message_at,
    updatedAt: row.updated_at,
  };
}

/** A stored self-mute limit as a whole number of seconds within the bounds; anything else is off. */
function selfMuteLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return 0;
  return Math.min(SELF_MUTE_LIMIT_SEC, Math.floor(value));
}

/** A stored self-delete window as a whole number of minutes within the bounds; anything else is off. */
function selfDeleteWindow(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return 0;
  return Math.min(SELF_DELETE_LIMIT_MIN, Math.floor(value));
}

/** A stored model reference; anything else means "the slot's model". */
function reasoningEffort(value: unknown): ReasoningEffort | null {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value) ? (value as ReasoningEffort) : null;
}

function modelRef(value: unknown): ModelRef | null {
  if (!value || typeof value !== "object") return null;
  const { providerId, modelId } = value as Record<string, unknown>;
  return typeof providerId === "string" && providerId && typeof modelId === "string" && modelId ? { providerId, modelId } : null;
}

function followupWindow(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return FOLLOWUP_WINDOW_DEFAULT_SEC;
  return Math.min(FOLLOWUP_WINDOW_MAX_SEC, Math.max(FOLLOWUP_WINDOW_MIN_SEC, Math.round(value)));
}

function initialWake(chatType: ChatType): string {
  return JSON.stringify({ ...DEFAULT_WAKE, keywords: chatType === "group" ? [...DEFAULT_WAKE_KEYWORDS] : [] });
}

export class SettingsRepo {
  /** Conversations whose engagement mode changed since the service started, each with the number of that change. */
  private readonly engagementChanges = new Map<string, number>();
  private engagementCounter = 0;

  constructor(private readonly db: Db) {}

  // ---- kv_settings -------------------------------------------------------

  get(key: string): string | null {
    const row = this.db
      .query<{ value: string }, { key: string }>("SELECT value FROM kv_settings WHERE key = $key")
      .get({ key });
    return row?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO kv_settings (key, value, updated_at) VALUES ($key, $value, $now)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run({ key, value, now: Date.now() });
  }

  delete(key: string): void {
    this.db.query("DELETE FROM kv_settings WHERE key = $key").run({ key });
  }

  /** Keep up to 128 caller/conversation partitions per role. Members never displace owners. */
  sandboxCursors(owner: boolean, partition: string) {
    const prefix = owner ? "sandbox.read_cursors.owner." : "sandbox.read_cursors.member.";
    const key = prefix + partition;
    return {
      get: () => this.get(key),
      save: this.db.transaction((value: string) => {
        this.set(key, value);
        this.db.query(
          `DELETE FROM kv_settings WHERE key IN (
             SELECT key FROM kv_settings WHERE key GLOB $pattern AND key != $key
             ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET 127
           )`,
        ).run({ pattern: prefix + "*", key });
      }),
    };
  }

  // ---- chat_configs ------------------------------------------------------

  /**
   * Creates the chat row on first sight (fresh session UUID; groups start with
   * the default wake keywords) and keeps title and handle current afterwards.
   * Called for chats the bot is in, so it also marks the bot as a member.
   */
  ensureChat(c: ChatIdentity): ChatConfig {
    const scope = scopeForChat(c.instanceId, c.chatId, c.chatType);
    const keep = c.username === undefined ? 1 : 0;
    this.db
      .query(
        `INSERT INTO chat_configs (scope_key, channel_instance_id, platform, chat_id, chat_type, title, username, is_member,
           session_uuid, verify_config_json, wake_config_json, quiet_hours_json, updated_at)
         VALUES ($scope_key, $instance_id, $platform, $chat_id, $chat_type, $title, $username, 1,
           $session_uuid, $verify, $wake, $quiet, $now)
         ON CONFLICT(scope_key) DO UPDATE SET
           platform = excluded.platform,
           title = excluded.title,
           username = CASE WHEN $keep = 1 THEN chat_configs.username ELSE excluded.username END,
           is_member = 1,
           updated_at = excluded.updated_at
         WHERE chat_configs.title IS NOT excluded.title OR chat_configs.platform IS NOT excluded.platform
           OR chat_configs.is_member = 0
           OR ($keep = 0 AND chat_configs.username IS NOT excluded.username)`,
      )
      .run({
        scope_key: scope.key,
        instance_id: c.instanceId,
        platform: c.platform,
        chat_id: c.chatId,
        chat_type: c.chatType,
        title: c.title,
        username: c.username ?? null,
        keep,
        session_uuid: Bun.randomUUIDv7(),
        verify: JSON.stringify(DEFAULT_VERIFY),
        wake: initialWake(c.chatType),
        quiet: JSON.stringify(DEFAULT_QUIET_HOURS),
        now: Date.now(),
      });
    const cfg = this.getChat(scope.key);
    if (!cfg) throw new Error(`chat_configs row for ${scope.key} vanished`);
    return cfg;
  }

  /**
   * Records a group or channel the bot may not be in: the source of a
   * forwarded message, or a lookup result. `isMember` undefined leaves the
   * stored membership alone (new rows start as non-member); an empty title
   * never overwrites a known one.
   */
  rememberChat(c: Omit<ChatIdentity, "username"> & { username: string | null; isMember?: boolean }): ChatConfig {
    const scope = scopeForChat(c.instanceId, c.chatId, c.chatType);
    this.db
      .query(
        `INSERT INTO chat_configs (scope_key, channel_instance_id, platform, chat_id, chat_type, title, username, is_member,
           session_uuid, verify_config_json, wake_config_json, quiet_hours_json, updated_at)
         VALUES ($scope_key, $instance_id, $platform, $chat_id, $chat_type, $title, $username, $is_member,
           $session_uuid, $verify, $wake, $quiet, $now)
         ON CONFLICT(scope_key) DO UPDATE SET
           platform = excluded.platform,
           title = CASE WHEN excluded.title = '' THEN chat_configs.title ELSE excluded.title END,
           username = excluded.username,
           is_member = CASE WHEN $known = 1 THEN excluded.is_member ELSE chat_configs.is_member END,
           updated_at = excluded.updated_at`,
      )
      .run({
        scope_key: scope.key,
        instance_id: c.instanceId,
        platform: c.platform,
        chat_id: c.chatId,
        chat_type: c.chatType,
        title: c.title,
        username: c.username,
        is_member: c.isMember ? 1 : 0,
        known: c.isMember === undefined ? 0 : 1,
        session_uuid: Bun.randomUUIDv7(),
        verify: JSON.stringify(DEFAULT_VERIFY),
        wake: initialWake(c.chatType),
        quiet: JSON.stringify(DEFAULT_QUIET_HOURS),
        now: Date.now(),
      });
    const cfg = this.getChat(scope.key);
    if (!cfg) throw new Error(`chat_configs row for ${scope.key} vanished`);
    return cfg;
  }

  setMembership(scopeKey: string, isMember: boolean): void {
    this.db
      .query("UPDATE chat_configs SET is_member = $m, updated_at = $now WHERE scope_key = $scope_key")
      .run({ scope_key: scopeKey, m: isMember ? 1 : 0, now: Date.now() });
  }

  /** Case-insensitive lookup by public handle (with or without the "@"), optionally within one instance. */
  findByUsername(username: string, instanceId?: string): ChatConfig | null {
    const u = username.trim().replace(/^@+/, "");
    if (!u) return null;
    const row = this.db
      .query<ChatConfigRow, { u: string; instance: string }>(
        `SELECT * FROM chat_configs WHERE username = $u COLLATE NOCASE
           AND ($instance = '' OR channel_instance_id = $instance)
         ORDER BY is_member DESC, last_message_at DESC LIMIT 1`,
      )
      .get({ u, instance: instanceId ?? "" });
    return row ? toChatConfig(row) : null;
  }

  /**
   * Group and channel rows whose title matches: exact (case-insensitive)
   * matches if any, otherwise substring matches. Chats the bot is in come first.
   */
  findByTitle(title: string, limit = 5, instanceId?: string): ChatConfig[] {
    const t = title.trim();
    if (!t) return [];
    const instance = instanceId ?? "";
    const exact = this.db
      .query<ChatConfigRow, { t: string; limit: number; instance: string }>(
        `SELECT * FROM chat_configs WHERE title = $t COLLATE NOCASE AND chat_type != 'private'
           AND ($instance = '' OR channel_instance_id = $instance)
         ORDER BY is_member DESC, last_message_at DESC LIMIT $limit`,
      )
      .all({ t, limit, instance });
    if (exact.length) return exact.map(toChatConfig);
    return this.db
      .query<ChatConfigRow, { p: string; limit: number; instance: string }>(
        `SELECT * FROM chat_configs WHERE title LIKE $p ESCAPE '\\' AND chat_type != 'private'
           AND ($instance = '' OR channel_instance_id = $instance)
         ORDER BY is_member DESC, last_message_at DESC LIMIT $limit`,
      )
      .all({ p: `%${escapeLike(t)}%`, limit, instance })
      .map(toChatConfig);
  }

  getChat(scopeKey: string): ChatConfig | null {
    const row = this.db
      .query<ChatConfigRow, { scope_key: string }>("SELECT * FROM chat_configs WHERE scope_key = $scope_key")
      .get({ scope_key: scopeKey });
    return row ? toChatConfig(row) : null;
  }

  /** The conversation with this platform chat id on one instance, whatever its type. */
  findChat(instanceId: string, chatId: string): ChatConfig | null {
    const row = this.db
      .query<ChatConfigRow, { instance: string; chat_id: string }>(
        `SELECT * FROM chat_configs WHERE channel_instance_id = $instance AND chat_id = $chat_id
         ORDER BY is_member DESC, last_message_at DESC LIMIT 1`,
      )
      .get({ instance: instanceId, chat_id: chatId });
    return row ? toChatConfig(row) : null;
  }

  listChats(types?: readonly ChatType[]): ChatConfig[] {
    const rows = this.db
      .query<ChatConfigRow, []>("SELECT * FROM chat_configs ORDER BY last_message_at DESC")
      .all();
    const all = rows.map(toChatConfig);
    return types ? all.filter((c) => types.includes(c.chatType)) : all;
  }

  /** Paged chat directory for the Web Admin Console: matches id, title or handle. */
  searchChats(query: string, limit: number, offset: number): { items: ChatConfig[]; total: number } {
    const pattern = `%${escapeLike(query.trim().replace(/^@+/, ""))}%`;
    const where = " FROM chat_configs WHERE chat_id LIKE ?1 ESCAPE '\\' OR title LIKE ?1 ESCAPE '\\' OR username LIKE ?1 ESCAPE '\\'";
    const total = this.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n${where}`).get(pattern)?.n ?? 0;
    const items = this.db
      .query<ChatConfigRow, [string, number, number]>(`SELECT *${where} ORDER BY updated_at DESC, scope_key LIMIT ?2 OFFSET ?3`)
      .all(pattern, limit, offset)
      .map(toChatConfig);
    return { items, total };
  }

  /** How often a conversation's engagement mode changed since the service started (follow-up windows end with it). */
  engagementRevision(scopeKey: string): number {
    return this.engagementChanges.get(scopeKey) ?? 0;
  }

  updateChatConfig(scopeKey: string, patch: ChatConfigPatch): ChatConfig | null {
    const current = this.getChat(scopeKey);
    if (!current) return null;
    const next = { ...current, ...patch };
    // Snapshot retained posts on activation, before retention can expire them. Already counted IDs take priority.
    if (current.chatType === "group" && current.spamReview === "off" && next.spamReview !== "off") {
      this.db.query(`
        WITH posts AS (
          SELECT sender_id, message_id, 0 AS priority, 0 AS created_at FROM spam_review_messages WHERE scope_key = ?1
          UNION ALL
          SELECT m.sender_id, m.message_id, 1, m.created_at FROM messages m
          WHERE m.scope_key = ?1 AND m.sender_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM spam_review_messages s WHERE s.scope_key = ?1 AND s.sender_id = m.sender_id AND s.message_id = m.message_id
          )
        ), ranked AS (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY sender_id ORDER BY priority, created_at, message_id) AS position FROM posts
        )
        INSERT OR IGNORE INTO spam_review_messages (scope_key, sender_id, message_id)
        SELECT ?1, sender_id, message_id FROM ranked WHERE position <= 3
      `).run(scopeKey);
    }
    if (next.engagement !== current.engagement) {
      this.engagementChanges.delete(scopeKey);
      this.engagementChanges.set(scopeKey, ++this.engagementCounter);
      // Bounded: the conversation whose mode changed longest ago goes (thousands of changes ago, long after any
      // window that was open then has run out).
      while (this.engagementChanges.size > 2_000) this.engagementChanges.delete(this.engagementChanges.keys().next().value!);
    }
    const changed = (["selfMuteMaxSec", "selfKick", "selfDeleteMaxMin", "selfRemind"] as const).some((key) => next[key] !== current[key]);
    const selfRevision = (current.selfRevision ?? 0) + Number(changed);
    this.db
      .query(
        `UPDATE chat_configs SET
           verify_config_json = $verify,
           wake_config_json = $wake,
           quiet_hours_json = $quiet,
           persona_override_json = $persona,
           agent_config_json = $agent,
           updated_at = $now
         WHERE scope_key = $scope_key`,
      )
      .run({
        scope_key: scopeKey,
        verify: JSON.stringify({
          enabled: next.verifyEnabled,
          timeoutSec: next.verifyTimeoutSec,
          profileCheck: next.profileCheckEnabled,
          spamReview: next.spamReview,
          spamReviewRevision: current.spamReviewRevision + Number(current.spamReview !== next.spamReview),
        } satisfies VerifyConfig),
        wake: JSON.stringify({
          keywords: next.wakeKeywords,
          randomReplyProb: next.randomReplyProb,
          randomCooldownSec: next.randomCooldownSec,
          ...(next.engagement !== DEFAULT_ENGAGEMENT ? { engagement: next.engagement } : {}),
          ...(followupWindow(next.followupWindowSec) !== FOLLOWUP_WINDOW_DEFAULT_SEC ? { followupWindowSec: followupWindow(next.followupWindowSec) } : {}),
        } satisfies WakeConfig),
        quiet: JSON.stringify(next.quietHours),
        persona: next.personaOverride ? JSON.stringify(next.personaOverride) : null,
        agent: JSON.stringify({
          ...(next.contextBudget ? { contextBudget: next.contextBudget } : {}),
          ...(next.kbAnswerMode === "strict" ? { kbAnswerMode: "strict" } : {}),
          ...(next.learningEnabled === false ? { learning: false } : {}),
          ...(next.locale ? { locale: next.locale } : {}),
          ...(next.streaming === "off" ? { streaming: "off" } : {}),
          ...(next.whileBusy === "steer" ? { whileBusy: "steer" } : {}),
          ...(next.voiceReply === "voice" || next.voiceReply === "always" ? { voiceReply: next.voiceReply } : {}),
          ...(selfRevision ? { selfRevision } : {}),
          ...(selfMuteLimit(next.selfMuteMaxSec) > 0 ? { selfMuteMaxSec: selfMuteLimit(next.selfMuteMaxSec) } : {}),
          ...(next.selfKick ? { selfKick: true } : {}),
          ...(selfDeleteWindow(next.selfDeleteMaxMin) > 0 ? { selfDeleteMaxMin: selfDeleteWindow(next.selfDeleteMaxMin) } : {}),
          ...(next.selfRemind ? { selfRemind: true } : {}),
          ...(next.allowMemberMusic && current.chatType === "group" ? { allowMemberMusic: true } : {}),
          ...(next.allowMemberVideo && current.chatType === "group" ? { allowMemberVideo: true } : {}),
          ...(next.allowModRequests && parseScopeKey(scopeKey)?.type === "chat" ? { modRequests: true } : {}),
          ...(modelRef(next.modelOverride) ? { model: modelRef(next.modelOverride) } : {}),
          ...(reasoningEffort(next.reasoningEffort) ? { reasoning: reasoningEffort(next.reasoningEffort) } : {}),
        }),
        now: Date.now(),
      });
    return this.getChat(scopeKey);
  }

  touchLastMessage(scopeKey: string, at: number): void {
    this.db
      .query(
        "UPDATE chat_configs SET last_message_at = $at WHERE scope_key = $scope_key AND last_message_at < $at",
      )
      .run({ scope_key: scopeKey, at });
  }
}
