/**
 * Lexical helpers of the learning loop: how alike two short texts are, and how
 * much of a text was copied from another. No model and no index is involved;
 * the texts are short (a message, a lesson, a tool excerpt) and few.
 */

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}_]+/gu;
/** Words too common to say what a text is about. */
const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are", "was", "be", "it", "this", "that", "with", "as", "at", "by",
  "you", "your", "me", "my", "we", "can", "do", "does", "did", "not", "no", "yes", "please", "what", "how", "when", "from", "have", "has",
]);

function fold(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/**
 * The terms of a text: its words (two letters or more, without the most
 * common ones) and, for runs of CJK characters, their two-character windows.
 */
export function termsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of fold(text).matchAll(WORD)) {
    const word = match[0];
    if (!CJK.test(word)) {
      if (word.length >= 2 && !STOPWORDS.has(word)) out.add(word);
      continue;
    }
    const chars = [...word];
    if (chars.length === 1) out.add(word);
    for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i]! + chars[i + 1]!);
  }
  return out;
}

/** Share of the smaller term set that the other one contains (0..1). */
export function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size === 0) return 0;
  let shared = 0;
  for (const term of small) if (large.has(term)) shared++;
  return shared / small.size;
}

/** Jaccard similarity of two term sets (0..1). */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared++;
  return shared / (a.size + b.size - shared);
}

/** How many terms of `query` a text contains, as a share of the query (0..1). */
export function relevance(query: ReadonlySet<string>, text: string): number {
  if (query.size === 0) return 0;
  const terms = termsOf(text);
  let shared = 0;
  for (const term of query) if (terms.has(term)) shared++;
  return shared / query.size;
}

/** A request shorter than this says too little to be compared. */
export const REPHRASE_MIN_CHARS = 8;

/**
 * Whether `next` asks the same thing as `previous` in other words (LE-1): the
 * two share most of their terms, or one holds nearly all of the other.
 * Identical short acknowledgements never count.
 */
export function isRephrase(previous: string, next: string): boolean {
  const a = previous.trim();
  const b = next.trim();
  if ([...a].length < REPHRASE_MIN_CHARS || [...b].length < REPHRASE_MIN_CHARS) return false;
  const ta = termsOf(a);
  const tb = termsOf(b);
  if (ta.size < 2 || tb.size < 2) return false;
  return jaccard(ta, tb) >= 0.5 || (Math.min(ta.size, tb.size) >= 4 && overlap(ta, tb) >= 0.8);
}

function shingles(text: string, size: number): Set<string> {
  const chars = [...fold(text).replace(/[\p{P}\p{S}\s]+/gu, "")];
  const out = new Set<string>();
  for (let i = 0; i + size <= chars.length; i++) out.add(chars.slice(i, i + size).join(""));
  return out;
}

/**
 * Share of `text` (as runs of `size` characters, punctuation and spacing
 * aside) that also appears in `source` (0..1). High means the text was copied
 * from the source rather than written about it.
 */
export function copiedShare(text: string, source: string, size = 5): number {
  const own = shingles(text, size);
  if (own.size === 0) return 0;
  const theirs = shingles(source, size);
  let shared = 0;
  for (const gram of own) if (theirs.has(gram)) shared++;
  return shared / own.size;
}
