import { spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CODE_BYTES = 64 * 1024;
const TIMEOUT_MS = 15_000;
const VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26"]);

const inputSchema = {
  type: "object",
  properties: { code: { type: "string", maxLength: MAX_CODE_BYTES } },
  required: ["code"],
  additionalProperties: false,
};
const tools = [
  {
    name: "python_run",
    description: "Run Python in a temporary directory without network access.",
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "bash_exec",
    description: "Run Bash in a temporary directory without network access.",
    inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

async function run(name: string, code: string, isolate: string, timeoutMs: number) {
  const python = name === "python_run";
  const program = Bun.which(python ? "python3" : "bash", { PATH: "/usr/local/bin:/usr/bin:/bin" });
  if (!program) throw new Error("Sandbox interpreter unavailable.");

  const cwd = join(await realpath("/tmp"), `run-${randomUUID()}`);
  await mkdir(cwd, { mode: 0o700 });
  try {
    const script = join(cwd, "script.py");
    if (python) await Bun.write(script, code);
    const args = python ? ["-I", "-u", script] : ["--noprofile", "--norc", "-c", code];
    const child = spawn(isolate, [python ? "python" : "bash", cwd, await realpath(program), ...args], {
      cwd,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let outputLimited = false;
    const stopGroup = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      const remaining = MAX_OUTPUT_BYTES - bytes;
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES && !outputLimited) {
        outputLimited = true;
        stopGroup();
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopGroup();
    }, timeoutMs);
    try {
      child.stdout.on("data", collect(stdout));
      child.stderr.on("data", collect(stderr));
      child.once("exit", stopGroup);
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      return {
        exitCode, timedOut, outputLimited,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

interface RpcRequest {
  jsonrpc?: unknown;
  method?: unknown;
  id?: unknown;
  params?: { protocolVersion?: unknown; name?: unknown; arguments?: { code?: unknown } };
}

export function serveSandbox({
  token, hostname = "127.0.0.1", port = 8788, isolate = "/app/isolate", timeoutMs = TIMEOUT_MS,
}: { token: string; hostname?: string; port?: number; isolate?: string; timeoutMs?: number }) {
  if (!token.trim()) throw new Error("SANDBOX_AUTH_TOKEN is required.");
  const expected = digest(`Bearer ${token}`);
  let running = false;

  return Bun.serve({
    hostname, port, maxRequestBodySize: 512 * 1024, idleTimeout: 20,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/healthz" && req.method === "GET") return new Response("ok");
      if (path !== "/mcp") return new Response(null, { status: 404 });
      if (req.headers.has("origin")) return new Response(null, { status: 403 });
      if (!timingSafeEqual(digest(req.headers.get("authorization") ?? ""), expected)) {
        return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      const raw = await req.json().catch(() => null) as RpcRequest | null;
      const id = typeof raw?.id === "number" || typeof raw?.id === "string" ? raw.id : null;
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      const error = (code: number, message: string) => Response.json({ jsonrpc: "2.0", id, error: { code, message } });
      if (raw?.jsonrpc !== "2.0" || typeof raw.method !== "string") return error(-32600, "Invalid request.");
      if (raw.method === "notifications/initialized" && raw.id === undefined) return new Response(null, { status: 202 });
      if (id === null) return error(-32600, "Invalid request ID.");
      if (raw.method === "initialize") {
        const requested = raw.params?.protocolVersion;
        return reply({
          protocolVersion: typeof requested === "string" && VERSIONS.has(requested) ? requested : "2025-11-25",
          serverInfo: { name: "tgseek-sandbox", version: "1" },
          capabilities: { tools: {} },
        });
      }
      if (raw.method === "tools/list") return reply({ tools });
      if (raw.method !== "tools/call") return error(-32601, "Method not found.");
      const { name, arguments: args } = raw.params ?? {};
      if (typeof name !== "string" || !tools.some((tool) => tool.name === name) || typeof args?.code !== "string" ||
          Object.keys(args).length !== 1 || Buffer.byteLength(args.code) > MAX_CODE_BYTES ||
          args.code.includes("\0")) {
        return error(-32602, "Invalid sandbox tool or arguments.");
      }
      if (running) return error(-32000, "Sandbox is busy.");
      running = true;
      try {
        const result = await run(name, args.code, isolate, Math.min(TIMEOUT_MS, timeoutMs));
        return reply({ isError: result.exitCode !== 0 || result.outputLimited || result.timedOut,
          content: [{ type: "text", text: JSON.stringify(result) }] });
      } catch {
        return error(-32603, "Sandbox execution failed.");
      } finally {
        running = false;
      }
    },
  });
}

if (import.meta.main) {
  const { dlopen, FFIType } = await import("bun:ffi");
  const libc = dlopen("libc.so.6", { prctl: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  if (libc.symbols.prctl(4, 0, 0, 0, 0) !== 0) throw new Error("Could not protect the sandbox server process.");
  serveSandbox({ token: process.env.SANDBOX_AUTH_TOKEN ?? "", hostname: "0.0.0.0" });
}
