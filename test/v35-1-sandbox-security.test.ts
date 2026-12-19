import { gzipSync } from "node:zlib";
import { registerSecret } from "../src/logger";
import { hiddenMarker, PrivacyGuard } from "../src/privacy";
import { unpackDeb, type Env } from "../src/sandbox/tgseek-pkg";
import { SandboxRunner } from "../src/sandbox/runner";
import { RuntimeSettings } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { createSandboxTools } from "../src/tools/sandbox";
import { BOT, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_ID, silentLog, toolCtx } from "./helpers";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

type TarEntry = { name: string; type: "0" | "1" | "2" | "5"; data?: Buffer; link?: string; mode?: number };
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function pad(value: string | number, length: number, fill = "\0"): Buffer {
  return Buffer.from(String(value).padEnd(length, fill).slice(0, length), "latin1");
}

function tarHeader(entry: TarEntry, size: number): Buffer {
  const header = Buffer.alloc(512);
  pad(entry.name, 100).copy(header, 0);
  pad(`${(entry.mode ?? (entry.type === "5" ? 0o755 : 0o644)).toString(8).padStart(7, "0")}\0`, 8).copy(header, 100);
  pad("0000000\0", 8).copy(header, 108);
  pad("0000000\0", 8).copy(header, 116);
  pad(`${size.toString(8).padStart(11, "0")}\0`, 12).copy(header, 124);
  pad("1700000000\0", 12).copy(header, 136);
  Buffer.from("        ", "latin1").copy(header, 148);
  header[156] = entry.type.charCodeAt(0);
  pad(entry.link ?? "", 100).copy(header, 157);
  Buffer.from("ustar\0", "latin1").copy(header, 257);
  Buffer.from("00", "latin1").copy(header, 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  pad(`${sum.toString(8).padStart(6, "0")}\0 `, 8).copy(header, 148);
  return header;
}

function tar(entries: TarEntry[]): Buffer {
  const out: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    out.push(tarHeader(entry, entry.type === "0" ? data.length : 0));
    if (entry.type === "0" && data.length) out.push(data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}

function ar(members: Array<[string, Buffer]>): Buffer {
  const out: Buffer[] = [Buffer.from("!<arch>\n", "latin1")];
  for (const [name, data] of members) {
    out.push(pad(`${name}/`, 16, " "), pad("1700000000", 12, " "), pad("0", 6, " "), pad("0", 6, " "), pad("100644", 8, " "), pad(data.length, 10, " "), Buffer.from("`\n", "latin1"), data);
    if (data.length % 2) out.push(Buffer.from("\n", "latin1"));
  }
  return Buffer.concat(out);
}

function deb(entries: TarEntry[]): Buffer {
  const control = tar([{ name: "./control", type: "0", data: Buffer.from("Package: security\nVersion: 1\nArchitecture: amd64\nDescription: test\n") }]);
  return ar([["debian-binary", Buffer.from("2.0\n")], ["control.tar.gz", gzipSync(control)], ["data.tar.gz", gzipSync(tar(entries))]]);
}

function unpack(entries: TarEntry[]): string {
  const stage = mkdtempSync(path.join(tmpdir(), "tgseek-v35-1-stage-"));
  cleanup.push(() => rmSync(stage, { recursive: true, force: true }));
  unpackDeb(writeTemp(deb(entries)), stage, { TGSEEK_DEB_EXTRACTOR: "js" } as Env);
  return stage;
}

function writeTemp(bytes: Buffer): string {
  const file = path.join(tmpdir(), `tgseek-v35-1-${Math.random().toString(16).slice(2)}.deb`);
  writeFileSync(file, bytes);
  cleanup.push(() => rmSync(file, { force: true }));
  return file;
}

describe("v0.6.35 P1 sandbox security", () => {
  test("rejects a regular file over an archive symlink without touching its target", () => {
    const outside = path.join(tmpdir(), `tgseek-v35-1-sentinel-${Math.random().toString(16).slice(2)}`);
    writeFileSync(outside, "untouched");
    cleanup.push(() => rmSync(outside, { force: true }));
    expect(() => unpack([
      { name: "usr", type: "5" }, { name: "usr/bin", type: "5" },
      { name: "usr/bin/x", type: "2", link: outside },
      { name: "usr/bin/x", type: "0", data: Buffer.from("pwned") },
    ])).toThrow(/repeats|overwrites/i);
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  test("rejects a hardlink whose source is an archive symlink", () => {
    const outside = path.join(tmpdir(), `tgseek-v35-1-sentinel-${Math.random().toString(16).slice(2)}`);
    writeFileSync(outside, "secret outside");
    cleanup.push(() => rmSync(outside, { force: true }));
    expect(() => unpack([
      { name: "usr", type: "5" }, { name: "usr/bin", type: "5" },
      { name: "usr/bin/s", type: "2", link: outside },
      { name: "usr/bin/h", type: "1", link: "usr/bin/s" },
    ])).toThrow(/hardlink.*regular/i);
    expect(readFileSync(outside, "utf8")).toBe("secret outside");
  });

  test("rejects a directory entry colliding with an archive symlink", () => {
    const outside = path.join(tmpdir(), `tgseek-v35-1-sentinel-${Math.random().toString(16).slice(2)}`);
    writeFileSync(outside, "untouched");
    cleanup.push(() => rmSync(outside, { force: true }));
    expect(() => unpack([
      { name: "usr", type: "5" },
      { name: "usr/lib", type: "2", link: outside },
      { name: "usr/lib/", type: "5" },
      { name: "usr/sibling", type: "0", data: Buffer.from("sibling") },
      { name: "usr/lib/foo", type: "0", data: Buffer.from("descendant") },
    ])).toThrow(/directory.*conflicts/i);
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  test("still unpacks regular files, relative symlinks and regular hardlinks", () => {
    const stage = unpack([
      { name: "usr", type: "5" }, { name: "usr/bin", type: "5" }, { name: "usr/share", type: "5" },
      { name: "usr/share/data", type: "0", data: Buffer.from("hello") },
      { name: "usr/bin/s", type: "2", link: "../share/data" },
      { name: "usr/bin/h", type: "1", link: "usr/share/data" },
    ]);
    expect(readFileSync(path.join(stage, "usr/share/data"), "utf8")).toBe("hello");
    expect(readFileSync(path.join(stage, "usr/bin/h"), "utf8")).toBe("hello");
  });

  test("strips special permission bits from regular files and hardlinks", () => {
    const stage = unpack([
      { name: "usr", type: "5" }, { name: "usr/bin", type: "5" },
      { name: "usr/bin/x", type: "0", mode: 0o6755, data: Buffer.from("x") },
      { name: "usr/bin/h", type: "1", mode: 0o1777, link: "usr/bin/x" },
    ]);
    expect((lstatSync(path.join(stage, "usr/bin/x")).mode & 0o7000)).toBe(0);
    expect((lstatSync(path.join(stage, "usr/bin/h")).mode & 0o7000)).toBe(0);
  });

  function toolFixture() {
    const repos = freshRepos();
    const settings = new RuntimeSettings(repos.settings);
    settings.update({ sandboxEnabled: true });
    const dataDir = mkdtempSync(path.join(tmpdir(), "tgseek-v35-1-data-"));
    const privacy = new PrivacyGuard({ isOwnerDm: key => key.endsWith(`:dm:${OWNER_ID}`), log: silentLog, detectPublicIp: false });
    const { port, fake } = makePort(repos, undefined, privacy);
    const sandbox = new SandboxRunner({ dataDir, settings: () => settings.values, privacy });
    const executor = new ToolExecutor(createSandboxTools(sandbox), silentLog);
    const services = makeServices(repos, port, { tools: executor, privacy });
    cleanup.push(() => repos.db.close(), () => rmSync(dataDir, { recursive: true, force: true }));
    return { repos, sandbox, executor, services, fake, privacy };
  }

  test("refuses protected binary encodings and keeps the error secret-free", async () => {
    const { sandbox, executor, services, fake, privacy } = toolFixture();
    const secret = "v35-1-binary-vault-secret-8899";
    registerSecret(secret);
    const member = toolCtx(services, { callerId: "2000", scopeKey: GROUP_SCOPE, caps: ["code"] });
    const root = sandbox.ensureRoot(member);
    writeFileSync(path.join(root, "utf8.bin"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]), Buffer.from(secret)]));
    writeFileSync(path.join(root, "utf16.bin"), Buffer.concat([Buffer.from([0, 0, 0xff]), Buffer.from(secret, "utf16le")]));
    for (const file of ["utf8.bin", "utf16.bin"]) {
      const out = await executor.execute({ id: file, name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: file }) }, member);
      expect(out.isError).toBe(true);
      expect(out.content).not.toContain(secret);
    }
    expect(fake.documents).toHaveLength(0);
    expect(privacy.containsProtectedBytes(new Uint8Array(Buffer.from(secret, "utf16le")))).toBe(true);
  });

  test("blocks server details in groups, permits them in owner DMs, and still blocks secrets for owners", async () => {
    const { sandbox, executor, services, fake, privacy } = toolFixture();
    const ip = "203.0.113.45";
    const secret = "v35-1-owner-secret-7788";
    privacy.add(ip);
    registerSecret(secret);
    const member = toolCtx(services, { callerId: "2000", scopeKey: GROUP_SCOPE, caps: ["code"] });
    const memberRoot = sandbox.ensureRoot(member);
    writeFileSync(path.join(memberRoot, "ip.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(ip)]));
    const blocked = await executor.execute({ id: "ip", name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: "ip.bin" }) }, member);
    expect(blocked.isError).toBe(true);
    const owner = toolCtx(services);
    const ownerRoot = sandbox.ensureRoot(owner);
    writeFileSync(path.join(ownerRoot, "ip.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(ip)]));
    const allowed = await executor.execute({ id: "owner-ip", name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: "ip.bin" }) }, owner);
    expect(allowed.isError).toBe(false);
    writeFileSync(path.join(ownerRoot, "secret.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(secret)]));
    const refused = await executor.execute({ id: "owner-secret", name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: "secret.bin" }) }, owner);
    expect(refused.isError).toBe(true);
    expect(refused.content).not.toContain(secret);
    expect(fake.documents).toHaveLength(1);
  });

  test("uses the resolved destination for server-detail redaction", async () => {
    const { repos, sandbox, executor, services, fake, privacy } = toolFixture();
    const ip = "203.0.113.45";
    privacy.add(ip);
    repos.settings.ensureChat({ instanceId: "main", platform: "fake", chatId: "-100777", chatType: "channel", title: "Public", username: "public" });
    fake.admins = [{ id: BOT.id, status: "admin" }];
    const owner = toolCtx(services);
    const root = sandbox.ensureRoot(owner);
    writeFileSync(path.join(root, "ip.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(ip)]));
    writeFileSync(path.join(root, "ip.txt"), `server ${ip}`);
    const binary = await executor.execute({ id: "channel-binary", name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: "ip.bin", channel: "@public" }) }, owner);
    expect(binary.isError).toBe(true);
    expect(fake.documents).toHaveLength(0);
    const text = await executor.execute({ id: "channel-text", name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: "ip.txt", channel: "@public" }) }, owner);
    expect(text.isError).toBe(false);
    expect(fake.documents).toHaveLength(1);
    expect(fake.documents[0]!.content).toBe(`server ${hiddenMarker()}`);
    const own = await executor.execute({ id: "own-binary", name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: "ip.bin" }) }, owner);
    expect(own.isError).toBe(false);
    expect(fake.documents).toHaveLength(2);
  });

  test("allows clean binary files and keeps UTF-8 text redaction unchanged", async () => {
    const { sandbox, executor, services, fake } = toolFixture();
    const secret = "v35-1-text-secret-2233";
    registerSecret(secret);
    const owner = toolCtx(services);
    const root = sandbox.ensureRoot(owner);
    writeFileSync(path.join(root, "clean.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]));
    writeFileSync(path.join(root, "text.txt"), Buffer.from(`hello ${secret}`));
    for (const file of ["clean.png", "text.txt"]) {
      const out = await executor.execute({ id: file, name: "sandbox_send_file", argumentsJson: JSON.stringify({ path: file }) }, owner);
      expect(out.isError).toBe(false);
    }
    expect(fake.documents.map(d => d.filename)).toEqual(["clean.png", "text.txt"]);
    expect(fake.documents[1]!.content).toBe("hello <redacted>");
    expect(existsSync(path.join(root, "clean.png"))).toBe(true);
  });
});
