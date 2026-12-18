/**
 * Dependency-free extraction of feeds (RSS 2.0 / RSS 1.0 / Atom) and article
 * text from HTML. Good enough for summarizing and pushing; not a full parser.
 */

export interface FeedItem {
  /** Stable identity used for de-duplication (guid / id / link). */
  id: string;
  title: string;
  link: string;
  published?: string;
  summary: string;
}

export interface ParsedFeed {
  title: string;
  items: FeedItem[];
}

export interface ParsedArticle {
  title: string;
  description: string;
  text: string;
  clipped: boolean;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
  deg: "°",
  yen: "¥",
  euro: "€",
  pound: "£",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? m;
  });
}

function stripCdata(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

const BLOCK_TAGS = /<\/?(?:p|div|section|article|header|footer|main|aside|nav|li|ul|ol|tr|table|h[1-6]|blockquote|pre|figure|figcaption|dl|dt|dd)\b[^>]*>/gi;

/** HTML fragment → readable plain text (block tags become line breaks). */
export function htmlToText(html: string): string {
  const text = stripCdata(html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|form|button|select)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(BLOCK_TAGS, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/\r/g, "")
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Plain-text field (title, id): CDATA is literal text, anything else is flattened HTML. */
function textOf(raw: string | null): string {
  if (!raw) return "";
  if (raw.includes("<![CDATA[")) return decodeEntities(stripCdata(raw)).replace(/\s+/g, " ").trim();
  return htmlToText(raw).replace(/\s+/g, " ");
}

function firstTag(xml: string, names: string[]): string | null {
  for (const name of names) {
    const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
    const m = re.exec(xml);
    if (m?.[1] !== undefined) return m[1];
  }
  return null;
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "") : null;
}

function absolutize(link: string, base: string): string {
  try {
    return new URL(link, base).toString();
  } catch {
    return link;
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function atomLink(entry: string): string | null {
  const links = [...entry.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const alternate = links.find((l) => {
    const rel = attr(l, "rel");
    return !rel || rel === "alternate";
  });
  return attr(alternate ?? links[0] ?? "", "href");
}

/** Parses RSS 2.0, RSS 1.0 (RDF) or Atom. Returns null when the document is not a feed. */
export function parseFeed(xml: string, baseUrl: string, maxItems = 30): ParsedFeed | null {
  const head = xml.slice(0, 2000).toLowerCase();
  const isAtom = /<feed[\s>]/.test(head);
  const isRss = /<rss[\s>]/.test(head) || /<rdf:rdf[\s>]/.test(head) || /<channel[\s>]/.test(head);
  if (!isAtom && !isRss) return null;

  const blocks = [...xml.matchAll(isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const feedTitleSource = isAtom ? xml.replace(/<entry\b[\s\S]*?<\/entry>/gi, "") : (firstTag(xml, ["channel"]) ?? xml).replace(/<item\b[\s\S]*?<\/item>/gi, "");
  const title = textOf(firstTag(feedTitleSource, ["title"]));

  const items: FeedItem[] = [];
  for (const block of blocks.slice(0, maxItems)) {
    const itemTitle = textOf(firstTag(block, ["title"]));
    let link = isAtom ? (atomLink(block) ?? "") : textOf(firstTag(block, ["link"]));
    if (!link && !isAtom) {
      const guid = firstTag(block, ["guid"]);
      if (guid && /^https?:/i.test(guid.trim())) link = guid.trim();
    }
    link = link ? absolutize(link.trim(), baseUrl) : "";
    const id = textOf(firstTag(block, isAtom ? ["id"] : ["guid"])) || link || itemTitle;
    const published = textOf(firstTag(block, isAtom ? ["published", "updated"] : ["pubDate", "dc:date", "published", "updated"])) || undefined;
    const body = firstTag(block, isAtom ? ["summary", "content"] : ["description", "content:encoded", "summary"]) ?? "";
    // Feed bodies are often entity-escaped HTML: decode once, then strip tags.
    const summary = clip(htmlToText(decodeEntities(stripCdata(body))), 800);
    if (!id) continue;
    items.push({ id, title: itemTitle || clip(summary, 60), link, published, summary });
  }
  return { title, items };
}

function metaContent(html: string, key: string): string {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const name = (attr(tag, "name") ?? attr(tag, "property") ?? "").toLowerCase();
    if (name === key) return attr(tag, "content") ?? "";
  }
  return "";
}

export function imageUrl(raw: string, base?: string): string | undefined {
  if (!raw.trim()) return;
  const url = URL.parse(raw, base);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  if (/\.(?:svgz?|ico)$/i.test(url.pathname) || /(?:^|\/)(?:1x1|pixel|beacon|spacer|tracking-pixel)(?:\.[a-z]+)?$/i.test(url.pathname)) return;
  url.hash = "";
  return url.href;
}

export function extractImageUrls(html: string, base: string): string[] {
  const images = new Set<string>();
  const body = html.replace(/<!--[\s\S]*?-->|<(script|style|template|svg)\b[\s\S]*?<\/\1\s*>/gi, "");
  const tags = /<(meta|img)(?=\s|\/?>)(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  for (const match of body.matchAll(tags)) {
    const attributes = new Map<string, string>();
    for (const attrMatch of match[0].slice(match[1]!.length + 1).matchAll(
      /([^\s=/<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      const name = attrMatch[1]!.toLowerCase();
      if (!attributes.has(name)) attributes.set(name, decodeEntities(attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? ""));
    }
    const meta = match[1]!.toLowerCase() === "meta";
    const key = (attributes.get("property") ?? attributes.get("name"))?.toLowerCase();
    if (meta && key !== "og:image" && key !== "twitter:image") continue;
    if (!meta && ["width", "height"].some((name) => /^(?:0|1)(?:px)?$/i.test(attributes.get(name)?.trim() ?? ""))) continue;
    const url = imageUrl(attributes.get(meta ? "content" : "src") ?? "", base);
    if (url) images.add(url);
    if (images.size >= 10) break;
  }
  return [...images];
}

/** Elements a page's main text may sit in. */
const CONTAINERS = new Set(["div", "section", "article", "main", "td", "body"]);
/** Class and id words of blocks that surround an article without being part of it. */
const BOILERPLATE =
  /(?:^|[\s_-])(?:comments?|sidebar|share|sharing|social|related|recommend(?:ed|ations?)?|promo|advert(?:isement)?|ads?|banner|cookies?|breadcrumbs?|newsletter|subscribe|popup|modal|menu|nav|navbar|footer|pagination|pager)(?:$|[\s_-])/i;
/** A run of text at least this long outside a link counts as prose. */
const PROSE_MIN_CHARS = 25;
/** A region picked by text density must hold at least this much text, else the whole body is used. */
const DENSITY_MIN_CHARS = 250;

interface Region {
  tag: string;
  parent: Region | null;
  /** Start of the opening tag and end of the closing tag. */
  open: number;
  close: number;
  /** The content between the two tags. */
  start: number;
  end: number;
  /** Characters of text inside, and how many of them are link text. */
  text: number;
  linkText: number;
  /** Prose found directly inside, plus half of the prose of its direct children. */
  score: number;
  role: boolean;
  boilerplate: boolean;
}

/** One pass over the tags: every container with where it sits and how much prose and link text it holds. */
function regionsOf(html: string): Region[] {
  // The root opens before everything else, so every container lies inside it.
  const root: Region = { tag: "", parent: null, open: -1, close: html.length, start: 0, end: html.length, text: 0, linkText: 0, score: 0, role: false, boilerplate: false };
  const all: Region[] = [root];
  let top = root;
  let links = 0;
  let last = 0;
  // Open containers by tag: a closing tag with nothing to close is told apart without walking the stack.
  const open = new Map<string, number>();
  const closeTop = (end: number, close: number) => {
    top.end = end;
    top.close = close;
    open.set(top.tag, (open.get(top.tag) ?? 1) - 1);
    const parent = top.parent!;
    parent.text += top.text;
    parent.linkText += top.linkText;
    top = parent;
  };
  const addText = (to: number) => {
    if (to <= last) return;
    const length = html.slice(last, to).replace(/\s+/g, " ").trim().length;
    if (!length) return;
    top.text += length;
    if (links > 0) {
      top.linkText += length;
    } else if (length >= PROSE_MIN_CHARS) {
      const prose = 1 + Math.min(3, length / 100);
      top.score += prose;
      if (top.parent) top.parent.score += prose / 2;
    }
  };
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const index = m.index;
    const tag = m[2]!.toLowerCase();
    const closing = m[1] === "/";
    addText(index);
    last = index + m[0].length;
    if (tag === "a") {
      links = closing ? Math.max(0, links - 1) : links + 1;
      continue;
    }
    if (!CONTAINERS.has(tag)) continue;
    if (closing) {
      if (!open.get(tag)) continue; // a stray closing tag
      while (top.tag !== tag) closeTop(index, index);
      closeTop(index, last);
      continue;
    }
    if (m[3]!.trimEnd().endsWith("/")) continue;
    // Table cells are often left open: the next cell ends the one before it.
    if (tag === "td" && top.tag === "td") closeTop(index, index);
    const attrs = m[3]!;
    const names = `${attr(attrs, "class") ?? ""} ${attr(attrs, "id") ?? ""}`;
    const region: Region = {
      tag, parent: top, open: index, close: html.length, start: last, end: html.length, text: 0, linkText: 0, score: 0,
      role: /\brole\s*=\s*["']?main\b/i.test(attrs),
      boilerplate: tag !== "body" && tag !== "main" && tag !== "article" && BOILERPLATE.test(names),
    };
    all.push(region);
    open.set(tag, (open.get(tag) ?? 0) + 1);
    top = region;
  }
  addText(html.length);
  while (top !== root) closeTop(html.length, html.length);
  return all;
}

/** Containers nest, so one lies inside another exactly when it opens between the other's tags. */
const inside = (region: Region, ancestor: Region): boolean =>
  region.open > ancestor.open && region.open < ancestor.close;

/** Of regions in document order, those that lie inside no other region of the list. */
function outermost(regions: Region[]): Region[] {
  const out: Region[] = [];
  let end = -1;
  for (const region of regions) {
    if (region.open < end) continue;
    out.push(region);
    end = region.close;
  }
  return out;
}

/**
 * The part of a page that carries its main text: the article element(s), else
 * the main region, else the container with the densest prose, else the body.
 * Blocks inside it that are mostly links or are named like page furniture
 * (comments, sharing, related posts) are left out.
 */
export function mainContent(html: string): string {
  const regions = regionsOf(html);
  const root = regions[0]!;
  // A hostile page may hold hundreds of thousands of containers: every step below is one pass over them.
  const articles = outermost(regions.filter((r) => r.tag === "article"));
  let picked: Region[];
  if (articles.length) {
    // One article that dwarfs the rest is the page (the others are comments or teasers); otherwise it is a list of them.
    const total = articles.reduce((sum, r) => sum + r.text, 0);
    const largest = articles.reduce((a, b) => (b.text > a.text ? b : a));
    picked = articles.length === 1 || largest.text >= total * 0.6 ? [largest] : articles;
  } else {
    const main = regions.find((r) => r.tag === "main") ?? regions.find((r) => r.role);
    // Where the page furniture seen so far ends: a container that opens before that lies inside it.
    let furnitureEnd = -1;
    const dense = regions
      .filter((r) => {
        const inFurniture = r.open < furnitureEnd;
        if (r.boilerplate) furnitureEnd = Math.max(furnitureEnd, r.close);
        return r !== root && r.tag !== "body" && !r.boilerplate && r.text >= DENSITY_MIN_CHARS && !inFurniture;
      })
      .map((r) => ({ r, value: r.score * (1 - r.linkText / Math.max(1, r.text)) }))
      .reduce<{ r: Region; value: number } | null>((best, next) => (!best || next.value > best.value ? next : best), null);
    picked = [main ?? (dense && dense.value > 0 ? dense.r : undefined) ?? regions.find((r) => r.tag === "body") ?? root];
  }
  return picked
    .map((region) => {
      const drop = outermost(
        regions.filter((r) => inside(r, region) && r.text <= region.text * 0.5 && (r.boilerplate || (r.text >= 40 && r.linkText / r.text > 0.66))),
      );
      let out = "";
      let at = region.start;
      for (const r of drop) {
        out += `${html.slice(at, r.open)}\n`;
        at = r.close;
      }
      return out + html.slice(at, region.end);
    })
    .join("\n<hr>\n");
}

/** A page's title, description and main text (`mainContent`), flattened to plain text. */
export function extractArticle(html: string, maxChars = 12_000): ParsedArticle {
  const title =
    metaContent(html, "og:title") || htmlToText(firstTag(html, ["title"]) ?? "") || htmlToText(firstTag(html, ["h1"]) ?? "");
  const description = metaContent(html, "og:description") || metaContent(html, "description");
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|form)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, "");
  const text = htmlToText(mainContent(cleaned));
  const clipped = text.length > maxChars;
  return {
    title: clip(title, 200),
    description: clip(htmlToText(description), 500),
    text: clipped ? (maxChars > 0 ? `${text.slice(0, maxChars - 1)}…` : "") : text,
    clipped,
  };
}
