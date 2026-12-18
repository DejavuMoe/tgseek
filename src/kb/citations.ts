/**
 * Citations of one turn. Every knowledge-base passage shown to the
 * model in a turn, by automatic retrieval or by `kb_search`, gets a mark
 * (`K1`, `K2`, …) that stays the same for the whole turn. When the reply uses
 * a mark, the source list under the reply names the document behind it.
 */
import type { KbChunkRow } from "../db/repo/kb";
import { chunkLabel, sourceUrlOf } from "./index";

const MAX_SOURCES = 6;
const MARK = /\[K(\d+)\]/g;

/** Markdown text of a label that cannot open a link or a tag. */
function plain(text: string): string {
  return text.replace(/[\[\]<>]/g, " ").replace(/\s+/g, " ").trim();
}

export class KbCitations {
  private readonly byChunk = new Map<number, number>();
  private readonly chunks: KbChunkRow[] = [];

  /** The mark of a passage (`K3`); the same passage always gets the same mark. */
  mark(chunk: KbChunkRow): string {
    let n = this.byChunk.get(chunk.id);
    if (n === undefined) {
      this.chunks.push(chunk);
      n = this.chunks.length;
      this.byChunk.set(chunk.id, n);
    }
    return `K${n}`;
  }

  get size(): number {
    return this.chunks.length;
  }

  /**
   * The source list for a reply, as Markdown lines: one per mark the reply
   * uses, in order of first use. Null when the reply cites nothing known.
   */
  footer(reply: string): string | null {
    const used: number[] = [];
    for (const match of reply.matchAll(MARK)) {
      const n = Number(match[1]);
      if (Number.isSafeInteger(n) && n >= 1 && n <= this.chunks.length && !used.includes(n)) used.push(n);
      if (used.length === MAX_SOURCES) break;
    }
    if (used.length === 0) return null;
    const lines = used.map((n) => {
      const chunk = this.chunks[n - 1]!;
      const label = plain(chunkLabel(chunk));
      const url = sourceUrlOf(chunk);
      return url ? `[K${n}] [${label}](${url})` : `[K${n}] ${label}`;
    });
    return lines.join("\n");
  }
}
