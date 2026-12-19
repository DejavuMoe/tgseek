import { compileMarkdown } from "./renderer";

/**
 * Canonical rich-text pipeline (§7.5). tgseek writes every outgoing message in
 * one small HTML subset (`<b> <i> <u> <s> <code> <pre> <a> <blockquote>
 * <tg-spoiler> <tg-time> <tg-emoji>`); this module sanitizes model output down
 * to that subset and splits long messages into independently valid chunks.
 * Channel plugins render the subset in their platform's own dialect
 * (`src/channels/format.ts` converts it to Markdown or plain text).
 */

/** Chunk size used when a channel states no limit of its own. */
export const DEFAULT_MESSAGE_LIMIT = 4000;

/** `href` prefix of a user mention in canonical HTML: `<a href="tgseek://user/<id>">name</a>`. */
export const MENTION_HREF_PREFIX = "tgseek://user/";

// ---------------------------------------------------------------------------
// Escaping helpers

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"' };

export function unescapeHtml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot);/g, (_m, ent: string) => {
    if (ent.startsWith("#x")) return safeFromCodePoint(Number.parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return safeFromCodePoint(Number.parseInt(ent.slice(1), 10));
    return NAMED_ENTITIES[ent] ?? `&${ent};`;
  });
}

function safeFromCodePoint(cp: number): string {
  try {
    return String.fromCodePoint(cp);
  } catch {
    return "";
  }
}

/** Escapes text while keeping the entities of the subset (&lt; &gt; &amp; &quot; and numeric). */
export function escapeTextKeepingEntities(text: string): string {
  return text
    .replace(/&(?!(?:lt|gt|amp|quot|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * A user mention. Channels translate the anchor into a native mention; where
 * they cannot, the display name remains as plain text.
 */
export function mention(userId: string, name: string): string {
  return `<a href="${MENTION_HREF_PREFIX}${encodeURIComponent(userId)}">${escapeHtml(name || userId)}</a>`;
}

export function htmlToPlain(html: string): string {
  return unescapeHtml(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/?[a-zA-Z][^<>]*>/g, ""));
}

const bareUrl = (url: string) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "");

/**
 * Plain text for a platform without rich text. Like `htmlToPlain`, but a web
 * link keeps its address as "title (https://…)": on such a platform nothing
 * else would carry it, and a list of sources without addresses is no use.
 * A link whose text already is its address is written once; a mention or any
 * other non-web link keeps its text only.
 */
export function htmlToPlainWithLinks(html: string): string {
  const kept = html.replace(/<a\s+href="([^"<>]*)"[^<>]*>([\s\S]*?)<\/a>/gi, (_all, href: string, inner: string) => {
    const url = unescapeHtml(href);
    if (!/^https?:\/\//i.test(url)) return inner;
    const label = htmlToPlain(inner).trim();
    if (!label || bareUrl(label) === bareUrl(url)) return href;
    // The text may name the address among other words; a longer address that merely contains it is another page.
    const named = label.split(/\s+/).some((word) => bareUrl(word.replace(/^[(<[]+|[)>\].,;:!?]+$/g, "")) === bareUrl(url));
    return named ? inner : `${inner} (${href})`;
  });
  return htmlToPlain(kept);
}

// ---------------------------------------------------------------------------
// Light Markdown -> HTML conversion (models occasionally ignore instructions)

export function markdownToHtml(input: string): string {
  return compileMarkdown(input).html;
}

// ---------------------------------------------------------------------------
// Tokenizer + sanitizer

interface OpenTag {
  name: string;
  /** Normalized opening tag markup, e.g. `<a href="...">`. */
  raw: string;
}

type Token =
  | { kind: "text"; value: string }
  | { kind: "open"; tag: OpenTag }
  | { kind: "close"; name: string }
  | { kind: "literal"; value: string };

const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^<>]*?)?)\s*(\/?)>/g;
const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

const ALIASES: Record<string, string> = { strong: "b", em: "i", ins: "u", strike: "s", del: "s" };
const MAX_NESTING = 8;
const MAX_HREF = 2048;
const SIMPLE_TAGS = new Set(["b", "i", "u", "s", "tg-spoiler", "pre"]);

function parseAttrs(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of raw.matchAll(ATTR_RE)) {
    const name = m[1];
    if (!name) continue;
    attrs.set(name.toLowerCase(), unescapeHtml(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return attrs;
}

/** Converts one raw tag into a whitelisted token, a structural literal, or `null` (drop/unwrap). */
function normalizeTag(closing: boolean, rawName: string, rawAttrs: string): Token | null {
  const lower = rawName.toLowerCase();
  if (lower === "br") return { kind: "literal", value: "\n" };
  if (lower === "p" || lower === "div") return closing ? { kind: "literal", value: "\n\n" } : null;
  if (lower === "ul" || lower === "ol") return null;
  if (lower === "li") return closing ? { kind: "literal", value: "\n" } : { kind: "literal", value: "• " };
  if (/^h[1-6]$/.test(lower)) return closing ? { kind: "close", name: "b" } : { kind: "open", tag: { name: "b", raw: "<b>" } };

  const name = ALIASES[lower] ?? lower;
  if (name === "span") {
    if (closing) return { kind: "close", name: "span" };
    return parseAttrs(rawAttrs).get("class") === "tg-spoiler"
      ? { kind: "open", tag: { name: "span", raw: '<span class="tg-spoiler">' } }
      : null;
  }
  if (closing) {
    return SIMPLE_TAGS.has(name) || name === "a" || name === "code" || name === "blockquote" || name === "tg-time" || name === "tg-emoji"
      ? { kind: "close", name }
      : null;
  }
  if (SIMPLE_TAGS.has(name)) return { kind: "open", tag: { name, raw: `<${name}>` } };
  const attrs = parseAttrs(rawAttrs);
  if (name === "tg-time") {
    const unix = attrs.get("unix") ?? "";
    const format = attrs.get("format");
    if (!/^-?\d+$/.test(unix) || !Number.isSafeInteger(Number(unix)) ||
        (format !== undefined && !/^[rwdDtT]{1,6}$/.test(format))) return null;
    return { kind: "open", tag: { name, raw: '<tg-time unix="' + unix + '"' + (format ? ' format="' + format + '"' : "") + ">" } };
  }
  if (name === "tg-emoji") {
    const id = attrs.get("emoji-id") ?? "";
    if (!/^\d{1,20}$/.test(id)) return null;
    return { kind: "open", tag: { name, raw: '<tg-emoji emoji-id="' + id + '">' } };
  }
  if (name === "a") {
    const href = attrs.get("href")?.trim() ?? "";
    if (!/^(https?:\/\/|tg:\/\/|tgseek:\/\/user\/|mailto:)/i.test(href) || href.length > MAX_HREF) return null;
    return { kind: "open", tag: { name, raw: `<a href="${escapeAttr(href)}">` } };
  }
  if (name === "code") {
    const cls = attrs.get("class") ?? "";
    const raw = /^language-[\w+#.-]{1,32}$/.test(cls) ? `<code class="${cls}">` : "<code>";
    return { kind: "open", tag: { name, raw } };
  }
  if (name === "blockquote") {
    return { kind: "open", tag: { name, raw: attrs.has("expandable") ? "<blockquote expandable>" : "<blockquote>" } };
  }
  return null;
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  for (const m of input.matchAll(TAG_RE)) {
    const [full, slash, rawName, rawAttrs] = m;
    if (m.index > last) tokens.push({ kind: "text", value: input.slice(last, m.index) });
    last = m.index + full.length;
    const lower = (rawName ?? "").toLowerCase();
    const known =
      lower === "br" ||
      lower === "p" ||
      lower === "div" ||
      lower === "ul" ||
      lower === "ol" ||
      lower === "li" ||
      /^h[1-6]$/.test(lower) ||
      lower in ALIASES ||
      SIMPLE_TAGS.has(lower) ||
      ["a", "code", "blockquote", "span", "tg-time", "tg-emoji"].includes(lower);
    if (!known) {
      tokens.push({ kind: "text", value: full });
      continue;
    }
    const tok = normalizeTag(slash === "/", rawName ?? "", rawAttrs ?? "");
    if (tok) tokens.push(tok);
  }
  if (last < input.length) tokens.push({ kind: "text", value: input.slice(last) });
  return tokens;
}

/**
 * Reduces arbitrary model output to the canonical HTML subset: whitelisted tags
 * only, normalized attributes, escaped stray `<`/`&`, properly nested and
 * closed. Tags inside `<code>`/`<pre>` (other than `<pre><code>`) become text.
 */
export function sanitizeHtml(input: string, opts: { markdown?: boolean } = {}): string {
  if (opts.markdown !== false) return markdownToHtml(input);
  const stack: OpenTag[] = [];
  let out = "";
  const inCode = () => stack.some((t) => t.name === "code");
  const inPre = () => stack.some((t) => t.name === "pre");

  for (const tok of tokenize(input)) {
    switch (tok.kind) {
      case "text":
        out += escapeTextKeepingEntities(tok.value);
        break;
      case "literal":
        out += inCode() || inPre() ? escapeHtml(tok.value === "• " ? "" : tok.value) : tok.value;
        break;
      case "open": {
        const { tag } = tok;
        const top = stack[stack.length - 1];
        const codeInsidePre = tag.name === "code" && top?.name === "pre";
        if ((inCode() || inPre()) && !codeInsidePre) {
          out += escapeHtml(tag.raw);
          break;
        }
        if (tag.name === "blockquote" && stack.some((t) => t.name === "blockquote")) break;
        if (tag.name === "a" && stack.some((t) => t.name === "a")) break;
        if (stack.length >= MAX_NESTING) break;
        stack.push(tag);
        out += tag.raw;
        break;
      }
      case "close": {
        const idx = stack.map((t) => t.name).lastIndexOf(tok.name);
        if (idx < 0) {
          if (inCode() || inPre()) out += escapeHtml(`</${tok.name}>`);
          break;
        }
        // Inside code/pre only the matching structural closers are honoured.
        if ((inCode() || inPre()) && tok.name !== "code" && tok.name !== "pre") {
          out += escapeHtml(`</${tok.name}>`);
          break;
        }
        // Close crossing tags, then reopen them to restore proper nesting.
        const reopened = stack.splice(idx + 1);
        for (const t of [...reopened].reverse()) out += `</${t.name}>`;
        stack.pop();
        out += `</${tok.name}>`;
        for (const t of reopened) {
          stack.push(t);
          out += t.raw;
        }
        break;
      }
    }
  }
  for (const t of stack.reverse()) out += `</${t.name}>`;
  // Drop empty element pairs produced by repairs, then trim surrounding blank lines.
  return out.replace(/<(b|i|u|s|tg-spoiler|span|code)(?:\s[^>]*)?><\/\1>/g, "").replace(/^\s+|\s+$/g, "");
}

// ---------------------------------------------------------------------------
// Splitter

interface Atom {
  html: string;
  open?: OpenTag;
  close?: string;
  /** 3 = paragraph break after this atom, 2 = line break, 1 = space, 0 = none. */
  breakScore: number;
}

/** Tokenizes already-sanitized HTML (only normalized tags remain). */
function sanitizedAtoms(html: string, limit: number, countVisible: boolean): Atom[] {
  const atoms: Atom[] = [];
  const maxAtom = Math.max(12, Math.floor(limit / 4));
  const wrappers: Atom[] = [];
  let budget = limit;
  // Remove an opening tag and suppress its matching closer if even one text unit cannot fit.
  const makeRoom = (size: number) => {
    if (size > limit) throw new RangeError("HTML limit cannot fit one text unit");
    for (let i = wrappers.length - 1; budget < size && i >= 0; i--) {
      const atom = wrappers[i]!;
      if (!atom.open) continue;
      budget += atom.html.length + atom.open.name.length + 3;
      atom.html = "";
      delete atom.open;
    }
  };
  const pushText = (text: string) => {
    // Split into lines (keeping the newline), then into words, then hard-split.
    for (const line of text.split(/(?<=\n)/)) {
      const endsPara = line.endsWith("\n");
      const pieces = line.length > Math.min(maxAtom, budget) ? line.split(/(?<= )/) : [line];
      for (const piece of pieces) {
        let start = 0;
        if (piece.length > Math.min(maxAtom, budget)) {
          let size = 0;
          for (const m of piece.matchAll(/&(?:lt|gt|amp|quot|#\d{1,7}|#x[\da-fA-F]{1,6});|./gsu)) {
            const units = countVisible && m[0].startsWith("&") ? unescapeHtml(m[0]).length : m[0].length;
            makeRoom(units);
            if (size + units > Math.min(maxAtom, budget)) {
              atoms.push({ html: piece.slice(start, m.index), breakScore: 0 });
              start = m.index;
              size = 0;
            }
            size += units;
          }
        }
        const rest = piece.slice(start);
        if (rest) atoms.push({ html: rest, breakScore: rest.endsWith(" ") ? 1 : 0 });
      }
      const lastAtom = atoms[atoms.length - 1];
      if (endsPara && lastAtom) lastAtom.breakScore = 2;
    }
  };
  let last = 0;
  for (const m of html.matchAll(/<(tg-time|tg-emoji)\s[^<>]*>[\s\S]*?<\/\1>|<(\/?)([a-z-]+)(?:\s[^<>]*)?>/g)) {
    if (m.index > last) pushText(html.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1]) {
      const fallback = htmlToPlain(m[0]);
      if ((countVisible ? fallback.length : m[0].length) > budget) pushText(escapeHtml(fallback));
      else atoms.push({ html: m[0], breakScore: 0 });
    } else if (m[2] === "/") {
      const tag = wrappers.pop()?.open;
      if (!tag) continue;
      if (!countVisible) budget += tag.raw.length + m[0].length;
      atoms.push({ html: m[0], close: m[3], breakScore: 0 });
    } else {
      const name = m[3]!;
      const cost = countVisible ? 0 : m[0].length + name.length + 3;
      const atom: Atom = { html: m[0], open: { name, raw: m[0] }, breakScore: 0 };
      wrappers.push(atom);
      if (cost >= budget) delete atom.open;
      else {
        budget -= cost;
        atoms.push(atom);
      }
    }
  }
  if (last < html.length) pushText(html.slice(last));
  // Promote a line break followed by an empty line to a paragraph break.
  for (let i = 0; i < atoms.length - 1; i++) {
    const a = atoms[i];
    const b = atoms[i + 1];
    if (a && b && a.breakScore === 2 && b.html === "\n") a.breakScore = 3;
    if (a && a.breakScore === 2 && a.html.endsWith("\n\n")) a.breakScore = 3;
  }
  return atoms;
}

function closers(stack: readonly OpenTag[]): string {
  return [...stack].reverse().map((t) => `</${t.name}>`).join("");
}

/**
 * Splits sanitized HTML into chunks no longer than `limit` characters,
 * preferring paragraph, then line, then word boundaries. Tags open at a cut
 * are closed at the end of one chunk and reopened at the start of the next.
 */
export function splitHtml(html: string, limit = DEFAULT_MESSAGE_LIMIT, countVisible = false): string[] {
  const length = countVisible ? (value: string) => htmlToPlain(value).length : (value: string) => value.length;
  if (length(html) <= limit) return html.trim() ? [html] : [];
  const atoms = sanitizedAtoms(html, limit, countVisible);
  const chunks: string[] = [];
  let stack: OpenTag[] = [];
  let i = 0;
  type Cut = { end: number; body: string; stack: OpenTag[] };
  while (i < atoms.length) {
    const prefix = stack.map((t) => t.raw).join("");
    let body = "";
    let bodySize = 0;
    let sim = [...stack];
    // Latest fitting cut per break quality (index = breakScore).
    const bestByScore: Array<Cut | undefined> = [];
    let lastFit: Cut | null = null;
    let j = i;
    for (; j < atoms.length; j++) {
      const atom = atoms[j] as Atom;
      const nextStack = [...sim];
      if (atom.open) nextStack.push(atom.open);
      if (atom.close) {
        const idx = nextStack.map((t) => t.name).lastIndexOf(atom.close);
        if (idx >= 0) nextStack.splice(idx, 1);
      }
      const nextBody = body + atom.html;
      const nextSize = bodySize + length(atom.html);
      if (nextSize + (countVisible ? 0 : prefix.length + closers(nextStack).length) > limit) break;
      bodySize = nextSize;
      body = nextBody;
      sim = nextStack;
      lastFit = { end: j, body, stack: [...sim] };
      if (atom.breakScore > 0) bestByScore[atom.breakScore] = lastFit;
    }
    let pick: Cut | undefined;
    if (j >= atoms.length && lastFit) pick = lastFit;
    for (const score of [3, 2, 1]) {
      if (pick) break;
      const cut = bestByScore[score];
      if (cut && length(prefix + cut.body) >= limit * 0.3) pick = cut;
    }
    if (!pick && lastFit) pick = lastFit;
    if (!pick) throw new RangeError("HTML limit cannot fit one atom");
    const chunk = prefix + pick.body + closers(pick.stack);
    if (htmlToPlain(chunk).trim()) chunks.push(chunk.replace(/^\n+|\n+$/g, ""));
    stack = pick.stack;
    i = pick.end + 1;
  }
  return chunks;
}

/** Full pipeline used by the action port: sanitize, then split. */
export function prepareHtmlChunks(text: string, limit = DEFAULT_MESSAGE_LIMIT): string[] {
  return splitHtml(sanitizeHtml(text), limit);
}

/** Splits plain text (fallback path) on line boundaries. */
export function splitPlain(text: string, limit = DEFAULT_MESSAGE_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.3) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.3) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.3) cut = limit;
    const last = rest.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut === 1 ? 2 : cut - 1;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
