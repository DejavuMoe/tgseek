import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { detectArtifactMedia } from "../src/sandbox/artifact";
import { createHash } from "node:crypto";
import net from "node:net";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerSecret } from "../src/logger";
import { resolveSandboxPath, SANDBOX_CODE_DISK_BYTES, SandboxError, SandboxRunner, type SandboxRunnerOptions, type SandboxSettings } from "../src/sandbox/runner";
import { RUNTIME_SETTINGS_KEY, DEFAULT_RUNTIME_SETTINGS, RuntimeSettings } from "../src/settings";
import { scopeKeyOf } from "../src/scope";
import { ACL_TOOLS } from "../src/tools/acl";
import { ToolExecutor } from "../src/tools/executor";
import { createSandboxTools, SANDBOX_TOOL_NAMES } from "../src/tools/sandbox";
import { BOT, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_ID, silentLog, toolCtx } from "./helpers";

const POSIX = process.platform !== "win32";
const LINUX = process.platform === "linux";
const cleanup: (() => void)[] = [];
let compilerDir: string;
let launcher: string;

beforeAll(() => {
  if (!LINUX) return;
  compilerDir = mkdtempSync(path.join(tmpdir(), "tgseek-sandbox-build-"));
  launcher = path.join(compilerDir, "exec");
  const compiled = Bun.spawnSync(["cc", "-Wall", "-Wextra", "-Werror", "-O2", "-o", launcher, "src/sandbox/exec-linux.c"]);
  if (!compiled.success) throw new Error(compiled.stderr.toString());
});

afterAll(() => {
  if (compilerDir) rmSync(compilerDir, { recursive: true, force: true });
});

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tgseek-sandbox-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runner(over: Partial<SandboxSettings> = {}, options: Partial<SandboxRunnerOptions> = {}) {
  const dataDir = tempDataDir();
  const settings: SandboxSettings = { ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_dm", ...over };
  return { dataDir, settings, runner: new SandboxRunner({ dataDir, settings: () => settings, launcher, ...options }) };
}

function toolFixture(enabled: boolean) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const settings = new RuntimeSettings(repos.settings);
  if (enabled) settings.update({ sandboxEnabled: true });
  const dataDir = tempDataDir();
  const mountRoot = tempDataDir();
  const sandbox = new SandboxRunner({ dataDir, settings: () => settings.values, launcher, mountRoot });
  const executor = new ToolExecutor(createSandboxTools(sandbox), silentLog);
  const { fake, port } = makePort(repos);
  const services = makeServices(repos, port, { tools: executor });
  return { repos, settings, sandbox, executor, services, dataDir, fake, mountRoot };
}

const call = (name: string, args: unknown = {}) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

describe("settings", () => {
  test("the sandbox is off by default with safe limits", () => {
    expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject({
      sandboxMode: "off", sandboxEnabled: false, sandboxTimeoutSec: 120, sandboxMaxOutputBytes: 65_536,
      sandboxMountEnabled: false, sandboxCodeTimeoutSec: 20, sandboxCodeMaxOutputBytes: 32_768, sandboxCodeAllowNetwork: false,
      sandboxEnv: {}, sandboxMaxProcs: 512, sandboxMaxCpuSec: 1200, sandboxMaxMemMiB: 2048,
      sandboxCodeMaxProcs: 64, sandboxCodeMaxCpuSec: 60, sandboxCodeMaxMemMiB: 512,
    });
    expect(DEFAULT_RUNTIME_SETTINGS.proxyRouting.sandbox).toBe("inherit");
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const settings = new RuntimeSettings(repos.settings);
    expect(() => settings.update({ sandboxTimeoutSec: 4 })).toThrow();
    expect(() => settings.update({ sandboxTimeoutSec: 601 })).toThrow();
    expect(() => settings.update({ sandboxCodeTimeoutSec: 61 })).toThrow();
    expect(() => settings.update({ sandboxCodeMaxOutputBytes: 65_537 })).toThrow();
    expect(() => settings.update({ sandboxMaxOutputBytes: 300_000 })).toThrow();
    expect(settings.update({ sandboxEnabled: true, sandboxTimeoutSec: 600 })).toMatchObject({ sandboxEnabled: true, sandboxMode: "owner_dm", sandboxTimeoutSec: 600 });
    expect(settings.update({ sandboxMode: "owner_anywhere" })).toMatchObject({ sandboxEnabled: true, sandboxMode: "owner_anywhere" });
    expect(settings.update({ sandboxEnabled: true })).toMatchObject({ sandboxMode: "owner_anywhere" });
    expect(settings.update({ sandboxMode: "off" })).toMatchObject({ sandboxEnabled: false });
    expect(settings.update({ sandboxMode: "owner_dm", sandboxEnabled: false })).toMatchObject({ sandboxMode: "off", sandboxEnabled: false });
    repos.settings.set(RUNTIME_SETTINGS_KEY, JSON.stringify({ sandboxEnabled: true }));
    expect(new RuntimeSettings(repos.settings).values).toMatchObject({ sandboxEnabled: true, sandboxMode: "owner_dm" });
  });

  test("resource limits stay within their bounds", () => {
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const settings = new RuntimeSettings(repos.settings);
    const bounds: [keyof SandboxSettings, number, number][] = [
      ["sandboxMaxProcs", 16, 4096], ["sandboxMaxCpuSec", 10, 14_400], ["sandboxMaxMemMiB", 256, 32_768],
      ["sandboxCodeMaxProcs", 8, 512], ["sandboxCodeMaxCpuSec", 5, 600], ["sandboxCodeMaxMemMiB", 256, 4096],
    ];
    for (const [key, min, max] of bounds) {
      expect(() => settings.update({ [key]: min - 1 })).toThrow();
      expect(() => settings.update({ [key]: max + 1 })).toThrow();
      expect(() => settings.update({ [key]: min + 0.5 })).toThrow();
      expect(settings.update({ [key]: min })).toMatchObject({ [key]: min });
      expect(settings.update({ [key]: max })).toMatchObject({ [key]: max });
    }
  });

  test("sandbox environment variables refuse managed names, oversized values and secrets", () => {
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const settings = new RuntimeSettings(repos.settings);
    expect(settings.update({ sandboxEnv: { PIP_INDEX_URL: "https://pypi.example.org/simple", _x1: "" } }).sandboxEnv)
      .toEqual({ PIP_INDEX_URL: "https://pypi.example.org/simple", _x1: "" });
    for (const key of ["PATH", "path", "HOME", "TMPDIR", "LD_PRELOAD", "ld_debug", "HTTP_PROXY", "https_proxy", "ALL_PROXY", "NO_PROXY",
      "TGSEEK_SANDBOX_REPORT", "1ABC", "A-B", "A B", ""]) {
      expect(() => settings.update({ sandboxEnv: { [key]: "x" } })).toThrow();
    }
    expect(() => settings.update({ sandboxEnv: { OK: "x".repeat(2049) } })).toThrow();
    expect(() => settings.update({ sandboxEnv: { OK: "a\0b" } })).toThrow();
    expect(() => settings.update({ sandboxEnv: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`V${i}`, "x"])) })).toThrow();
    const secret = "sbx-env-secret-value-4471";
    registerSecret(secret);
    expect(() => settings.update({ sandboxEnv: { TOKEN: `prefix-${secret}` } })).toThrow(/secret/);
    expect(settings.values.sandboxEnv).toEqual({ PIP_INDEX_URL: "https://pypi.example.org/simple", _x1: "" });
  });

  test("every runner operation refuses while disabled", async () => {
    const { runner: r } = runner({ sandboxMode: "off" });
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
    expect(out.content).toContain("currently unavailable (sandbox_off)");
  });

  test("invisible and refused for non-owners and outside the owner's private chat", async () => {
    const { executor, services } = toolFixture(true);
    const stranger = toolCtx(services, { callerId: "2000" });
    const groupOwner = toolCtx(services, { callerId: OWNER_ID, scopeKey: GROUP_SCOPE });
    // A non-owner who somehow holds `system` in a direct chat is still refused.
    const forged = toolCtx(services, { callerId: "2000", caps: ["system", "chat"] });
    for (const ctx of [stranger, groupOwner, forged]) {
      // `sandbox_history` reads records, not the sandbox: an owner keeps it (SB-8); nobody else here has it.
      expect(executor.visibleNames(ctx).filter((n) => n.startsWith("sandbox_"))).toEqual(ctx === groupOwner ? ["sandbox_history"] : []);
      const out = await executor.execute(call("sandbox_exec", { command: "echo hello" }), ctx);
      expect(out.isError).toBe(true);
      expect(out.content).toContain(ctx === groupOwner ? "currently unavailable (sandbox_owner_dm_only)" : "may not use it");
    }
  });

  test.skipIf(!LINUX)("owner_anywhere includes groups and jobs; turning it off applies at once", async () => {
    const { executor, services, settings } = toolFixture(true);
    const owner = toolCtx(services);
    const group = toolCtx(services, { scopeKey: GROUP_SCOPE });
    const job = { ...owner, job: { id: "scheduled", title: "Owner job" }, isOwnerDm: false };
    // An owner keeps `sandbox_history` (records), wherever the sandbox itself is off.
    expect(executor.visibleNames(owner)).toEqual([...SANDBOX_TOOL_NAMES, "sandbox_history", "sandbox_snapshot"]);
    for (const ctx of [group, job]) expect(executor.visibleNames(ctx)).toEqual(["sandbox_history"]);
    settings.update({ sandboxMode: "owner_anywhere" });
    for (const ctx of [owner, group, job]) {
      expect(executor.visibleNames(ctx)).toEqual([...SANDBOX_TOOL_NAMES, "sandbox_history", ...(ctx === job ? [] : ["sandbox_snapshot"])]);
      const out = await executor.execute(call("sandbox_exec", { command: "echo hello" }), ctx);
      expect(out.isError).toBe(false);
      expect(JSON.parse(out.content)).toMatchObject({ exitCode: 0, stdout: "hello\n", timedOut: false });
    }
    settings.update({ sandboxEnabled: false });
    expect(executor.visibleNames(owner)).toEqual(["sandbox_history"]);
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
    const edit = await executor.execute(call("sandbox_edit_file", { path: "notes/today.md", oldText: "# hi", newText: "# hello" }), owner);
    expect(JSON.parse(edit.content)).toMatchObject({ replacements: 1 });
    expect(sandbox.readFile("notes/today.md").content).toBe("# hello\n你好");
  });

  test("only owners grant code and it adds no unrelated authority", async () => {
    const { services, repos, executor } = toolFixture(true);
    const acl = new ToolExecutor(ACL_TOOLS, silentLog);
    const grant = call("acl_grant", { subjectType: "user", subjectId: "2000", capabilities: ["code"] });
    const owner = toolCtx(services, { scopeKey: GROUP_SCOPE });
    const manager = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "3000", caps: ["acl", "code"] });
    expect((await acl.execute(grant, manager)).isError).toBe(true);
    expect((await acl.execute(grant, owner)).isError).toBe(false);
    const user = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000" });
    const caps = await services.auth.capabilitiesFor("2000", user.scope);
    expect([...caps]).toEqual(["code"]);
    expect(owner.caller.caps).toContain("code");
    expect(owner.caller.caps).toContain("system");
    expect(executor.visibleNames({ ...user, caller: { ...user.caller, caps } })).toEqual([...SANDBOX_TOOL_NAMES, "sandbox_history"]);
    expect(executor.visibleNames(toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: null, caps: ["code"] }))).toEqual([]);
    expect(repos.acl.getRule(GROUP_SCOPE, "user", "2000")?.capabilities).toEqual(["code"]);
  });

  test("send_file delivers scrubbed text only to the trusted conversation", async () => {
    const { sandbox, executor, services, fake, dataDir } = toolFixture(true);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const secret = "sbx-upload-secret-7882";
    registerSecret(secret);
    sandbox.writeFile("report.txt", `hello ${secret}`, member);
    const sent = await executor.execute(call("sandbox_send_file", { path: "report.txt", chatId: "other" }), member);
    expect(sent.isError).toBe(false);
    expect(fake.documents).toEqual([{ chatId: member.scope.chatId, filename: "report.txt", content: "hello <redacted>", caption: undefined }]);
    for (const bad of ["../owner/report.txt", "../../../.secret_key", "@workspace/report.txt"]) {
      expect((await executor.execute(call("sandbox_send_file", { path: bad }), member)).isError).toBe(true);
    }
    const root = sandbox.ensureRoot(member);
    writeFileSync(path.join(root, "binary.gif"), Buffer.from([0xff, 0x00]));
    writeFileSync(path.join(root, "big.txt"), "");
    truncateSync(path.join(root, "big.txt"), 10 * 1024 * 1024 + 1);
    if (POSIX) {
      writeFileSync(path.join(dataDir, "private.txt"), "private");
      linkSync(path.join(dataDir, "private.txt"), path.join(root, "hardlink.txt"));
      symlinkSync(path.join(dataDir, "private.txt"), path.join(root, "symlink.txt"));
      for (const bad of ["hardlink.txt", "symlink.txt"]) {
        expect((await executor.execute(call("sandbox_send_file", { path: bad }), member)).isError).toBe(true);
      }
    }
    // Binary files are delivered as they are (here as a document, since the channel has no native media).
    expect((await executor.execute(call("sandbox_send_file", { path: "binary.gif" }), member)).isError).toBe(false);
    expect((await executor.execute(call("sandbox_send_file", { path: "big.txt" }), member)).isError).toBe(true);
    expect(fake.documents.map((d) => d.filename)).toEqual(["report.txt", "binary.gif"]);
  });

  test("send_file picks the media kind from the file and falls back to a document", async () => {
    const { sandbox, executor, services, fake } = toolFixture(true);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const root = sandbox.ensureRoot(member);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
    const files: Record<string, Buffer> = {
      "chart.png": Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(8)]),
      "photo.jpg": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]),
      "loop.gif": Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]),
      "song.mp3": Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]),
      "clip.mp4": mp4,
      "report.pdf": Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]),
      "data.csv": Buffer.from("a,b\n1,2\n"),
      "fake.png": Buffer.from("not really a png"),
    };
    for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(root, name), bytes);
    const sent: Array<{ chatId: string; kind: string; filename: string; mime?: string; caption?: string; bytes: number }> = [];
    fake.port.sendMedia = async (chatId, media) => {
      sent.push({ chatId, kind: media.kind, filename: media.filename, mime: media.mime, caption: media.caption, bytes: media.bytes.byteLength });
      return "900";
    };
    const run = async (file: string, extra: Record<string, unknown> = {}) => {
      const out = await executor.execute(call("sandbox_send_file", { path: file, ...extra }), member);
      expect(out.isError).toBe(false);
      return JSON.parse(out.content) as { sent: boolean; kind: string; filename: string; messageId: string };
    };
    const secret = "sbx-caption-secret-4410";
    registerSecret(secret);
    expect(await run("chart.png", { caption: `Q3 ${secret}` })).toMatchObject({ sent: true, kind: "photo", filename: "chart.png", messageId: "900" });
    for (const [file, kind] of [["photo.jpg", "photo"], ["loop.gif", "animation"], ["song.mp3", "audio"], ["clip.mp4", "video"],
      ["report.pdf", "document"], ["data.csv", "document"], ["fake.png", "document"]] as const) {
      expect((await run(file)).kind).toBe(kind);
    }
    expect(sent.map((s) => [s.filename, s.kind, s.mime])).toEqual([
      ["chart.png", "photo", "image/png"], ["photo.jpg", "photo", "image/jpeg"], ["loop.gif", "animation", "image/gif"],
      ["song.mp3", "audio", "audio/mpeg"], ["clip.mp4", "video", "video/mp4"], ["report.pdf", "document", "application/pdf"],
      ["data.csv", "document", "text/csv"], ["fake.png", "document", "application/octet-stream"],
    ]);
    expect(sent[0]!.chatId).toBe(member.scope.chatId);
    expect(sent[0]!.caption).toBeDefined();
    expect(sent[0]!.caption).not.toContain(secret);
    // A UTF-16 text file opens with FF FE, which is not the start of an audio frame.
    expect(detectArtifactMedia("report.csv", new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00])).kind).toBe("document");
    expect(detectArtifactMedia("song.mp3", new Uint8Array([0xff, 0xfb, 0x90, 0x00])).kind).toBe("audio");
    // A requested kind the content cannot honour becomes a document; a compatible one is honoured.
    expect((await run("chart.png", { kind: "document" })).kind).toBe("document");
    expect((await run("report.pdf", { kind: "photo" })).kind).toBe("document");
    expect((await run("loop.gif", { kind: "photo" })).kind).toBe("document");
    expect((await run("song.mp3", { kind: "voice" })).kind).toBe("voice");
    expect((await run("clip.mp4", { kind: "animation" })).kind).toBe("animation");
    // A channel without native media takes the file as a document.
    fake.port.sendMedia = undefined;
    expect(await run("chart.png")).toMatchObject({ sent: true, kind: "document", filename: "chart.png" });
    expect(fake.documents.map((d) => d.filename)).toEqual(["chart.png"]);
    // Oversized or unreadable arguments stay tool errors.
    expect((await executor.execute(call("sandbox_send_file", { path: "chart.png", kind: "sticker" }), member)).isError).toBe(true);
  });

  test("only an owner sends a file to a channel, and only to a channel the bot may post in", async () => {
    const { sandbox, executor, services, fake, repos } = toolFixture(true);
    const owner = toolCtx(services);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    repos.settings.ensureChat({ instanceId: owner.scope.instanceId, platform: "telegram", chatId: "-100555", chatType: "channel", title: "News", username: "newschan" });
    repos.settings.ensureChat({ instanceId: owner.scope.instanceId, platform: "telegram", chatId: member.scope.chatId, chatType: "group", title: "G" });
    // Without the right to post there, nothing is sent.
    sandbox.writeFile("plain.txt", "hi", owner);
    expect((await executor.execute(call("sandbox_send_file", { path: "plain.txt", channel: "@newschan" }), owner)).content).toContain("not an admin that can post");
    fake.admins = [{ id: BOT.id, status: "admin" }];
    const secret = "sbx-channel-secret-5521";
    registerSecret(secret);
    sandbox.writeFile(`notes-${secret}.txt`, `launch ${secret}`, owner);
    sandbox.writeFile("mine.txt", "hello", member);
    const sent = JSON.parse((await executor.execute(call("sandbox_send_file", { path: `notes-${secret}.txt`, channel: "@newschan" }), owner)).content);
    expect(sent).toMatchObject({ sent: true, channel: "News" });
    // What the owner's own chat would show unmasked is masked for the channel: the name and the text.
    expect(sent.filename).not.toContain(secret);
    expect(fake.documents.map((d) => [d.chatId, d.content])).toEqual([["-100555", "launch <redacted>"]]);
    expect(fake.documents[0]!.filename).not.toContain(secret);
    // A turn the caller stopped sends nothing more to the channel.
    const stopped = await executor.execute(call("sandbox_send_file", { path: `notes-${secret}.txt`, channel: "@newschan" }), { ...owner, cancelled: () => true });
    expect(stopped.content).toContain("was stopped");
    // A member cannot choose where a file goes, and a group is not a channel.
    const refused = await executor.execute(call("sandbox_send_file", { path: "mine.txt", channel: "@newschan" }), member);
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("Only an owner");
    expect((await executor.execute(call("sandbox_send_file", { path: `notes-${secret}.txt`, channel: member.scope.chatId }), owner)).content).toContain("is not a channel");
    expect(fake.documents).toHaveLength(1);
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

  test("off Linux a missing launcher permits the local owner shell and refuses member execution", async () => {
    const { services } = toolFixture(true);
    const { runner: r } = runner({}, { launcher: path.join(tempDataDir(), "absent-launcher"), platform: "darwin" });
    const owner = toolCtx(services);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const command = "echo legacy-shell > marker.txt";
    expect((await r.exec(command, {}, owner)).exitCode).toBe(0);
    expect(r.readFile("marker.txt").content.trim()).toBe("legacy-shell");
    await expect(r.exec(command, {}, member)).rejects.toThrow(/requires the Linux Landlock launcher/);
    expect(() => r.readFile("marker.txt", undefined, member)).toThrow(/not found/);
  });

  test("on Linux a missing launcher refuses owner execution too, and nothing runs", async () => {
    const { services } = toolFixture(true);
    const { runner: r } = runner({}, { launcher: path.join(tempDataDir(), "absent-launcher"), platform: "linux" });
    const owner = toolCtx(services);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const command = "echo unconfined > marker.txt";
    await expect(r.exec(command, {}, owner)).rejects.toThrow(/requires the Landlock launcher/);
    await expect(r.exec(command)).rejects.toThrow(/requires the Landlock launcher/);
    await expect(r.exec(command, {}, member)).rejects.toThrow(/requires the Linux Landlock launcher/);
    expect(() => r.readFile("marker.txt")).toThrow(/not found/);
    // File tools need no launcher and keep working.
    r.writeFile("notes.txt", "kept");
    expect(r.readFile("notes.txt").content).toBe("kept");
  });

  test.skipIf(!LINUX)("a present launcher that refuses execution never falls back to the local shell", async () => {
    const { services } = toolFixture(true);
    const unavailable = path.join(tempDataDir(), "unavailable-launcher");
    writeFileSync(unavailable, "#!/bin/sh\necho 'Landlock unavailable' >&2\nexit 125\n", { mode: 0o700 });
    const { runner: r } = runner({}, { launcher: unavailable });
    const owner = toolCtx(services);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    for (const ctx of [owner, member]) {
      const out = await r.exec("echo local-fallback", {}, ctx);
      expect(out).toMatchObject({ exitCode: 125, stdout: "", stderr: "Landlock unavailable\n" });
    }
  });

  test.skipIf(!LINUX)("runs in the workspace with a clean environment and writable caches", async () => {
    const { runner: r } = runner();
    const marker = "parent-only-credential-value";
    process.env.TGSEEK_SANDBOX_TEST_SECRET = marker;
    try {
      const out = await r.exec('echo "[$TGSEEK_SANDBOX_TEST_SECRET]"; pwd; echo "$HOME"');
      expect(out.stdout).not.toContain(marker);
      expect(out.stdout).toContain("[]");
      expect(out.stdout).toContain(r.root);
      const env = await r.exec("env");
      expect(env.stdout).not.toContain(marker);
      expect(env.stdout).not.toContain("TGSEEK_SANDBOX_TEST_SECRET");
      for (const [variable, suffix] of Object.entries({ TMPDIR: ".tmp", XDG_CACHE_HOME: ".cache", UV_CACHE_DIR: ".cache/uv",
        NPM_CONFIG_CACHE: ".cache/npm", BUN_INSTALL_CACHE_DIR: ".cache/bun" })) {
        expect(env.stdout).toContain(`${variable}=${path.join(r.root, suffix)}\n`);
      }
      const cache = await r.exec('mkdir -p "$UV_CACHE_DIR" "$NPM_CONFIG_CACHE" "$BUN_INSTALL_CACHE_DIR" && printf test > "$TMPDIR/test"');
      expect(cache.exitCode).toBe(0);
    } finally {
      delete process.env.TGSEEK_SANDBOX_TEST_SECRET;
    }
  });

  test.skipIf(!LINUX)("a command loads a private toolbox library without a manual search path", async () => {
    const { runner: r } = runner();
    const root = r.ensureRoot();
    const dir = path.join(r.toolbox, "usr/lib/x86_64-linux-gnu/pulseaudio");
    mkdirSync(dir, { recursive: true });
    const compile = (source: string, ...args: string[]) => {
      const result = Bun.spawnSync(["cc", "-x", "c", "-", ...args], { stdin: Buffer.from(source) });
      if (!result.success) throw new Error(result.stderr.toString());
    };
    compile("int answer(void) { return 42; }", "-shared", "-fPIC", "-o", path.join(dir, "libtb5.so"));
    compile("extern int answer(void); int main(void) { return answer() != 42; }",
      "-L", dir, "-ltb5", "-o", path.join(root, "check"));
    expect((await r.exec("./check")).exitCode).toBe(0);
  });

  test.skipIf(!LINUX)("relative cwd stays inside the workspace", async () => {
    const { runner: r } = runner();
    r.writeFile("sub/a.txt", "x");
    const out = await r.exec("pwd", { cwd: "sub" });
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

  test.skipIf(!LINUX)("output is capped", async () => {
    const { runner: r } = runner();
    const out = await r.exec("i=0; while [ $i -lt 2000 ]; do echo 0123456789abcdef; i=$((i+1)); done", { maxOutputBytes: 1024 });
    expect(out.truncated).toBe(true);
    expect(out.stdout.endsWith("\n[truncated]")).toBe(true);
    expect(out.stdout.length).toBeLessThanOrEqual(1024 + "\n[truncated]".length);
  });

  test.skipIf(!LINUX)("a long-running command is killed at the timeout", async () => {
    const { runner: r } = runner();
    const started = Date.now();
    const out = await r.exec("sleep 30", { timeoutSec: 1 });
    expect(out.timedOut).toBe(true);
    expect(out.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test.skipIf(!LINUX)("aborting a command releases the workspace", async () => {
    const { runner: r } = runner();
    const controller = new AbortController();
    const pending = r.exec("exec sleep 30", { signal: controller.signal });
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    expect((await r.exec("true")).exitCode).toBe(0);
  });

  test.skipIf(!LINUX)("a command ignoring SIGTERM is killed after the grace period", async () => {
    const { runner: r } = runner();
    const started = Date.now();
    const out = await r.exec("trap '' TERM; while true; do sleep 0.1; done", { timeoutSec: 1 });
    expect(out.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});

describe("member isolation and quotas", () => {
  test("files and reclaimed owner workspaces stay separate across scopes and users", async () => {
    const { dataDir, sandbox, executor, services } = toolFixture(true);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const otherUser = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2001", caps: ["code"] });
    const otherScope = toolCtx(services, { callerId: "2000", caps: ["code"] });
    sandbox.writeFile("notes.txt", "owner");
    sandbox.writeFile("notes.txt", "member", member);
    const hash = createHash("sha256").update(`${member.scope.key}:2000`).digest("hex").slice(0, 24);
    expect(sandbox.ensureRoot(member)).toBe(path.join(dataDir, "sandbox", "scopes", hash));
    expect(sandbox.readFile("notes.txt").content).toBe("owner");
    for (const ctx of [otherUser, otherScope]) expect(() => sandbox.readFile("notes.txt", undefined, ctx)).toThrow(/not found/);
    const read = await executor.execute(call("sandbox_read_file", { path: "notes.txt" }), member);
    expect(read.content).toMatch(/untrusted data.*\n.*"content":"member"/);
    for (const name of [".secret_key", "tgseek.sqlite-journal", "skills", "plugins", "memory"]) {
      expect(() => sandbox.readFile(`../../../${name}`, undefined, member)).toThrow(/escapes|protected/);
    }
    expect(() => sandbox.readFile("../../owner/notes.txt", undefined, member)).toThrow(/escapes/);
    sandbox.resetWorkspace();
    expect(sandbox.readFile("notes.txt", undefined, member).content).toBe("member");
  });

  test.skipIf(!LINUX)("the kernel denies member shell reads and mutations outside the workspace", async () => {
    const { dataDir, sandbox, executor, services, settings, mountRoot } = toolFixture(true);
    settings.update({ sandboxMountEnabled: true });
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const differentScope = toolCtx(services, { scopeKey: scopeKeyOf(member.scope.instanceId, "chat", "other"), callerId: "2000", caps: ["code"] });
    sandbox.writeFile("owner.txt", "private-sandbox");
    await sandbox.snapshots.create("private");
    const saved = path.join(dataDir, "sandbox", "snapshots", "private", "payload", "owner.txt");
    for (const actor of [member, toolCtx(services)]) {
      const denied = await sandbox.exec(`cat '${saved}'; echo changed > '${saved}'`, {}, actor);
      expect(denied.stdout).toBe("");
      expect(denied.stderr).toContain("Permission denied");
      expect(readFileSync(saved, "utf8")).toBe("private-sandbox");
    }
    sandbox.writeFile("other.txt", "private-scope", differentScope);
    sandbox.writeFile("@workspace/external.txt", "private-mount");
    for (const name of ["skills", "plugins", "memory"]) {
      mkdirSync(path.join(dataDir, name));
      writeFileSync(path.join(dataDir, name, "private"), `private-${name}`);
    }
    writeFileSync(path.join(dataDir, ".secret_key"), "private-key");
    writeFileSync(path.join(dataDir, "tgseek.sqlite"), "private-db");
    const created = path.join(dataDir, "unexpected.txt");
    const cmd = [
      `printf private-sandbox > '${created}'`,
      `cat '${sandbox.root}/owner.txt' '${sandbox.ensureRoot(differentScope)}/other.txt' '${mountRoot}/external.txt'`,
      `cat '${dataDir}'/skills/private '${dataDir}'/plugins/private '${dataDir}'/memory/private`,
      `cat '${dataDir}'/.*key '${dataDir}'/tgseek.*`,
    ].join("; ");
    const result = await executor.execute(call("sandbox_exec", { command: cmd }), member);
    expect(result.content).toContain("untrusted data");
    expect(result.content).toMatch(/Permission denied/);
    expect(result.content).not.toMatch(/private-(sandbox|scope|mount|skills|plugins|memory|key|db)/);
    expect(existsSync(created)).toBe(false);
    const owner = await sandbox.exec(`cat '${dataDir}'/.*key '${dataDir}'/tgseek.*`);
    expect(owner.exitCode).not.toBe(0);
    expect(owner.stdout).toBe("");
  });

  test.skipIf(!LINUX)("applies command rate across scopes and honors member output caps", async () => {
    const { sandbox, services, settings } = toolFixture(true);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const sameUserElsewhere = toolCtx(services, { callerId: "2000", caps: ["code"] });
    const otherUser = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2001", caps: ["code"] });
    settings.update({ sandboxCodeMaxOutputBytes: 3, sandboxCodeExecPerMin: 6 });
    for (let i = 0; i < 6; i++) {
      const out = await sandbox.exec("printf abcdef", { maxOutputBytes: 500 }, i % 2 ? member : sameUserElsewhere);
      expect(out).toMatchObject({ stdout: "abc\n[truncated]", truncated: true, exitCode: 0 });
    }
    await expect(sandbox.exec("true", {}, member)).rejects.toThrow(/rate limit/);
    expect((await sandbox.exec("true", {}, otherUser)).exitCode).toBe(0);
  });

  test.skipIf(!LINUX)("the default network block and timeout apply to member commands", async () => {
    const { sandbox, services, settings } = toolFixture(true);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const command = `python3 -c 'import socket; s=socket.socket(); s.close()'`;
    expect((await sandbox.exec(command, {}, member)).stderr).toContain("Operation not permitted");
    settings.update({ sandboxCodeAllowNetwork: true, sandboxCodeTimeoutSec: 1 });
    expect((await sandbox.exec(command, {}, member)).exitCode).toBe(0);
    expect((await sandbox.exec("sleep 30", { timeoutSec: 600 }, member)).timedOut).toBe(true);
  });

  test.skipIf(!LINUX)("a directory's own size counts towards the quota, and one that has held too many entries is refused by name, unread", async () => {
    const { sandbox, services } = toolFixture(true);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2001", caps: ["code"] });
    const root = sandbox.ensureRoot(member);
    // Filled by long names and emptied again: the directory keeps its blocks.
    const big = path.join(root, "cache");
    mkdirSync(big);
    for (let i = 0; lstatSync(big).size <= 1024 * 1024 && i < 20_000; i++) writeFileSync(path.join(big, `${String(i).padStart(6, "0")}${"n".repeat(240)}`), "");
    for (const name of readdirSync(big)) rmSync(path.join(big, name));
    if (lstatSync(big).size > 1024 * 1024) {
      expect(() => sandbox.writeFile("more.txt", "x", member)).toThrow(/disk quota exceeded: the directory "cache"/);
      await expect(sandbox.exec("true", {}, member)).rejects.toThrow(/too many entries/);
      rmSync(big, { recursive: true });
    }
    sandbox.writeFile("more.txt", "x", member);
    expect((await sandbox.exec("true", {}, member)).exitCode).toBe(0);
  });

  test.skipIf(!LINUX)("checks aggregate disk quota before writes and after commands", async () => {
    const { sandbox, services, executor } = toolFixture(true);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const root = sandbox.ensureRoot(member);
    writeFileSync(path.join(root, "large.txt"), "");
    truncateSync(path.join(root, "large.txt"), SANDBOX_CODE_DISK_BYTES - 12_288);
    expect(() => sandbox.writeFile("file.txt", "x".repeat(8192), member)).toThrow(/disk quota/);
    const out = await executor.execute(call("sandbox_exec", { command: "truncate -s 8192 second.txt" }), member);
    expect(out.isError).toBe(false);
    expect(out.content).toContain("quota");
    expect((await executor.execute(call("sandbox_exec", { command: "true" }), member)).isError).toBe(true);
    expect(services.repos.sandboxRuns.list()).toMatchObject([{ exitCode: 0, status: "limit", limitExceeded: "disk" }]);
    expect(sandbox.listFiles(".", undefined, member).entries.some((e) => e.name === "second.txt")).toBe(true);
  });
});

/** A loopback TCP server that greets every connection; closed after the test. */
async function greeter(greeting: string): Promise<number> {
  const server = net.createServer((sock) => {
    sock.on("error", () => undefined);
    sock.end(`${greeting}\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => server.close());
  return (server.address() as net.AddressInfo).port;
}

describe("launcher (SB-1 to SB-6)", () => {
  test.skipIf(!LINUX)("reports what the kernel enforces", () => {
    const { runner: r } = runner();
    const caps = r.capabilities();
    expect(caps.available).toBe(true);
    expect(caps.landlockAbi).toBeGreaterThanOrEqual(1);
    expect(caps.proxyKernelEnforced).toBe(caps.landlockAbi >= 4);
    expect(caps.signalScope).toBe(caps.landlockAbi >= 6);
    // The test runner itself is dumpable, so /proc stays closed to commands here.
    expect(caps.procVisible).toBe(false);
    expect(r.environment()).toMatchObject({ ...caps, network: "direct" });
    const absent = runner({}, { launcher: path.join(tempDataDir(), "absent-launcher") }).runner;
    expect(absent.capabilities()).toEqual({ available: false, landlockAbi: 0, procVisible: false, proxyKernelEnforced: false, signalScope: false });
  });

  test.skipIf(!LINUX)("mode changes drop setuid and setgid bits and stay inside the writable roots", async () => {
    const { runner: r } = runner();
    const outside = path.join(tempDataDir(), "outside.txt");
    writeFileSync(outside, "x", { mode: 0o644 });
    const out = await r.exec([
      "touch f && chmod 4755 f && stat -c %a f",
      "chmod 2700 f && stat -c %a f",
      "chmod u+s,g+s f && stat -c %a f",
      `chmod 600 '${outside}' 2>/dev/null; echo outside=$?`,
      "chmod 700 . 2>/dev/null; echo root=$?",
      `ln -s '${outside}' link && chmod 600 link 2>/dev/null; echo link=$?`,
      "touch -d @978307200 f && stat -c %Y f",
      "chown \"$(id -u)\" f 2>/dev/null; echo chown=$?",
    ].join("; "));
    expect(out.stdout.trim().split("\n")).toEqual(["755", "700", "700", "outside=1", "root=1", "link=1", "978307200", "chown=1"]);
    expect(statSync(outside).mode & 0o7777).toBe(0o644);
  });

  test.skipIf(!LINUX)("a detached process does not outlive its command", async () => {
    const { runner: r } = runner();
    const out = await r.exec("setsid sh -c 'echo $$ > pid; exec sleep 30' >/dev/null 2>&1 & sleep 0.3; echo started");
    expect(out.stdout.trim()).toBe("started");
    const pid = Number(r.readFile("pid").content.trim());
    expect(pid).toBeGreaterThan(1);
    await Bun.sleep(1_000);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test.skipIf(!LINUX)("a child cannot leave the supervisor's tracing (CLONE_UNTRACED)", async () => {
    const { runner: r } = runner();
    const script = [
      "import ctypes, os, platform",
      "libc = ctypes.CDLL(None, use_errno=True)",
      "nr = 56 if platform.machine() == 'x86_64' else 220",
      "r = libc.syscall(nr, 0x00800000 | 17, 0, 0, 0, 0)",
      "os._exit(0) if r == 0 else print('pid' if r > 0 else 'errno=%d' % ctypes.get_errno())",
    ].join("; ");
    const out = await r.exec(`python3 -c "${script}"`);
    expect(out.stdout.trim()).toBe("errno=1");
  });

  test.skipIf(!LINUX)("process and memory limits stop a command and say why", async () => {
    const { runner: r } = runner({ sandboxMaxProcs: 16, sandboxMaxMemMiB: 256 });
    const burst = await r.exec("i=0; while [ $i -lt 40 ]; do sleep 5 & i=$((i+1)); done; wait", { timeoutSec: 20 });
    expect(burst.limitExceeded).toBe("procs");
    expect(burst.notice).toContain("more than 16 processes");
    expect(burst.stderr).not.toContain("tgseek-limit-");
    const memory = await r.exec("head -c 800000000 /dev/zero | tail -n 1 > /dev/null", { timeoutSec: 20 });
    expect(memory.limitExceeded).toBe("memory");
    expect(memory.notice).toContain("256 MiB");
    const fine = await r.exec("echo ok");
    expect(fine.limitExceeded).toBeUndefined();
    expect(fine.notice).toBeUndefined();
  });

  test.skipIf(!LINUX)("member CPU time and file size limits", async () => {
    const { sandbox, services, settings } = toolFixture(true);
    settings.update({ sandboxCodeMaxCpuSec: 5, sandboxCodeTimeoutSec: 30 });
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const cpu = await sandbox.exec("for i in 1 2 3 4; do (while :; do :; done) & done; wait", {}, member);
    expect(cpu.limitExceeded).toBe("cpu");
    expect(cpu.timedOut).toBe(false);
    // Passing the file size limit ends the whole command, not only the writing process.
    const big = await sandbox.exec("head -c 60000000 /dev/zero > big; echo after-write", {}, member);
    expect(big.limitExceeded).toBe("fsize");
    expect(big.exitCode).not.toBe(0);
    expect(big.exitCode).not.toBeNull();
    expect(big.stdout).not.toContain("after-write");
    expect(big.notice).toContain("larger than 50 MiB");
    // The file cut off at 50 MiB fills the workspace: the result says so, and the next command is refused.
    expect(big.notice).toContain("quota");
    await expect(sandbox.exec("true", {}, member)).rejects.toThrow(/disk quota/);
    // A program that ignores SIGXFSZ is ended all the same.
    const other = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2001", caps: ["code"] });
    const ignoring = await sandbox.exec("trap '' XFSZ; head -c 60000000 /dev/zero > big; echo after-write", {}, other);
    expect(ignoring.limitExceeded).toBe("fsize");
    expect(ignoring.exitCode).not.toBe(0);
    expect(ignoring.stdout).not.toContain("after-write");
  });

  test.skipIf(!LINUX)("through the proxy route a command reaches only the forwarder port, over TCP", async () => {
    const forwarder = await greeter("hello-from-forwarder");
    const other = await greeter("must-not-reach");
    const egress = { resolve: async () => ({ mode: "proxy" as const, port: forwarder }), peek: () => "proxy" as const };
    const { runner: r } = runner({}, { egress });
    const out = await r.exec([
      `bash -c 'cat </dev/tcp/127.0.0.1/${forwarder}'`,
      `bash -c 'cat </dev/tcp/127.0.0.1/${other}' 2>/dev/null; echo other=$?`,
      "bash -c 'echo x >/dev/udp/127.0.0.1/53' 2>/dev/null; echo udp=$?",
      'echo "proxy=$HTTP_PROXY|$https_proxy|$ALL_PROXY"',
    ].join("; "));
    expect(out.stdout).toContain("hello-from-forwarder");
    expect(out.stdout).not.toContain("must-not-reach");
    expect(out.stdout).toContain("other=1");
    expect(out.stdout).toContain("udp=1");
    expect(out.stdout).toContain(`proxy=http://127.0.0.1:${forwarder}|http://127.0.0.1:${forwarder}|http://127.0.0.1:${forwarder}`);
    expect(r.environment().network).toBe("proxy");
  });

  test.skipIf(!LINUX)("a blocked proxy route runs the command offline and says so", async () => {
    const port = await greeter("must-not-reach");
    const egress = { resolve: async () => ({ mode: "blocked" as const }), peek: () => "blocked" as const };
    const { runner: r } = runner({}, { egress });
    const out = await r.exec(`bash -c 'cat </dev/tcp/127.0.0.1/${port}' 2>/dev/null; echo rc=$?; echo "[$HTTP_PROXY]"`);
    expect(out.stdout).toContain("rc=1");
    expect(out.stdout).toContain("[]");
    expect(out.stdout).not.toContain("must-not-reach");
    expect(out.notice).toContain("Network access is off");
  });

  test.skipIf(!LINUX)("operator variables and the toolbox reach commands; managed names and the report token do not", async () => {
    const { runner: r } = runner({ sandboxEnv: { SBX_FOO: "bar", PATH: "/evil", LD_PRELOAD: "/evil.so", TGSEEK_SANDBOX_REPORT: "x" } });
    // The only TGSEEK_ names a command sees are the toolbox's own (TB-1, TB-4): the operator's TGSEEK_SANDBOX_REPORT
    // and the runner's report token never arrive.
    const out = await r.exec('echo "$SBX_FOO|$PATH|[$LD_PRELOAD]"; env | grep "^TGSEEK_" | cut -d= -f1 | sort | tr "\\n" " "; echo');
    const [vars, names] = out.stdout.trim().split("\n");
    const toolbox = path.join(path.dirname(r.root), "toolbox");
    expect(vars).toStartWith(`bar|${toolbox}/bin:`);
    expect(vars).toEndWith("|[]");
    expect(names!.trim()).toBe("TGSEEK_TOOLBOX TGSEEK_TOOLBOX_MAX_BYTES");
    for (const dir of ["bin", "lib", "usr/bin", "usr/lib", "etc/fonts"]) {
      expect(statSync(path.join(toolbox, dir)).mode & 0o777).toBe(0o755);
    }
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
    expect(r.listFiles().entries.map((e) => e.name)).toEqual([".cache", ".tmp", "tmp"]);
    expect(readFileSync(path.join(dataDir, "keep.txt"), "utf8")).toBe("outside the workspace");
  });

  test("reset works while the sandbox is disabled", () => {
    const { runner: r, settings } = runner();
    r.writeFile("x.txt", "1");
    settings.sandboxMode = "off";
    r.resetWorkspace();
    expect(existsSync(path.join(r.root, "x.txt"))).toBe(false);
  });

  test("the previous workspace is migrated intact into the owner directory", () => {
    const { runner: r, dataDir } = runner();
    const v1 = path.join(dataDir, "sandbox");
    mkdirSync(path.join(v1, "scopes"), { recursive: true });
    writeFileSync(path.join(v1, "scopes", "legacy.txt"), "keep me");
    mkdirSync(path.join(v1, "snapshots"));
    writeFileSync(path.join(v1, "snapshots", ".tmp-legacy"), "keep me too");
    expect(r.snapshots.list()).toEqual([]);
    expect(r.readFile("snapshots/.tmp-legacy").content).toBe("keep me too");
    expect(r.readFile("scopes/legacy.txt").content).toBe("keep me");
    expect(existsSync(path.join(v1, "scopes", "legacy.txt"))).toBe(false);
    expect(r.readFile("scopes/legacy.txt").content).toBe("keep me");
  });

  test("edit uses exact literal replacement and keeps the old file on errors", () => {
    const { runner: r } = runner();
    r.writeFile("report.txt", "A\nold old");
    expect(() => r.editFile("report.txt", "Old", "new")).toThrow(/not found/);
    expect(() => r.editFile("report.txt", "old", "new")).toThrow(/ambiguous/);
    expect(() => r.editFile("report.txt", "old", "x".repeat(300_000), { replaceAll: true })).toThrow(/too large/);
    expect(r.readFile("report.txt").content).toBe("A\nold old");
    expect(r.editFile("report.txt", "A\n", "Title\n").replacements).toBe(1);
    expect(r.editFile("report.txt", "old", "$&", { replaceAll: true }).replacements).toBe(2);
    expect(r.readFile("report.txt").content).toBe("Title\n$& $&");
  });

  test.skipIf(!LINUX)("workspace mount is opt-in, owner-only, and contains symlinks for reads, writes and cwd", async () => {
    const { sandbox, executor, services, settings, mountRoot, dataDir } = toolFixture(true);
    const owner = toolCtx(services);
    const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["code"] });
    const file = "@workspace/sub/note.txt";
    expect(() => sandbox.writeFile(file, "hi", owner)).toThrow(/unavailable/);
    settings.update({ sandboxMountEnabled: true });
    expect(sandbox.writeFile(file, "hi", owner).path).toBe(file);
    expect(sandbox.readFile(file, undefined, owner).content).toBe("hi");
    expect((await sandbox.exec("pwd", { cwd: "@workspace/sub" }, owner)).stdout.trim()).toBe(path.join(mountRoot, "sub"));
    expect((await executor.execute(call("sandbox_read_file", { path: file }), member)).isError).toBe(true);
    await expect(sandbox.exec("pwd", { cwd: "@workspace/sub" }, member)).rejects.toThrow(/unavailable/);
    symlinkSync(dataDir, path.join(mountRoot, "escape"));
    symlinkSync(path.join(mountRoot, "sub"), path.join(mountRoot, "inside"));
    expect(sandbox.readFile("@workspace/inside/note.txt", undefined, owner).content).toBe("hi");
    expect(() => sandbox.readFile("@workspace/escape/.secret_key", undefined, owner)).toThrow(/escapes|protected/);
    expect(() => sandbox.writeFile("@workspace/escape/new.txt", "x", owner)).toThrow(/link/);
    await expect(sandbox.exec("true", { cwd: "@workspace/escape" }, owner)).rejects.toThrow(/link/);
    expect((await sandbox.exec("ls escape/", { cwd: "@workspace" }, owner)).exitCode).not.toBe(0);
  });
});
