import { DEFAULT_WAKE_KEYWORDS } from "../../config";
import type { Db } from "../client";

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
   * the default wake keywords) and keeps title/type current afterwards.
   */
  ensureChat(chatId: number, chatType: string, title: string): ChatConfig {
    const now = Date.now();
    const isGroup = chatType === "group" || chatType === "supergroup";
    this.db
      .query(
        `INSERT INTO chat_configs (chat_id, chat_type, title, session_uuid, wake_keywords_json, updated_at)
         VALUES ($chat_id, $chat_type, $title, $session_uuid, $wake_keywords_json, $now)
         ON CONFLICT(chat_id) DO UPDATE SET
           chat_type = excluded.chat_type,
           title = excluded.title,
           updated_at = excluded.updated_at
         WHERE chat_configs.title IS NOT excluded.title OR chat_configs.chat_type IS NOT excluded.chat_type`,
      )
      .run({
        chat_id: chatId,
        chat_type: chatType,
        title,
        session_uuid: Bun.randomUUIDv7(),
        wake_keywords_json: JSON.stringify(isGroup ? DEFAULT_WAKE_KEYWORDS : []),
        now,
      });
    const cfg = this.getChat(chatId);
    if (!cfg) throw new Error(`chat_configs row for ${chatId} vanished`);
    return cfg;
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
