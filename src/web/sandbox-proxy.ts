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
 * Fail closed: the forwarder asks the router for the route on every connection and never connects to a
 * destination directly. When the proxy is missing, broken or unreachable, a `CONNECT` gets
 * `502 Bad Gateway` and a plain request has its connection closed.
 */
import net, { isIP } from "node:net";
import tls from "node:tls";
import type { Logger } from "../logger";
import type { FetchProxy, ProxyRouter } from "./proxy-router";
import { HandshakeReader, headLength, HOP_HEADERS, splitHostPort } from "./socks";

const HEAD_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 300_000;
const HOST_RE = /^[a-z0-9_]([a-z0-9_.-]{0,252})$/i;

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
  /** The configured proxy, read for every connection; null closes the route. */
  upstream: () => Upstream | null;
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

  private async connectUpstream(upstream: Upstream): Promise<net.Socket> {
    const secure = upstream.url.protocol === "https:";
    const host = upstream.url.hostname.replace(/^\[|\]$/g, "");
    const port = upstream.url.port ? Number(upstream.url.port) : secure ? 443 : 80;
    const socket = secure
      ? tls.connect({ host, port, ...(isIP(host) ? {} : { servername: host }) })
      : net.connect({ host, port });
    this.track(socket);
    socket.setNoDelay(true);
    await opened(socket, secure);
    return socket;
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

  /** `CONNECT host:port`: a tunnel through the configured proxy. */
  private async tunnel(client: net.Socket, reader: HandshakeReader, target: string): Promise<void> {
    const dest = splitHostPort(target, 443);
    if (!dest || !(HOST_RE.test(dest.host) || isIP(dest.host))) return refuse(client, "400 Bad Request");
    const upstream = this.opts.upstream();
    if (!upstream) return refuse(client, "502 Bad Gateway");
    let socket: net.Socket;
    try {
      socket = await this.connectUpstream(upstream);
    } catch {
      return refuse(client, "502 Bad Gateway");
    }
    client.once("close", () => socket.destroy());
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
    const early = answer.release();
    const pending = reader.release();
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    if (early.length) client.write(early);
    if (pending.length) socket.write(pending);
    this.join(client, socket);
  }

  /** A plain `http://` request in absolute form: forwarded to the configured proxy, one per connection. */
  private async forward(client: net.Socket, reader: HandshakeReader, method: string, target: string, headers: string[]): Promise<void> {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return refuse(client, "400 Bad Request");
    }
    if (url.protocol !== "http:" || url.username || url.password) return refuse(client, "400 Bad Request");
    const upstream = this.opts.upstream();
    // No route, no connection: the command sees a reset, never a direct connection or a made-up answer.
    if (!upstream) {
      client.destroy();
      return;
    }
    let socket: net.Socket;
    try {
      socket = await this.connectUpstream(upstream);
    } catch {
      client.destroy();
      return;
    }
    client.once("close", () => socket.destroy());
    const kept = headers.filter((line) => !HOP_HEADERS.test(line));
    const auth = upstream.authorization ? [`Proxy-Authorization: ${upstream.authorization}`] : [];
    socket.write(`${method} ${url.href} HTTP/1.1\r\n${[...kept, ...auth, "Connection: close"].join("\r\n")}\r\n\r\n`);
    const pending = reader.release();
    if (pending.length) socket.write(pending);
    this.join(client, socket);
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

  constructor(private readonly router: Pick<ProxyRouter, "route"> & Partial<Pick<ProxyRouter, "settled">>, log?: Pick<Logger, "debug" | "warn">) {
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

  stop(): Promise<void> {
    return this.forwarder.stop();
  }
}
