import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { USER_AGENT } from "./config";
import { type Logger, redact as maskSecrets } from "./logger";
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
 * IPv4 addresses also match common obfuscations (`1[.]2[.]3[.]4`, `1。2。3。4`);
 * a public IPv6 address hides its whole /64, which identifies the host.
 */

export const HIDDEN = "[已隐藏]";

const TRACE_URLS = ["https://1.1.1.1/cdn-cgi/trace", "https://[2606:4700:4700::1111]/cdn-cgi/trace"];
const DETECT_INTERVAL_MS = 6 * 3_600_000;
const MIN_LITERAL_LENGTH = 4;

const SEP = String.raw`\s*(?:\.|\[\.\]|\(\.\)|。|．|点|\[dot\]|\(dot\)|\sdot\s)\s*`;
const V4_RE = new RegExp(String.raw`(?<![\d.])(\d{1,3})${SEP}(\d{1,3})${SEP}(\d{1,3})${SEP}(\d{1,3})(?!\d)`, "gi");
/** Runs of hex digits, colons and dots with at least two colons: IPv6 candidates. */
const V6_CANDIDATE_RE = /[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*/gi;

const hex = (h: number[]) => h.map((x) => x.toString(16)).join(":");

function v4Key(parts: string[]): string | null {
  const nums = parts.map(Number);
  return nums.every((n) => n >= 0 && n <= 255) ? nums.join(".") : null;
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
    const alternation = [...this.literals]
      .sort((a, b) => b.length - a.length)
      .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    this.literalRe = new RegExp(alternation, "gi");
    return true;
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
    let out = maskSecrets(text, HIDDEN);
    if (this.v4.size) {
      out = out.replace(V4_RE, (m, a: string, b: string, c: string, d: string) => {
        const key = v4Key([a, b, c, d]);
        return key && this.v4.has(key) ? HIDDEN : m;
      });
    }
    if (this.v6.size) out = out.replace(V6_CANDIDATE_RE, (m) => this.hideV6(m));
    if (this.literalRe) out = out.replace(this.literalRe, HIDDEN);
    return out;
  }

  private hideV6(token: string): string {
    // Trim sentence punctuation and a stray leading/trailing single colon around the address.
    const lead = /^:(?!:)/.test(token) ? 1 : 0;
    const trail = token.length - (/(?<!:):$/.test(token) ? 1 : (/\.+$/.exec(token)?.[0].length ?? 0));
    const core = token.slice(lead, trail);
    const h = expandV6(core);
    if (!h) return token;
    const hit = this.v6.has(hex(h)) || this.v6Prefixes.has(hex(h.slice(0, 4)));
    return hit ? `${token.slice(0, lead)}${HIDDEN}${token.slice(trail)}` : token;
  }

  /** For a message to a conversation: only an owner's direct chat may see the server's details. */
  forChat(scopeKey: string, text: string): string {
    return this.opts.isOwnerDm(scopeKey) ? maskSecrets(text, HIDDEN) : this.hideServerDetails(text);
  }

  /** For a tool result handed to the model. */
  forModel(text: string, ownerDm: boolean): string {
    return ownerDm ? maskSecrets(text, HIDDEN) : this.hideServerDetails(text);
  }
}
