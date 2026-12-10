/**
 * Curated notes (ME-5): short Markdown digests that are injected whole.
 *
 * - `MEMORY.md` of a conversation: what the chat is about, who is who and its
 *   standing rules, rewritten by nightly consolidation from the strongest
 *   memories. It changes at most once a day, so the prompt layer that carries
 *   it stays cacheable.
 * - `LESSONS.md` in `global/`: written by the daily reflection. Its newest
 *   lines are shown to owner turns and to autonomous runs an owner started.
 * - `USER.md` in `global/`: an optional note the owner keeps about themselves
 *   and how they want to be served; shown to owner turns only.
 *
 * All three are ordinary knowledge-base files: readable and editable in the
 * console, redacted on read, and bounded here before they reach a prompt.
 */
import { GLOBAL_SCOPE_KEY } from "../scope";
import { KnowledgeBaseError, type KnowledgeBase } from "./kb";

export const MEMORY_NOTE_PATH = "MEMORY.md";
export const LESSONS_NOTE_PATH = "LESSONS.md";
export const USER_NOTE_PATH = "USER.md";
/** Notes the core writes or injects by itself; the document index and the note listings skip them. */
export const RESERVED_NOTE_PATHS: readonly string[] = [MEMORY_NOTE_PATH, LESSONS_NOTE_PATH, USER_NOTE_PATH];

export const MEMORY_NOTE_MAX_CHARS = 2_000;
export const LESSONS_TAIL_CHARS = 1_500;
export const USER_NOTE_MAX_CHARS = 1_500;

/**
 * First line of a `MEMORY.md` the core wrote. The stamp says which memories it
 * was written from, so an unchanged conversation is not rewritten. A note
 * without this line is the operator's own text and is never overwritten.
 */
const GENERATED_MARK = /^<!-- tgseek:generated ([0-9a-f]{8,64}) [^\n]*-->\r?\n?/;
const generatedLine = (stamp: string): string =>
  `<!-- tgseek:generated ${stamp} | rewritten nightly from this conversation's memories; delete this line to keep your own text -->`;

/** How a conversation's `MEMORY.md` came to be. */
export type MemoryNoteOrigin = { kind: "none" } | { kind: "generated"; stamp: string } | { kind: "manual" };

const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 256;

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** The newest lines of a Markdown list that fit in `max` characters, in their original order. */
export function tailLines(markdown: string, max: number): string {
  const lines = markdown.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => /^\s*[-*]\s+\S/.test(line));
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (used + line.length + 1 > max) break;
    kept.unshift(line);
    used += line.length + 1;
  }
  return kept.join("\n");
}

export class CuratedNotes {
  private readonly cache = new Map<string, { text: string | null; at: number }>();

  constructor(
    private readonly kb: Pick<KnowledgeBase, "read" | "write">,
    private readonly now: () => number = Date.now,
  ) {}

  private read(scopeKey: string, path: string): string | null {
    const key = `${scopeKey}\n${path}`;
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.at < CACHE_TTL_MS) return cached.text;
    let text: string | null;
    try {
      text = this.kb.read(scopeKey, path).trim() || null;
    } catch (err) {
      if (!(err instanceof KnowledgeBaseError)) throw err;
      text = null; // missing, too large or not a plain file: nothing to inject
    }
    this.cache.delete(key);
    this.cache.set(key, { text, at: this.now() });
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
    return text;
  }

  /** The conversation's `MEMORY.md`, bounded; null when there is none. */
  memoryNote(scopeKey: string): string | null {
    if (scopeKey === GLOBAL_SCOPE_KEY) return null;
    const text = this.read(scopeKey, MEMORY_NOTE_PATH)?.replace(GENERATED_MARK, "").trim();
    return text ? clip(text, MEMORY_NOTE_MAX_CHARS) : null;
  }

  /** Whether the conversation has a note, and whether the core or the operator wrote it. */
  memoryNoteOrigin(scopeKey: string): MemoryNoteOrigin {
    const text = this.read(scopeKey, MEMORY_NOTE_PATH);
    if (!text) return { kind: "none" };
    const stamp = GENERATED_MARK.exec(text)?.[1];
    return stamp ? { kind: "generated", stamp } : { kind: "manual" };
  }

  /** Writes a generated note; `stamp` identifies the memories it was written from. */
  writeMemoryNote(scopeKey: string, markdown: string, stamp: string): string {
    const body = clip(markdown.replace(GENERATED_MARK, "").trim(), MEMORY_NOTE_MAX_CHARS);
    const saved = this.kb.write(scopeKey, MEMORY_NOTE_PATH, `${generatedLine(stamp)}\n${body}\n`);
    this.cache.delete(`${scopeKey}\n${MEMORY_NOTE_PATH}`);
    return saved;
  }

  /** The newest lessons of the daily reflection; null when there are none. */
  lessonsTail(): string | null {
    const text = this.read(GLOBAL_SCOPE_KEY, LESSONS_NOTE_PATH);
    return text ? tailLines(text, LESSONS_TAIL_CHARS) || null : null;
  }

  /** The owner's own note about themselves; null when there is none. */
  userNote(): string | null {
    const text = this.read(GLOBAL_SCOPE_KEY, USER_NOTE_PATH);
    return text ? clip(text, USER_NOTE_MAX_CHARS) : null;
  }

  /** Drops cached text after a note was edited elsewhere (console, `kb_write`). */
  invalidate(scopeKey?: string): void {
    if (scopeKey === undefined) return this.cache.clear();
    for (const key of [...this.cache.keys()]) if (key.startsWith(`${scopeKey}\n`)) this.cache.delete(key);
  }
}
