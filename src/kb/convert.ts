/**
 * Pure document → Markdown conversion for the knowledge base.
 *
 * No file system, network, model or database access. Handles Markdown, plain text, HTML, CSV/TSV,
 * JSON/JSONL and DOCX. PDF is recognised by `detectKind` only; a model converts it elsewhere.
 */
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { decodeEntities } from "../web/extract";
import { stripClosingHashes, trailingSpace, trimLineEnds } from "./scan";

export const KB_IMPORT_KINDS = ["markdown", "text", "html", "csv", "json", "docx", "pdf"] as const;
export type KbImportKind = (typeof KB_IMPORT_KINDS)[number];

/** Largest accepted input. */
export const KB_IMPORT_MAX_BYTES = 8 * 1024 * 1024;
/** Largest produced Markdown, in UTF-8 bytes. */
export const KB_MARKDOWN_MAX_BYTES = 1024 * 1024;

const CSV_TABLE_ROWS = 50;
const CSV_MAX_ROWS = 20_000;
const MAX_LINE = 2000;
const ZIP_ENTRY_MAX = 32 * 1024 * 1024;

export class KbConvertError extends Error {
  constructor(
    readonly code: "KB_UNSUPPORTED" | "KB_EMPTY" | "KB_TOO_LARGE" | "KB_MALFORMED",
    message: string,
  ) {
    super(message);
    this.name = "KbConvertError";
  }
}

export interface ConvertInput {
  bytes: Uint8Array;
  kind: Exclude<KbImportKind, "pdf">;
  filename?: string;
  /** For HTML: the page address, used for the title fallback and relative links. */
  url?: string;
}

export interface ConvertedDocument {
  markdown: string;
  /** Best title found (first heading, HTML <title>, DOCX title, else the file name without extension, else ""). */
  title: string;
}

// ---------------------------------------------------------------------------
// Kind detection
// ---------------------------------------------------------------------------

const EXT_KINDS: Record<string, KbImportKind> = {
  md: "markdown",
  markdown: "markdown",
  mdown: "markdown",
  txt: "text",
  text: "text",
  log: "text",
  html: "html",
  htm: "html",
  xhtml: "html",
  csv: "csv",
  tsv: "csv",
  json: "json",
  jsonl: "json",
  ndjson: "json",
  docx: "docx",
  pdf: "pdf",
};

const MIME_KINDS: Record<string, KbImportKind> = {
  "text/markdown": "markdown",
  "text/x-markdown": "markdown",
  "text/html": "html",
  "application/xhtml+xml": "html",
  "text/csv": "csv",
  "application/csv": "csv",
  "text/tab-separated-values": "csv",
  "application/json": "json",
  "text/json": "json",
  "application/x-ndjson": "json",
  "application/jsonl": "json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/pdf": "pdf",
};

function extensionOf(filename: string | undefined): string {
  const base = (filename ?? "").split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Decides the kind from the file name and MIME type (MIME wins when it is specific; `application/octet-stream` falls back to the extension). Returns null for an unsupported file. */
export function detectKind(filename: string | undefined, mime: string | undefined): KbImportKind | null {
  const type = (mime ?? "").split(";")[0]!.trim().toLowerCase();
  const byMime = MIME_KINDS[type];
  if (byMime) return byMime;
  const byExt = EXT_KINDS[extensionOf(filename)];
  if (byExt) return byExt;
  if (type === "text/plain") return "text";
  return null;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface Block {
  t: string;
  /** List lines of consecutive blocks are joined by a single newline. */
  list: boolean;
  /** Starts a new list: separated from a previous list by a blank line. */
  first?: boolean;
}

function joinBlocks(blocks: Block[]): string {
  let out = "";
  blocks.forEach((b, i) => {
    if (i > 0) out += blocks[i - 1]!.list && b.list && !b.first ? "\n" : "\n\n";
    out += b.t;
  });
  return out;
}

function decodeUtf8(bytes: Uint8Array, strict: boolean): string {
  try {
    return new TextDecoder("utf-8", { fatal: strict }).decode(bytes);
  } catch {
    throw new KbConvertError("KB_MALFORMED", "The file is not valid UTF-8 text.");
  }
}

function stem(filename: string | undefined): string {
  const base = (filename ?? "").split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).trim();
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function escapeCell(s: string): string {
  // Split first, then trim each piece: a pattern with spaces on both sides of the break is quadratic in a run of spaces.
  return s
    .replace(/\|/g, "\\|")
    .split(/\r\n|\r|\n/)
    .map((part) => part.trim())
    .join("<br>")
    .trim();
}

function tableLines(header: string[], rows: string[][]): string {
  const width = Math.max(header.length, ...rows.map((r) => r.length), 1);
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => escapeCell(r[i] ?? ""));
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(pad(header)), line(Array.from({ length: width }, () => "---")), ...rows.map((r) => line(pad(r)))].join("\n");
}

/** Tables of at most 50 data rows, each repeating the header and preceded by a `Rows a–b` line. */
function chunkedTables(header: string[], rows: string[][]): Block[] {
  if (rows.length === 0) return [{ t: tableLines(header, []), list: false }];
  const blocks: Block[] = [];
  for (let i = 0; i < rows.length; i += CSV_TABLE_ROWS) {
    const part = rows.slice(i, i + CSV_TABLE_ROWS);
    blocks.push({ t: `Rows ${i + 1}–${i + part.length}`, list: false });
    blocks.push({ t: tableLines(header, part), list: false });
  }
  return blocks;
}

function finish(markdown: string, title: string): ConvertedDocument {
  const text = markdown.replace(/\r\n?/g, "\n").trim();
  if (text === "") throw new KbConvertError("KB_EMPTY", "The document has no text content.");
  if (Buffer.byteLength(text, "utf8") > KB_MARKDOWN_MAX_BYTES) {
    throw new KbConvertError("KB_TOO_LARGE", `The converted Markdown exceeds ${KB_MARKDOWN_MAX_BYTES} bytes.`);
  }
  return { markdown: `${text}\n`, title };
}

/** First ATX heading outside fenced code. */
function firstHeading(markdown: string): string {
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === null) fence = f[1]![0]!;
      else if (f[1]![0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = /^ {0,3}#{1,6}[ \t]+([^\n]+)$/.exec(line);
    const title = m ? oneLine(stripClosingHashes(m[1]!)) : "";
    if (title) return title;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Converts one document. Throws `KbConvertError`; never returns empty Markdown. PDF is not handled here (a model converts it elsewhere): passing kind "pdf" is a type error, and `detectKind` is the only place that knows the word. */
export function convertToMarkdown(input: ConvertInput): ConvertedDocument {
  const { bytes } = input;
  if (bytes.length > KB_IMPORT_MAX_BYTES) {
    throw new KbConvertError("KB_TOO_LARGE", `The file exceeds ${KB_IMPORT_MAX_BYTES} bytes.`);
  }
  if (bytes.length === 0) throw new KbConvertError("KB_EMPTY", "The file is empty.");
  const name = stem(input.filename);
  switch (input.kind) {
    case "markdown":
    case "text": {
      const text = decodeUtf8(bytes, true);
      if (text.includes("\0")) throw new KbConvertError("KB_MALFORMED", "The file contains binary data.");
      const md = text.replace(/\r\n?/g, "\n");
      return finish(md, firstHeading(md) || name);
    }
    case "html":
      return convertHtml(decodeUtf8(bytes, false), input.url, name);
    case "csv":
      return convertCsv(decodeUtf8(bytes, true), input.filename, name);
    case "json":
      return convertJson(decodeUtf8(bytes, true), name);
    case "docx":
      return convertDocx(bytes, name);
    default:
      throw new KbConvertError("KB_UNSUPPORTED", "This file type cannot be converted here.");
  }
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const DROP_RE =
  /<!--[\s\S]*?(?:-->|$)|<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)|<(noscript|template|svg|nav|footer|aside|form|head|title)\b[\s\S]*?<\/\2\s*>/gi;
const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>/g;
const BLOCKISH = new Set([
  "p", "div", "section", "article", "main", "header", "figure", "figcaption", "blockquote",
  "dl", "dt", "dd", "address", "details", "summary", "fieldset", "center", "body", "html",
]);

function htmlAttr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "") : null;
}

function resolveHref(href: string, base: string | undefined): string | null {
  const h = href.trim();
  if (h === "" || /^(?:javascript|data|vbscript):/i.test(h.replace(/[\u0000- ]/g, ""))) return null;
  if (!base) return h;
  try {
    return new URL(h, base).href;
  } catch {
    return h;
  }
}

function fenced(code: string, lang: string): string {
  let fence = "```";
  while (code.includes(fence)) fence += "`";
  return `${fence}${lang}\n${code.replace(/\n+$/, "")}\n${fence}`;
}

function htmlToMarkdown(source: string, base: string | undefined): { markdown: string; h1: string } {
  let html = source.replace(DROP_RE, "");
  const mains = [...html.matchAll(/<main\b/gi)];
  const articles = [...html.matchAll(/<article\b/gi)];
  const region = mains.length === 1 ? mains[0]! : articles.length === 1 ? articles[0]! : null;
  if (region) {
    const tag = mains.length === 1 ? "main" : "article";
    const rest = html.slice(region.index);
    const end = new RegExp(`</${tag}\\s*>`, "i").exec(rest);
    html = end ? rest.slice(0, end.index) : rest;
  }

  const blocks: Block[] = [];
  let h1 = "";
  let cur = "";
  let heading = 0;
  let prefix: string | null = null;
  let listStart = false;
  const lists: { ordered: boolean; n: number }[] = [];
  const marks: string[] = [];
  let markOpenAt = -1;
  let linkStart = -1;
  let linkHref = "";
  let inPre = false;
  let pre = "";
  let preLang = "";
  let tableDepth = 0;
  let rows: string[][] = [];
  let row: string[] | null = null;
  let cellOpen = false;

  const flushPara = () => {
    linkStart = -1;
    marks.length = 0;
    const text = trimLineEnds(cur).replace(/\n[ \t]+/g, "\n").replace(/\u0001/g, "  ").trim();
    cur = "";
    if (text === "") return;
    if (prefix !== null) {
      blocks.push({ t: prefix + text.replace(/\n/g, `\n${" ".repeat(prefix.length)}`), list: true, first: listStart });
      prefix = null;
      listStart = false;
    } else blocks.push({ t: text, list: false });
  };
  const breakBlock = () => {
    if (tableDepth > 0 || heading > 0) cur += " ";
    else flushPara();
  };
  const addText = (raw: string) => {
    const t = decodeEntities(raw);
    if (inPre) {
      pre += t;
      return;
    }
    let s = t.replace(/\s+/g, " ");
    if (s === "") return;
    if (s.startsWith(" ") && (cur === "" || cur.endsWith(" ") || cur.endsWith("\n") || cur.length === markOpenAt)) s = s.slice(1);
    cur += s;
  };
  const openMark = (m: string) => {
    cur += m;
    marks.push(m);
    markOpenAt = cur.length;
  };
  const closeMark = () => {
    const m = marks.pop();
    if (!m) return;
    if (cur.endsWith(m)) cur = cur.slice(0, -m.length);
    else {
      const ws = cur.slice(cur.length - trailingSpace(cur));
      cur = cur.slice(0, cur.length - ws.length) + m + ws;
    }
  };
  const finishCell = () => {
    if (!cellOpen) return;
    row ??= [];
    row.push(cur.trim());
    cur = "";
    cellOpen = false;
  };
  const finishRow = () => {
    if (row && row.some((c) => c !== "")) rows.push(row);
    row = null;
  };
  const emitTable = () => {
    finishCell();
    finishRow();
    cur = "";
    if (rows.length > 0) blocks.push({ t: tableLines(rows[0]!, rows.slice(1)), list: false });
    rows = [];
  };
  const emitPre = () => {
    if (pre.trim() !== "") blocks.push({ t: fenced(pre.replace(/\r\n?/g, "\n"), preLang), list: false });
    inPre = false;
    pre = "";
    preLang = "";
  };

  let last = 0;
  TAG_RE.lastIndex = 0;
  for (let m = TAG_RE.exec(html); m !== null; m = TAG_RE.exec(html)) {
    if (m.index > last) addText(html.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] === undefined) continue;
    const closing = m[1] === "/";
    const name = m[2].toLowerCase();
    const attrs = m[3] ?? "";

    if (inPre) {
      if (name === "pre" && closing) emitPre();
      else if (name === "br") pre += "\n";
      else if (name === "code" && !closing && preLang === "") {
        preLang = /language-([\w+#.-]+)/i.exec(htmlAttr(attrs, "class") ?? "")?.[1] ?? "";
      }
      continue;
    }

    if (/^h[1-6]$/.test(name)) {
      if (!closing) {
        breakBlock();
        heading = Number(name[1]);
      } else if (heading > 0) {
        const text = oneLine(cur);
        cur = "";
        if (text !== "") {
          blocks.push({ t: `${"#".repeat(heading)} ${text}`, list: false });
          if (heading === 1 && h1 === "") h1 = text.replace(/[*`]/g, "");
        }
        heading = 0;
        marks.length = 0;
        linkStart = -1;
      }
    } else if (name === "br") {
      cur += tableDepth > 0 || heading > 0 ? " " : "\u0001\n";
    } else if (name === "hr") {
      breakBlock();
    } else if (name === "pre") {
      if (!closing) {
        breakBlock();
        inPre = true;
        pre = "";
        preLang = /language-([\w+#.-]+)/i.exec(htmlAttr(attrs, "class") ?? "")?.[1] ?? "";
      }
    } else if (name === "ul" || name === "ol") {
      breakBlock();
      if (!closing) lists.push({ ordered: name === "ol", n: 0 });
      else {
        lists.pop();
        prefix = null;
      }
    } else if (name === "li") {
      breakBlock();
      if (!closing) {
        const top = lists[lists.length - 1];
        if (top) top.n++;
        if (lists.length === 1 && top?.n === 1) listStart = true;
        const indent = "  ".repeat(Math.max(0, lists.length - 1));
        prefix = tableDepth > 0 ? null : `${indent}${top?.ordered ? `${top.n}. ` : "- "}`;
      } else prefix = null;
    } else if (name === "table") {
      if (!closing) {
        if (tableDepth === 0) {
          breakBlock();
          rows = [];
          row = null;
          cellOpen = false;
        }
        tableDepth++;
      } else if (tableDepth > 0) {
        tableDepth--;
        if (tableDepth === 0) emitTable();
      }
    } else if (name === "tr" && tableDepth === 1) {
      finishCell();
      finishRow();
      if (!closing) row = [];
    } else if ((name === "td" || name === "th") && tableDepth === 1) {
      finishCell();
      if (!closing) {
        cellOpen = true;
        cur = "";
      }
    } else if (name === "a") {
      if (!closing) {
        const href = htmlAttr(attrs, "href");
        const resolved = href === null ? null : resolveHref(href, base);
        if (resolved && linkStart < 0) {
          linkStart = cur.length;
          linkHref = resolved;
        }
      } else if (linkStart >= 0) {
        const text = cur.slice(linkStart);
        if (text.trim() === "") cur = cur.slice(0, linkStart);
        else {
          const lead = /^\s*/.exec(text)![0];
          const trail = text.slice(text.length - trailingSpace(text));
          const core = text.trim().replace(/([[\]])/g, "\\$1");
          cur = `${cur.slice(0, linkStart)}${lead}[${core}](${linkHref.replace(/\)/g, "%29").replace(/ /g, "%20")})${trail}`;
        }
        linkStart = -1;
      }
    } else if (name === "strong" || name === "b") {
      if (!closing) openMark("**");
      else closeMark();
    } else if (name === "em" || name === "i") {
      if (!closing) openMark("*");
      else closeMark();
    } else if (name === "code") {
      if (!closing) openMark("`");
      else closeMark();
    } else if (BLOCKISH.has(name)) {
      breakBlock();
    }
  }
  if (last < html.length) addText(html.slice(last));

  if (inPre) emitPre();
  if (tableDepth > 0) emitTable();
  if (heading > 0) {
    const text = oneLine(cur);
    cur = "";
    if (text) blocks.push({ t: `${"#".repeat(heading)} ${text}`, list: false });
  }
  flushPara();
  return { markdown: joinBlocks(blocks), h1 };
}

function convertHtml(html: string, url: string | undefined, name: string): ConvertedDocument {
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const pageTitle = titleTag ? oneLine(decodeEntities(titleTag[1]!.replace(/<[^>]*>/g, ""))) : "";
  const { markdown, h1 } = htmlToMarkdown(html, url);
  let host = "";
  if (url) {
    try {
      host = new URL(url).hostname;
    } catch {
      host = "";
    }
  }
  return finish(markdown, pageTitle || h1 || name || host);
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

function detectDelimiter(text: string, filename: string | undefined): string {
  let inQ = false;
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') inQ = !inQ;
    else if (!inQ && (c === "\n" || c === "\r")) break;
    else if (!inQ && c in counts) counts[c]!++;
  }
  if (extensionOf(filename) === "tsv" && counts["\t"]! > 0) return "\t";
  let best = ",";
  for (const d of [",", ";", "\t"]) if (counts[d]! > counts[best]!) best = d;
  return best;
}

function parseDelimited(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQ = false;
  const push = () => {
    if (!(row.length === 1 && row[0]!.trim() === "")) {
      rows.push(row);
      if (rows.length > CSV_MAX_ROWS + 1) {
        throw new KbConvertError("KB_TOO_LARGE", `The table has more than ${CSV_MAX_ROWS} rows.`);
      }
    }
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQ = false;
      } else field += c;
    } else if (c === '"' && field === "") inQ = true;
    else if (c === delim) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      push();
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    push();
  }
  return rows;
}

function convertCsv(text: string, filename: string | undefined, name: string): ConvertedDocument {
  const rows = parseDelimited(text, detectDelimiter(text, filename));
  if (rows.length === 0) throw new KbConvertError("KB_EMPTY", "The table is empty.");
  const blocks: Block[] = [{ t: `# ${name || "Data"}`, list: false }, ...chunkedTables(rows[0]!, rows.slice(1))];
  return finish(joinBlocks(blocks), name);
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const isObj = (v: Json): v is { [k: string]: Json } => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: Json): boolean => v === null || typeof v !== "object";
const scalarText = (v: Json): string => (typeof v === "string" ? v : String(v));

function wrapText(s: string, max = 1500): string[] {
  const out: string[] = [];
  for (const raw of s.split(/\r?\n/)) {
    let line = raw.trim();
    while (line.length > max) {
      let cut = line.lastIndexOf(" ", max);
      if (cut < max / 2) {
        cut = max;
        const code = line.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut--;
      }
      out.push(line.slice(0, cut).trim());
      line = line.slice(cut).trim();
    }
    if (line !== "") out.push(line);
  }
  return out;
}

const keyText = (k: string): string => oneLine(k).slice(0, 200) || "(empty)";

function listLines(value: Json, indent: string, key: string | null, depth: number): string[] {
  if (depth > 20) {
    const flat = wrapText(JSON.stringify(value).slice(0, 500));
    return [`${indent}- ${key === null ? "" : `${key}: `}${flat.join(" ")}`];
  }
  if (isScalar(value)) {
    const lines = wrapText(scalarText(value));
    const head = key === null ? "" : `${key}:`;
    if (lines.length === 0) return [`${indent}- ${head}`.trimEnd()];
    const first = `${indent}- ${head}${head ? " " : ""}${lines[0]}`;
    return [first, ...lines.slice(1).map((l) => `${indent}  ${l}`)];
  }
  const label = key ?? (Array.isArray(value) ? "items" : "object");
  const entries: [string, Json][] = Array.isArray(value)
    ? value.map((v, i) => [`[${i}]`, v] as [string, Json])
    : Object.entries(value as { [k: string]: Json }).map(([k, v]) => [keyText(k), v] as [string, Json]);
  if (entries.length === 0) return [`${indent}- ${label}: ${Array.isArray(value) ? "[]" : "{}"}`];
  const out = [`${indent}- ${label}:`];
  for (const [k, v] of entries) {
    out.push(...listLines(v, `${indent}  `, Array.isArray(value) && isScalar(v) ? null : k, depth + 1));
  }
  return out;
}

function renderObject(obj: { [k: string]: Json }, depth: number, blocks: Block[]): void {
  for (const [rawKey, v] of Object.entries(obj)) {
    const key = keyText(rawKey);
    if (isObj(v) && depth <= 3 && Object.keys(v).length > 0) {
      blocks.push({ t: `${"#".repeat(depth + 1)} ${key}`, list: false });
      renderObject(v, depth + 1, blocks);
    } else blocks.push({ t: listLines(v, "", key, 0).join("\n"), list: true });
  }
}

function flatTable(value: Json): { header: string[]; rows: string[][] } | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const el of value) {
    if (!isObj(el)) return null;
    for (const [k, v] of Object.entries(el)) {
      if (!isScalar(v)) return null;
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  if (keys.length === 0) return null;
  if (value.length > CSV_MAX_ROWS) throw new KbConvertError("KB_TOO_LARGE", `The table has more than ${CSV_MAX_ROWS} rows.`);
  const rows = (value as { [k: string]: Json }[]).map((el) => keys.map((k) => (Object.hasOwn(el, k) && el[k] !== null ? scalarText(el[k]!) : "")));
  return { header: keys, rows };
}

function parseJson(text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
    if (lines.length > 1) {
      try {
        return lines.map((l) => JSON.parse(l) as Json);
      } catch {
        // fall through
      }
    }
    throw new KbConvertError("KB_MALFORMED", "The file is not valid JSON or JSON Lines.");
  }
}

function convertJson(text: string, name: string): ConvertedDocument {
  const value = parseJson(text);
  const blocks: Block[] = [{ t: `# ${name || "Data"}`, list: false }];
  const table = flatTable(value);
  if (table) blocks.push(...chunkedTables(table.header, table.rows));
  else if (isObj(value)) {
    if (Object.keys(value).length === 0) throw new KbConvertError("KB_EMPTY", "The JSON object is empty.");
    renderObject(value, 1, blocks);
  } else if (Array.isArray(value)) {
    if (value.length === 0) throw new KbConvertError("KB_EMPTY", "The JSON array is empty.");
    blocks.push({ t: listLines(value, "", null, 0).join("\n"), list: true });
  } else {
    for (const para of wrapText(scalarText(value))) blocks.push({ t: para, list: false });
  }
  return finish(joinBlocks(blocks), name);
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

/** Reads one entry of a ZIP archive (stored or deflate; no encryption, no ZIP64). Returns null when absent. */
function readZipEntry(bytes: Uint8Array, wanted: string): Buffer | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bad = (why: string) => new KbConvertError("KB_MALFORMED", `Not a valid DOCX file (${why}).`);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad("no end of central directory");
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw bad("ZIP64 is not supported");
  if (cdOffset + cdSize > eocd) throw bad("central directory out of range");

  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad("broken central directory");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > buf.length) throw bad("broken central directory");
    const entryName = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (entryName !== wanted) continue;

    if (flags & 1 || method === 99) throw bad("encrypted entry");
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) throw bad("ZIP64 is not supported");
    if (usize > ZIP_ENTRY_MAX) throw new KbConvertError("KB_TOO_LARGE", "A document part is too large to read.");
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw bad("broken local header");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + csize > buf.length) throw bad("truncated entry");
    const raw = buf.subarray(start, start + csize);
    if (method === 0) return raw;
    if (method !== 8) throw bad(`unsupported compression method ${method}`);
    try {
      return inflateRawSync(raw, { maxOutputLength: ZIP_ENTRY_MAX });
    } catch (e) {
      if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
        throw new KbConvertError("KB_TOO_LARGE", "A document part is too large to read.");
      }
      throw bad("corrupt compressed data");
    }
  }
  return null;
}

function xmlAttr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : null;
}

const XML_TOKEN = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>|<!\[CDATA\[([\s\S]*?)\]\]>|<[!?][^>]*>|([^<]+)/g;

function docxToMarkdown(xml: string): { markdown: string; firstHeading: string } {
  const blocks: Block[] = [];
  let heading = "";

  let inP = false;
  let style = 0;
  let isList = false;
  let ilvl = 0;
  let par = "";
  let plain = "";

  let inRun = false;
  let bold = false;
  let italic = false;
  let runText = "";
  let inT = false;
  let preserve = false;

  let tblDepth = 0;
  let rows: string[][] = [];
  let row: string[] | null = null;
  let cell: string[] | null = null;

  const on = (attrs: string): boolean => {
    const v = xmlAttr(attrs, "w:val");
    return v === null || !/^(?:0|false|off)$/i.test(v);
  };
  const endRun = () => {
    if (!inRun) return;
    inRun = false;
    plain += runText;
    if (runText.trim() !== "" && (bold || italic)) {
      const lead = /^\s*/.exec(runText)![0];
      const trail = runText.slice(runText.length - trailingSpace(runText));
      const mark = `${bold ? "**" : ""}${italic ? "*" : ""}`;
      const core = runText.trim();
      par += `${lead}${mark}${core}${[...mark].reverse().join("")}${trail}`;
    } else par += runText;
    runText = "";
  };
  const endPara = () => {
    if (!inP) return;
    endRun();
    inP = false;
    const text = trimLineEnds(par).trim();
    const flat = oneLine(plain);
    par = "";
    plain = "";
    if (tblDepth > 0) {
      if (cell && text !== "") cell.push(text);
      return;
    }
    if (flat === "") return;
    if (style > 0) {
      blocks.push({ t: `${"#".repeat(style)} ${flat}`, list: false });
      if (heading === "") heading = flat;
    } else if (isList) {
      blocks.push({ t: `${"  ".repeat(Math.min(ilvl, 8))}- ${oneLine(text)}`, list: true });
    } else blocks.push({ t: text.replace(/\n/g, "  \n"), list: false });
  };

  const open = (name: string, attrs: string) => {
    switch (name) {
      case "w:p":
        endPara();
        inP = true;
        style = 0;
        isList = false;
        ilvl = 0;
        par = "";
        plain = "";
        break;
      case "w:pStyle": {
        const id = xmlAttr(attrs, "w:val") ?? "";
        const h = /^Heading([1-6])$/i.exec(id);
        style = h ? Number(h[1]) : /^Title$/i.test(id) ? 1 : 0;
        break;
      }
      case "w:numPr":
        isList = true;
        break;
      case "w:ilvl":
        ilvl = Number(xmlAttr(attrs, "w:val")) || 0;
        break;
      case "w:numId":
        if (xmlAttr(attrs, "w:val") === "0") isList = false;
        break;
      case "w:r":
        endRun();
        inRun = true;
        bold = false;
        italic = false;
        runText = "";
        break;
      case "w:b":
        if (inRun) bold = on(attrs);
        break;
      case "w:i":
        if (inRun) italic = on(attrs);
        break;
      case "w:t":
        inT = true;
        preserve = xmlAttr(attrs, "xml:space") === "preserve";
        break;
      case "w:tab":
        if (inRun) runText += "\t";
        break;
      case "w:br":
      case "w:cr":
        if (inRun && xmlAttr(attrs, "w:type") !== "page") runText += "\n";
        break;
      case "w:tbl":
        endPara();
        if (tblDepth === 0) rows = [];
        tblDepth++;
        break;
      case "w:tr":
        if (tblDepth === 1) row = [];
        break;
      case "w:tc":
        if (tblDepth === 1) cell = [];
        break;
    }
  };
  const close = (name: string) => {
    switch (name) {
      case "w:t":
        inT = false;
        break;
      case "w:r":
        endRun();
        break;
      case "w:p":
        endPara();
        break;
      case "w:tc":
        if (tblDepth === 1 && cell && row) {
          row.push(cell.join("\n"));
          cell = null;
        }
        break;
      case "w:tr":
        if (tblDepth === 1 && row) {
          if (row.some((c) => c !== "")) rows.push(row);
          row = null;
        }
        break;
      case "w:tbl":
        endPara();
        if (tblDepth > 0) tblDepth--;
        if (tblDepth === 0 && rows.length > 0) {
          blocks.push({ t: tableLines(rows[0]!, rows.slice(1)), list: false });
          rows = [];
        }
        break;
    }
  };

  XML_TOKEN.lastIndex = 0;
  for (let m = XML_TOKEN.exec(xml); m !== null; m = XML_TOKEN.exec(xml)) {
    if (m[2] !== undefined) {
      const closing = m[1] === "/";
      if (closing) close(m[2]);
      else {
        open(m[2], m[3] ?? "");
        if (m[4] === "/") close(m[2]);
      }
    } else if (inT && inRun) {
      const raw = m[5] ?? decodeEntities(m[6] ?? "");
      runText += preserve ? raw : raw.trim();
    }
  }
  endPara();
  return { markdown: joinBlocks(blocks), firstHeading: heading };
}

function convertDocx(bytes: Uint8Array, name: string): ConvertedDocument {
  const doc = readZipEntry(bytes, "word/document.xml");
  if (!doc) throw new KbConvertError("KB_MALFORMED", "Not a valid DOCX file (word/document.xml is missing).");
  const { markdown, firstHeading: h } = docxToMarkdown(doc.toString("utf8"));
  let coreTitle = "";
  try {
    const core = readZipEntry(bytes, "docProps/core.xml");
    const m = core ? /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title\s*>/.exec(core.toString("utf8")) : null;
    coreTitle = m ? oneLine(decodeEntities(m[1]!)) : "";
  } catch {
    coreTitle = "";
  }
  return finish(markdown, coreTitle || h || name);
}

// ---------------------------------------------------------------------------
// Frontmatter and paths
// ---------------------------------------------------------------------------

function fmValue(v: string): string {
  const s = oneLine(v);
  return /[:#]/.test(s) || /^["']|["']$/.test(s) ? `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : s;
}

/** Adds or replaces the leading frontmatter block with `title`, `source`, `source_kind`, `imported_at` (ISO date) and returns the document. Values are single-line and quoted when they contain `:` or `#`. */
export function withSourceFrontmatter(
  markdown: string,
  meta: { title?: string; source?: string; sourceKind: string; importedAt: number },
): string {
  const text = markdown.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const body = text.replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/, "").replace(/^\n+/, "");
  const lines = ["---"];
  const title = oneLine(meta.title ?? "");
  const source = oneLine(meta.source ?? "");
  if (title) lines.push(`title: ${fmValue(title)}`);
  if (source) lines.push(`source: ${fmValue(source)}`);
  lines.push(`source_kind: ${fmValue(meta.sourceKind)}`);
  const at = new Date(meta.importedAt);
  lines.push(`imported_at: ${Number.isNaN(at.getTime()) ? "1970-01-01" : at.toISOString().slice(0, 10)}`);
  lines.push("---");
  return `${lines.join("\n")}\n\n${body}`;
}

/** A safe relative knowledge-base path for an imported file: `imports/<slug>.md`. Lower-case ASCII letters, digits and `-`; CJK and other letters are kept as they are; no dots other than the extension, no leading/trailing `-`, at most 80 characters before `.md`; falls back to `imports/document-<8 hex of sha256(bytes)>.md` when nothing usable remains. */
export function importPathFor(name: string | undefined, bytes: Uint8Array): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  const noExt = base.replace(/\.[A-Za-z0-9]{1,8}$/, "");
  let slug = noExt
    .normalize("NFC")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  slug = Array.from(slug).slice(0, 80).join("").replace(/-+$/g, "");
  if (slug === "") slug = `document-${createHash("sha256").update(bytes).digest("hex").slice(0, 8)}`;
  return `imports/${slug}.md`;
}
