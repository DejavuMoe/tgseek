import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { LocalizedError, msg, type Msg } from "../i18n";

/**
 * SSRF guard for `web_fetch_clean` and web-push jobs (§9): only http(s), and
 * every address a host resolves to must be publicly routable. Checked before
 * the first request and again for every redirect hop.
 */

export class BlockedUrlError extends LocalizedError {
  override name = "BlockedUrlError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

const V4_RANGES = V4_BLOCKED.map(([base, bits]) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { net: (v4ToInt(base) & mask) >>> 0, mask };
});

export function isPublicIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const n = v4ToInt(ip) >>> 0;
  return !V4_RANGES.some((r) => ((n & r.mask) >>> 0) === r.net);
}

/** Expands an IPv6 address to 8 hextets (handles `::` and embedded IPv4); null when malformed. */
export function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    if (isIP(maybeV4) !== 4) return null;
    const n = v4ToInt(maybeV4) >>> 0;
    tail = [n >>> 16, n & 0xffff];
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const [head, rest] = s.split("::");
  const parse = (part: string | undefined) => (part ? part.split(":").map((h) => Number.parseInt(h, 16)) : []);
  const a = parse(head);
  const b = parse(rest);
  if (s.includes("::")) {
    const fill = 8 - a.length - b.length;
    if (fill < 0) return null;
    const out = [...a, ...Array<number>(fill).fill(0), ...b];
    if (tail.length) out.splice(6, 2, ...tail);
    return out;
  }
  if (a.length !== 8 || a.some((h) => Number.isNaN(h))) return null;
  if (tail.length) a.splice(6, 2, ...tail);
  return a;
}

export function isPublicIPv6(ip: string): boolean {
  const h = expandV6(ip);
  if (!h) return false;
  const [h0 = 0, h1 = 0, , , , h5 = 0, h6 = 0, h7 = 0] = h;
  const embeddedV4 = `${h6 >>> 8}.${h6 & 0xff}.${h7 >>> 8}.${h7 & 0xff}`;
  if (h.every((x) => x === 0)) return false; // ::
  if (h.slice(0, 7).every((x) => x === 0) && h7 === 1) return false; // ::1
  if (h.slice(0, 5).every((x) => x === 0) && h5 === 0xffff) return isPublicIPv4(embeddedV4); // ::ffff:a.b.c.d
  if (h.slice(0, 6).every((x) => x === 0)) return false; // deprecated IPv4-compatible
  if (h0 === 0x64 && h1 === 0xff9b) return isPublicIPv4(embeddedV4); // NAT64 64:ff9b::/96
  if ((h0 & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((h0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((h0 & 0xffc0) === 0xfec0) return false; // fec0::/10 site-local (deprecated)
  if ((h0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (h0 === 0x2001 && h1 === 0x0db8) return false; // documentation
  if (h0 === 0x2002) return isPublicIPv4(`${h1 >>> 8}.${h1 & 0xff}.${(h[2] ?? 0) >>> 8}.${(h[2] ?? 0) & 0xff}`); // 6to4
  if (h0 === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return false; // discard-only 100::/64
  return true;
}

export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return isPublicIPv4(ip);
  if (v === 6) return isPublicIPv6(ip);
  return false;
}

export type LookupFn = (hostname: string) => Promise<string[]>;

export const systemLookup: LookupFn = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".lan",
  ".home.arpa",
  ".corp",
  ".intranet",
];
const BLOCKED_HOST_EXACT = new Set([
  "localhost",
  "localhost.localdomain",
  "home.arpa",
  "metadata.google.internal",
]);

export function isInternalHostname(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!name) return true;
  if (isIP(name)) return false;
  if (!name.includes(".")) return true;
  return BLOCKED_HOST_EXACT.has(name) || BLOCKED_HOST_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * Throws BlockedUrlError unless `url` is http(s) and its host resolves only to
 * public addresses. `isAllowedIp` is injectable for tests against a local server.
 * With `resolve: false` (a socks5h proxy resolves names itself) host names are
 * only checked against the internal-name list; IP literals are always checked.
 */
export async function assertPublicUrl(
  url: URL,
  lookup: LookupFn = systemLookup,
  isAllowedIp: (ip: string) => boolean = isPublicIp,
  resolve = true,
): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError(msg("net.url.protocol", { protocol: url.protocol }));
  if (url.username || url.password) throw new BlockedUrlError(msg("net.url.credentials"));
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new BlockedUrlError(msg("net.url.noHost"));
  if (isInternalHostname(host)) {
    throw new BlockedUrlError(msg("net.url.internalHost", { host }));
  }
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else if (!resolve) {
    return;
  } else {
    try {
      addresses = await lookup(host);
    } catch {
      throw new BlockedUrlError(msg("net.url.unresolved", { host }));
    }
  }
  if (!addresses.length) throw new BlockedUrlError(msg("net.url.unresolved", { host }));
  const bad = addresses.find((a) => !isAllowedIp(a));
  if (bad) throw new BlockedUrlError(msg("net.url.privateAddress", { host, address: bad }));
}

/**
 * Whether a destination is on a private network: an address that is not public, an internal host name, or a name
 * that resolves to at least one such address (or does not resolve). Returns the addresses it saw (none when the
 * name did not resolve), so a caller that connects directly can connect to one of them and to nothing else.
 */
export async function privateDestination(url: URL, lookup: LookupFn = systemLookup): Promise<{ private: boolean; addresses: string[] }> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return { private: !isPublicIp(host), addresses: [host] };
  const internal = isInternalHostname(host);
  try {
    const addresses = await lookup(host);
    return { private: internal || addresses.length === 0 || addresses.some((address) => !isPublicIp(address)), addresses };
  } catch {
    return { private: true, addresses: [] };
  }
}

/** Pin a checked public address while preserving the original HTTP host and TLS name. */
export async function pinPublicDestination(endpoint: URL, signal: AbortSignal) {
  const serverName = endpoint.hostname.replace(/^\[|\]$/g, "");
  const url = new URL(endpoint);
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await assertPublicUrl(url, async () => {
      const ips = await Promise.race([systemLookup(serverName), aborted]);
      const address = ips.find((ip) => isIP(ip) === 4) ?? ips[0];
      if (address) url.hostname = isIP(address) === 6 ? `[${address}]` : address;
      return ips;
    });
    signal.throwIfAborted();
    return { url, host: endpoint.host, serverName };
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
