import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerSecret } from "../src/logger";
import { resolveSandboxPath, SandboxError, SandboxRunner, type SandboxSettings } from "../src/sandbox/runner";
import { DEFAULT_RUNTIME_SETTINGS, RuntimeSettings } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { createSandboxTools, SANDBOX_TOOL_NAMES } from "../src/tools/sandbox";
import { freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_ID, silentLog, toolCtx } from "./helpers";

const POSIX = process.platform !== "win32";
const cleanup: (() => void)[] = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tgseek-sandbox-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runner(over: Partial<SandboxSettings> = {}) {
  const dataDir = tempDataDir();
  const settings: SandboxSettings = { sandboxEnabled: true, sandboxTimeoutSec: 30, sandboxMaxOutputBytes: 65_536, ...over };
  return { dataDir, settings, runner: new SandboxRunner({ dataDir, settings: () => settings }) };
}

function toolFixture(enabled: boolean) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const settings = new RuntimeSettings(repos.settings);
  if (enabled) settings.update({ sandboxEnabled: true });
  const dataDir = tempDataDir();
  const sandbox = new SandboxRunner({ dataDir, settings: () => settings.values });
  const executor = new ToolExecutor(createSandboxTools(sandbox), silentLog);
  const services = makeServices(repos, makePort(repos).port, { tools: executor });
  return { repos, settings, sandbox, executor, services, dataDir };
}

const call = (name: string, args: unknown = {}) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

describe("settings", () => {
  test("the sandbox is off by default with safe limits", () => {
    expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject({ sandboxEnabled: false, sandboxTimeoutSec: 30, sandboxMaxOutputBytes: 65_536 });
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const settings = new RuntimeSettings(repos.settings);
    expect(() => settings.update({ sandboxTimeoutSec: 4 })).toThrow();
    expect(() => settings.update({ sandboxTimeoutSec: 121 })).toThrow();
    expect(() => settings.update({ sandboxMaxOutputBytes: 300_000 })).toThrow();
    expect(settings.update({ sandboxEnabled: true, sandboxTimeoutSec: 120 })).toMatchObject({ sandboxEnabled: true, sandboxTimeoutSec: 120 });
  });

  test("every runner operation refuses while disabled", async () => {
    const { runner: r } = runner({ sandboxEnabled: false });
    await expect(r.exec("echo hello")).rejects.toThrow(/disabled/);
    expect(() => r.readFile("a.txt")).toThrow(SandboxError);
    expect(() => r.writeFile("a.txt", "x")).toThrow(SandboxError);
    expect(() => r.listFiles()).toThrow(SandboxError);
  });
});

describe("tool visibility and executor re-check", () => {
  test("invisible and refused while the setting is off, even for the owner", async () => {
    const { executor, services } = toolFixture(false);
    const owner = toolCtx(services);
    expect(owner.isOwnerDm).toBe(true);
    for (const name of SANDBOX_TOOL_NAMES) expect(executor.visibleNames(owner)).not.toContain(name);
    const out = await executor.execute(call("sandbox_exec", { command: "echo hello" }), owner);
    expect(out.isError).toBe(true);
    expect(out.content).toContain("无权使用");
  });

  test("invisible and refused for non-owners and outside the owner's private chat", async () => {
    const { executor, services } = toolFixture(true);
    const stranger = toolCtx(services, { callerId: "2000" });
    const groupOwner = toolCtx(services, { callerId: OWNER_ID, scopeKey: GROUP_SCOPE });
    // A non-owner who somehow holds `system` in a direct chat is still refused.
    const forged = toolCtx(services, { callerId: "2000", caps: ["system", "chat"] });
    for (const ctx of [stranger, groupOwner, forged]) {
      expect(executor.visibleNames(ctx).filter((n) => n.startsWith("sandbox_"))).toEqual([]);
      const out = await executor.execute(call("sandbox_exec", { command: "echo hello" }), ctx);
      expect(out.isError).toBe(true);
      expect(out.content).toContain("无权使用");
    }
  });

  test("visible and allowed for the owner when enabled; turning it off applies at once", async () => {
    const { executor, services, settings } = toolFixture(true);
    const owner = toolCtx(services);
    expect(executor.visibleNames(owner)).toEqual([...SANDBOX_TOOL_NAMES]);
    const out = await executor.execute(call("sandbox_exec", { command: "echo hello" }), owner);
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content)).toMatchObject({ exitCode: 0, timedOut: false });
    expect(JSON.parse(out.content).stdout).toContain("hello");
    settings.update({ sandboxEnabled: false });
    expect(executor.visibleNames(owner)).toEqual([]);
    expect((await executor.execute(call("sandbox_exec", { command: "echo hello" }), owner)).isError).toBe(true);
  });

  test("file tools work end to end through the executor", async () => {
    const { executor, services, sandbox } = toolFixture(true);
    const owner = toolCtx(services);
    const write = await executor.execute(call("sandbox_write_file", { path: "notes/today.md", content: "# hi\n你好" }), owner);
    expect(write.isError).toBe(false);
    expect(readFileSync(path.join(sandbox.root, "notes", "today.md"), "utf8")).toBe("# hi\n你好");
    const read = await executor.execute(call("sandbox_read_file", { path: "notes/today.md" }), owner);
    expect(JSON.parse(read.content)).toMatchObject({ path: "notes/today.md", content: "# hi\n你好", truncated: false });
    const list = await executor.execute(call("sandbox_list_files", {}), owner);
    expect(JSON.parse(list.content).entries).toContainEqual({ name: "notes", type: "dir", size: 0 });
    const escape = await executor.execute(call("sandbox_read_file", { path: "../.secret_key" }), owner);
    expect(escape.isError).toBe(true);
    expect(escape.content).toMatch(/escapes|protected/);
  });
});

describe("command execution", () => {
  test("runs commands, reports exit codes and captures stderr", async () => {
    const { runner: r } = runner();
    const ok = await r.exec("echo hello");
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.trim()).toBe("hello");
    expect(ok.timedOut).toBe(false);
    const failed = await r.exec("exit 3");
    expect(failed.exitCode).toBe(3);
    const err = await r.exec("echo oops 1>&2");
    expect(err.stderr.trim()).toBe("oops");
    expect(err.stdout).toBe("");
  });

  test("runs in the workspace with a clean environment", async () => {
    const { runner: r } = runner();
    const marker = "parent-only-credential-value";
    process.env.TGSEEK_SANDBOX_TEST_SECRET = marker;
    try {
      const out = await r.exec(POSIX ? 'echo "[$TGSEEK_SANDBOX_TEST_SECRET]"; pwd; echo "$HOME"' : "echo [%TGSEEK_SANDBOX_TEST_SECRET%]& cd & echo %HOME%");
      expect(out.stdout).not.toContain(marker);
      if (POSIX) expect(out.stdout).toContain("[]");
      expect(out.stdout).toContain(r.root);
      const env = await r.exec(POSIX ? "env" : "set");
      expect(env.stdout).not.toContain(marker);
      expect(env.stdout).not.toContain("TGSEEK_SANDBOX_TEST_SECRET");
    } finally {
      delete process.env.TGSEEK_SANDBOX_TEST_SECRET;
    }
  });

  test("relative cwd stays inside the workspace", async () => {
    const { runner: r } = runner();
    r.writeFile("sub/a.txt", "x");
    const out = await r.exec(POSIX ? "pwd" : "cd", { cwd: "sub" });
    expect(out.stdout.trim()).toBe(path.join(r.root, "sub"));
    await expect(r.exec("echo x", { cwd: ".." })).rejects.toThrow(/escapes/);
    await expect(r.exec("echo x", { cwd: "missing" })).rejects.toThrow(/does not exist/);
  });

  test("command lines naming the master key or the database are refused", async () => {
    const { runner: r } = runner();
    await expect(r.exec("cat ../.secret_key")).rejects.toThrow(/protected/);
    await expect(r.exec("cp /data/tgseek.sqlite-wal x")).rejects.toThrow(/protected/);
  });

  test("registered secrets printed by a command are redacted", async () => {
    const { runner: r } = runner();
    const secret = "sbx-vault-secret-value-8812";
    registerSecret(secret);
    const out = await r.exec(`echo ${secret}`);
    expect(out.stdout).not.toContain(secret);
    expect(out.stdout).toContain("<redacted>");
    r.writeFile("leak.txt", `token=${secret}`);
    expect(r.readFile("leak.txt").content).not.toContain(secret);
  });

  test("output is capped", async () => {
    const { runner: r } = runner();
    const out = await r.exec(POSIX ? "i=0; while [ $i -lt 2000 ]; do echo 0123456789abcdef; i=$((i+1)); done" : "for /L %i in (1,1,2000) do @echo 0123456789abcdef", { maxOutputBytes: 1024 });
    expect(out.truncated).toBe(true);
    expect(out.stdout.endsWith("\n[truncated]")).toBe(true);
    expect(out.stdout.length).toBeLessThanOrEqual(1024 + "\n[truncated]".length);
  });

  test.skipIf(!POSIX)("a long-running command is killed at the timeout", async () => {
    const { runner: r } = runner();
    const started = Date.now();
    const out = await r.exec("sleep 30", { timeoutSec: 1 });
    expect(out.timedOut).toBe(true);
    expect(out.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test.skipIf(!POSIX)("a command ignoring SIGTERM is killed after the grace period", async () => {
    const { runner: r } = runner();
    const started = Date.now();
    const out = await r.exec("trap '' TERM; while true; do sleep 0.1; done", { timeoutSec: 1 });
    expect(out.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});

describe("paths and workspace files", () => {
  test("traversal, absolute paths outside and protected names are rejected", () => {
    const { runner: r, dataDir } = runner();
    r.ensureRoot();
    writeFileSync(path.join(dataDir, ".secret_key"), "00");
    for (const bad of ["../.secret_key", "../tgseek.sqlite", "a/../../x", path.join(dataDir, "tgseek.sqlite"), path.resolve(tmpdir()), POSIX ? "/etc/passwd" : "C:\\Windows\\win.ini"]) {
      expect(() => resolveSandboxPath(r.root, bad)).toThrow(SandboxError);
    }
    for (const bad of [".secret_key", "x/tgseek.sqlite-shm", "data/plugins/x.mjs"]) {
      expect(() => r.writeFile(bad, "x")).toThrow(/protected/);
    }
    expect(resolveSandboxPath(r.root, "a/b/../c")).toBe(path.join(r.root, "a", "c"));
    expect(resolveSandboxPath(r.root, path.join(r.root, "inside"))).toBe(path.join(r.root, "inside"));
  });

  test.skipIf(!POSIX)("symlinks that leave the workspace are rejected", () => {
    const { runner: r, dataDir } = runner();
    r.ensureRoot();
    const outside = path.join(dataDir, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret.txt"), "nope");
    symlinkSync(outside, path.join(r.root, "escape"));
    symlinkSync(path.join(outside, "secret.txt"), path.join(r.root, "file-link"));
    expect(() => r.readFile("escape/secret.txt")).toThrow(/link/);
    expect(() => r.readFile("file-link")).toThrow(/link/);
    expect(() => r.writeFile("escape/new.txt", "x")).toThrow(/link/);
    expect(existsSync(path.join(outside, "new.txt"))).toBe(false);
  });

  test("write, read, list and reset", () => {
    const { runner: r, dataDir } = runner();
    writeFileSync(path.join(dataDir, "keep.txt"), "outside the workspace");
    expect(r.writeFile("a/b/c.txt", "hello")).toEqual({ path: "a/b/c.txt", bytes: 5 });
    expect(r.readFile("a/b/c.txt")).toMatchObject({ content: "hello", size: 5, truncated: false });
    expect(r.readFile("a/b/c.txt", 2)).toMatchObject({ content: "he\n[truncated]", truncated: true });
    expect(() => r.writeFile("big.txt", "x".repeat(512 * 1024 + 1))).toThrow(/too large/);
    expect(() => r.readFile("missing.txt")).toThrow(/not found/);
    expect(() => r.readFile("a")).toThrow(/Not a regular file/);
    const list = r.listFiles();
    expect(list.entries.map((e) => e.name)).toContain("a");
    expect(r.listFiles("a/b").entries).toEqual([{ name: "c.txt", type: "file", size: 5 }]);
    r.resetWorkspace();
    expect(existsSync(r.root)).toBe(true);
    expect(r.listFiles().entries.filter((e) => e.name !== ".tmp")).toEqual([]);
    expect(readFileSync(path.join(dataDir, "keep.txt"), "utf8")).toBe("outside the workspace");
  });

  test("reset works while the sandbox is disabled", () => {
    const { runner: r, settings } = runner();
    r.writeFile("x.txt", "1");
    settings.sandboxEnabled = false;
    r.resetWorkspace();
    expect(existsSync(path.join(r.root, "x.txt"))).toBe(false);
  });
});
