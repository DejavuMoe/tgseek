import type { Db } from "../client";

export interface StoredSticker {
  /** Short reference for the model, e.g. "s12". */
  shortId: string;
  fileUniqueId: string;
  fileId: string;
  packName: string;
  emoji: string;
  /** Owner-provided meaning such as "捧碗讨白饭"; empty until labelled. */
  meaning: string;
  enabled: boolean;
  updatedAt: number;
}

export interface StickerInput {
  fileUniqueId: string;
  fileId: string;
  packName: string;
  emoji: string;
}

export interface StickerUpsertReport {
  added: number;
  updated: number;
  unchanged: number;
}

interface StickerRow {
  short_id: string;
  file_unique_id: string;
  file_id: string;
  pack_name: string;
  emoji: string;
  meaning: string;
  enabled: number;
  updated_at: number;
}

const SHORT_ID_RE = /^s\d+$/i;

function toSticker(row: StickerRow): StoredSticker {
  return {
    shortId: row.short_id,
    fileUniqueId: row.file_unique_id,
    fileId: row.file_id,
    packName: row.pack_name,
    emoji: row.emoji,
    meaning: row.meaning,
    enabled: row.enabled === 1,
    updatedAt: row.updated_at,
  };
}

const ORDER = "ORDER BY CAST(SUBSTR(short_id, 2) AS INTEGER)";

export class StickersRepo {
  constructor(private readonly db: Db) {}

  /**
   * Idempotent sync keyed by `file_unique_id`: refreshes `file_id`, emoji and
   * pack, never touches `meaning`/`enabled`, and gives new stickers the next
   * free short id.
   */
  upsertMany(items: readonly StickerInput[]): StickerUpsertReport {
    const report: StickerUpsertReport = { added: 0, updated: 0, unchanged: 0 };
    this.db.transaction(() => {
      let next = this.maxShortNumber() + 1;
      const now = Date.now();
      for (const it of items) {
        const existing = this.getByUniqueId(it.fileUniqueId);
        if (!existing) {
          this.db
            .query(
              `INSERT INTO stickers (short_id, file_unique_id, file_id, pack_name, emoji, updated_at)
               VALUES ($short_id, $file_unique_id, $file_id, $pack_name, $emoji, $now)`,
            )
            .run({
              short_id: `s${next++}`,
              file_unique_id: it.fileUniqueId,
              file_id: it.fileId,
              pack_name: it.packName,
              emoji: it.emoji,
              now,
            });
          report.added++;
        } else if (existing.fileId !== it.fileId || existing.emoji !== it.emoji || existing.packName !== it.packName) {
          this.db
            .query(
              `UPDATE stickers SET file_id = $file_id, emoji = $emoji, pack_name = $pack_name, updated_at = $now
               WHERE file_unique_id = $file_unique_id`,
            )
            .run({ file_unique_id: it.fileUniqueId, file_id: it.fileId, emoji: it.emoji, pack_name: it.packName, now });
          report.updated++;
        } else {
          report.unchanged++;
        }
      }
    })();
    return report;
  }

  get(shortId: string): StoredSticker | null {
    const row = this.db
      .query<StickerRow, { short_id: string }>("SELECT * FROM stickers WHERE short_id = $short_id")
      .get({ short_id: shortId.toLowerCase() });
    return row ? toSticker(row) : null;
  }

  getByUniqueId(fileUniqueId: string): StoredSticker | null {
    const row = this.db
      .query<StickerRow, { uid: string }>("SELECT * FROM stickers WHERE file_unique_id = $uid")
      .get({ uid: fileUniqueId });
    return row ? toSticker(row) : null;
  }

  /** Accepts either a short id ("s3") or a `file_unique_id`. */
  resolve(ref: string): StoredSticker | null {
    const r = ref.trim();
    return SHORT_ID_RE.test(r) ? this.get(r) : this.getByUniqueId(r);
  }

  list(opts: { enabledOnly?: boolean; unlabeledOnly?: boolean; packName?: string } = {}): StoredSticker[] {
    const where: string[] = [];
    if (opts.enabledOnly) where.push("enabled = 1");
    if (opts.unlabeledOnly) where.push("meaning = ''");
    if (opts.packName) where.push("pack_name = $pack");
    const sql = `SELECT * FROM stickers ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ${ORDER}`;
    const params: Record<string, string> = opts.packName ? { pack: opts.packName } : {};
    return this.db.query<StickerRow, Record<string, string>>(sql).all(params).map(toSticker);
  }

  packNames(): string[] {
    return this.db
      .query<{ pack_name: string }, []>("SELECT DISTINCT pack_name FROM stickers ORDER BY pack_name")
      .all()
      .map((r) => r.pack_name);
  }

  setMeaning(shortId: string, meaning: string): StoredSticker | null {
    this.db
      .query("UPDATE stickers SET meaning = $meaning, updated_at = $now WHERE short_id = $short_id")
      .run({ short_id: shortId, meaning, now: Date.now() });
    return this.get(shortId);
  }

  setEnabled(shortId: string, enabled: boolean): StoredSticker | null {
    this.db
      .query("UPDATE stickers SET enabled = $enabled, updated_at = $now WHERE short_id = $short_id")
      .run({ short_id: shortId, enabled: enabled ? 1 : 0, now: Date.now() });
    return this.get(shortId);
  }

  /** Removes stickers in `packName` whose `file_unique_id` is no longer in `keepUniqueIds`. */
  prunePack(packName: string, keepUniqueIds: ReadonlySet<string>): number {
    let removed = 0;
    this.db.transaction(() => {
      const existing = this.db
        .query<{ file_unique_id: string }, { pack: string }>(
          "SELECT file_unique_id FROM stickers WHERE pack_name = $pack",
        )
        .all({ pack: packName });
      const del = this.db.query("DELETE FROM stickers WHERE file_unique_id = $uid");
      for (const row of existing) {
        if (!keepUniqueIds.has(row.file_unique_id)) {
          del.run({ uid: row.file_unique_id });
          removed++;
        }
      }
    })();
    return removed;
  }

  delete(shortId: string): boolean {
    const res = this.db
      .query("DELETE FROM stickers WHERE short_id = $short_id")
      .run({ short_id: shortId.toLowerCase() });
    return res.changes > 0;
  }

  deletePack(packName: string): number {
    const res = this.db
      .query("DELETE FROM stickers WHERE pack_name = $pack")
      .run({ pack: packName });
    return res.changes;
  }

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM stickers").get()?.n ?? 0;
  }

  private maxShortNumber(): number {
    const row = this.db
      .query<{ n: number | null }, []>("SELECT MAX(CAST(SUBSTR(short_id, 2) AS INTEGER)) AS n FROM stickers")
      .get();
    return row?.n ?? 0;
  }
}
