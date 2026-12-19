import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { USER_AGENT } from "./config";
import { LOCALES, t, td } from "./i18n";
import { containsRegisteredSecret, type Logger, longestSecret, prefixOverlap, redact as maskSecrets, secretAround, unfinishedSecretHead, unfinishedSecretTail } from "./logger";
import { expandV6, isPublicIPv6 } from "./web/ssrf";

/**
 * Keeps the server's own details out of public chats (§6.5). Values come from
 * the server's network interfaces, its public egress addresses (asked from
 * Cloudflare's trace endpoint, bypassing any proxy) and the sensitive values
 * the admin configured.
 *
 * - Tool results and fetched pages are scrubbed before the model sees them,
 *   so the model normally never learns the values at all.
 * - Every message to a chat other than an owner's direct chat is scrubbed
 *   again in the send gateway, whatever produced it.
 * - Registered secrets (channel tokens, API keys) and credential-shaped strings are
 *   masked everywhere, the owner's chat included.
 *
 * IPv4 addresses also match common obfuscations such as `1[.]2[.]3[.]4` and
 * full-width stops; a public IPv6 address hides its whole /64, which
 * identifies the host. What replaces a hidden value is `hiddenMarker()`.
 */

/** The marker that replaces a hidden value, read at each use: it follows the installation's default locale. */
export function hiddenMarker(): string {
  return td("misc.hidden");
}

const HIDDEN_FORMS = new Set(LOCALES.map((locale) => t(locale, "misc.hidden")));

/** True when `text` is the marker in any locale (text written before a locale change keeps the old one). */
export function isHiddenMarker(text: string | null | undefined): boolean {
  return typeof text === "string" && HIDDEN_FORMS.has(text);
}

const TRACE_URLS = ["https://1.1.1.1/cdn-cgi/trace", "https://[2606:4700:4700::1111]/cdn-cgi/trace"];
const DETECT_INTERVAL_MS = 6 * 3_600_000;
const MIN_LITERAL_LENGTH = 4;

// i18n-exempt: full-width and Chinese separators people use to obfuscate an address
const SEP = String.raw`\s*(?:\.|\[\.\]|\(\.\)|。|．|点|\[dot\]|\(dot\)|\sdot\s)\s*`;
const V4_SEPARATOR = new RegExp(SEP, "gi");
const V4_EDGE_CHARS = 64;
const V4_RE = new RegExp(String.raw`(?<![\d.])(\d{1,3})${SEP}(\d{1,3})${SEP}(\d{1,3})${SEP}(\d{1,3})(?!\d)`, "gi");
// i18n-exempt: the same separators, as single characters, for an address that is still being written
const PARTIAL_V4_RE = /(?<![\d.])\d[\d\s.[\]()。．点dot]*$/i;
/** Runs of hex digits, colons and dots with at least two colons: IPv6 candidates. */
const V6_CANDIDATE_RE = /[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*/gi;

const hex = (h: number[]) => h.map((x) => x.toString(16)).join(":");

function v4Key(parts: string[]): string | null {
  const nums = parts.map(Number);
  return nums.every((n) => n >= 0 && n <= 255) ? nums.join(".") : null;
}

function hasBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

function utf16Bytes(value: string, bigEndian: boolean): Uint8Array {
  const little = new Uint8Array(Buffer.from(value, "utf16le"));
  if (!bigEndian) return little;
  const out = new Uint8Array(little.length);
  for (let i = 0; i < little.length; i += 2) {
    out[i] = little[i + 1]!;
    out[i + 1] = little[i]!;
  }
  return out;
}

export interface PrivacyGuardOptions {
  /** True when the scope key is the direct chat of an owner identity. */
  isOwnerDm: (scopeKey: string) => boolean;
  log: Logger;
  /** Ask Cloudflare for the server's public IPv4 / IPv6 at start and every 6 hours. */
  detectPublicIp?: boolean;
  fetchImpl?: typeof fetch;
}

export class PrivacyGuard {
  private readonly v4 = new Set<string>();
  private readonly v6 = new Set<string>();
  private readonly v6Prefixes = new Set<string>();
  private readonly literals = new Set<string>();
  private literalRe: RegExp | null = null;
  private longestLiteral = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: PrivacyGuardOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Number of protected values (for logs; the values themselves are never logged). */
  get size(): number {
    return this.v4.size + this.v6.size + this.literals.size;
  }

  /**
   * Adds an address or a literal (domain, host name …). Returns false for
   * values that are too short to scrub safely or already known.
   */
  add(raw: string): boolean {
    const value = raw.trim().replace(/^\[|\]$/g, "");
    if (!value) return false;
    const v = isIP(value);
    if (v === 4) {
      const before = this.v4.size;
      this.v4.add(v4Key(value.split(".")) as string);
      return this.v4.size > before;
    }
    if (v === 6) {
      const h = expandV6(value);
      if (!h) return false;
      if ((h[0]! & 0xffc0) === 0xfe80) return false; // link-local addresses look alike on every host
      const key = hex(h);
      if (this.v6.has(key)) return false;
      this.v6.add(key);
      if (isPublicIPv6(value)) this.v6Prefixes.add(hex(h.slice(0, 4)));
      return true;
    }
    if (value.length < MIN_LITERAL_LENGTH) return false;
    const lower = value.toLowerCase();
    if (this.literals.has(lower)) return false;
    this.literals.add(lower);
    this.longestLiteral = Math.max(this.longestLiteral, lower.length);
    const alternation = [...this.literals]
      .sort((a, b) => b.length - a.length)
      .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    this.literalRe = new RegExp(alternation, "gi");
    return true;
  }

  /** Checks an artifact before it leaves the service, including binary encodings of protected text. */
  containsProtectedBytes(data: Uint8Array, opts: { allowServerDetails?: boolean } = {}): boolean {
    // The latin-1 view keeps ASCII secrets and addresses visible even when a binary header makes UTF-8 invalid.
    const forms = [Buffer.from(data).toString("latin1")];
    try { forms.push(new TextDecoder("utf-8", { fatal: true }).decode(data)); } catch { /* binary */ }
    forms.push(new TextDecoder("utf-8").decode(data));
    for (const bigEndian of [false, true]) {
      try {
        const bytes = bigEndian ? Uint8Array.from(data, (value, index) => index % 2 ? data[index - 1]! : data[index + 1]!) : data;
        forms.push(new TextDecoder("utf-16le").decode(bytes));
      } catch { /* malformed binary */ }
    }
    if (forms.some((text) => containsRegisteredSecret(text))) return true;

    // Configured literals are kept here with the same minimum length as `add`, and are blocked in every chat.
    for (const literal of this.literals) {
      const utf8 = Buffer.from(literal, "utf8");
      if (hasBytes(data, utf8) || hasBytes(data, utf16Bytes(literal, false)) || hasBytes(data, utf16Bytes(literal, true))) return true;
      if (forms.some((text) => text.toLowerCase().includes(literal))) return true;
    }
    if (opts.allowServerDetails) return false;
    return forms.some((text) => this.hideServerDetails(text) !== text);
  }

  /** The machine's own interface addresses (container or host), loopback and link-local excluded. */
  addInterfaceAddresses(): number {
    let added = 0;
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) if (!a.internal && this.add(a.address)) added++;
    }
    return added;
  }

  /** Asks Cloudflare which public IPv4 / IPv6 this server leaves from, bypassing every proxy. */
  async detectPublicIps(): Promise<string[]> {
    const found: string[] = [];
    await Promise.all(
      TRACE_URLS.map(async (url) => {
        try {
          const res = await this.fetchImpl(url, { proxy: false, signal: AbortSignal.timeout(8_000), headers: { "user-agent": USER_AGENT } });
          const ip = /^ip=(.+)$/m.exec(await res.text())?.[1]?.trim();
          if (ip && isIP(ip)) {
            this.add(ip);
            found.push(ip);
          }
        } catch {
          // this address family has no route; nothing to protect there
        }
      }),
    );
    return found;
  }

  /** Registers interface addresses now; resolves after the first public-IP detection. */
  start(): Promise<void> {
    const interfaces = this.addInterfaceAddresses();
    this.opts.log.info("privacy guard ready", { protectedValues: this.size, interfaceAddresses: interfaces });
    if (!this.opts.detectPublicIp) return Promise.resolve();
    const detect = () =>
      this.detectPublicIps().then((ips) => {
        if (ips.length) this.opts.log.info("public egress addresses registered", { count: ips.length, protectedValues: this.size });
        else this.opts.log.warn("could not detect the server's public IP; add it to the sensitive values in the Web Admin Console to protect it");
      });
    this.timer = setInterval(() => void detect(), DETECT_INTERVAL_MS);
    return detect();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Replaces the server's addresses and configured values, and masks secrets. */
  hideServerDetails(text: string): string {
    const hidden = hiddenMarker();
    let out = maskSecrets(text, hidden);
    if (this.v4.size) {
      out = out.replace(V4_RE, (m, a: string, b: string, c: string, d: string) => {
        const key = v4Key([a, b, c, d]);
        return key && this.v4.has(key) ? hidden : m;
      });
    }
    if (this.v6.size) out = out.replace(V6_CANDIDATE_RE, (m) => this.hideV6(m, hidden));
    if (this.literalRe) out = out.replace(this.literalRe, hidden);
    return out;
  }

  private hideV6(token: string, hidden: string): string {
    // Trim sentence punctuation and a stray leading/trailing single colon around the address.
    const lead = /^:(?!:)/.test(token) ? 1 : 0;
    const trail = token.length - (/(?<!:):$/.test(token) ? 1 : (/\.+$/.exec(token)?.[0].length ?? 0));
    const core = token.slice(lead, trail);
    const h = expandV6(core);
    if (!h) return token;
    const hit = this.v6.has(hex(h)) || this.v6Prefixes.has(hex(h.slice(0, 4)));
    return hit ? `${token.slice(0, lead)}${hidden}${token.slice(trail)}` : token;
  }

  /**
   * The part of a text that is still being written which may be shown. The
   * scrub cannot match half a value, so an end that may be the beginning of a
   * protected one (a registered secret, a configured literal, an address
   * written with separators) is left out until what follows settles it.
   */
  settled(text: string): string {
    let tail = this.unfinishedValueTail(text);
    if (this.v4.size) tail = Math.max(tail, PARTIAL_V4_RE.exec(text)?.[0].length ?? 0);
    return tail ? text.slice(0, text.length - tail) : text;
  }

  private unfinishedValueTail(text: string): number {
    let tail = unfinishedSecretTail(text);
    if (this.literals.size) {
      // Only the end can overlap, and no further back than the longest literal reaches.
      const end = text.slice(-this.longestLiteral);
      const lower = end.toLowerCase();
      // Lower-casing changes the length of a few characters: then no position in that end can be trusted.
      if (lower.length !== end.length) tail = Math.max(tail, end.length);
      else for (const literal of this.literals) tail = Math.max(tail, prefixOverlap(lower, literal));
    }
    return tail;
  }

  /** Sandbox cuts are permanent. Keep numeric output unless it ends in part of a known address. */
  unfinishedTail(text: string): number {
    const end = text.slice(-Math.max(longestSecret(), this.longestLiteral, V4_EDGE_CHARS));
    const tail = this.unfinishedValueTail(end);
    if (!this.v4.size) return tail;
    const edge = end.slice(-V4_EDGE_CHARS);
    for (const match of edge.matchAll(/(?<![\d.])\d/g)) {
      const raw = edge.slice(match.index);
      const normalized = raw.replace(V4_SEPARATOR, ".");
      for (const address of this.v4) {
        if (normalized.length < address.length && address.startsWith(normalized)) return Math.max(tail, raw.length);
      }
    }
    return tail;
  }

  /** A window starting inside a protected value must drop its unfinished first value. */
  unfinishedHead(text: string): number {
    let head = unfinishedSecretHead(text);
    if (this.literals.size) {
      const start = text.slice(0, this.longestLiteral);
      const lower = start.toLowerCase();
      head = Math.max(head, lower.length === start.length ? unfinishedSecretHead(lower, this.literals) : start.length);
    }
    if (this.v4.size) head = Math.max(head, unfinishedSecretHead(text, this.v4));
    return head;
  }

  /** Include server details when moving a file page boundary out of a protected value. */
  protectedAround(text: string, index: number): { from: number; to: number } | null {
    let best = secretAround(text, index);
    for (const pattern of [this.literalRe, this.v4.size ? V4_RE : null]) {
      if (!pattern) continue;
      const reach = pattern === V4_RE ? V4_EDGE_CHARS : this.longestLiteral;
      const start = Math.max(0, index - reach);
      const window = text.slice(start, index + reach);
      // Resume at the next character, since a second match may start inside the first.
      const re = new RegExp(pattern);
      for (let match = re.exec(window); match; match = re.exec(window)) {
        const from = start + match.index;
        if (from >= index) break;
        re.lastIndex = match.index + 1;
        const to = from + match[0].length;
        if (to <= index) continue;
        if (pattern === V4_RE && !this.v4.has(v4Key(match.slice(1)) ?? "")) continue;
        best = { from: Math.min(best?.from ?? from, from), to: Math.max(best?.to ?? to, to) };
      }
    }
    return best;
  }

  /** For a message to a conversation: only an owner's direct chat may see the server's details. */
  forChat(scopeKey: string, text: string): string {
    return this.opts.isOwnerDm(scopeKey) ? maskSecrets(text, hiddenMarker()) : this.hideServerDetails(text);
  }

  /** For a tool result handed to the model. */
  forModel(text: string, ownerDm: boolean): string {
    return ownerDm ? maskSecrets(text, hiddenMarker()) : this.hideServerDetails(text);
  }
}
