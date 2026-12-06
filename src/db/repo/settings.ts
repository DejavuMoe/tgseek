import { DEFAULT_WAKE_KEYWORDS } from "../../config";
import type { Db } from "../client";
import { escapeLike } from "./acl";

export interface QuietHours {
  enabled: boolean;
  /** "HH:MM" in the configured time zone. */
  start: string;
  end: string;
}

export interface ChatConfig {
  chatId: number;
  chatType: string;
  title: string;
  /** Public @username without the "@", as Telegram reports it; null for private groups/channels. */
  username: string | null;
  /** False once the bot left or was removed, and for chats known only from a forward or lookup. */
  isMember: boolean;
  sessionUuid: string;
  verifyEnabled: boolean;
  verifyTimeoutSec: number;
  wakeKeywords: string[];
  randomReplyProb: number;
  randomCooldownSec: number;
  quietHours: QuietHours;
  /** Epoch milliseconds. */
  lastMessageAt: number;
  updatedAt: number;
}

export interface ChatConfigPatch {
  verifyEnabled?: boolean;
  verifyTimeoutSec?: number;
  wakeKeywords?: string[];
  randomReplyProb?: number;
  randomCooldownSec?: number;
  quietHours?: QuietHours;
}

interface ChatConfigRow {
  chat_id: number;
  chat_type: string;
  title: string;
  username: string | null;
  is_member: number;
  session_uuid: string;
  verify_enabled: number;
  verify_timeout_sec: number;
  wake_keywords_json: string;
  random_reply_prob: number;
  random_cooldown_sec: number;
  quiet_hours_json: string;
  last_message_at: number;
  updated_at: number;
}

const DEFAULT_QUIET_HOURS: QuietHours = { enabled: false, start: "01:00", end: "08:00" };

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toChatConfig(row: ChatConfigRow): ChatConfig {
  const keywords = parseJson<unknown>(row.wake_keywords_json, []);
  return {
    chatId: row.chat_id,
    chatType: row.chat_type,
    title: row.title,
    username: row.username,
    isMember: row.is_member === 1,
    sessionUuid: row.session_uuid,
    verifyEnabled: row.verify_enabled === 1,
    verifyTimeoutSec: row.verify_timeout_sec,
    wakeKeywords: Array.isArray(keywords) ? keywords.filter((k): k is string => typeof k === "string") : [],
    randomReplyProb: row.random_reply_prob,
    randomCooldownSec: row.random_cooldown_sec,
    quietHours: { ...DEFAULT_QUIET_HOURS, ...parseJson<Partial<QuietHours>>(row.quiet_hours_json, {}) },
    lastMessageAt: row.last_message_at,
    updatedAt: row.updated_at,
  };
}

export class SettingsRepo {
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

  // ---- chat_configs ------------------------------------------------------

  /**
   * Creates the chat row on first sight (fresh session UUID; groups start with
   * the default wake keywords) and keeps title/type current afterwards. Called
   * for chats the bot is in, so it also marks the bot as a member. `username`
   * undefined keeps the stored one; null clears it.
   */
  ensureChat(chatId: number, chatType: string, title: string, username?: string | null): ChatConfig {
    const now = Date.now();
    const isGroup = chatType === "group" || chatType === "supergroup";
    const keep = username === undefined ? 1 : 0;
    this.db
      .query(
        `INSERT INTO chat_configs (chat_id, chat_type, title, username, is_member, session_uuid, wake_keywords_json, updated_at)
         VALUES ($chat_id, $chat_type, $title, $username, 1, $session_uuid, $wake_keywords_json, $now)
         ON CONFLICT(chat_id) DO UPDATE SET
           chat_type = excluded.chat_type,
           title = excluded.title,
           username = CASE WHEN $keep = 1 THEN chat_configs.username ELSE excluded.username END,
           is_member = 1,
           updated_at = excluded.updated_at
         WHERE chat_configs.title IS NOT excluded.title OR chat_configs.chat_type IS NOT excluded.chat_type
           OR chat_configs.is_member = 0
           OR ($keep = 0 AND chat_configs.username IS NOT excluded.username)`,
      )
      .run({
        chat_id: chatId,
        chat_type: chatType,
        title,
        username: username ?? null,
        keep,
        session_uuid: Bun.randomUUIDv7(),
        wake_keywords_json: JSON.stringify(isGroup ? DEFAULT_WAKE_KEYWORDS : []),
        now,
      });
    const cfg = this.getChat(chatId);
    if (!cfg) throw new Error(`chat_configs row for ${chatId} vanished`);
    return cfg;
  }

  /**
   * Records a group or channel the bot may not be in: the source of a
   * forwarded message, or a lookup result. `isMember` undefined leaves the
   * stored membership alone (new rows start as non-member); an empty title
   * never overwrites a known one.
   */
  rememberChat(c: { chatId: number; chatType: string; title: string; username: string | null; isMember?: boolean }): ChatConfig {
    const isGroup = c.chatType === "group" || c.chatType === "supergroup";
    this.db
      .query(
        `INSERT INTO chat_configs (chat_id, chat_type, title, username, is_member, session_uuid, wake_keywords_json, updated_at)
         VALUES ($chat_id, $chat_type, $title, $username, $is_member, $session_uuid, $wake_keywords_json, $now)
         ON CONFLICT(chat_id) DO UPDATE SET
           chat_type = excluded.chat_type,
           title = CASE WHEN excluded.title = '' THEN chat_configs.title ELSE excluded.title END,
           username = excluded.username,
           is_member = CASE WHEN $known = 1 THEN excluded.is_member ELSE chat_configs.is_member END,
           updated_at = excluded.updated_at`,
      )
      .run({
        chat_id: c.chatId,
        chat_type: c.chatType,
        title: c.title,
        username: c.username,
        is_member: c.isMember ? 1 : 0,
        known: c.isMember === undefined ? 0 : 1,
        session_uuid: Bun.randomUUIDv7(),
        wake_keywords_json: JSON.stringify(isGroup ? DEFAULT_WAKE_KEYWORDS : []),
        now: Date.now(),
      });
    const cfg = this.getChat(c.chatId);
    if (!cfg) throw new Error(`chat_configs row for ${c.chatId} vanished`);
    return cfg;
  }

  setMembership(chatId: number, isMember: boolean): void {
    this.db
      .query("UPDATE chat_configs SET is_member = $m, updated_at = $now WHERE chat_id = $chat_id")
      .run({ chat_id: chatId, m: isMember ? 1 : 0, now: Date.now() });
  }

  /** Case-insensitive lookup by public @username (with or without the "@"). */
  findByUsername(username: string): ChatConfig | null {
    const u = username.trim().replace(/^@+/, "");
    if (!u) return null;
    const row = this.db
      .query<ChatConfigRow, { u: string }>(
        "SELECT * FROM chat_configs WHERE username = $u COLLATE NOCASE ORDER BY is_member DESC, last_message_at DESC LIMIT 1",
      )
      .get({ u });
    return row ? toChatConfig(row) : null;
  }

  /**
   * Chats whose title matches: exact (case-insensitive) matches if any,
   * otherwise substring matches. Chats the bot is in come first.
   */
  findByTitle(title: string, limit = 5): ChatConfig[] {
    const t = title.trim();
    if (!t) return [];
    const exact = this.db
      .query<ChatConfigRow, { t: string; limit: number }>(
        `SELECT * FROM chat_configs WHERE title = $t COLLATE NOCASE AND chat_type != 'private'
         ORDER BY is_member DESC, last_message_at DESC LIMIT $limit`,
      )
      .all({ t, limit });
    if (exact.length) return exact.map(toChatConfig);
    return this.db
      .query<ChatConfigRow, { p: string; limit: number }>(
        `SELECT * FROM chat_configs WHERE title LIKE $p ESCAPE '\\' AND chat_type != 'private'
         ORDER BY is_member DESC, last_message_at DESC LIMIT $limit`,
      )
      .all({ p: `%${escapeLike(t)}%`, limit })
      .map(toChatConfig);
  }

  getChat(chatId: number): ChatConfig | null {
    const row = this.db
      .query<ChatConfigRow, { chat_id: number }>("SELECT * FROM chat_configs WHERE chat_id = $chat_id")
      .get({ chat_id: chatId });
    return row ? toChatConfig(row) : null;
  }

  listChats(types?: string[]): ChatConfig[] {
    const rows = this.db
      .query<ChatConfigRow, []>("SELECT * FROM chat_configs ORDER BY last_message_at DESC")
      .all();
    const all = rows.map(toChatConfig);
    return types ? all.filter((c) => types.includes(c.chatType)) : all;
  }

  updateChatConfig(chatId: number, patch: ChatConfigPatch): ChatConfig | null {
    const current = this.getChat(chatId);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .query(
        `UPDATE chat_configs SET
           verify_enabled = $verify_enabled,
           verify_timeout_sec = $verify_timeout_sec,
           wake_keywords_json = $wake_keywords_json,
           random_reply_prob = $random_reply_prob,
           random_cooldown_sec = $random_cooldown_sec,
           quiet_hours_json = $quiet_hours_json,
           updated_at = $now
         WHERE chat_id = $chat_id`,
      )
      .run({
        chat_id: chatId,
        verify_enabled: next.verifyEnabled ? 1 : 0,
        verify_timeout_sec: next.verifyTimeoutSec,
        wake_keywords_json: JSON.stringify(next.wakeKeywords),
        random_reply_prob: next.randomReplyProb,
        random_cooldown_sec: next.randomCooldownSec,
        quiet_hours_json: JSON.stringify(next.quietHours),
        now: Date.now(),
      });
    return this.getChat(chatId);
  }

  touchLastMessage(chatId: number, at: number): void {
    this.db
      .query(
        "UPDATE chat_configs SET last_message_at = $at WHERE chat_id = $chat_id AND last_message_at < $at",
      )
      .run({ chat_id: chatId, at });
  }
}
