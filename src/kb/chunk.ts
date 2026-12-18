/**
 * Heading-aware Markdown chunking for the knowledge base.
 *
 * A document is parsed into sections (one per heading) and blocks (paragraphs,
 * lists, fenced code, pipe tables). Blocks are packed greedily into chunks of
 * about 400-800 estimated tokens. Code and tables stay whole while they fit in
 * twice the maximum; paragraphs split at sentence ends (CJK aware). Each chunk
 * carries its heading path so a citation can name the section it came from.
 */

import { estimateTokens } from "../llm/tokens";
import { stripClosingHashes, trailingLetters } from "./scan";

export interface KbChunk {
  /** 0-based position in the document. */
  seq: number;
  /** Headings above the chunk, outermost first, joined with " › " (empty for text before the first heading). */
  headingPath: string;
  text: string;
  tokensEst: number;
}

export interface ChunkOptions {
  /** Preferred lower and upper size of a chunk, in estimated tokens. Defaults 400 and 800. */
  minTokens?: number;
  maxTokens?: number;
  /** Share of a chunk repeated at the start of the next one within the same section. Default 0.15. */
  overlap?: number;
  /** Token estimator; defaults to the project's own. */
  estimate?: (text: string) => number;
}

export interface ParsedDocument {
  /** Key/value pairs of a leading `---` frontmatter block (plain `key: value` lines only; anything else is ignored). */
  frontmatter: Record<string, string>;
  /** The first level-1 heading, else the frontmatter `title`, else "". */
  title: string;
  /** The document without its frontmatter. */
  body: string;
}

export const HEADING_SEPARATOR = " › ";

// ---------------------------------------------------------------------------
// Block parsing
// ---------------------------------------------------------------------------

interface Block {
  kind: "para" | "list" | "code" | "table";
  text: string;
  /** Code: opening fence line, body lines and the closing fence. */
  open?: string;
  body?: string[];
  close?: string;
  /** Table: header + delimiter rows (empty when the table has no delimiter row) and body rows. */
  header?: string[];
  rows?: string[];
}

interface Section {
  level: number;
  heading: string;
  path: string;
  blocks: Block[];
}

// The text is trimmed in code (`cleanHeading`): a lazy `(.*?)[ \t]*$` is quadratic on a long line of spaces.
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+([^\n]*))?$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_RE = /^\s*(?:[-*+]|\d{1,9}[.)])\s+\S/;
// No two runs of blanks side by side (`\s*\|?\s*`): the pattern would try every split of a long run.
const DELIM_RE = /^\s*(?:\|\s*)?:?-+:?\s*(?:\|\s*:?-+:?\s*)*(?:\|\s*)?$/;

/** Strips closing hashes, links and inline emphasis so the path reads as plain text. */
function cleanHeading(raw: string): string {
  return stripClosingHashes(raw)
    .replace(/!?\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, "$1")
    .replace(/[*`]|~~/g, "")
    .replace(/(^|\s)_+|_+(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function isFenceClose(line: string, open: string): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return !!m && m[1]![0] === open[0] && m[1]!.length >= open.length;
}

function isDelimiterRow(line: string | undefined): boolean {
  return line !== undefined && line.includes("|") && line.includes("-") && DELIM_RE.test(line);
}

function startsTable(lines: string[], i: number): boolean {
  const line = lines[i]!;
  return line.trimStart().startsWith("|") || (line.includes("|") && isDelimiterRow(lines[i + 1]));
}

function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i]!;
  return HEADING_RE.test(line) || FENCE_RE.test(line) || LIST_RE.test(line) || startsTable(lines, i);
}

function parseSections(body: string): Section[] {
  const lines = body.split("\n");
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  let cur: Section = { level: 0, heading: "", path: "", blocks: [] };
  let i = 0;

  const flush = () => {
    if (cur.blocks.length > 0 || cur.heading) sections.push(cur);
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    // A backtick fence's info string cannot contain a backtick (that is inline code).
    if (fence && !(fence[1]![0] === "`" && fence[2]!.includes("`"))) {
      const marker = fence[1]!;
      const bodyLines: string[] = [];
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j]!, marker)) bodyLines.push(lines[j++]!);
      const open = line.trim();
      cur.blocks.push({
        kind: "code",
        text: [open, ...bodyLines, marker].join("\n"),
        open,
        body: bodyLines,
        close: marker,
      });
      i = j + 1;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      const text = cleanHeading(heading[2] ?? "");
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, text });
      cur = {
        level,
        heading: stripClosingHashes(line.trim()),
        path: stack.map((s) => s.text).filter(Boolean).join(HEADING_SEPARATOR),
        blocks: [],
      };
      i++;
      continue;
    }

    if (startsTable(lines, i)) {
      const tl: string[] = [];
      let j = i;
      while (j < lines.length && lines[j]!.trim() && lines[j]!.includes("|") && !FENCE_RE.test(lines[j]!)) {
        tl.push(lines[j]!);
        j++;
      }
      const hasDelim = tl.length >= 2 && isDelimiterRow(tl[1]);
      cur.blocks.push({
        kind: "table",
        text: tl.join("\n"),
        header: hasDelim ? tl.slice(0, 2) : [],
        rows: hasDelim ? tl.slice(2) : tl,
      });
      i = j;
      continue;
    }

    if (LIST_RE.test(line)) {
      const ll = [line];
      let j = i + 1;
      while (j < lines.length) {
        const l = lines[j]!;
        if (!l.trim()) {
          // A blank line continues the list only when an item or indented text follows.
          let k = j + 1;
          while (k < lines.length && !lines[k]!.trim()) k++;
          const next = lines[k];
          if (next !== undefined && (LIST_RE.test(next) || /^\s{2,}\S/.test(next)) && !HEADING_RE.test(next)) {
            for (let m = j; m < k; m++) ll.push("");
            j = k;
            continue;
          }
          break;
        }
        if (HEADING_RE.test(l) || FENCE_RE.test(l)) break;
        ll.push(l);
        j++;
      }
      cur.blocks.push({ kind: "list", text: ll.join("\n") });
      i = j;
      continue;
    }

    const pl = [line];
    let j = i + 1;
    while (j < lines.length && lines[j]!.trim() && !startsBlock(lines, j)) pl.push(lines[j++]!);
    cur.blocks.push({ kind: "para", text: pl.join("\n") });
    i = j;
  }
  flush();
  return sections;
}

// ---------------------------------------------------------------------------
// Document parsing
// ---------------------------------------------------------------------------

function normalize(markdown: string): string {
  return markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

export function parseDocument(markdown: string): ParsedDocument {
  let text = normalize(markdown);
  const frontmatter: Record<string, string> = {};
  const lines = text.split("\n");
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, idx) => idx > 0 && (l.trim() === "---" || l.trim() === "..."));
    if (end > 0) {
      for (const l of lines.slice(1, end)) {
        // The value is trimmed in code: a lazy `(.*?)[ \t]*$` is quadratic on a long line of spaces.
        const m = /^([A-Za-z0-9_.-]+)[ \t]*:(.*)$/.exec(l);
        if (!m) continue;
        frontmatter[m[1]!] = m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
      }
      text = lines.slice(end + 1).join("\n");
    }
  }
  const h1 = parseSections(text).find((s) => s.level === 1);
  const title = (h1 ? cleanHeading(h1.heading.replace(/^#+[ \t]*/, "")) : "") || frontmatter.title || "";
  return { frontmatter, title, body: text };
}

// ---------------------------------------------------------------------------
// Sentence and size splitting
// ---------------------------------------------------------------------------

// i18n-exempt-begin: CJK sentence punctuation the splitter recognises
const CJK_END = new Set([..."。！？；…"]);
const CLOSERS = new Set([..."\"'”’」』）)》〉】]"]);
// i18n-exempt-end
const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "inc", "ltd", "co", "no", "fig"]);

function isAbbreviation(before: string): boolean {
  const word = trailingLetters(before);
  if (word && ((word.length === 1 && /[A-Z]/.test(word)) || ABBREVIATIONS.has(word.toLowerCase()))) return true;
  // "e.g." and "U.S.": the period after the last letter of a dotted initialism.
  return /(?:^|[^A-Za-z])[A-Za-z]\.[A-Za-z]$/.test(before.slice(-4));
}

/** Splits at sentence ends; the pieces concatenate back to `text` (trailing whitespace stays with its sentence). */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  let start = 0;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    let end = -1;
    if (CJK_END.has(c)) {
      let j = i + 1;
      while (j < n && (CJK_END.has(text[j]!) || text[j] === "!" || text[j] === "?")) j++;
      while (j < n && CLOSERS.has(text[j]!)) j++;
      end = j;
    } else if (c === "." || c === "!" || c === "?") {
      let j = i + 1;
      while (j < n && ".!?".includes(text[j]!)) j++;
      let k = j;
      while (k < n && CLOSERS.has(text[k]!)) k++;
      // Needs whitespace or the end after the mark: URLs and decimals have neither.
      if ((k === n || /\s/.test(text[k]!)) && !(c === "." && j === i + 1 && isAbbreviation(text.slice(start, i)))) {
        end = k;
      }
      if (end < 0) {
        i = j;
        continue;
      }
    }
    if (end < 0) {
      i++;
      continue;
    }
    while (end < n && /\s/.test(text[end]!)) end++;
    out.push(text.slice(start, end));
    start = i = end;
  }
  if (start < n) out.push(text.slice(start));
  return out;
}

/** Largest prefixes of `s` (by code point, so surrogate pairs stay whole) that fit `max`; at least one code point each. */
function splitCodePoints(s: string, max: number, est: (t: string) => number): string[] {
  const cps = Array.from(s);
  const out: string[] = [];
  let pos = 0;
  while (pos < cps.length) {
    let lo = 1;
    // Grow locally so a long line is not rescanned to its end for every piece.
    let hi = 2;
    while (hi < cps.length - pos && est(cps.slice(pos, pos + hi).join("")) <= max) hi *= 2;
    hi = Math.min(hi, cps.length - pos);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (est(cps.slice(pos, pos + mid).join("")) <= max) lo = mid;
      else hi = mid - 1;
    }
    out.push(cps.slice(pos, pos + lo).join(""));
    pos += lo;
  }
  return out;
}

/** Splits text without usable punctuation at whitespace, and unspaced runs (CJK) at a character boundary. */
function hardSplit(text: string, max: number, est: (t: string) => number): string[] {
  const atoms: string[] = [];
  for (const a of text.match(/\S+\s*|\s+/g) ?? [text]) {
    if (est(a) > max) atoms.push(...splitCodePoints(a, max, est));
    else atoms.push(a);
  }
  const out: string[] = [];
  let cur = "";
  for (const a of atoms) {
    if (cur && est(cur + a) > max) {
      out.push(cur);
      cur = a;
    } else cur += a;
  }
  if (cur) out.push(cur);
  return out;
}

// ---------------------------------------------------------------------------
// Units: the pieces the packer places into chunks
// ---------------------------------------------------------------------------

interface Unit {
  text: string;
  /** Separator joining this unit to the previous one inside a chunk. */
  sep: string;
  kind: "heading" | "para" | "list" | "code" | "table" | "overlap";
}

type Est = (t: string) => number;

function sentenceUnits(text: string, firstSep: string, max: number, est: Est, kind: "para" | "list"): Unit[] {
  const units: Unit[] = [];
  for (const s of splitSentences(text)) {
    for (const piece of est(s) > max ? hardSplit(s, max, est) : [s]) {
      units.push({ text: piece, sep: units.length === 0 ? firstSep : "", kind });
    }
  }
  return units;
}

/** Packs lines into pieces that each fit `max` once wrapped; a single line is never cut. */
function packLines(lines: string[], wrap: (body: string[]) => string, max: number, est: Est): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (const line of lines) {
    if (cur.length > 0 && est(wrap([...cur, line])) > max) {
      out.push(wrap(cur));
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length > 0) out.push(wrap(cur));
  return out;
}

function blockUnits(block: Block, max: number, est: Est): Unit[] {
  const whole = est(block.text);
  switch (block.kind) {
    case "para":
      if (whole <= max) return [{ text: block.text, sep: "\n\n", kind: "para" }];
      return sentenceUnits(block.text, "\n\n", max, est, "para");
    case "list": {
      if (whole <= max) return [{ text: block.text, sep: "\n\n", kind: "list" }];
      const items: string[] = [];
      for (const l of block.text.split("\n")) {
        if (LIST_RE.test(l) || items.length === 0) items.push(l);
        else items[items.length - 1] += "\n" + l;
      }
      const units: Unit[] = [];
      for (const item of items) {
        const sep = units.length === 0 ? "\n\n" : "\n";
        if (est(item) <= max) units.push({ text: item, sep, kind: "list" });
        else units.push(...sentenceUnits(item, sep, max, est, "para"));
      }
      return units;
    }
    case "code": {
      if (whole <= max * 2) return [{ text: block.text, sep: "\n\n", kind: "code" }];
      const { open = "", body = [], close = "" } = block;
      const wrap = (lines: string[]) => [open, ...lines, close].join("\n");
      const fencedSize = (line: string) => est(wrap([line]));
      const lines = body.flatMap(line => fencedSize(line) > max && fencedSize("") < max
        ? splitCodePoints(line, max, fencedSize) : [line]);
      const pieces = packLines(lines, wrap, max, est);
      return pieces.map((text) => ({ text, sep: "\n\n", kind: "code" as const }));
    }
    case "table": {
      if (whole <= max * 2) return [{ text: block.text, sep: "\n\n", kind: "table" }];
      const header = block.header ?? [];
      const pieces = packLines(block.rows ?? [], (b) => [...header, ...b].join("\n"), max, est);
      return pieces.map((text) => ({ text, sep: "\n\n", kind: "table" as const }));
    }
  }
}

const isAtomic = (u: Unit) => u.kind === "code" || u.kind === "table";

/** Text at the end of `units`, about `target` tokens, cut at a sentence or line boundary; "" when none fits. */
function overlapTail(units: Unit[], target: number, est: Est): string {
  const segs: { text: string; sep: string }[] = []; // collected last-to-first
  const build = () => {
    const ordered = [...segs].reverse();
    return ordered.map((s, idx) => (idx === 0 ? s.text : s.sep + s.text)).join("");
  };
  outer: for (let k = units.length - 1; k >= 0; k--) {
    const u = units[k]!;
    if (isAtomic(u) || u.kind === "heading") break;
    const byLine = u.kind === "list";
    const parts = byLine ? u.text.split("\n") : splitSentences(u.text);
    for (let p = parts.length - 1; p >= 0; p--) {
      segs.push({ text: parts[p]!, sep: p === 0 ? u.sep : byLine ? "\n" : "" });
      // "About" the target: a single closing sentence up to twice the target is still taken,
      // otherwise a chunk ending in a long sentence would get no overlap at all.
      if (est(build().trimStart()) > (segs.length === 1 ? target * 2 : target)) {
        segs.pop();
        break outer;
      }
    }
  }
  return segs.length > 0 ? build().trimStart() : "";
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------

interface PackUnit extends Unit {
  /** A heading must not end a chunk; it moves on with the block after it. */
  keepNext?: boolean;
}

function packUnits(units: PackUnit[], max: number, overlap: number, est: Est): string[] {
  const out: string[] = [];
  let cur: PackUnit[] = [];
  let curText = "";
  const join = (us: PackUnit[]) => us.map((u, idx) => (idx === 0 ? u.text : u.sep + u.text)).join("");
  const hasReal = () => cur.some((u) => u.kind !== "overlap" && !u.keepNext);

  let i = 0;
  while (i < units.length) {
    const u = units[i]!;
    const candidate = cur.length > 0 ? curText + u.sep + u.text : u.text;
    if (cur.length === 0 || est(candidate) <= max) {
      cur.push(u);
      curText = candidate;
      i++;
      continue;
    }
    if (cur.length === 1 && cur[0]!.kind === "overlap") {
      // The repeated tail and the next unit do not fit together: drop the tail.
      cur = [];
      curText = "";
      continue;
    }
    if (!hasReal()) {
      // Only a heading so far: let it share a chunk with an oversized block.
      cur.push(u);
      curText = candidate;
      i++;
      continue;
    }
    while (cur.length > 1 && cur[cur.length - 1]!.keepNext) {
      cur.pop();
      i--;
    }
    out.push(join(cur));
    const next = units[i]!;
    const tail = overlap > 0 && !isAtomic(next) ? overlapTail(cur, overlap * est(join(cur)), est) : "";
    cur = tail ? [{ text: tail, sep: "", kind: "overlap" }] : [];
    curText = tail;
  }
  if (hasReal()) out.push(join(cur));
  return out;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function chunkMarkdown(markdown: string, opts: ChunkOptions = {}): KbChunk[] {
  const est: Est = opts.estimate ?? ((t) => estimateTokens(t));
  const maxTokens = Math.max(1, opts.maxTokens ?? 800);
  const minTokens = Math.min(Math.max(0, opts.minTokens ?? 400), maxTokens);
  const overlap = Math.min(Math.max(0, opts.overlap ?? 0.15), 0.5);

  const { body } = parseDocument(markdown);
  if (!body.trim()) return [];

  interface Sized {
    level: number;
    path: string;
    units: PackUnit[];
    tokens: number;
  }
  const sized: Sized[] = parseSections(body).map((s) => {
    const units: PackUnit[] = [];
    if (s.heading) units.push({ text: s.heading, sep: "\n\n", kind: "heading", keepNext: true });
    for (const b of s.blocks) units.push(...blockUnits(b, maxTokens, est));
    const text = units.map((u, idx) => (idx === 0 ? u.text : u.sep + u.text)).join("");
    return { level: s.level, path: s.path, units, tokens: est(text) };
  });

  // Merge runs of tiny sibling/child sections so the index is not full of stubs.
  const groups: Sized[][] = [];
  let group: Sized[] = [];
  let groupTokens = 0;
  for (const s of sized) {
    const first = group[0];
    if (
      first &&
      groupTokens < minTokens &&
      s.tokens < minTokens &&
      s.level >= first.level &&
      groupTokens + s.tokens <= maxTokens
    ) {
      group.push(s);
      groupTokens += s.tokens;
    } else {
      if (group.length > 0) groups.push(group);
      group = [s];
      groupTokens = s.tokens;
    }
  }
  if (group.length > 0) groups.push(group);

  const chunks: KbChunk[] = [];
  for (const g of groups) {
    const texts = packUnits(
      g.flatMap((s) => s.units),
      maxTokens,
      overlap,
      est,
    );
    for (const raw of texts) {
      const text = raw.trim();
      if (!text) continue;
      chunks.push({ seq: chunks.length, headingPath: g[0]!.path, text, tokensEst: est(text) });
    }
  }
  return chunks;
}
