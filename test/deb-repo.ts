/**
 * A small signed Debian archive built on disk, for the tests of `tgseek-pkg` (`test/toolbox.test.ts`) and the
 * in-image sandbox test (`scripts/sandbox-test/make-deb-repo.ts`). Local only: no internet. Packages are `.deb`
 * files written by pure code (an `ar` archive of gzip-compressed tar archives); `InRelease` and `Release.gpg`
 * are signed with a throw-away key made by the machine's own `gpg`.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { toolPath } from "../src/sandbox/tgseek-pkg";

export interface DebFile {
  /** Path inside the package, no leading slash. */
  path: string;
  content?: string | Buffer;
  /** Permission bits including setuid (default 0o644). */
  mode?: number;
  /** Makes the file a symbolic link to this target. */
  symlink?: string;
}

export interface DebSpec {
  name: string;
  version: string;
  /** `amd64` (default) or `all`. */
  arch?: string;
  depends?: string;
  provides?: string;
  description?: string;
  /** The `Installed-Size` field in KiB, when it should differ from the real size. */
  installedKiB?: number;
  files: DebFile[];
  scripts?: Partial<Record<"preinst" | "postinst" | "prerm" | "postrm" | "triggers", string>>;
  conffiles?: string[];
}

function pad(value: string | number, length: number, fill = "\0"): Buffer {
  return Buffer.from(String(value).padEnd(length, fill).slice(0, length), "latin1");
}

function tarHeader(name: string, size: number, mode: number, type: string, link = ""): Buffer {
  const header = Buffer.alloc(512);
  pad(name, 100).copy(header, 0);
  pad(`${(mode & 0o7777).toString(8).padStart(7, "0")}\0`, 8).copy(header, 100);
  pad("0000000\0", 8).copy(header, 108);
  pad("0000000\0", 8).copy(header, 116);
  pad(`${size.toString(8).padStart(11, "0")}\0`, 12).copy(header, 124);
  pad(`${(1_700_000_000).toString(8).padStart(11, "0")}\0`, 12).copy(header, 136);
  Buffer.from("        ", "latin1").copy(header, 148);
  header[156] = type.charCodeAt(0);
  pad(link, 100).copy(header, 157);
  Buffer.from("ustar\0", "latin1").copy(header, 257);
  Buffer.from("00", "latin1").copy(header, 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  pad(`${sum.toString(8).padStart(6, "0")}\0 `, 8).copy(header, 148);
  return header;
}

function tar(entries: Array<{ name: string; type: "0" | "5" | "2"; mode: number; data?: Buffer; link?: string }>): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = e.data ?? Buffer.alloc(0);
    parts.push(tarHeader(e.name, e.type === "0" ? data.length : 0, e.mode, e.type, e.link));
    if (e.type === "0" && data.length) {
      parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function ar(members: Array<[string, Buffer]>): Buffer {
  const parts: Buffer[] = [Buffer.from("!<arch>\n", "latin1")];
  for (const [name, data] of members) {
    parts.push(pad(`${name}/`, 16, " "), pad("1700000000", 12, " "), pad("0", 6, " "), pad("0", 6, " "), pad("100644", 8, " "), pad(data.length, 10, " "), Buffer.from("`\n", "latin1"), data);
    if (data.length % 2) parts.push(Buffer.from("\n", "latin1"));
  }
  return Buffer.concat(parts);
}

/** The bytes of a `.deb` (data and control archives are gzip-compressed). */
export function buildDeb(spec: DebSpec): Buffer {
  const dirs = new Set<string>();
  const dataEntries: Array<{ name: string; type: "0" | "5" | "2"; mode: number; data?: Buffer; link?: string }> = [];
  for (const f of spec.files) {
    const parts = f.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!dirs.has(dir)) {
        dirs.add(dir);
        dataEntries.push({ name: `./${dir}/`, type: "5", mode: 0o755 });
      }
    }
    if (f.symlink !== undefined) dataEntries.push({ name: `./${f.path}`, type: "2", mode: 0o777, link: f.symlink });
    else dataEntries.push({ name: `./${f.path}`, type: "0", mode: f.mode ?? 0o644, data: Buffer.from(f.content ?? "") });
  }
  const size = spec.files.reduce((sum, f) => sum + Buffer.byteLength(f.content ?? ""), 0);
  const control = [
    `Package: ${spec.name}`, `Version: ${spec.version}`, `Architecture: ${spec.arch ?? "amd64"}`, "Maintainer: Test <test@example.invalid>",
    `Installed-Size: ${spec.installedKiB ?? Math.max(1, Math.ceil(size / 1024))}`,
    ...(spec.depends ? [`Depends: ${spec.depends}`] : []), `Description: ${spec.description ?? `${spec.name} test package`}`, "",
  ].join("\n");
  const controlEntries: Array<{ name: string; type: "0"; mode: number; data: Buffer }> = [{ name: "./control", type: "0", mode: 0o644, data: Buffer.from(control) }];
  for (const [name, text] of Object.entries(spec.scripts ?? {})) {
    controlEntries.push({ name: `./${name}`, type: "0", mode: name === "triggers" ? 0o644 : 0o755, data: Buffer.from(text ?? "") });
  }
  if (spec.conffiles) controlEntries.push({ name: "./conffiles", type: "0", mode: 0o644, data: Buffer.from(`${spec.conffiles.join("\n")}\n`) });
  return ar([
    ["debian-binary", Buffer.from("2.0\n")],
    ["control.tar.gz", gzipSync(tar(controlEntries))],
    ["data.tar.gz", gzipSync(tar(dataEntries))],
  ]);
}

/** Whether the machine has `gpg` (needed to sign the fixture archive) and a verifier for it. */
export function haveSigningTools(): boolean {
  const run = (cmd: string) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0;
  return run("gpg") && (run("gpgv") || run("sqv"));
}

export interface TestKey { home: string; fingerprint: string; keyring: string }

/** The msys `gpg` of Git for Windows reads `/c/Users/…`, not `C:\\Users\\…`. */
const GPG = process.platform === "win32" ? (Bun.which("gpg") ?? "gpg") : "gpg";
const fwd = (value: string) => toolPath(GPG, value);

function gpg(home: string, args: string[]): string {
  const r = spawnSync(GPG, ["--homedir", fwd(home), "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase", "", ...args.map(fwd)], { encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0) throw new Error(`gpg ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** A throw-away signing key and its binary keyring. `dir` keeps both. */
export function makeKey(dir: string, label = "tgseek test archive"): TestKey {
  const home = path.join(dir, `gnupg-${createHash("sha1").update(label).digest("hex").slice(0, 6)}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  gpg(home, ["--quick-generate-key", `${label} <test@example.invalid>`, "ed25519", "sign", "0"]);
  const listing = gpg(home, ["--with-colons", "--list-keys"]);
  const fingerprint = /^fpr:+([0-9A-F]{40}):/m.exec(listing)?.[1];
  if (!fingerprint) throw new Error("no fingerprint");
  const keyring = path.join(dir, `${path.basename(home)}.gpg`);
  const exported = spawnSync(GPG, ["--homedir", fwd(home), "--export", fingerprint], { encoding: "buffer" });
  writeFileSync(keyring, exported.stdout);
  return { home, fingerprint, keyring };
}

export interface RepoSpec {
  suite: string;
  component?: string;
  packages: DebSpec[];
  key: TestKey;
  /** Extra lines for the Release file (e.g. `Valid-Until`). */
  releaseExtra?: string[];
}

export interface Repo { dir: string; base: string; url: string; keyring: string; release: string; files: { packages: string; debs: Record<string, string> } }

/** Writes `<dir>/dists/<suite>/…` and `<dir>/pool/…`, signed by `spec.key`. */
export function buildRepo(dir: string, spec: RepoSpec): Repo {
  const component = spec.component ?? "main";
  const dist = path.join(dir, "dists", spec.suite);
  const entries: Array<{ name: string; data: Buffer }> = [];
  const debs: Record<string, string> = {};
  const byArch = new Map<string, string[]>();
  for (const pkg of spec.packages) {
    const arch = pkg.arch ?? "amd64";
    const file = `pool/${component}/${pkg.name[0]}/${pkg.name}/${pkg.name}_${pkg.version}_${arch}.deb`;
    const bytes = buildDeb(pkg);
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), bytes);
    debs[pkg.name] = file;
    const control = [
      `Package: ${pkg.name}`, `Version: ${pkg.version}`, `Architecture: ${arch}`, `Installed-Size: ${pkg.installedKiB ?? Math.max(1, Math.ceil(pkg.files.reduce((sum, f) => sum + Buffer.byteLength(f.content ?? ""), 0) / 1024))}`,
      ...(pkg.depends ? [`Depends: ${pkg.depends}`] : []), ...(pkg.provides ? [`Provides: ${pkg.provides}`] : []),
      `Description: ${pkg.description ?? `${pkg.name} test package`}`, " A longer description line.",
      `Filename: ${file}`, `Size: ${bytes.length}`, `SHA256: ${createHash("sha256").update(bytes).digest("hex")}`, "",
    ].join("\n");
    const list = byArch.get(arch === "all" ? "binary-all" : `binary-${arch}`) ?? [];
    list.push(control);
    byArch.set(arch === "all" ? "binary-all" : `binary-${arch}`, list);
  }
  for (const arch of new Set(["binary-amd64", "binary-all", ...byArch.keys()])) {
    const text = Buffer.from(`${(byArch.get(arch) ?? []).join("\n")}\n`);
    const gz = gzipSync(text);
    entries.push({ name: `${component}/${arch}/Packages`, data: text }, { name: `${component}/${arch}/Packages.gz`, data: gz });
    mkdirSync(path.join(dist, component, arch), { recursive: true });
    writeFileSync(path.join(dist, component, arch, "Packages"), text);
    writeFileSync(path.join(dist, component, arch, "Packages.gz"), gz);
  }
  const release = [
    "Origin: tgseek-test", `Suite: ${spec.suite}`, `Codename: ${spec.suite}`, `Date: ${new Date().toUTCString().replace("GMT", "UTC")}`,
    "Architectures: all amd64", `Components: ${component}`, ...(spec.releaseExtra ?? []), "SHA256:",
    ...entries.map((e) => ` ${createHash("sha256").update(e.data).digest("hex")} ${String(e.data.length).padStart(10)} ${e.name}`), "",
  ].join("\n");
  writeFileSync(path.join(dist, "Release"), release);
  gpg(spec.key.home, ["--default-key", spec.key.fingerprint, "--clearsign", "--output", path.join(dist, "InRelease"), path.join(dist, "Release")]);
  gpg(spec.key.home, ["--default-key", spec.key.fingerprint, "--detach-sign", "--output", path.join(dist, "Release.gpg"), path.join(dist, "Release")]);
  return { dir, base: dir, url: pathToFileURL(dir).href, keyring: spec.key.keyring, release, files: { packages: path.join(dist, component, "binary-amd64", "Packages.gz"), debs } };
}

export function tempDir(prefix = "tgseek-deb-"): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) };
}

/** The packages the tests install. */
export function fixturePackages(opts: { marker?: string } = {}): DebSpec[] {
  const hello = Buffer.concat([Buffer.from("\x7fELF fake binary\0"), Buffer.from("/usr/share/hello/greeting.txt\0"), Buffer.alloc(64)]);
  return [
    {
      name: "hello", version: "1.0-1", depends: "libhello1 (>= 1.0), libc6 (>= 2.30), debconf (>= 0.5) | debconf-2.0",
      files: [
        { path: "usr/bin/hello", content: hello, mode: 0o755 },
        { path: "usr/bin/hello-suid", content: "#!/bin/sh\necho suid\n", mode: 0o4755 },
        { path: "usr/share/hello/greeting.txt", content: "hello from the toolbox\n" },
        { path: "usr/share/doc/hello/copyright", content: "Copyright test\n" },
        { path: "etc/hello/hello.conf", content: "greeting=hi\n" },
        { path: "lib/systemd/system/hello.service", content: "[Service]\nExecStart=/usr/bin/hello\n" },
      ],
      conffiles: ["/etc/hello/hello.conf"],
      scripts: {
        postinst: `#!/bin/sh\nset -e\nif [ "$1" = configure ]; then\n  ldconfig\n  update-alternatives --install /usr/bin/greeter greeter /usr/bin/hello 50\n${opts.marker ? `  touch '${opts.marker}'\n` : ""}fi\n#DEBHELPER#\nexit 0\n`,
        triggers: "interest-noawait /usr/share/hello\n",
      },
    },
    {
      name: "libhello1", version: "1.0-2",
      files: [
        { path: "usr/lib/x86_64-linux-gnu/libhello.so.1", content: "shared library bytes", mode: 0o644 },
        { path: "usr/lib/x86_64-linux-gnu/libhello.so", symlink: "libhello.so.1" },
        { path: "usr/bin/hello-link", symlink: "/usr/lib/x86_64-linux-gnu/libhello.so.1" },
      ],
    },
    { name: "hello-data", version: "2.0", arch: "all", files: [{ path: "usr/share/hello-data/data.txt", content: "data" }] },
    { name: "editor-any", version: "1.0", depends: "nano-tiny | vim-tiny", files: [{ path: "usr/bin/editor-any", content: "#!/bin/sh\n", mode: 0o755 }] },
    { name: "nano-tiny", version: "1.0", files: [{ path: "usr/bin/nano-tiny", content: "#!/bin/sh\n", mode: 0o755 }] },
    { name: "vim-tiny", version: "1.0", files: [{ path: "usr/bin/vim-tiny", content: "#!/bin/sh\n", mode: 0o755 }] },
    { name: "huge", version: "1.0", installedKiB: 20 * 1024, files: [{ path: "usr/bin/huge", content: "#!/bin/sh\n", mode: 0o755 }] },
    { name: "needs-newer", version: "1.0", depends: "libc6 (>= 99.0)", files: [{ path: "usr/bin/needs-newer", content: "#!/bin/sh\n", mode: 0o755 }] },
    { name: "needs-missing", version: "1.0", depends: "does-not-exist", files: [{ path: "usr/bin/needs-missing", content: "#!/bin/sh\n", mode: 0o755 }] },
  ];
}

/** `dpkg`'s status file for a fake image that has libc6 and debconf. */
export function systemStatus(): string {
  return [
    "Package: libc6\nStatus: install ok installed\nVersion: 2.41-12\nArchitecture: amd64\n",
    "Package: debconf\nStatus: install ok installed\nVersion: 1.5.91\nArchitecture: all\nProvides: debconf-2.0\n",
    "Package: deinstalled-thing\nStatus: deinstall ok config-files\nVersion: 1.0\nArchitecture: amd64\n",
  ].join("\n") + "\n";
}

export function readText(file: string): string {
  return readFileSync(file, "utf8");
}
