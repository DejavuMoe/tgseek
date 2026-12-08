import type { InputRichMessageWithoutUpload } from "grammy/types";
import { compileTelegramMarkdown } from "../format/telegram-renderer";

/**
 * Telegram HTML pipeline (§7.5): sanitize model output to the tag whitelist,
 * split long messages into independently valid chunks, wrap them as rich
 * messages (`sendRichMessage`), and degrade to plain paragraph blocks when
 * Telegram still refuses to parse the markup.
 */

export const TELEGRAM_SAFE_LIMIT = 4000;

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

/** Escapes text while keeping entities Telegram understands (&lt; &gt; &amp; &quot; and numeric). */
export function escapeTextKeepingEntities(text: string): string {
  return text
    .replace(/&(?!(?:lt|gt|amp|quot|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function mention(userId: number, name: string): string {
  return `<a href="tg://user?id=${userId}">${escapeHtml(name || String(userId))}</a>`;
}

export function htmlToPlain(html: string): string {
  return unescapeHtml(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/?[a-zA-Z][^<>]*>/g, ""));
}

// ---------------------------------------------------------------------------
// Light Markdown -> HTML conversion (models occasionally ignore instructions)

export function markdownToHtml(input: string): string {
  return compileTelegramMarkdown(input).html;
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
    if (!/^(https?:\/\/|tg:\/\/|mailto:)/i.test(href) || href.length > MAX_HREF) return null;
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
 * Reduces arbitrary model output to Telegram-valid HTML: whitelisted tags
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
function sanitizedAtoms(html: string, maxAtom: number): Atom[] {
  const atoms: Atom[] = [];
  const pushText = (text: string) => {
    // Split into lines (keeping the newline), then into words, then hard-split.
    for (const line of text.split(/(?<=\n)/)) {
      const endsPara = line.endsWith("\n");
      const pieces = line.length > maxAtom ? line.split(/(?<= )/) : [line];
      for (const piece of pieces) {
        let rest = piece;
        while (rest.length > maxAtom) {
          let cut = maxAtom;
          const amp = rest.lastIndexOf("&", cut);
          if (amp > cut - 10 && rest.indexOf(";", amp) >= cut) cut = amp; // don't cut an entity
          const code = rest.charCodeAt(cut - 1);
          if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // don't split a surrogate pair
          atoms.push({ html: rest.slice(0, cut), breakScore: 0 });
          rest = rest.slice(cut);
        }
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
      atoms.push({ html: m[0], breakScore: 0 });
    } else if (m[2] === "/") atoms.push({ html: m[0], close: m[3], breakScore: 0 });
    else atoms.push({ html: m[0], open: { name: m[3] ?? "", raw: m[0] }, breakScore: 0 });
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
export function splitHtml(html: string, limit = TELEGRAM_SAFE_LIMIT, countVisible = false): string[] {
  const length = countVisible ? (value: string) => htmlToPlain(value).length : (value: string) => value.length;
  if (length(html) <= limit) return html.trim() ? [html] : [];
  const atoms = sanitizedAtoms(html, Math.max(12, Math.floor(limit / 4)));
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
    if (!pick) {
      const atom = atoms[i] as Atom;
      // An oversized atomic entity keeps its fallback text instead of splitting the entity.
      if (!atom.open && !atom.close && atom.html.startsWith("<tg-")) {
        atoms.splice(i, 1, ...sanitizedAtoms(escapeHtml(htmlToPlain(atom.html)), Math.max(12, Math.floor(limit / 4))));
        continue;
      }
      // Pathological nesting depth: the reopened prefix alone leaves no room.
      pick = { end: i, body: atom.open || atom.close ? "" : atom.html, stack: [...stack] };
    }
    const chunk = prefix + pick.body + closers(pick.stack);
    if (htmlToPlain(chunk).trim()) chunks.push(chunk.trim());
    stack = pick.stack;
    i = pick.end + 1;
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Whale sticker tags

/**
 * Any `<whale-sticker …>` form, including closing tags, HTML-escaped variants
 * (`&lt;whale-sticker id=&quot;s1&quot;/&gt;`) and tags left unclosed at the
 * end of a line. Superset of `<whale-sticker\s+id=["']?(s\d+)["']?\s*\/?>`.
 */
const WHALE_STICKER_TAG_SRC = String.raw`(?:<|&lt;)\s*(?:\/\s*)?whale-sticker\b(?:[^>&\n]|&(?!gt;))*(?:>|&gt;)?`;
/**
 * Shorthand models write instead of the documented tag: `<s125/>`, `<s125>`,
 * `&lt;s125/&gt;`. Needs `s` directly followed by digits and a closed tag, so
 * `<s>strike</s>`, `<span>` and `<sup>` are never touched.
 */
const SHORT_STICKER_TAG_SRC = String.raw`(?:<|&lt;)\s*s\d+\s*(?:\/\s*)?(?:>|&gt;)`;
const STICKER_TAG_RE = new RegExp(`${WHALE_STICKER_TAG_SRC}|${SHORT_STICKER_TAG_SRC}`, "gi");
const WHALE_STICKER_ID_RE = /\bid\s*=\s*(?:["']|&quot;|&#0*39;|&#x0*27;)?\s*(s\d+)\b/i;
const SHORT_STICKER_ID_RE = /^(?:<|&lt;)\s*(s\d+)/i;
/**
 * Text that must never be rewritten: fenced code (``` or ~~~), inline code
 * spans of one or two backticks, and quoted `href` attributes. Scanned with
 * `exec` (not `split`) so the backreference groups do not disturb the parts.
 */
const PROTECTED_RE = /(`{3,}|~{3,})[\s\S]*?\1|(`{1,2})(?!`)[^\n]*?(?<!`)\2(?!`)|\bhref\s*=\s*(?:"[^"\n]*"|'[^'\n]*')/gi;

/** Splits `text` into alternating unprotected / protected parts (even / odd indexes). */
function splitProtected(text: string): string[] {
  const parts: string[] = [];
  let last = 0;
  PROTECTED_RE.lastIndex = 0;
  for (let m = PROTECTED_RE.exec(text); m; m = PROTECTED_RE.exec(text)) {
    if (m[0] === "") {
      PROTECTED_RE.lastIndex++;
      continue;
    }
    parts.push(text.slice(last, m.index), m[0]);
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return parts;
}

/**
 * Removes every whale-sticker tag from model output and returns the sticker
 * ids it referenced, in order. The tags never reach Telegram, whether or not a
 * sticker is sent afterwards. Code (fenced, inline) and `href` attributes are
 * not touched, and whitespace cleanup only applies outside them.
 */
export function extractWhaleStickers(text: string): { text: string; ids: string[] } {
  const ids: string[] = [];
  let found = false;
  const stripped = splitProtected(text)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      const out = part.replace(STICKER_TAG_RE, (tag) => {
        found = true;
        const id = (SHORT_STICKER_ID_RE.exec(tag) ?? WHALE_STICKER_ID_RE.exec(tag))?.[1];
        if (id) ids.push(id.toLowerCase());
        return "";
      });
      return out === part ? part : out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
    })
    .join("");
  if (!found) return { text, ids };
  return { text: stripped.trim(), ids };
}

/** Full pipeline used by the action port: strip sticker tags, sanitize, then split. */
export function prepareHtmlChunks(text: string, limit = TELEGRAM_SAFE_LIMIT): string[] {
  // Defense in depth: sticker tags are stripped here too, so no send path can leak them.
  return splitHtml(sanitizeHtml(extractWhaleStickers(text).text), limit);
}

/** True for Telegram's `400 Bad Request: can't parse ...` markup errors (classic and rich messages). */
export function isParseEntitiesError(err: unknown): boolean {
  const e = err as { error_code?: number; description?: string; message?: string } | null;
  const text = `${e?.description ?? ""} ${e?.message ?? ""}`;
  return e?.error_code === 400 && /can't parse|unsupported (?:start )?tag|can't find end tag|unexpected end tag/i.test(text);
}

// ---------------------------------------------------------------------------
// Rich messages (Bot API `sendRichMessage`)

const PRE_BLOCK_RE = /(<pre\b[^>]*>[\s\S]*?<\/pre>)/i;

/**
 * Wraps sanitized Telegram HTML as a rich message. Rich HTML follows HTML
 * whitespace rules, so line breaks outside `<pre>` become explicit `<br>`.
 */
export function richHtml(html: string): InputRichMessageWithoutUpload {
  const body = html
    .split(PRE_BLOCK_RE)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/\r?\n/g, "<br>")))
    .join("");
  return { html: body };
}

/**
 * Plain text as explicit paragraph blocks: nothing is parsed, so Telegram
 * cannot reject the markup. Blank lines separate paragraphs.
 */
export function richPlain(text: string): InputRichMessageWithoutUpload {
  const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  return {
    blocks: (paragraphs.length ? paragraphs : [text.trim() || "…"]).map((p) => ({ type: "paragraph" as const, text: p })),
  };
}

/** Splits plain text (fallback path) on line boundaries. */
export function splitPlain(text: string, limit = TELEGRAM_SAFE_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.3) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.3) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.3) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
