import type { Repos } from "../db/repo";
import type { Memory } from "../db/repo/memories";

export interface MemoryEmbedder {
  model: string;
  embed: (text: string) => Promise<Float32Array | null>;
}

const INDEX_BATCH_SIZE = 8;

/** A rotating cursor lets a rejected fact be retried without blocking later memories. */
export async function indexMemoryEmbeddings(
  { memories }: Pick<Repos, "memories">,
  currentEmbedder: () => MemoryEmbedder | undefined,
  cursor: number,
  scrub: (text: string) => string,
  signal: AbortSignal,
): Promise<number> {
  const embedder = currentEmbedder();
  if (!embedder || signal.aborted) return 0;
  const pending = memories.pendingEmbeddings(embedder.model, cursor, INDEX_BATCH_SIZE);
  for (const memory of pending) {
    if (signal.aborted || currentEmbedder()?.model !== embedder.model) return 0;
    const vector = await embedder.embed(scrub(memory.fact));
    if (signal.aborted || currentEmbedder()?.model !== embedder.model) return 0;
    if (vector) memories.saveEmbedding(memory, embedder.model, vector);
  }
  return pending.length < INDEX_BATCH_SIZE ? 0 : pending[pending.length - 1]!.id;
}

interface SearchOptions {
  scopeKey: string;
  query: string;
  limit?: number;
  now?: number;
  /** Free-text recall, with recent memories to fill otherwise empty prompt slots. */
  related?: boolean;
  embed?: MemoryEmbedder["embed"];
  model?: string;
}

const RRF_K = 60;

function cosine(query: Float32Array, candidate: Float32Array, queryNorm: number): number {
  let dot = 0;
  let squared = 0;
  for (const [i, value] of candidate.entries()) {
    dot += query[i]! * value;
    squared += value * value;
  }
  return dot / (queryNorm * Math.sqrt(squared));
}

export async function searchMemoriesHybrid(
  { memories }: Pick<Repos, "memories">,
  { scopeKey, query, limit = 8, now = Date.now(), related, embed, model }: SearchOptions,
): Promise<Memory[]> {
  if (limit < 1) return [];
  let queryVector: Float32Array | null = null;
  if (embed && query.trim() && memories.hasEmbeddings(scopeKey, model ?? null, now)) {
    try {
      queryVector = await embed(query);
    } catch {
      // Embedding availability must never prevent lexical recall.
    }
  }
  const queryNorm = Math.sqrt(queryVector?.reduce((sum, x) => sum + x * x, 0) ?? 0);
  const lexical = (n: number, fillRecent: boolean) => related
    ? memories.related(scopeKey, query, n, now, fillRecent)
    : memories.search(scopeKey, query, n, now);
  if (!queryVector || !Number.isFinite(queryNorm) || queryNorm === 0) return lexical(limit, true);

  const rows = memories.embeddings(scopeKey, model ?? null, now);
  // Equal dimensions do not make different models' vectors comparable.
  if (new Set(rows.map((row) => row.model)).size > 1) return lexical(limit, true);
  const semantic: { memory: Memory; similarity: number }[] = [];
  for (const { memory, dim, vector } of rows) {
    if (dim !== queryVector.length || vector.byteLength !== dim * Float32Array.BYTES_PER_ELEMENT) continue;
    const values = new Float32Array(Uint8Array.from(vector).buffer);
    const similarity = cosine(queryVector, values, queryNorm);
    if (Number.isFinite(similarity) && similarity > 0) semantic.push({ memory, similarity });
  }
  if (semantic.length === 0) return lexical(limit, true);
  semantic.sort((a, b) => b.similarity - a.similarity || b.memory.id - a.memory.id);

  const byId = new Map<number, { memory: Memory; score: number }>();
  const depth = Math.max(limit, 40);
  for (const ranking of [lexical(depth, false), semantic.slice(0, depth).map(({ memory }) => memory)]) {
    for (const [index, memory] of ranking.entries()) {
      const score = 1 / (RRF_K + index + 1);
      const hit = byId.get(memory.id);
      if (hit) hit.score += score;
      else byId.set(memory.id, { memory, score });
    }
  }
  const results = [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit).map(({ memory }) => memory);
  if (related && results.length < limit) {
    for (const memory of memories.listRecent(scopeKey, limit, now)) {
      if (results.length === limit) break;
      if (!byId.has(memory.id)) results.push(memory);
    }
  }
  return results;
}
