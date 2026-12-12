import { randomBytes } from "node:crypto";
import net, { isIP } from "node:net";
import { errorParam, LocalizedError, msg, render, type Key, type Msg, type Param } from "../i18n";
import type { Logger } from "../logger";
import { BlockedUrlError, isInternalHostname, isPublicIp, type LookupFn, systemLookup } from "./ssrf";

/**
 * Outbound proxy for the bot's own web requests (§6.5): `web_fetch_clean`,
 * web-push and `agent` jobs. Bun's fetch only speaks HTTP(S) proxies, so a
 * SOCKS5 proxy (such as warpsocks, Cloudflare WARP) is reached through a tiny
 * HTTP CONNECT bridge on 127.0.0.1: fetch keeps doing TLS, certificate checks
 * and decompression end to end, and the bridge only relays bytes. The bridge
 * accepts nothing but requests carrying its random token, never connects
 * directly, and applies the same address policy as the direct path.
 */

export interface SocksEndpoint {
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** socks5h: the proxy resolves host names; socks5: resolve locally and pass checked IPs. */
  remoteDns: boolean;
}

export type ProxySetting = { kind: "socks"; socks: SocksEndpoint } | { kind: "http"; url: string };

export class ProxyConfigError extends LocalizedError {
  override name = "ProxyConfigError";
  constructor(message?: string | Msg, options?: ErrorOptions) {
    super(message ?? "", options);
  }
}

/** Parses `WEB_PROXY`: socks5h://, socks5://, http:// or https://, credentials allowed. */
export function parseProxyUrl(raw: string): ProxySetting {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ProxyConfigError(msg("net.proxy.invalidUrl", { url: raw.replace(/\/\/[^@/]*@/, "//***@") }));
  }
  if (u.protocol === "http:" || u.protocol === "https:") return { kind: "http", url: u.toString() };
  if (u.protocol !== "socks5:" && u.protocol !== "socks5h:") {
    throw new ProxyConfigError(msg("net.proxy.unsupportedScheme", { protocol: u.protocol }));
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new ProxyConfigError(msg("net.proxy.noHost"));
  const username = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  if (username.length > 255 || password.length > 255) throw new ProxyConfigError(msg("net.proxy.credentialsTooLong"));
  return {
    kind: "socks",
    socks: { host, port: u.port ? Number(u.port) : 1080, username: username || undefined, password: password || undefined, remoteDns: u.protocol === "socks5h:" },
  };
}

// ---- buffered handshake reads ---------------------------------------------------

const MAX_HEAD_BYTES = 16 * 1024;

/**
 * Collects bytes from a socket during a handshake. `read(need)` resolves once
 * `need(buffer)` returns how many bytes form the next message; `release()`
 * pauses the socket and hands back any bytes received beyond the handshake.
 */
export class HandshakeReader {
  private buf: Buffer = Buffer.alloc(0);
  private pending: { need: (b: Buffer) => number | null; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("error", this.onError);
  }

  private readonly onData = (chunk: Buffer) => {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.buf.length > MAX_HEAD_BYTES) this.fail(new LocalizedError(msg("net.socks.handshakeTooLong")));
    else this.check();
  };
  private readonly onEnd = () => this.fail(new LocalizedError(msg("net.socks.closedEarly")));
  private readonly onError = (err: Error) => this.fail(err);

  private fail(err: Error): void {
    this.failure ??= err;
    const p = this.pending;
    this.pending = null;
    p?.reject(this.failure);
  }

  private check(): void {
    const p = this.pending;
    if (!p) return;
    const n = p.need(this.buf);
    if (n === null) return;
    this.pending = null;
    const msg = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    p.resolve(msg);
  }

  read(need: (b: Buffer) => number | null): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending = { need, resolve, reject };
      this.check();
    });
  }

  release(): Buffer {
    this.socket.pause();
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("error", this.onError);
    return this.buf;
  }
}

const exactly = (n: number) => (b: Buffer) => (b.length >= n ? n : null);

// ---- SOCKS5 client (RFC 1928 / RFC 1929) ----------------------------------------

/** RFC 1928 reply codes. */
const SOCKS_REPLIES: Record<number, Key> = {
  1: "net.socks.serverFailure",
  2: "net.socks.notAllowed",
  3: "net.socks.networkUnreachable",
  4: "net.socks.hostUnreachable",
  5: "net.socks.connectionRefused",
  6: "net.socks.timedOut",
  7: "net.socks.commandUnsupported",
  8: "net.socks.addressUnsupported",
};

function encodeDestination(host: string, port: number): Buffer {
  const portBytes = Buffer.from([port >> 8, port & 0xff]);
  const v = isIP(host);
  if (v === 4) return Buffer.concat([Buffer.from([1, ...host.split(".").map(Number)]), portBytes]);
  if (v === 6) {
    const addr = Buffer.alloc(16);
    // An embedded IPv4 tail (::ffff:1.2.3.4) becomes two hextets.
    const v4Tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
    if (v4Tail) {
      const [a, b, c, d] = v4Tail.slice(1).map(Number) as [number, number, number, number];
      host = `${host.slice(0, v4Tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = host.split("::");
    const parse = (s: string | undefined) => (s ? s.split(":") : []);
    const head = parse(halves[0]);
    const tail = parse(halves[1]);
    const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail];
    groups.forEach((g, i) => addr.writeUInt16BE(Number.parseInt(g, 16) || 0, i * 2));
    return Buffer.concat([Buffer.from([4]), addr, portBytes]);
  }
  const name = Buffer.from(host, "utf8");
  if (name.length > 255) throw new LocalizedError(msg("net.socks.nameTooLong"));
  return Buffer.concat([Buffer.from([3, name.length]), name, portBytes]);
}

function socksReplyLength(b: Buffer): number | null {
  if (b.length < 5) return null;
  const atyp = b[3];
  const len = atyp === 1 ? 10 : atyp === 4 ? 22 : atyp === 3 ? 7 + (b[4] ?? 0) : 10;
  return b.length >= len ? len : null;
}

/** Opens a TCP tunnel to `host:port` through a SOCKS5 proxy. */
export async function socksConnect(
  proxy: SocksEndpoint,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ socket: net.Socket; early: Buffer }> {
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  socket.setNoDelay(true);
  const reader = new HandshakeReader(socket);
  const timer = setTimeout(() => socket.destroy(new LocalizedError(msg("net.socks.connectTimeout", { ms: timeoutMs }))), timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const auth = proxy.username !== undefined;
    socket.write(Buffer.from([5, 1, auth ? 2 : 0]));
    const [, method] = await reader.read(exactly(2));
    if (method === 0xff) throw new LocalizedError(msg(auth ? "net.socks.authRejected" : "net.socks.authRequired"));
    if (method === 2) {
      if (!auth) throw new LocalizedError(msg("net.socks.authRequired"));
      const user = Buffer.from(proxy.username ?? "", "utf8");
      const pass = Buffer.from(proxy.password ?? "", "utf8");
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      const [, status] = await reader.read(exactly(2));
      if (status !== 0) throw new LocalizedError(msg("net.socks.authFailed"));
    } else if (method !== 0) {
      throw new LocalizedError(msg("net.socks.authMethod", { method: String(method) }));
    }
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), encodeDestination(host, port)]));
    const reply = await reader.read(socksReplyLength);
    const code = reply[1] ?? 1;
    if (code !== 0) {
      const known = SOCKS_REPLIES[code];
      throw new LocalizedError(msg("net.socks.connectFailed", { reason: known ? msg(known) : msg("net.socks.unknownReply", { code }) }));
    }
    return { socket, early: reader.release() };
  } catch (err) {
    reader.release();
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---- HTTP CONNECT bridge --------------------------------------------------------

export interface BridgeOptions {
  socks: SocksEndpoint;
  log: Logger;
  lookup?: LookupFn;
  /** Address policy for destinations; tests may relax it. */
  isAllowedIp?: (ip: string) => boolean;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/** The length of an HTTP head (through the blank line), or null while it is incomplete. */
export function headLength(b: Buffer): number | null {
  const i = b.indexOf("\r\n\r\n");
  return i < 0 ? null : i + 4;
}

export function splitHostPort(target: string, defaultPort: number): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(target) ?? /^([^:]+)(?::(\d+))?$/.exec(target);
  if (!m?.[1]) return null;
  const port = m[2] ? Number(m[2]) : defaultPort;
  return port > 0 && port < 65536 ? { host: m[1].toLowerCase(), port } : null;
}

/** Marks responses produced by the bridge itself, so a fetcher can tell them from the target's. */
export const BRIDGE_ERROR_HEADER = "x-tgseek-proxy-error";

/**
 * Reasons the bridges gave, by their English text. A reason reaches the
 * fetcher as text (the error header, or `explain`); the fetcher looks it up
 * here so that it is worded in its own reader's language.
 */
const reasons = new Map<string, Msg>();

function reasonText(reason: Param): string {
  if (typeof reason !== "object") return String(reason);
  const text = render("en", reason);
  if (reasons.size >= 200) reasons.clear();
  reasons.set(text, reason);
  return text;
}

/** A reason from a bridge's error header or `explain`, as a text parameter: its `Msg` when this process gave it. */
export function proxyReason(text: string): Param {
  return reasons.get(text) ?? text;
}

function reply(socket: net.Socket, status: string, reason: string): void {
  const body = Buffer.from(`${reason}\n`, "utf8");
  const head = `HTTP/1.1 ${status}\r\n${BRIDGE_ERROR_HEADER}: ${encodeURIComponent(reason)}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
  socket.end(Buffer.concat([Buffer.from(head, "latin1"), body]));
}

/** Request headers that belong to one hop (the client's own proxy credentials included). */
export const HOP_HEADERS = /^(?:proxy-authorization|proxy-connection|connection|keep-alive):/i;

export class SocksBridge {
  private server: net.Server | null = null;
  private readonly token = randomBytes(24).toString("hex");
  private readonly sockets = new Set<net.Socket>();
  /** Recent refusals by `host:port`: fetch hides a CONNECT response's body, so the fetcher asks here. */
  private readonly failures = new Map<string, { reason: string; at: number }>();
  private readonly lookup: LookupFn;
  private readonly isAllowedIp: (ip: string) => boolean;
  private readonly connectTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private port = 0;

  constructor(private readonly opts: BridgeOptions) {
    this.lookup = opts.lookup ?? systemLookup;
    this.isAllowedIp = opts.isAllowedIp ?? isPublicIp;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 10_000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
  }

  async start(): Promise<void> {
    const server = net.createServer((client) => void this.handle(client));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as net.AddressInfo).port;
  }

  /** The value for fetch's `proxy` option. */
  get fetchProxy(): { url: string; headers: Record<string, string>; respectNoProxy: false } {
    if (!this.server) throw new Error("proxy bridge is not running");
    return { url: `http://127.0.0.1:${this.port}`, headers: { "proxy-authorization": `Bearer ${this.token}` }, respectNoProxy: false };
  }

  /** Why the bridge recently refused or failed `url`'s host, if it did. */
  explain(url: URL): string | undefined {
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    const f = this.failures.get(`${url.hostname.replace(/^\[|\]$/g, "").toLowerCase()}:${port}`);
    return f && Date.now() - f.at < 30_000 ? f.reason : undefined;
  }

  private fail(client: net.Socket, target: string, status: string, why: Param): void {
    const reason = reasonText(why);
    if (this.failures.size >= 200) this.failures.clear();
    this.failures.set(target, { reason, at: Date.now() });
    reply(client, status, reason);
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private track(s: net.Socket): void {
    this.sockets.add(s);
    s.once("close", () => this.sockets.delete(s));
  }

  /** Addresses to try for a destination, already checked against the address policy. */
  private async destinations(host: string): Promise<string[]> {
    if (isIP(host)) {
      if (!this.isAllowedIp(host)) throw new BlockedUrlError(msg("net.url.privateIp", { host }));
      return [host];
    }
    if (isInternalHostname(host)) {
      throw new BlockedUrlError(msg("net.url.internalHost", { host }));
    }
    if (this.opts.socks.remoteDns) return [host]; // socks5h: the proxy resolves it
    let addresses: string[];
    try {
      addresses = await this.lookup(host);
    } catch {
      throw new BlockedUrlError(msg("net.url.unresolved", { host }));
    }
    if (!addresses.length) throw new BlockedUrlError(msg("net.url.unresolved", { host }));
    const bad = addresses.find((a) => !this.isAllowedIp(a));
    if (bad) throw new BlockedUrlError(msg("net.url.privateAddress", { host, address: bad }));
    return [...addresses.filter((a) => isIP(a) === 4), ...addresses.filter((a) => isIP(a) === 6)];
  }

  private async handle(client: net.Socket): Promise<void> {
    this.track(client);
    client.setNoDelay(true);
    client.on("error", () => client.destroy());
    const reader = new HandshakeReader(client);
    const headTimer = setTimeout(() => client.destroy(), this.connectTimeoutMs);
    let target = "";
    try {
      const head = (await reader.read(headLength)).toString("latin1");
      clearTimeout(headTimer); // DNS and the SOCKS handshake have their own limits; fetch has an overall timeout
      const lines = head.slice(0, -4).split("\r\n");
      const [method = "", requestTarget = ""] = (lines[0] ?? "").split(" ");
      const authorized = lines.some((l) => /^proxy-authorization:/i.test(l) && l.slice(l.indexOf(":") + 1).trim() === `Bearer ${this.token}`);
      if (!authorized) return reply(client, "407 Proxy Authentication Required", "unauthorized");

      let dest: { host: string; port: number } | null;
      let forward: Buffer | null = null;
      if (method === "CONNECT") {
        dest = splitHostPort(requestTarget, 443);
      } else {
        // Plain http:// target in absolute form: rewrite to origin form, one request per connection.
        let url: URL | null = null;
        try {
          url = new URL(requestTarget);
        } catch {
          url = null;
        }
        if (!url || url.protocol !== "http:") return reply(client, "400 Bad Request", "unsupported request");
        dest = splitHostPort(url.host, 80);
        const kept = lines.slice(1).filter((l) => !HOP_HEADERS.test(l));
        forward = Buffer.from(`${method} ${url.pathname}${url.search} HTTP/1.1\r\n${[...kept, "Connection: close"].join("\r\n")}\r\n\r\n`, "latin1");
      }
      if (!dest) return reply(client, "400 Bad Request", "bad target");
      target = `${dest.host}:${dest.port}`;

      let addresses: string[];
      try {
        addresses = await this.destinations(dest.host);
      } catch (err) {
        this.opts.log.warn("proxy bridge refused a destination", { target, reason: (err as Error).message });
        return this.fail(client, target, "403 Forbidden", errorParam(err));
      }

      let tunnel: { socket: net.Socket; early: Buffer } | null = null;
      let lastError: Error | null = null;
      for (const address of addresses) {
        try {
          tunnel = await socksConnect(this.opts.socks, address, dest.port, this.connectTimeoutMs);
          break;
        } catch (err) {
          lastError = err as Error;
        }
      }
      if (!tunnel) {
        this.opts.log.warn("proxy bridge could not open a tunnel", { target, reason: lastError?.message });
        return this.fail(client, target, "502 Bad Gateway", lastError ? errorParam(lastError) : msg("net.socks.tunnelFailed"));
      }
      this.pipe(client, reader.release(), tunnel.socket, tunnel.early, method === "CONNECT" ? null : forward);
    } catch {
      client.destroy();
    } finally {
      clearTimeout(headTimer);
    }
  }

  private pipe(client: net.Socket, clientEarly: Buffer, upstream: net.Socket, upstreamEarly: Buffer, forward: Buffer | null): void {
    this.track(upstream);
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", close);
    upstream.on("error", close);
    client.once("close", close);
    upstream.once("close", close);
    client.setTimeout(this.idleTimeoutMs, close);
    upstream.setTimeout(this.idleTimeoutMs, close);
    if (forward) upstream.write(forward);
    else client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (clientEarly.length) upstream.write(clientEarly);
    if (upstreamEarly.length) client.write(upstreamEarly);
    client.pipe(upstream);
    upstream.pipe(client);
  }
}
