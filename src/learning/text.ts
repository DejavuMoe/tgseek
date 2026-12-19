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
 * Whether `next` asks the same thing as `previous` in other words: the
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

// i18n-exempt-begin: CJK sentence ends and negation characters, matched against stored text
/** The pieces of a longer text (a persona layer, a set of rules): its lines and sentences, without list marks. */
export function sentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?。！？；;])\s*/u)
    .map((piece) => piece.replace(/^[\s\-*•\d.)]+/u, "").trim())
    .filter(Boolean);
}

// Chinese by word, not by character: 非常, 别人, 无论, 不同 and the like say no "no".
const NEGATION =
  /\b(?:not|no|never|don't|doesn't|won't|cannot|can't|without|avoid|nor)\b|(?<![差对了])不(?![仅断同少过错久止但论管然如免禁多起])|(?<![特识区分级类告差派辨鉴性组])别(?![人的处名致样])|勿|(?<!有)没有|(?<!有)没(?=[用说写给加做])|无需|无须|禁止|切莫/giu;
// i18n-exempt-end

/** How many times a text says "no": two texts alike in words that differ in it say different things. */
export function negations(text: string): number {
  return fold(text).match(NEGATION)?.length ?? 0;
}

/** Texts this alike in words, one saying "no" where the other does not, contradict each other. */
const CONTRADICT_SIMILAR = 0.5;
/** Conflicting advice embedded in a longer sentence: overlap on the shorter clause when it has at least four terms. */
const CONTRADICT_OVERLAP = 0.7;
const CONTRADICT_OVERLAP_MIN_TERMS = 4;

// i18n-exempt-begin: CJK clause separators
const CLAUSE_SPLIT = /[,，;；]+/u;
// i18n-exempt-end

interface Clause {
  terms: ReadonlySet<string>;
  no: boolean;
}

function clausesOf(text: string): Clause[] {
  const parts = text
    .split(CLAUSE_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => ({ terms: termsOf(part), no: negations(part) > 0 }))
    .filter((part) => part.terms.size >= 3);
  if (parts.length > 1) return parts;
  const whole = { terms: termsOf(text), no: negations(text) > 0 };
  return whole.terms.size >= 3 ? [whole] : [];
}

function clausesContradict(a: Clause, b: Clause): boolean {
  if (a.terms.size < 3 || b.terms.size < 3 || a.no === b.no) return false;
  if (jaccard(a.terms, b.terms) >= CONTRADICT_SIMILAR) return true;
  return Math.min(a.terms.size, b.terms.size) >= CONTRADICT_OVERLAP_MIN_TERMS
    && overlap(a.terms, b.terms) >= CONTRADICT_OVERLAP;
}

// i18n-exempt-begin: CJK words that narrow a rule instead of reversing it
const REFINING =
  /\b(?:inline|at\s+the\s+(?:end|start|beginning)|instead|rather\s+than|only|when|whenever|if|unless|except|first|after|before|in\s+(?:groups?|private|dms?))\b|改为|改用|改成|而不是|仅在|(?<!不)仅|只在|只有|除非|除了|如果|当(?!前|下)|若|末尾|结尾|开头|内联/giu;
// i18n-exempt-end

/**
 * The words with which a text says how, where or when a rule applies ("inline", "at the end", "only when", and the Chinese words for them),
 * lowercase and without repeats. Two texts that say "do" and "do not" about the same thing contradict each other only
 * if they carry the same ones; when one carries a word the other lacks, the later one refines the earlier.
 */
export function refinements(text: string): Set<string> {
  return new Set((fold(text).match(REFINING) ?? []).map((word) => word.replace(/\s+/g, " ")));
}

/** Whether one of two texts narrows or relocates what the other says, which is no reason to retire either. */
export function refines(a: string, b: string): boolean {
  const left = refinements(a);
  const right = refinements(b);
  for (const word of left) if (!right.has(word)) return true;
  for (const word of right) if (!left.has(word)) return true;
  return false;
}

/**
 * The first of `against` (sentences of rules or a persona) that a text contradicts: much the same words, but one says
 * "no" and the other does not. Lexical only; catches both whole-sentence and clause-level contradictions.
 */
export function contradicted(text: string, against: readonly string[]): string | null {
  const left = clausesOf(text);
  if (left.length === 0) return null;
  for (const piece of against) {
    const right = clausesOf(piece);
    for (const a of left) {
      for (const b of right) {
        if (clausesContradict(a, b)) return piece;
      }
    }
  }
  return null;
}
