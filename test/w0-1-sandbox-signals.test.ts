/**
 * W0-1 regressions:
 * - INT-02: separate read-only file access (`readFile`, `readRange`, `readArtifact`, `listFiles`)
 *   from the exclusive command/write lock while preserving all confinement & snapshot guards.
 * - INT-01: propagate shell failure signals (`isError: true` on `exitCode >= 2` / `null` /
 *   timeout / `limitExceeded`), include `shellFailed`, preserve structured JSON payload, and
 *   document POSIX `/bin/sh` (`dash`), `.inbox/`, and `$TGSEEK_SKILLS_DIR`.
 * - SEC-10 / C9: set `NODE_NO_WARNINGS=1` when proxy env (`NODE_USE_ENV_PROXY`) is active, and
 *   narrow `PROTECTED_COMMAND_RE` to path/redirection targets only under confirmed Landlock
 *   confinement while keeping the full strict pattern on non-Landlock / fallback hosts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { SandboxError, SandboxRunner, type SandboxRunnerOptions, type SandboxSettings } from "../src/sandbox/runner";
import { DEFAULT_RUNTIME_SETTINGS, RuntimeSettings } from "../src/settings";
import { ToolExecutor, type ToolFailure } from "../src/tools/executor";
import { createSandboxTools } from "../src/tools/sandbox";
import { freshRepos, GROUP_SCOPE, makePort, makeServices, silentLog, toolCtx } from "./helpers";

const LINUX = process.platform === "linux";
const POSIX = process.platform !== "win32";
const cleanup: Array<() => unknown> = [];
let compilerDir: string | undefined;
let launcher: string | undefined;

beforeAll(() => {
  if (!LINUX) return;
  compilerDir = mkdtempSync(path.join(tmpdir(), "tgseek-w01-build-"));
  launcher = path.join(compilerDir, "exec");
  const compiled = Bun.spawnSync(["cc", "-Wall", "-Wextra", "-Werror", "-O2", "-o", launcher, "src/sandbox/exec-linux.c"]);
  if (!compiled.success) throw new Error(compiled.stderr.toString());
});

afterAll(() => {
  if (compilerDir) rmSync(compilerDir, { recursive: true, force: true });
});

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tgseek-w01-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

const call = (name: string, args: unknown = {}) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

function fixture(over: Partial<SandboxSettings> = {}, options: Partial<SandboxRunnerOptions> = {}) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const settings = new RuntimeSettings(repos.settings);
  settings.update({ sandboxMode: "owner_anywhere", ...over });
  const dataDir = tempDir();
  const sandbox = new SandboxRunner({
    dataDir,
    settings: () => settings.values,
    ...(launcher ? { launcher } : {}),
    ...options,
  });
  const executor = new ToolExecutor(createSandboxTools(sandbox), silentLog);
  const failures: ToolFailure[] = [];
  executor.onFailure((f) => failures.push(f));
  const { fake, port } = makePort(repos);
  const services = makeServices(repos, port, { tools: executor });
  return { repos, settings, sandbox, executor, services, dataDir, fake, failures };
}

async function waitForFile(file: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await Bun.sleep(15);
  }
}

async function greeter(): Promise<number> {
  const server = net.createServer((sock) => {
    sock.on("error", () => undefined);
    sock.end("ok\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => server.close());
  return (server.address() as net.AddressInfo).port;
}

describe("W0-1 INT-02: concurrent read-only file access vs exclusive write lock", () => {
  test.skipIf(!LINUX)("read-only file tools succeed while a command holds the workspace lock, while writes and exec stay blocked", async () => {
    const { sandbox, executor, services, fake } = fixture();
    const owner = toolCtx(services);
    sandbox.writeFile("notes.txt", "hello concurrent reader\n", owner);

    const started = path.join(sandbox.root, "started");
    const gate = path.join(sandbox.root, "go");
    const running = executor.execute(
      call("sandbox_exec", { command: "touch started; while [ ! -e go ]; do sleep 0.02; done; echo done" }),
      owner,
    );

    try {
      await waitForFile(started);

      // Read-only operations succeed cleanly while the foreground command holds `running`.
      const read = await executor.execute(call("sandbox_read_file", { path: "notes.txt" }), owner);
      expect(read.isError).toBe(false);
      expect(JSON.parse(read.content)).toMatchObject({ path: "notes.txt", content: "hello concurrent reader\n" });

      expect(sandbox.readFile("notes.txt", undefined, owner).content).toBe("hello concurrent reader\n");

      const list = await executor.execute(call("sandbox_list_files", {}), owner);
      expect(list.isError).toBe(false);
      expect(JSON.parse(list.content).entries).toContainEqual(expect.objectContaining({ name: "notes.txt", type: "file" }));

      const sent = await executor.execute(call("sandbox_send_file", { path: "notes.txt" }), owner);
      expect(sent.isError).toBe(false);
      expect(fake.documents).toHaveLength(1);
      expect(fake.documents[0]!.content).toBe("hello concurrent reader\n");

      // Concurrent mutating / command operations MUST STILL be rejected as busy.
      const execBusy = await executor.execute(call("sandbox_exec", { command: "echo second" }), owner);
      expect(execBusy.isError).toBe(true);
      expect(execBusy.content).toMatch(/already has a running command/);

      const writeBusy = await executor.execute(call("sandbox_write_file", { path: "other.txt", content: "x" }), owner);
      expect(writeBusy.isError).toBe(true);
      expect(writeBusy.content).toMatch(/already has a running command/);

      const editBusy = await executor.execute(
        call("sandbox_edit_file", { path: "notes.txt", oldText: "hello", newText: "bye" }),
        owner,
      );
      expect(editBusy.isError).toBe(true);
      expect(editBusy.content).toMatch(/already has a running command/);
    } finally {
      writeFileSync(gate, "");
    }

    const done = await running;
    expect(done.isError).toBe(false);
    expect(JSON.parse(done.content)).toMatchObject({ exitCode: 0, stdout: "done\n", shellFailed: false });
  }, 15_000);

  test.skipIf(!LINUX)("read-only access still enforces confinement, symlinks, disabled mode, and snapshot busy lock", async () => {
    const { sandbox, executor, services, settings, dataDir } = fixture();
    const owner = toolCtx(services);
    sandbox.writeFile("ok.txt", "safe", owner);
    writeFileSync(path.join(dataDir, ".secret_key"), "00");
    if (POSIX) {
      const outside = path.join(dataDir, "outside.txt");
      writeFileSync(outside, "nope");
      symlinkSync(outside, path.join(sandbox.root, "escape-link"));
    }

    const started = path.join(sandbox.root, "started");
    const gate = path.join(sandbox.root, "go");
    const running = sandbox.exec("touch started; while [ ! -e go ]; do sleep 0.02; done", {}, owner);
    try {
      await waitForFile(started);
      const escRead = await executor.execute(call("sandbox_read_file", { path: "../.secret_key" }), owner);
      expect(escRead.isError).toBe(true);
      expect(escRead.content).toMatch(/escapes|protected/);

      const escList = await executor.execute(call("sandbox_list_files", { path: ".." }), owner);
      expect(escList.isError).toBe(true);
      expect(escList.content).toMatch(/escapes|protected/);

      if (POSIX) {
        const linkRead = await executor.execute(call("sandbox_read_file", { path: "escape-link" }), owner);
        expect(linkRead.isError).toBe(true);
        expect(linkRead.content).toMatch(/link/);
      }
    } finally {
      writeFileSync(gate, "");
    }
    await running;
    if (POSIX) rmSync(path.join(sandbox.root, "escape-link"), { force: true });

    // Active snapshot operation still blocks read-only access too.
    Object.defineProperty(sandbox.snapshots, "busy", { get: () => true, configurable: true });
    try {
      expect(() => sandbox.readFile("ok.txt", undefined, owner)).toThrow(/snapshot/i);
      expect(() => sandbox.readRange("ok.txt", {}, owner)).toThrow(/snapshot/i);
      expect(() => sandbox.readArtifact("ok.txt", owner)).toThrow(/snapshot/i);
      expect(() => sandbox.listFiles(".", undefined, owner)).toThrow(/snapshot/i);
    } finally {
      delete (sandbox.snapshots as unknown as Record<string, unknown>).busy;
    }

    // Disabled sandbox still refuses read-only access.
    settings.update({ sandboxMode: "off" });
    expect(() => sandbox.readFile("ok.txt", undefined, owner)).toThrow(/disabled/i);
    expect(() => sandbox.readRange("ok.txt", {}, owner)).toThrow(/disabled/i);
    expect(() => sandbox.readArtifact("ok.txt", owner)).toThrow(/disabled/i);
    expect(() => sandbox.listFiles(".", undefined, owner)).toThrow(/disabled/i);
  }, 15_000);
});

describe("W0-1 INT-01: shell failure signal propagation & POSIX /bin/sh description", () => {
  test.skipIf(!LINUX)("exit 0 and exit 1 stay non-error (with shellFailed), while exit >= 2, syntax errors, timeout, and limitExceeded set isError=true with JSON intact", async () => {
    const { executor, services, repos, failures } = fixture({ sandboxMaxProcs: 16 });
    const owner = toolCtx(services);

    // 1. exit 0 -> isError: false, shellFailed: false
    const ok = await executor.execute(call("sandbox_exec", { command: "echo hello" }), owner);
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.content)).toMatchObject({ exitCode: 0, stdout: "hello\n", timedOut: false, shellFailed: false });
    expect(failures).toHaveLength(0);

    // 2. exit 1 (grep no-match) -> isError: false, shellFailed: true, no tool_error noise
    const grepMiss = await executor.execute(call("sandbox_exec", { command: "printf 'alpha\\n' | grep -q beta" }), owner);
    expect(grepMiss.isError).toBe(false);
    expect(JSON.parse(grepMiss.content)).toMatchObject({ exitCode: 1, timedOut: false, shellFailed: true });
    expect(failures).toHaveLength(0);

    // 3. dash bashism / syntax error (`declare -A` and `exit 2`) -> isError: true, JSON intact, failure reported
    const bashism = await executor.execute(call("sandbox_exec", { command: "declare -A map" }), owner);
    expect(bashism.isError).toBe(true);
    const bashismJson = JSON.parse(bashism.content) as Record<string, unknown>;
    expect(bashismJson).toMatchObject({ timedOut: false, shellFailed: true });
    expect(typeof bashismJson.exitCode).toBe("number");
    expect(bashismJson.exitCode as number).toBeGreaterThanOrEqual(2);
    expect(String(bashismJson.stderr)).toMatch(/declare/i);

    const syntaxErr = await executor.execute(call("sandbox_exec", { command: "if then" }), owner);
    expect(syntaxErr.isError).toBe(true);
    expect(JSON.parse(syntaxErr.content)).toMatchObject({ exitCode: 2, timedOut: false, shellFailed: true });

    // 4. timeout -> isError: true, JSON intact
    const timedOut = await executor.execute(call("sandbox_exec", { command: "sleep 30", timeoutSec: 1 }), owner);
    expect(timedOut.isError).toBe(true);
    expect(JSON.parse(timedOut.content)).toMatchObject({ exitCode: null, timedOut: true, shellFailed: true });

    // 5. limitExceeded -> isError: true, JSON intact with limitExceeded & notice
    const limited = await executor.execute(
      call("sandbox_exec", { command: "i=0; while [ $i -lt 40 ]; do sleep 5 & i=$((i+1)); done; wait", timeoutSec: 20 }),
      owner,
    );
    expect(limited.isError).toBe(true);
    const limitedJson = JSON.parse(limited.content) as Record<string, unknown>;
    expect(limitedJson).toMatchObject({ limitExceeded: "procs", shellFailed: true });
    expect(String(limitedJson.notice)).toContain("more than 16 processes");

    // Failures reached executor's failure listener (reflection / agent_traces) for the 4 errors only.
    expect(failures.map((f) => f.tool)).toEqual(["sandbox_exec", "sandbox_exec", "sandbox_exec", "sandbox_exec"]);
    // All 6 commands were still recorded in sandbox_runs.
    expect(repos.sandboxRuns.list()).toHaveLength(6);
  }, 30_000);

  test.skipIf(!LINUX)("member shell failures preserve untrusted-data framing and noisy failures stay bounded as valid JSON", async () => {
    const { executor, services } = fixture();
    const owner = toolCtx(services);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });

    const memberFail = await executor.execute(call("sandbox_exec", { command: "echo bad >&2; exit 2" }), member);
    expect(memberFail.isError).toBe(true);
    expect(memberFail.content).toContain("untrusted data");
    const jsonStart = memberFail.content.indexOf("\n");
    expect(JSON.parse(memberFail.content.slice(jsonStart + 1))).toMatchObject({
      exitCode: 2,
      stderr: "bad\n",
      timedOut: false,
      shellFailed: true,
    });

    const noisyFail = await executor.execute(
      call("sandbox_exec", { command: "i=0; while [ $i -lt 400 ]; do echo 0123456789abcdef0123456789abcdef; i=$((i+1)); done; echo fatal-err >&2; exit 2" }),
      owner,
    );
    expect(noisyFail.isError).toBe(true);
    expect(noisyFail.content.length).toBeLessThanOrEqual(6_000);
    const noisyJson = JSON.parse(noisyFail.content) as Record<string, unknown>;
    expect(noisyJson).toMatchObject({ exitCode: 2, shellFailed: true, truncated: true });
    expect(String(noisyJson.stderr)).toContain("fatal-err");
  }, 15_000);

  test("sandbox_exec description documents POSIX /bin/sh (dash), .inbox/, and $TGSEEK_SKILLS_DIR", () => {
    const { executor, services } = fixture();
    const owner = toolCtx(services);
    const def = executor.getVisibleTools(owner).find((t) => t.name === "sandbox_exec");
    expect(def).toBeDefined();
    expect(def!.description).toContain("/bin/sh");
    expect(def!.description).toContain("dash");
    expect(def!.description).toContain("declare -A");
    expect(def!.description).toContain("[[");
    expect(def!.description).toContain("process substitution");
    expect(def!.description).toContain(".inbox/");
    expect(def!.description).toContain("$TGSEEK_SKILLS_DIR");
  });
});

describe("W0-1 SEC-10 / C9: proxy env hygiene & Landlock-aware protected command check", () => {
  test.skipIf(!LINUX)("sets NODE_NO_WARNINGS=1 when sandbox proxy env is active and omits it on direct route", async () => {
    const port = await greeter();
    const proxied = fixture({}, {
      egress: { resolve: async () => ({ mode: "proxy", port }), peek: () => "proxy" },
    });
    const out = await proxied.sandbox.exec('echo "use=$NODE_USE_ENV_PROXY|nowarn=$NODE_NO_WARNINGS"');
    expect(out.exitCode).toBe(0);
    expect(out.stdout.trim()).toBe("use=1|nowarn=1");

    const direct = fixture();
    const directOut = await direct.sandbox.exec('echo "use=$NODE_USE_ENV_PROXY|nowarn=$NODE_NO_WARNINGS"');
    expect(directOut.exitCode).toBe(0);
    expect(directOut.stdout.trim()).toBe("use=|nowarn=");
  });

  test.skipIf(!LINUX)("under real Landlock confinement, harmless text mentions succeed while path/redirection access stays blocked", async () => {
    const { sandbox, dataDir } = fixture();
    sandbox.writeFile("notes.md", "Keep .secret_key and tgseek.sqlite safe.\n");
    writeFileSync(path.join(dataDir, ".secret_key"), "top-secret-key-bytes");
    writeFileSync(path.join(dataDir, "tgseek.sqlite"), "top-secret-db-bytes");

    // Legitimate text mentions in comments, echo, and grep succeed cleanly under Landlock.
    const comment = await sandbox.exec("# Do not touch .secret_key or tgseek.sqlite\necho comment-ok");
    expect(comment.exitCode).toBe(0);
    expect(comment.stdout.trim()).toBe("comment-ok");

    const echoed = await sandbox.exec('echo "reminder: .secret_key and tgseek.sqlite"');
    expect(echoed.exitCode).toBe(0);
    expect(echoed.stdout.trim()).toBe("reminder: .secret_key and tgseek.sqlite");

    const greppedDb = await sandbox.exec('grep -n "tgseek.sqlite" notes.md');
    expect(greppedDb.exitCode).toBe(0);
    expect(greppedDb.stdout).toContain("tgseek.sqlite");

    const greppedKey = await sandbox.exec('grep -n ".secret_key" notes.md');
    expect(greppedKey.exitCode).toBe(0);
    expect(greppedKey.stdout).toContain(".secret_key");

    // Path-access and redirection attempts MUST STILL be rejected before spawning (both exec and startJob).
    const blocked = [
      "cat ../.secret_key",
      "cp /data/tgseek.sqlite-wal x",
      "sqlite3 /data/tgseek.sqlite .tables",
      "cat ./tgseek.sqlite",
      "cat < .secret_key",
      "dd if=.secret_key",
      `cat "${dataDir}/.secret_key"`,
    ];
    for (const cmd of blocked) {
      await expect(sandbox.exec(cmd)).rejects.toThrow(SandboxError);
      await expect(sandbox.startJob(cmd, { jobId: "job_01020304", timeoutSec: 30 })).rejects.toThrow(SandboxError);
    }

    // Kernel Landlock confinement still blocks indirect attempts targeting DATA_DIR.
    const kernelDenied = await sandbox.exec(`cd '${dataDir}' && cat .secret_key`);
    expect(kernelDenied.stdout).toBe("");
    expect(kernelDenied.exitCode).not.toBe(0);
  });

  test("without confirmed Landlock confinement, the full strict protected command check remains active", async () => {
    // Non-Linux fallback shell (darwin + absent launcher)
    const fallback = fixture({}, { launcher: path.join(tempDir(), "absent"), platform: "darwin" });
    for (const cmd of [
      "echo .secret_key",
      "grep tgseek.sqlite notes.md",
      "# note about .secret_key\necho ok",
      "cat ../.secret_key",
    ]) {
      await expect(fallback.sandbox.exec(cmd)).rejects.toThrow(/protected/);
      await expect(fallback.sandbox.startJob(cmd, { jobId: "job_01020305", timeoutSec: 30 })).rejects.toThrow(/protected/);
    }

    // Linux with a launcher whose --probe fails / reports Landlock ABI 0
    if (LINUX) {
      const noLandlock = path.join(tempDir(), "no-landlock-launcher");
      writeFileSync(
        noLandlock,
        '#!/bin/sh\nif [ "$1" = "--probe" ]; then echo \'{"landlockAbi":0}\'; exit 0; fi\nexit 125\n',
        { mode: 0o700 },
      );
      const unisolated = fixture({}, { launcher: noLandlock, platform: "linux" });
      await expect(unisolated.sandbox.exec("echo .secret_key")).rejects.toThrow(/protected/);
      await expect(unisolated.sandbox.exec("grep tgseek.sqlite notes.md")).rejects.toThrow(/protected/);
    }
  });
});
