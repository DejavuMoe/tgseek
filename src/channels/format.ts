/**
 * Converts tgseek's canonical HTML subset into the dialect a channel asks
 * for and chunks it to the channel's message length limit.
 */
import { htmlToPlain, htmlToPlainWithLinks, prepareHtmlChunks, sanitizeHtml, splitHtml, splitPlain, unescapeHtml } from "../format/html";
import type { ChannelCapabilities } from "./types";

interface Frame {
  tag: string;
  out: string;
  href?: string;
  lang?: string;
}

const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^<>]*)?)\/?>/g;

function attr(raw: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(raw);
  const v = m?.[1] ?? m?.[2] ?? m?.[3];
  return v === undefined ? undefined : unescapeHtml(v);
}

/** Wraps inline text in a marker, keeping surrounding whitespace outside it (`** x **` is not bold). */
function wrapInline(text: string, marker: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  const [lead, body, trail] = [m?.[1] ?? "", m?.[2] ?? "", m?.[3] ?? ""];
  return body ? `${lead}${marker}${body}${marker}${trail}` : text;
}

function inlineCode(code: string): string {
  if (!code.includes("`")) return `\`${code}\``;
  const fence = code.includes("``") ? "```" : "``";
  return `${fence} ${code} ${fence}`;
}

function finish(f: Frame): string {
  switch (f.tag) {
    case "b":
      return wrapInline(f.out, "**");
    case "i":
      return wrapInline(f.out, "_");
    case "s":
      return wrapInline(f.out, "~~");
    case "tg-spoiler":
    case "span":
      return wrapInline(f.out, "||");
    case "u":
      // Standard Markdown has no underline: keep the text.
      return f.out;
    case "tg-time":
    case "tg-emoji":
      return f.out;
    case "code":
      return inlineCode(f.out);
    case "pre": {
      const body = f.out.replace(/^\n+|\n+$/g, "");
      return `\n\`\`\`${f.lang ?? ""}\n${body}\n\`\`\`\n`;
    }
    case "a": {
      const text = f.out.trim();
      if (!f.href) return f.out;
      if (!text || text === f.href) return f.href;
      return `[${text.replace(/[[\]]/g, "\\$&")}](${f.href.replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)})`;
    }
    case "blockquote": {
      const body = f.out.replace(/^\n+|\n+$/g, "");
      return `\n${body
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n")}\n`;
    }
    default:
      return f.out;
  }
}

/**
 * Renders tgseek's canonical HTML subset (`<b> <i> <u> <s> <code>
 * <pre><code class="language-…"> <a href> <blockquote> <tg-spoiler>`) as
 * standard Markdown for Discord / Slack / Feishu / Matrix adapters. Input is
 * sanitized first, so unknown tags become text and nesting is always valid;
 * HTML entities are decoded exactly once. Time and emoji entities use their
 * fallback text, and spoilers use the `||…||` convention.
 */
export function renderHtmlToMarkdown(html: string): string {
  const clean = sanitizeHtml(html, { markdown: false });
  const stack: Frame[] = [{ tag: "#root", out: "" }];
  const top = () => stack[stack.length - 1] as Frame;
  let last = 0;
  for (const m of clean.matchAll(TAG_RE)) {
    if (m.index > last) top().out += unescapeHtml(clean.slice(last, m.index));
    last = m.index + m[0].length;
    const closing = m[1] === "/";
    const tag = (m[2] ?? "").toLowerCase();
    if (!closing) {
      if (tag === "code" && top().tag === "pre") {
        top().lang = attr(m[3] ?? "", "class")?.replace(/^language-/, "") || top().lang;
        continue; // the <pre> frame collects the code body
      }
      stack.push({ tag, out: "", href: tag === "a" ? attr(m[3] ?? "", "href") : undefined });
      continue;
    }
    if (tag === "code" && top().tag === "pre") continue;
    const idx = stack.map((f) => f.tag).lastIndexOf(tag);
    if (idx <= 0) continue;
    while (stack.length - 1 >= idx) {
      const f = stack.pop() as Frame;
      top().out += finish(f);
    }
  }
  if (last < clean.length) top().out += unescapeHtml(clean.slice(last));
  while (stack.length > 1) {
    const f = stack.pop() as Frame;
    top().out += finish(f);
  }
  return top().out.replace(/\n{3,}/g, "\n\n").trim();
}

const FENCE_LINE_RE = /^```(\S*)\s*$/;

/**
 * Splits Markdown on paragraph/line/word boundaries; a fenced code block cut
 * in two is closed at the end of one chunk and reopened in the next, so every
 * chunk renders on its own.
 */
export function splitMarkdown(md: string, maxLength: number): string[] {
  const reserve = 24; // room for a reopened fence (with language) and its closer
  const budget = Math.max(16, maxLength - reserve);
  const out: string[] = [];
  let carryLang: string | null = null;
  for (const raw of splitPlain(md, budget)) {
    let chunk = carryLang !== null ? `\`\`\`${carryLang}\n${raw}` : raw;
    let open: string | null = null;
    for (const line of chunk.split("\n")) {
      const f = FENCE_LINE_RE.exec(line.trim());
      if (f) open = open === null ? (f[1] ?? "") : null;
    }
    if (open !== null) chunk += "\n```";
    carryLang = open;
    out.push(chunk.length > maxLength ? chunk.slice(0, maxLength) : chunk);
  }
  return out;
}

/**
 * Prepares tgseek's canonical HTML for a platform: HTML platforms get the
 * sanitized subset, split with balanced tags; Markdown platforms get a
 * converted, fence-safe split; plain platforms get tag-free text in which a
 * web link keeps its address. Empty input yields no chunks.
 */
export function formatOutboundChunks(
  html: string,
  format: ChannelCapabilities["richFormat"],
  maxLength: number,
  /** `markdown: false` when `html` is already compiled HTML (no Markdown left to convert). */
  opts: { markdown?: boolean } = {},
): string[] {
  if (!Number.isFinite(maxLength) || maxLength < 32) throw new Error(`maxLength too small: ${maxLength}`);
  switch (format) {
    case "html":
      return opts.markdown === false ? splitHtml(sanitizeHtml(html, opts), maxLength) : prepareHtmlChunks(html, maxLength);
    case "markdown": {
      const md = renderHtmlToMarkdown(sanitizeHtml(html, opts));
      return md ? splitMarkdown(md, maxLength) : [];
    }
    case "plain":
      return splitPlain(htmlToPlainWithLinks(sanitizeHtml(html, opts)), maxLength);
  }
}
