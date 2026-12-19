import { z } from "zod";
import type { Db } from "../client";

const DEFAULT_TTL_MS = 14 * 86_400_000;

// Only structured attributes may survive. Free text, nested payloads and arbitrary keys can carry prompts or credentials.
const metadata = z.object({
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  durationMs: z.int().nonnegative().optional(),
  sizeBytes: z.int().nonnegative().optional(),
  mimeType: z.string().regex(/^(?:image\/(?:png|jpeg|webp|gif)|audio\/(?:mpeg|wav|ogg|webm|mp4)|video\/(?:mp4|webm|quicktime))$/).optional(),
  aspectRatio: z.string().regex(/^\d{1,5}:\d{1,5}$/).optional(),
  resolution: z.string().regex(/^(?:\d{1,5}x\d{1,5}|\d{1,4}[Kkp])$/).optional(),
});

export interface MediaSession {
  id: string;
  scopeKey: string;
  ownerUserId: string;
  messageId: string;
  mediaKind: string;
  providerId: string;
  modelId: string;
  transport: string;
  interactionId: string | null;
  thoughtSignature: string | null;
  parentId: string | null;
  meta: z.infer<typeof metadata>;
  createdAt: number;
  expiresAt: number;
}

type OptionalFields = "id" | "interactionId" | "thoughtSignature" | "parentId" | "createdAt" | "expiresAt";
export type MediaSessionInput = Omit<MediaSession, OptionalFields | "meta"> &
  Partial<Pick<MediaSession, OptionalFields>> & { meta?: Record<string, unknown> };

const COLUMNS = `id, scope_key AS scopeKey, owner_user_id AS ownerUserId, message_id AS messageId,
  media_kind AS mediaKind, provider_id AS providerId, model_id AS modelId, transport,
  interaction_id AS interactionId, thought_signature AS thoughtSignature, parent_id AS parentId,
  meta_json AS meta, created_at AS createdAt, expires_at AS expiresAt`;
type Row = Omit<MediaSession, "meta"> & { meta: string };

function toSession(row: Row): MediaSession {
  let meta = {};
  try {
    meta = metadata.parse(JSON.parse(row.meta));
  } catch {
    // A corrupt metadata field should not invalidate the conversation reference.
  }
  return { ...row, meta };
}

export class MediaSessionsRepo {
  constructor(private readonly db: Db) {}

  create(input: MediaSessionInput): MediaSession {
    const createdAt = input.createdAt ?? Date.now();
    const meta = JSON.stringify(metadata.parse(input.meta ?? {}));
    if (Buffer.byteLength(meta) > 8192) throw new Error("Media metadata exceeds 8 KiB");
    const row = this.db.query<Row, (string | number | null)[]>(
      `INSERT INTO media_sessions (id, scope_key, owner_user_id, message_id, media_kind, provider_id, model_id,
         transport, interaction_id, thought_signature, parent_id, meta_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
    ).get(input.id ?? crypto.randomUUID(), input.scopeKey, input.ownerUserId, input.messageId, input.mediaKind,
      input.providerId, input.modelId, input.transport, input.interactionId ?? null, input.thoughtSignature ?? null,
      input.parentId ?? null, meta, createdAt, input.expiresAt ?? createdAt + DEFAULT_TTL_MS);
    if (!row) throw new Error("Media session was not saved");
    return toSession(row);
  }

  getById(id: string, scopeKey: string): MediaSession | null {
    const row = this.db.query<Row, [string, string, number]>(
      `SELECT ${COLUMNS} FROM media_sessions WHERE id = ? AND scope_key = ? AND expires_at > ?`,
    ).get(id, scopeKey, Date.now());
    return row ? toSession(row) : null;
  }

  getByMessage(scopeKey: string, messageId: string): MediaSession | null {
    const row = this.db.query<Row, [string, string, number]>(
      `SELECT ${COLUMNS} FROM media_sessions WHERE scope_key = ? AND message_id = ? AND expires_at > ?`,
    ).get(scopeKey, messageId, Date.now());
    return row ? toSession(row) : null;
  }

  listByScope(scopeKey: string, limit = 20): MediaSession[] {
    const size = Number.isFinite(limit) ? Math.min(200, Math.max(1, Math.floor(limit))) : 20;
    return this.db.query<Row, [string, number, number]>(
      `SELECT ${COLUMNS} FROM media_sessions WHERE scope_key = ? AND expires_at > ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(scopeKey, Date.now(), size).map(toSession);
  }

  pruneExpired(now = Date.now()): number {
    return this.db.query("DELETE FROM media_sessions WHERE expires_at <= ?").run(now).changes;
  }
}
