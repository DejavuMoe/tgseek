import type { Db } from "../client";
import { escapeLike } from "./acl";
import { ftsPhrase, searchTermsOf } from "./messages";

/**
 * `episodes` (schema v7): one record per finished stretch of work of a lane.
 * It records what was asked, what was done, the result and how it ended. An
 * episode holds a summary and never raw tool output, so it is kept without a
 * time limit (capped per conversation). It belongs to the lane that produced
 * it: reads are always bound to a conversation and a caller.
 */

export const EPISODE_OUTCOMES = ["done", "partial", "failed"] as const;
export type EpisodeOutcome = (typeof EPISODE_OUTCOMES)[number];

export interface EpisodeTool {
  name: string;
  calls: number;
  errors: number;
}

export interface Episode {
  id: number;
  scopeKey: string;
  threadId: string;
  laneKey: string;
  callerId: string | null;
  /** The widest authority any of its turns ran under (see `coversAuthority`); `{}` when unknown. */
  authority: unknown;
  title: string;
  request: string;
  actions: string;
  result: string;
  outcome: EpisodeOutcome;
  tools: EpisodeTool[];
  turnCount: number;
  firstEventId: number;
  lastEventId: number;
  startedAt: number;
  endedAt: number;
  useCount: number;
  lastUsedAt: number | null;
  createdAt: number;
}

export type NewEpisode = Omit<Episode, "id" | "useCount" | "lastUsedAt" | "createdAt"> & { createdAt?: number };

interface Row {
  id: number;
  scope_key: string;
  thread_id: string;
  lane_key: string;
  caller_id: string | null;
  authority_json: string;
  title: string;
  request: string;
  actions: string;
  result: string;
  outcome: string;
  tools_json: string;
  turn_count: number;
  first_event_id: number;
  last_event_id: number;
  started_at: number;
  ended_at: number;
  use_count: number;
  last_used_at: number | null;
  created_at: number;
}

function parse<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

function toEpisode(row: Row): Episode {
  const tools = parse<unknown>(row.tools_json, []);
  return {
    id: row.id,
    scopeKey: row.scope_key,
    threadId: row.thread_id,
    laneKey: row.lane_key,
    callerId: row.caller_id,
    authority: parse<unknown>(row.authority_json, {}),
    title: row.title,
    request: row.request,
    actions: row.actions,
    result: row.result,
    outcome: (EPISODE_OUTCOMES as readonly string[]).includes(row.outcome) ? (row.outcome as EpisodeOutcome) : "done",
    tools: Array.isArray(tools)
      ? tools.flatMap((tool) => {
          const { name, calls, errors } = (tool ?? {}) as Partial<EpisodeTool>;
          return typeof name === "string" ? [{ name, calls: Number(calls) || 0, errors: Number(errors) || 0 }] : [];
        })
      : [],
    turnCount: row.turn_count,
    firstEventId: row.first_event_id,
    lastEventId: row.last_event_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    useCount: row.use_count,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
  };
}

/** A lane with turns no episode covers yet. */
export interface OpenLane {
  laneKey: string;
  /** Last event an episode of this lane covers (0 when there is none). */
  coveredId: number;
  lastEventAt: number;
  turns: number;
}

export interface EpisodeQuery {
  scopeKey: string;
  /** Episodes are private to the caller whose lane wrote them. */
  callerId: string;
  /** Free text; empty lists the newest. */
  text?: string;
  /** Only episodes that ended at or after this time. */
  from?: number;
  limit: number;
}

export class EpisodesRepo {
  /** Told of every stored episode, so its vector can be made; the write never fails because of it. */
  onChange: ((episode: Pick<Episode, "id" | "scopeKey">) => void) | null = null;

  constructor(private readonly db: Db) {}

  /** Stores one episode and moves its lane's cursor past it. */
  insert(e: NewEpisode): number {
    const id = this.db.transaction(() => {
      const id = this.insertRow(e);
      this.advance(e.laneKey, e.scopeKey, e.lastEventId, e.createdAt ?? Date.now());
      return id;
    })();
    try {
      this.onChange?.({ id, scopeKey: e.scopeKey });
    } catch {
      // Indexing is best effort.
    }
    return id;
  }

  /**
   * Marks a lane as read through `eventId` (never backwards). Also used for a
   * stretch that holds nothing to record, so the lane does not come up again.
   */
  advance(laneKey: string, scopeKey: string, eventId: number, now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO episode_cursors (lane_key, scope_key, covered_id, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(lane_key) DO UPDATE SET covered_id = MAX(covered_id, excluded.covered_id), updated_at = excluded.updated_at`,
      )
      .run(laneKey, scopeKey, eventId, now);
  }

  private insertRow(e: NewEpisode): number {
    return Number(
      this.db
        .query(
          `INSERT INTO episodes (scope_key, thread_id, lane_key, caller_id, authority_json, title, request, actions, result,
             outcome, tools_json, turn_count, first_event_id, last_event_id, started_at, ended_at, created_at)
           VALUES ($scope_key, $thread_id, $lane_key, $caller_id, $authority, $title, $request, $actions, $result,
             $outcome, $tools, $turn_count, $first_event_id, $last_event_id, $started_at, $ended_at, $created_at)`,
        )
        .run({
          scope_key: e.scopeKey,
          thread_id: e.threadId,
          lane_key: e.laneKey,
          caller_id: e.callerId,
          authority: JSON.stringify(e.authority ?? {}),
          title: e.title,
          request: e.request,
          actions: e.actions,
          result: e.result,
          outcome: e.outcome,
          tools: JSON.stringify(e.tools),
          turn_count: e.turnCount,
          first_event_id: e.firstEventId,
          last_event_id: e.lastEventId,
          started_at: e.startedAt,
          ended_at: e.endedAt,
          created_at: e.createdAt ?? Date.now(),
        }).lastInsertRowid,
    );
  }

  /** One episode of a conversation; the caller of the read is checked by the code that asks. */
  get(scopeKey: string, id: number): Episode | null {
    const row = this.db.query<Row, [string, number]>("SELECT * FROM episodes WHERE scope_key = ? AND id = ?").get(scopeKey, id);
    return row ? toEpisode(row) : null;
  }

  /**
   * The last event of a lane that was read into episodes; 0 when none was.
   * Deleting an episode does not move this back: what a person asked to forget
   * is not written a second time.
   */
  coveredThrough(laneKey: string): number {
    return this.db.query<{ n: number }, [string]>("SELECT covered_id AS n FROM episode_cursors WHERE lane_key = ?").get(laneKey)?.n ?? 0;
  }

  /**
   * Lanes with uncovered turns that either went quiet before `idleBefore` or
   * gathered `maxTurns` turns, oldest activity first. Only events newer than
   * `since` are looked at, so an old installation is not summarized all at once.
   */
  openLanes(opts: { since: number; idleBefore: number; maxTurns: number; limit: number }): OpenLane[] {
    return this.db
      .query<{ lane_key: string; covered: number; last_at: number; turns: number }, Record<string, number>>(
        `SELECT lane_key, covered, MAX(created_at) AS last_at, COUNT(DISTINCT turn_id) AS turns FROM (
           SELECT s.lane_key, s.turn_id, s.created_at,
                  COALESCE((SELECT c.covered_id FROM episode_cursors c WHERE c.lane_key = s.lane_key), 0) AS covered, s.id
           FROM session_events s WHERE s.created_at >= $since AND s.kind != 'compaction'
         ) WHERE id > covered
         GROUP BY lane_key HAVING last_at < $idle_before OR turns >= $max_turns
         ORDER BY last_at ASC LIMIT $limit`,
      )
      .all({ since: opts.since, idle_before: opts.idleBefore, max_turns: opts.maxTurns, limit: opts.limit })
      .map((row) => ({ laneKey: row.lane_key, coveredId: row.covered, lastEventAt: row.last_at, turns: row.turns }));
  }

  /**
   * The caller's episodes in one conversation: matches of `text` (trigram
   * index first, then a LIKE pass for short and CJK two-character words), or
   * the newest ones when there is no text. Never crosses `scopeKey` or `callerId`.
   */
  search(q: EpisodeQuery): Episode[] {
    const where = ["e.scope_key = $scope_key", "e.caller_id = $caller_id"];
    const params: Record<string, string | number> = { scope_key: q.scopeKey, caller_id: q.callerId, limit: q.limit };
    if (q.from !== undefined) {
      where.push("e.ended_at >= $from");
      params.from = q.from;
    }
    const cond = where.join(" AND ");
    const text = q.text?.trim() ?? "";
    if (!text) {
      return this.db
        .query<Row, Record<string, string | number>>(`SELECT e.* FROM episodes e WHERE ${cond} ORDER BY e.ended_at DESC, e.id DESC LIMIT $limit`)
        .all(params)
        .map(toEpisode);
    }
    const { phrases, likes } = searchTermsOf(text);
    const rows: Row[] = [];
    const seen = new Set<number>();
    const add = (found: Row[]) => {
      for (const row of found) {
        if (rows.length >= q.limit) return;
        if (!seen.has(row.id)) {
          seen.add(row.id);
          rows.push(row);
        }
      }
    };
    if (phrases.length > 0) {
      add(
        this.db
          .query<Row, Record<string, string | number>>(
            `SELECT e.* FROM episodes_fts JOIN episodes e ON e.id = episodes_fts.rowid
             WHERE episodes_fts MATCH $match AND ${cond}
             ORDER BY bm25(episodes_fts), e.ended_at DESC LIMIT $limit`,
          )
          .all({ ...params, match: phrases.map(ftsPhrase).join(" OR ") }),
      );
    }
    if (rows.length < q.limit && likes.length > 0) {
      const likeParams: Record<string, string | number> = { ...params };
      const score = likes.map((term, i) => {
        likeParams[`p${i}`] = `%${escapeLike(term)}%`;
        return `((e.title || ' ' || e.request || ' ' || e.actions || ' ' || e.result) LIKE $p${i} ESCAPE '\\')`;
      });
      add(
        this.db
          .query<Row, Record<string, string | number>>(
            `SELECT * FROM (SELECT e.*, (${score.join(" + ")}) AS score FROM episodes e WHERE ${cond})
             WHERE score > 0 ORDER BY score DESC, ended_at DESC LIMIT $limit`,
          )
          .all(likeParams),
      );
    }
    return rows.map(toEpisode);
  }

  /**
   * The newest episodes one person's lanes wrote on one channel instance,
   * across its conversations. For the skill lifecycle only, which reads
   * an owner's own work; a prompt never gets episodes through this.
   */
  recentOfCaller(instanceId: string, callerId: string, limit = 200): Episode[] {
    return this.db
      .query<Row, [string, string, number]>(
        "SELECT * FROM episodes WHERE caller_id = ? AND scope_key LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?",
      )
      .all(callerId, `${instanceId.replace(/[\\%_]/g, "\\$&")}:%`, limit)
      .map(toEpisode);
  }

  /**
   * The newest episodes written by the given lanes that ended at or after
   * `from`. For reflection only, which first proved whose evidence a lane is
   * (`src/learning/evidence.ts`); a prompt never gets episodes through this.
   */
  forLanes(laneKeys: readonly string[], opts: { from: number; limit: number }): Episode[] {
    const lanes = [...new Set(laneKeys)].slice(0, 50);
    if (lanes.length === 0) return [];
    return this.db
      .query<Row, Array<string | number>>(
        `SELECT * FROM episodes WHERE lane_key IN (${lanes.map(() => "?").join(",")}) AND ended_at >= ?
         ORDER BY ended_at DESC, id DESC LIMIT ?`,
      )
      .all(...lanes, opts.from, Math.max(1, opts.limit))
      .map(toEpisode);
  }

  // ---- vectors (RM-2) -----------------------------------------------------------

  /** An episode of any conversation by id, for the indexer (it reads no caller's records for a prompt). */
  getById(id: number): Episode | null {
    const row = this.db.query<Row, [number]>("SELECT * FROM episodes WHERE id = ?").get(id);
    return row ? toEpisode(row) : null;
  }

  /** Episodes without a vector of `model`, after `afterId`. */
  pendingEmbeddings(model: string, afterId: number, limit: number): Episode[] {
    return this.db
      .query<Row, [string, number, number]>(
        `SELECT e.* FROM episodes e LEFT JOIN episode_embeddings v ON v.episode_id = e.id
         WHERE (v.model IS NULL OR v.model != ?1) AND e.id > ?2 ORDER BY e.id LIMIT ?3`,
      )
      .all(model, afterId, limit)
      .map(toEpisode);
  }

  /** Stores the unit-length vector of an episode; false when the episode is gone or the vector is unusable. */
  saveEmbedding(episode: Pick<Episode, "id">, model: string, vector: Float32Array): boolean {
    let sum = 0;
    for (const value of vector) sum += value * value;
    if (!model.trim() || !Number.isFinite(sum) || sum === 0) return false;
    const norm = Math.sqrt(sum);
    const blob = new Uint8Array(vector.map((value) => value / norm).buffer);
    return this.db
      .query(
        `INSERT INTO episode_embeddings (episode_id, model, dim, vector, updated_at)
         SELECT id, $model, $dim, $blob, $now FROM episodes WHERE id = $id
         ON CONFLICT(episode_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,
           vector = excluded.vector, updated_at = excluded.updated_at`,
      )
      .run({ model, dim: vector.length, blob, now: Date.now(), id: episode.id }).changes > 0;
  }

  /** Models that have vectors among one caller's episodes in one conversation. */
  embeddingModels(scopeKey: string, callerId: string): string[] {
    return this.db
      .query<{ model: string }, [string, string]>(
        `SELECT DISTINCT v.model FROM episodes e JOIN episode_embeddings v ON v.episode_id = e.id
         WHERE e.scope_key = ?1 AND e.caller_id = ?2`,
      )
      .all(scopeKey, callerId)
      .map((row) => row.model);
  }

  /** Fingerprint of the vectors `embeddingVectors` would return, so a cache can tell when to reload. */
  embeddingStamp(scopeKey: string, callerId: string, model: string): string {
    const row = this.db
      .query<{ n: number; t: number; s: number }, [string, string, string]>(
        `SELECT COUNT(*) AS n, COALESCE(MAX(v.updated_at), 0) AS t, COALESCE(SUM(v.episode_id), 0) AS s
         FROM episodes e JOIN episode_embeddings v ON v.episode_id = e.id
         WHERE e.scope_key = ?1 AND e.caller_id = ?2 AND v.model = ?3`,
      )
      .get(scopeKey, callerId, model)!;
    return `${row.n}:${row.t}:${row.s}`;
  }

  /**
   * The vectors of one caller's episodes in one conversation, for one model. `from` keeps only episodes that ended at or
   * after it, so a date window is applied before any ranking cuts the candidates.
   */
  embeddingVectors(scopeKey: string, callerId: string, model: string, from?: number): Array<{ id: number; dim: number; vector: Uint8Array }> {
    return this.db
      .query<{ id: number; dim: number; vector: Uint8Array }, [string, string, string, number]>(
        `SELECT v.episode_id AS id, v.dim, v.vector FROM episodes e JOIN episode_embeddings v ON v.episode_id = e.id
         WHERE e.scope_key = ?1 AND e.caller_id = ?2 AND v.model = ?3 AND e.ended_at >= ?4 ORDER BY v.episode_id`,
      )
      .all(scopeKey, callerId, model, from ?? Number.MIN_SAFE_INTEGER);
  }

  /** Episodes of one caller in one conversation by id. */
  getMany(scopeKey: string, callerId: string, ids: readonly number[]): Episode[] {
    if (ids.length === 0) return [];
    return this.db
      .query<Row, Array<string | number>>(
        `SELECT * FROM episodes WHERE scope_key = ? AND caller_id = ? AND id IN (${ids.map(() => "?").join(",")})`,
      )
      .all(scopeKey, callerId, ...ids)
      .map(toEpisode);
  }

  markUsed(ids: readonly number[], now = Date.now()): void {
    if (ids.length === 0) return;
    this.db
      .query(`UPDATE episodes SET use_count = use_count + 1, last_used_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`)
      .run(now, ...ids);
  }

  /** Newest episodes of a conversation for the console (every caller). */
  list(scopeKey: string, limit = 50, beforeId?: number): Episode[] {
    return this.db
      .query<Row, [string, number, number]>("SELECT * FROM episodes WHERE scope_key = ? AND id < ? ORDER BY id DESC LIMIT ?")
      .all(scopeKey, beforeId ?? Number.MAX_SAFE_INTEGER, limit)
      .map(toEpisode);
  }

  count(scopeKey: string, callerId?: string): number {
    return callerId === undefined
      ? this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM episodes WHERE scope_key = ?").get(scopeKey)?.n ?? 0
      : this.db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM episodes WHERE scope_key = ? AND caller_id = ?").get(scopeKey, callerId)?.n ?? 0;
  }

  /** Conversations that hold episodes, with their counts. */
  scopes(): Array<{ scopeKey: string; episodes: number; lastAt: number }> {
    return this.db
      .query<{ scope_key: string; n: number; last_at: number }, []>(
        "SELECT scope_key, COUNT(*) AS n, MAX(ended_at) AS last_at FROM episodes GROUP BY scope_key ORDER BY last_at DESC",
      )
      .all()
      .map((row) => ({ scopeKey: row.scope_key, episodes: row.n, lastAt: row.last_at }));
  }

  /**
   * Keeps a conversation at `cap` episodes: beyond it the ones never looked up
   * go first, oldest first, then the least recently used.
   */
  prune(scopeKey: string, cap: number): number {
    const over = this.count(scopeKey) - cap;
    if (over <= 0) return 0;
    return this.db
      .query(
        `DELETE FROM episodes WHERE id IN (
           SELECT id FROM episodes WHERE scope_key = ? ORDER BY (use_count > 0) ASC, COALESCE(last_used_at, ended_at) ASC, id ASC LIMIT ?
         )`,
      )
      .run(scopeKey, over).changes;
  }

  delete(scopeKey: string, id: number): boolean {
    return this.db.query("DELETE FROM episodes WHERE scope_key = ? AND id = ?").run(scopeKey, id).changes > 0;
  }

  /** Clears a conversation's episodes: all of them (an owner), or one person's own. */
  clear(scopeKey: string, callerId?: string): number {
    return callerId === undefined
      ? this.db.query("DELETE FROM episodes WHERE scope_key = ?").run(scopeKey).changes
      : this.db.query("DELETE FROM episodes WHERE scope_key = ? AND caller_id = ?").run(scopeKey, callerId).changes;
  }
}
