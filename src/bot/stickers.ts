import type { Sticker } from "grammy/types";
import { DEFAULT_STICKER_PACK } from "../config";
import type { Repos } from "../db/repo";
import type { StoredSticker } from "../db/repo/stickers";
import { STICKER_USAGE } from "../llm/prompts";
import type { Logger } from "../logger";
import type { TelegramActionPort } from "./action-port";

/** Minimum gap between two stickers in the same chat. */
export const STICKER_COOLDOWN_MS = 60_000;
/** Upper bound on index entries injected into a prompt. */
export const MAX_PROMPT_STICKERS = 32;
/** Telegram sticker set names: letters, digits and underscores. */
export const PACK_NAME_RE = /^[A-Za-z0-9_]{1,64}$/;

export interface StickerSyncReport {
  pack: string;
  title: string;
  total: number;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
}

/** `[s1: 🍚 捧碗讨白饭]`; unlabelled stickers show only their emoji. */
export function formatStickerIndex(stickers: readonly StoredSticker[]): string {
  const entries = stickers.map((s) => `[${s.shortId}: ${[s.emoji, s.meaning].filter(Boolean).join(" ") || "（无描述）"}]`);
  return `可用本鲸贴纸：${entries.join(" ")}`;
}

/** Placeholder stored in `messages` for a sticker the bot sent. */
export function stickerPlaceholder(s: StoredSticker): string {
  return `[${["贴纸", s.emoji, s.meaning].filter(Boolean).join(" ")}]`;
}

type StickerPort = Pick<TelegramActionPort, "getStickerSet" | "sendSticker">;

/**
 * Keeps the sticker table in sync with Telegram, renders the prompt index and
 * sends the sticker a reply referenced, rate-limited per chat.
 */
export class StickerService {
  private readonly lastSentAt = new Map<number, number>();

  constructor(
    private readonly repos: Repos,
    private readonly port: StickerPort,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Fetches a sticker set, upserts it by `file_unique_id` (refreshing `file_id`
   * and emoji while keeping owner-written meanings and enabled flags), and
   * prunes local stickers from the same pack that are no longer in Telegram's set.
   */
  async syncStickerPack(packName: string = DEFAULT_STICKER_PACK): Promise<StickerSyncReport> {
    if (!PACK_NAME_RE.test(packName)) throw new Error(`invalid sticker pack name: ${packName}`);
    const set = await this.port.getStickerSet(packName);
    if (!set || !Array.isArray(set.stickers)) throw new Error(`unexpected getStickerSet response for ${packName}`);
    const pack = set.name || packName;
    const valid = set.stickers.filter((s) => s.file_unique_id && s.file_id);
    const report = this.repos.stickers.upsertMany(
      valid.map((s) => ({ fileUniqueId: s.file_unique_id, fileId: s.file_id, packName: pack, emoji: s.emoji ?? "" })),
    );
    const removed = valid.length > 0
      ? this.repos.stickers.prunePack(pack, new Set(valid.map((s) => s.file_unique_id)))
      : 0;
    const result: StickerSyncReport = { pack, title: set.title ?? pack, total: valid.length, ...report, removed };
    this.log.info("sticker pack synced", { ...result });
    return result;
  }

  /** Startup sync of the default pack and every pack already stored. Never throws. */
  async syncAll(): Promise<void> {
    const packs = new Set([DEFAULT_STICKER_PACK, ...this.repos.stickers.packNames()]);
    for (const pack of packs) {
      try {
        await this.syncStickerPack(pack);
      } catch (err) {
        this.log.warn("sticker pack sync failed", { pack, err });
      }
    }
  }

  coolingDown(chatId: number): boolean {
    const last = this.lastSentAt.get(chatId);
    return last !== undefined && this.now() - last < STICKER_COOLDOWN_MS;
  }

  /** System-prompt block listing usable stickers; null when there are none or the chat is cooling down. */
  promptBlock(chatId: number): string | null {
    if (this.coolingDown(chatId)) return null;
    const enabled = this.repos.stickers.list({ enabledOnly: true });
    // Owner-labelled stickers first (stable order), then the unlabelled rest.
    const stickers = [...enabled.filter((s) => s.meaning), ...enabled.filter((s) => !s.meaning)].slice(0, MAX_PROMPT_STICKERS);
    if (!stickers.length) return null;
    return `【本鲸贴纸】\n${formatStickerIndex(stickers)}\n${STICKER_USAGE}`;
  }

  /**
   * Sends the first referenced sticker that exists and is enabled, unless the
   * chat sent one within the cooldown. Returns the short id sent, or null.
   */
  async sendReferenced(
    chatId: number,
    ids: readonly string[],
    opts: { replyTo?: number; threadId?: number } = {},
  ): Promise<string | null> {
    const sticker = ids.map((id) => this.repos.stickers.get(id)).find((s) => s?.enabled);
    if (!sticker) {
      if (ids.length) this.log.debug("reply referenced unknown or disabled stickers", { chatId, ids });
      return null;
    }
    if (this.coolingDown(chatId)) {
      this.log.debug("sticker skipped: chat is cooling down", { chatId, sticker: sticker.shortId });
      return null;
    }
    this.lastSentAt.set(chatId, this.now());
    await this.port.sendSticker(chatId, sticker.fileId, { ...opts, label: stickerPlaceholder(sticker) });
    return sticker.shortId;
  }

  /** Trusted note for the owner's DM so the model can label a sticker by its `file_unique_id`. */
  describeForOwner(sticker: Sticker, where: string): string {
    const known = this.repos.stickers.getByUniqueId(sticker.file_unique_id);
    const facts = [
      `file_unique_id=${sticker.file_unique_id}`,
      `贴纸包=${sticker.set_name ?? "无（不属于任何贴纸包）"}`,
      `emoji=${sticker.emoji ?? "无"}`,
    ].join("，");
    let status: string;
    if (known) {
      status = `已在本鲸贴纸库：编号 ${known.shortId}，${known.enabled ? "已启用" : "已停用"}，当前语义：${known.meaning || "（未标注）"}`;
    } else if (sticker.set_name) {
      status = `不在本鲸贴纸库中；如需收录，先调用 sys_sticker_manage(action="sync", packName="${sticker.set_name}") 同步整个贴纸包`;
    } else {
      status = "不在本鲸贴纸库中，且不属于任何贴纸包，无法收录";
    }
    return `[贴纸信息（系统生成，可信）] ${where}的贴纸：${facts}；${status}`;
  }
}
