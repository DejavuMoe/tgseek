/**
 * Network access of sandbox commands through the web proxy (SB-5, P3).
 *
 * When the `sandbox` proxy route applies, a command reaches the network only through a forwarder on
 * 127.0.0.1: `HTTP_PROXY` and its relatives point at it, and the launcher lets TCP connections reach
 * nothing but its port (Landlock, ABI 4 and later) and refuses UDP. The forwarder takes plain proxy
 * requests (`CONNECT host:port`, or an absolute `http://` URL) and passes each one to the configured
 * proxy, adding the proxy's credentials on the way. The proxy's address, user name and password stay in
 * this process: they never enter a command's environment, a reply the command reads, or a log line.
 *
 * Only the member allowlist forwarder may connect directly, on a direct route and to a pinned
 * public address. A missing or broken required proxy always closes the route.
 */
import net, { isIP } from "node:net";
import tls from "node:tls";
import type { Logger } from "../logger";
import type { FetchProxy, ProxyRouter } from "./proxy-router";
import { HandshakeReader, headLength, HOP_HEADERS, splitHostPort } from "./socks";
import { isInternalHostname, privateDestination, type LookupFn } from "./ssrf";

const HEAD_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 300_000;
const HOST_RE = /^[a-z0-9_]([a-z0-9_.-]{0,252})$/i;

/** Normalized DNS names only. Reject numeric final labels including alternate IPv4 spellings. */
export function isSandboxHostname(host: string): boolean {
  return host.length <= 253 && !isIP(host) && !isInternalHostname(host)
    && !/\.(?:[0-9]+|0x[0-9a-f]*)$/.test(host)
    && host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function hostMatchesAllowlist(host: string, patterns: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return isSandboxHostname(h) && patterns.some((pattern) => pattern === h
    || (pattern.startsWith("*.") && h.endsWith(pattern.slice(1)) && isSandboxHostname(pattern.slice(2))));
}

/** How the network of the next sandbox command leaves the host. */
export type SandboxRoute =
  | { mode: "direct" }
  | { mode: "proxy"; port: number }
  /** The route requires the proxy, which is not configured or not working: the command runs offline. */
  | { mode: "blocked" };

/** The configured proxy as the forwarder uses it: where it is and what proves the right to use it. */
export interface Upstream {
  url: URL;
  /** The `Proxy-Authorization` value for the configured proxy, if it needs one. */
  authorization?: string;
}

/** The proxy of the `sandbox` route, or null when the route is closed or goes direct. */
export function sandboxUpstream(router: Pick<ProxyRouter, "route">): Upstream | null {
  const route = router.route("sandbox");
  if (route.unavailable || !route.proxy) return null;
  return upstreamOf(route.proxy);
}

/** A proxy option as the forwarder uses it; null when it is not an `http:` or `https:` proxy it can reach. */
export function upstreamOf(proxy: FetchProxy): Upstream | null {
  const spec = typeof proxy === "string" ? { url: proxy } : (proxy as { url: string; headers?: Record<string, string> | Headers });
  let url: URL;
  try {
    url = new URL(spec.url);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  let authorization: string | undefined;
  const headers = spec.headers instanceof Headers ? Object.fromEntries(spec.headers) : spec.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "proxy-authorization") authorization = value;
  }
  if (!authorization && (url.username || url.password)) {
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    authorization = `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
  }
  return { url, authorization };
}

function authority(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

/** A refusal the forwarder writes itself. It names no proxy, address or credential. */
function refuse(socket: net.Socket, status: string): void {
  const body = `sandbox proxy: ${status}\n`;
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
}

function opened(socket: net.Socket, secure: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(new Error("timeout")), CONNECT_TIMEOUT_MS);
    socket.once(secure ? "secureConnect" : "connect", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("closed"));
    });
  });
}

export interface SandboxProxyForwarderOptions {
  /** The configured proxy, read for every connection. */
  upstream: () => Upstream | null;
  allowHost?: (host: string, port: number) => boolean;
  allowDirect?: () => boolean;
  lookup?: LookupFn;
  log?: Pick<Logger, "debug" | "warn">;
}

export class SandboxProxyForwarder {
  private server: net.Server | null = null;
  private starting: Promise<number> | null = null;
  private listenPort = 0;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly opts: SandboxProxyForwarderOptions) {}

  /** The port on 127.0.0.1 while the forwarder runs. */
  get port(): number | null {
    return this.server ? this.listenPort : null;
  }

  /** Starts listening on 127.0.0.1 (once) and resolves with the port. */
  start(): Promise<number> {
    if (this.server) return Promise.resolve(this.listenPort);
    this.starting ??= new Promise<number>((resolve, reject) => {
      const server = net.createServer((client) => void this.handle(client));
      server.once("error", reject);
      server.listen({ port: 0, host: "127.0.0.1", backlog: 511 }, () => {
        server.off("error", reject);
        server.on("error", (err) => this.opts.log?.warn("sandbox proxy forwarder error", { error: err.message }));
        this.server = server;
        this.listenPort = (server.address() as net.AddressInfo).port;
        resolve(this.listenPort);
      });
    }).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async stop(): Promise<void> {
    await this.starting?.catch(() => undefined);
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private track(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy());
  }

  private async connect(client: net.Socket, dest: { host: string; port: number }, tunnel: boolean) {
    const { allowHost, allowDirect } = this.opts;
    try {
      if (allowHost && !allowHost(dest.host, dest.port)) return refuse(client, "403 Forbidden");
      const upstream = this.opts.upstream();
      const secure = upstream?.url.protocol === "https:";
      let { host, port } = dest;
      if (upstream) {
        host = upstream.url.hostname.replace(/^\[|\]$/g, "");
        port = upstream.url.port ? Number(upstream.url.port) : secure ? 443 : 80;
      } else {
        if (allowDirect?.() !== true) throw new Error("No route");
        const checked = await privateDestination(new URL(`http://${authority(host, port)}`), this.opts.lookup);
        // DNS is asynchronous. A route or allowlist change during lookup must not grant direct access.
        if (client.destroyed) return;
        if (checked.private || (allowHost && !allowHost(host, port))) return refuse(client, "403 Forbidden");
        if (allowDirect() !== true) return refuse(client, "502 Bad Gateway");
        host = checked.addresses.find((ip) => isIP(ip) === 4) ?? checked.addresses[0]!;
      }
      const socket = secure
        ? tls.connect({ host, port, ...(isIP(host) ? {} : { servername: host }) })
        : net.connect({ host, port });
      this.track(socket);
      client.once("close", () => socket.destroy());
      socket.setNoDelay(true);
      await opened(socket, secure);
      return { socket, upstream };
    } catch {
      // Preserve the original connection reset for plain requests from unrestricted forwarders.
      if (!tunnel && !allowHost && !allowDirect) return void client.destroy();
      return refuse(client, "502 Bad Gateway");
    }
  }

  private async handle(client: net.Socket): Promise<void> {
    this.track(client);
    client.setNoDelay(true);
    client.on("error", () => client.destroy());
    const reader = new HandshakeReader(client);
    const headTimer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);
    let head: string;
    try {
      head = (await reader.read(headLength)).toString("latin1");
      client.pause();
    } catch {
      client.destroy();
      return;
    } finally {
      clearTimeout(headTimer);
    }
    const lines = head.slice(0, -4).split("\r\n");
    const [method = "", target = "", version = "", ...extra] = (lines[0] ?? "").split(" ");
    if (extra.length || !/^HTTP\/1\.[01]$/.test(version) || !/^[A-Z]{1,16}$/.test(method)) return refuse(client, "400 Bad Request");
    if (method === "CONNECT") return this.tunnel(client, reader, target);
    return this.forward(client, reader, method, target, lines.slice(1));
  }

  /** `CONNECT host:port`: send a fresh handshake only when going through an upstream. */
  private async tunnel(client: net.Socket, reader: HandshakeReader, target: string): Promise<void> {
    const dest = splitHostPort(target, 443);
    if (!dest || !(HOST_RE.test(dest.host) || isIP(dest.host))) return refuse(client, "400 Bad Request");
    const connected = await this.connect(client, dest, true);
    if (!connected) return;
    const { socket, upstream } = connected;
    if (!upstream) return this.establish(client, reader, socket);
    const where = authority(dest.host, dest.port);
    socket.write(`CONNECT ${where} HTTP/1.1\r\nHost: ${where}\r\n${upstream.authorization ? `Proxy-Authorization: ${upstream.authorization}\r\n` : ""}\r\n`);
    const answer = new HandshakeReader(socket);
    const timer = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT_MS);
    let status = 0;
    try {
      const response = (await answer.read(headLength)).toString("latin1");
      status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1] ?? 0);
    } catch {
      status = 0;
    } finally {
      clearTimeout(timer);
    }
    if (status < 200 || status > 299) {
      answer.release();
      socket.destroy();
      this.opts.log?.debug("sandbox proxy: the configured proxy refused a tunnel", { status });
      // Only the status class reaches the command: the proxy's own reply may name itself.
      return refuse(client, status === 407 ? "502 Bad Gateway (proxy authentication failed)" : "502 Bad Gateway");
    }
    this.establish(client, reader, socket, answer.release());
  }

  private establish(client: net.Socket, reader: HandshakeReader, socket: net.Socket, early?: Buffer): void {
    const pending = reader.release();
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    if (early?.length) client.write(early);
    if (pending.length) socket.write(pending);
    this.join(client, socket);
  }

  /** Plain HTTP uses absolute form for a proxy and origin form for a direct connection. */
  private async forward(client: net.Socket, reader: HandshakeReader, method: string, target: string, headers: string[]): Promise<void> {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return refuse(client, "400 Bad Request");
    }
    if (url.protocol !== "http:" || url.username || url.password) return refuse(client, "400 Bad Request");
    const dest = splitHostPort(url.host, 80);
    if (!dest) return refuse(client, "400 Bad Request");
    let remaining: number | undefined;
    if (this.opts.allowHost) {
      // One checked request per socket. Never pipe a second proxy request behind the first body.
      for (const line of headers) {
        if (!/^[!#$%&'*+.^_`|~0-9a-z-]+:[^\r\n\0]*$/i.test(line) || /^transfer-encoding:/i.test(line)) return refuse(client, "400 Bad Request");
        if (/^content-length:/i.test(line)) {
          const length = /^content-length:[ \t]*(\d+)[ \t]*$/i.exec(line)?.[1];
          if (remaining !== undefined || !Number.isSafeInteger(Number(length))) return refuse(client, "400 Bad Request");
          remaining = Number(length);
        }
      }
      remaining ??= 0;
    }
    const connected = await this.connect(client, dest, false);
    if (!connected) return;
    const { socket, upstream } = connected;
    const rewriteHost = !upstream || !!this.opts.allowHost;
    const kept = headers.filter((line) => !HOP_HEADERS.test(line) && !(rewriteHost && /^host:/i.test(line)));
    if (rewriteHost) kept.unshift(`Host: ${url.host}`);
    const auth = upstream?.authorization ? [`Proxy-Authorization: ${upstream.authorization}`] : [];
    const path = upstream ? url.href : url.pathname + url.search;
    socket.write(`${method} ${path} HTTP/1.1\r\n${[...kept, ...auth, "Connection: close"].join("\r\n")}\r\n\r\n`);
    const pending = reader.release();
    if (remaining === undefined) {
      if (pending.length) socket.write(pending);
      return this.join(client, socket);
    }
    let left = remaining;
    socket.on("error", () => client.destroy());
    socket.pipe(client);
    const writeBody = (chunk: Buffer) => {
      const body = chunk.subarray(0, left);
      left -= body.length;
      if (body.length && !socket.write(body)) client.pause();
      if (left === 0) client.pause();
    };
    socket.on("drain", () => { if (left) client.resume(); });
    client.on("data", writeBody);
    writeBody(pending);
    if (left && !socket.writableNeedDrain) client.resume();
    socket.resume();
  }

  private join(client: net.Socket, socket: net.Socket): void {
    const close = () => {
      client.destroy();
      socket.destroy();
    };
    client.on("close", close);
    socket.on("close", close);
    socket.on("error", close);
    client.pipe(socket);
    socket.pipe(client);
    client.resume();
    socket.resume();
  }
}

/**
 * The sandbox's side of the router: which route the next command gets, and the forwarder it uses
 * when that route is the proxy. The forwarder starts with the first proxied command.
 */
export class SandboxEgress {
  private readonly forwarder: SandboxProxyForwarder;
  private memberForwarder?: SandboxProxyForwarder;

  constructor(private readonly router: Pick<ProxyRouter, "route"> & Partial<Pick<ProxyRouter, "settled">> = {
    route: () => ({ unavailable: false, remoteDns: false, directAccess: "all" }),
  }, log?: Pick<Logger, "debug" | "warn">) {
    this.forwarder = new SandboxProxyForwarder({ upstream: () => sandboxUpstream(router), ...(log ? { log } : {}) });
  }

  /** The route now, without starting anything (for the console and the runtime state). */
  peek(): SandboxRoute["mode"] {
    const route = this.router.route("sandbox");
    if (route.unavailable) return "blocked";
    if (!route.proxy) return "direct";
    // A proxy the forwarder cannot use closes the route, as `resolve` would.
    return sandboxUpstream(this.router) ? "proxy" : "blocked";
  }

  /** Resolves once a proxy change that is still being applied has taken effect. */
  async settled(): Promise<void> {
    await this.router.settled?.();
  }

  /** The route for the next command; starts the forwarder when it is the proxy. */
  async resolve(): Promise<SandboxRoute> {
    await this.router.settled?.();
    const mode = this.peek();
    if (mode !== "proxy") return { mode };
    if (!sandboxUpstream(this.router)) return { mode: "blocked" };
    try {
      return { mode: "proxy", port: await this.forwarder.start() };
    } catch {
      return { mode: "blocked" };
    }
  }

  /** Even a direct route needs a separate, kernel-pinned port for restricted members. */
  async resolveMember(hosts: () => readonly string[]): Promise<Exclude<SandboxRoute, { mode: "direct" }>> {
    await this.settled();
    if (this.peek() === "blocked") return { mode: "blocked" };
    this.memberForwarder ??= new SandboxProxyForwarder({
      upstream: () => sandboxUpstream(this.router),
      allowDirect: () => this.peek() === "direct",
      allowHost: (host) => hostMatchesAllowlist(host, hosts()),
    });
    try {
      return { mode: "proxy", port: await this.memberForwarder.start() };
    } catch {
      return { mode: "blocked" };
    }
  }

  async stop(): Promise<void> {
    await Promise.all([this.forwarder.stop(), this.memberForwarder?.stop()]);
  }
}
