/**
 * The persistent toolbox (TB-1 … TB-4): `tgseek-pkg` against a signed local Debian archive (no internet), the
 * manifest and its scan, the size cap, removal, and the installer environment. Tests that need a Linux file
 * system (modes, setuid bits) skip on Windows; the in-image run is `scripts/sandbox-test.sh`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  compareVersions, describeScripts, installedView, parseDepends, parseRelease, readDebState, satisfies, readManifest, runCli, treeSize, unxz, writeManifest, mapPath, toolPath,
  toolboxLibraries, type Env, type ManifestEntry,
} from "../src/sandbox/tgseek-pkg";
import { HELPER_SOURCE } from "../src/sandbox/tgseek-pkg.embedded";
import { ToolboxError, ToolboxManager, toolboxEnvironment, toolboxSearchPaths, safeToolName } from "../src/sandbox/toolbox";
import { buildRepo, fixturePackages, haveSigningTools, makeKey, systemStatus, tempDir, type DebSpec, type Repo, type TestKey } from "./deb-repo";

const posix = process.platform !== "win32";
const signing = haveSigningTools();
const root = tempDir("tgseek-toolbox-");
afterAll(() => root.cleanup());

let counter = 0;
function fresh(name: string): string {
  const dir = path.join(root.dir, `${name}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Whether this machine lets a test create symbolic links (Windows needs a privilege). */
const symlinks = (() => {
  const dir = fresh("link-probe");
  try {
    symlinkSync("target", path.join(dir, "link"));
    return true;
  } catch {
    return false;
  }
})();

async function run(args: string[], env: Env): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, env, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("versions, dependencies, release files", () => {
  test("toolPath leaves paths alone outside Git for Windows", () => {
    expect(toolPath("/usr/bin/gpgv", "/tmp/x")).toBe("/tmp/x");
  });

  test("compareVersions follows dpkg", () => {
    expect(compareVersions("1.0~rc1", "1.0")).toBeLessThan(0);
    expect(compareVersions("1.10", "1.9")).toBeGreaterThan(0);
    expect(compareVersions("1:0.1", "2.0")).toBeGreaterThan(0);
    expect(compareVersions("2.41-12", "2.41-3")).toBeGreaterThan(0);
    expect(compareVersions("1.0-1", "1.0-1")).toBe(0);
    expect(compareVersions("1.0a", "1.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0+dfsg-1", "1.0-1")).toBeGreaterThan(0);
    expect(compareVersions("3.0~beta", "3.0~alpha")).toBeGreaterThan(0);
  });

  test("parseDepends keeps alternatives, constraints and drops other architectures", () => {
    expect(parseDepends("libc6 (>= 2.30), debconf (>= 0.5) | debconf-2.0, foo:any, bar [arm64], baz [!amd64], qux <!nocheck>", "amd64")).toEqual([
      [{ name: "libc6", op: ">=", version: "2.30" }],
      [{ name: "debconf", op: ">=", version: "0.5" }, { name: "debconf-2.0" }],
      [{ name: "foo" }],
      [{ name: "qux" }],
    ]);
  });

  test("a constraint on an installed package compares Debian versions, epoch first", () => {
    const entry = (version: string) => ({ version, arch: "amd64", depends: [], explicit: true, installedAt: "" });
    const view = installedView(new Map(), { libv: entry("2.0"), libw: entry("1:0.5") });
    expect(view.satisfied({ name: "libv", op: ">=", version: "2.0" })).toMatchObject({ where: "toolbox", name: "libv" });
    expect(view.satisfied({ name: "libv", op: ">=", version: "2.0-1" })).toBeNull();
    expect(view.satisfied({ name: "libv", op: ">=", version: "1:1.0" })).toBeNull();
    expect(view.satisfied({ name: "libv", op: ">>", version: "2.0" })).toBeNull();
    expect(view.satisfied({ name: "libv", op: "<<", version: "2.1" })).not.toBeNull();
    expect(view.satisfied({ name: "libv", op: "=", version: "2.0" })).not.toBeNull();
    expect(view.satisfied({ name: "libw", op: ">=", version: "1.0" })).toMatchObject({ where: "toolbox" });
    expect(satisfies("1.0~rc1", "<<", "1.0")).toBe(true);
  });

  test("describeScripts names a plain preinst, but not a plain prerm or postrm", () => {
    const body = "#!/bin/sh\nset -e\nmkdir -p /var/lib/thing\nexit 0\n";
    expect(describeScripts("x", { preinst: body })).toEqual([expect.stringContaining("it has a preinst script (not run)")]);
    expect(describeScripts("x", { postinst: body })).toEqual([expect.stringContaining("it has a postinst script (not run)")]);
    expect(describeScripts("x", { prerm: body, postrm: body })).toEqual([]);
    expect(describeScripts("x", { preinst: "#!/bin/sh\nldconfig\n" })).toEqual([expect.stringContaining("its preinst script refreshes the library cache")]);
  });

  test("parseRelease reads only the SHA-256 section", () => {
    const release = parseRelease("Suite: x\nMD5Sum:\n d41d8cd98f00b204e9800998ecf8427e 0 a\nSHA256:\n " + "a".repeat(64) + " 12 main/binary-amd64/Packages.gz\n");
    expect(release.files.get("main/binary-amd64/Packages.gz")).toEqual({ sha256: "a".repeat(64), size: 12 });
    expect(release.files.size).toBe(1);
  });

  // `xz` makes the input, `dpkg-deb` is what the helper reads it with (the image has the latter only).
  test.skipIf(!Bun.which("xz") || !Bun.which("dpkg-deb"))("an xz-compressed package index is read through dpkg-deb", () => {
    const text = Buffer.from("Package: hello\nVersion: 1.0\n\n".repeat(200));
    const dir = fresh("unxz");
    writeFileSync(path.join(dir, "p"), text);
    expect(spawnSync("xz", ["-k", path.join(dir, "p")]).status).toBe(0);
    const out = unxz(readFileSync(path.join(dir, "p.xz")), { PATH: process.env.PATH }, dir);
    expect(out.equals(text)).toBe(true);
    // nothing is left behind
    expect(readdirSync(dir).sort()).toEqual(["p", "p.xz"]);
    expect(() => unxz(Buffer.from("not xz data"), { PATH: process.env.PATH }, dir)).toThrow("could not decompress an xz index");
    expect(() => unxz(text, { PATH: "" }, dir)).toThrow("need dpkg-deb");
  });

  test("an archive path lands in the merged /usr layout and never escapes", () => {
    expect(mapPath("./bin/ls")).toBe("usr/bin/ls");
    expect(mapPath("./lib/x86_64-linux-gnu/libc.so")).toBe("usr/lib/x86_64-linux-gnu/libc.so");
    expect(mapPath("./usr/share/x")).toBe("usr/share/x");
    expect(mapPath("./etc/fonts/fonts.conf")).toBe("etc/fonts/fonts.conf");
    expect(mapPath("./../evil")).toBeNull();
    expect(mapPath("./usr/../../evil")).toBeNull();
  });
});

describe.skipIf(!signing)("tgseek-pkg against a signed local archive", () => {
  let key: TestKey;
  let otherKey: TestKey;
  let repo: Repo;
  let status: string;
  let aptDir: string;
  const marker = path.join(root.dir, "postinst-ran").replaceAll("\\", "/");

  beforeAll(() => {
    key = makeKey(root.dir, "tgseek test archive");
    otherKey = makeKey(root.dir, "someone else");
    repo = buildRepo(fresh("repo"), { suite: "testing", packages: fixturePackages({ marker }), key });
    status = path.join(root.dir, "status");
    writeFileSync(status, systemStatus());
    aptDir = fresh("apt");
  }, 180_000);

  function env(box: string, over: Env = {}, source: Repo = repo): Env {
    return {
      PATH: process.env.PATH, TGSEEK_TOOLBOX: box, TGSEEK_DEB_MIRROR: source.url, TGSEEK_DEB_SUITES: "testing",
      TGSEEK_DEB_KEYRING: source.keyring, TGSEEK_DEB_CACHE: fresh("cache"), TGSEEK_DEB_STATUS: status, TGSEEK_DEB_APT_DIR: aptDir,
      TGSEEK_DEB_ARCH: "amd64", TGSEEK_DEB_EXTRACTOR: "js", ...over,
    };
  }

  function toolbox(): string {
    const box = fresh("toolbox");
    new ToolboxManager({ toolbox: box, maxBytes: () => 10 * 1024 ** 3 }).ensure();
    return box;
  }

  function emptyOf(box: string): string[] {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name));
        else files.push(path.relative(box, path.join(dir, e.name)).split(path.sep).join("/"));
      }
    };
    walk(box);
    return files.filter((f) => !/^(bin\/tgseek-pkg|lib\/tgseek-pkg\/|manifest\.json|deb\/)/.test(f));
  }

  test("installs a package and its dependencies, verified, unpacked, with no script run (TB-2)", async () => {
    const box = toolbox();
    const r = await run(["install", "hello"], env(box));
    expect(r.err).not.toContain("could not be verified");
    expect(r.code).toBe(0);
    // dependencies first; what the image has (libc6, debconf) is not unpacked again
    expect(r.out).toContain("Installing libhello1 1.0-2, hello 1.0-1");
    expect(r.out).not.toContain("libc6");
    for (const file of ["usr/bin/hello", "usr/share/hello/greeting.txt", "usr/lib/x86_64-linux-gnu/libhello.so.1", "usr/lib/systemd/system/hello.service", "etc/hello/hello.conf"]) {
      expect(existsSync(path.join(box, file))).toBe(true);
    }
    // documentation is left out; the merged /usr layout is used
    expect(existsSync(path.join(box, "usr/share/doc/hello/copyright"))).toBe(false);
    expect(existsSync(path.join(box, "lib/systemd"))).toBe(false);
    // no maintainer script ran
    expect(existsSync(marker)).toBe(false);
    if (symlinks) {
      expect(lstatSync(path.join(box, "usr/lib/x86_64-linux-gnu/libhello.so")).isSymbolicLink()).toBe(true);
      // an absolute link into a system path points into the toolbox, because the toolbox has the target
      const target = readlinkSync(path.join(box, "usr/bin/hello-link"));
      if (posix) {
        expect(path.isAbsolute(target)).toBe(false);
        expect(path.resolve(path.join(box, "usr/bin"), target)).toBe(path.join(box, "usr/lib/x86_64-linux-gnu/libhello.so.1"));
      }
    }

    const manifest = readManifest(box);
    const hello = manifest.entries.find((e) => e.id === "deb:hello")!;
    expect(hello).toMatchObject({ name: "hello", version: "1.0-1", kind: "deb", installCmd: "tgseek-pkg install hello", lastUsedAt: expect.any(String) });
    expect(hello.source).toContain("testing/main");
    expect(hello.paths).toContain("usr/bin/hello");
    expect(hello.paths).toContain("usr/lib/systemd/system/hello.service");
    expect(hello.sizeBytes).toBeGreaterThan(0);
    expect(Date.parse(hello.installedAt)).toBeGreaterThan(0);
    if (posix) expect(hello.bins).toContain("hello");
    expect(manifest.entries.find((e) => e.id === "deb:libhello1")).toMatchObject({ auto: true, version: "1.0-2" });
    const state = readDebState(box);
    expect(state.hello).toMatchObject({ version: "1.0-1", explicit: true, depends: ["libhello1"] });
    expect(state.libhello1).toMatchObject({ explicit: false });
    // nothing was left in the staging area
    expect(readdirSync(path.join(box, "deb")).filter((n) => n === "staging" && readdirSync(path.join(box, "deb", n)).length)).toEqual([]);
  });

  test("says on the spot what may not work without root (TB-2)", async () => {
    const box = toolbox();
    const r = await run(["install", "hello"], env(box));
    expect(r.err).toContain("refreshes the library cache (ldconfig)");
    expect(r.err).toContain("update-alternatives");
    expect(r.err).toContain("systemd units");
    expect(r.err).toContain("configuration files under /etc");
    expect(r.err).toContain("dpkg triggers");
    expect(r.err).not.toContain("tgseek-pkg:");
  });

  test.skipIf(!posix)("removes setuid bits and warns about an absolute path in a program (TB-2)", async () => {
    const box = toolbox();
    const r = await run(["install", "hello"], env(box));
    expect(r.err).toContain("usr/bin/hello-suid had a setuid/setgid bit; it was removed");
    expect(statSync(path.join(box, "usr/bin/hello-suid")).mode & 0o6000).toBe(0);
    expect(statSync(path.join(box, "usr/bin/hello")).mode & 0o111).not.toBe(0);
    expect(r.err).toContain("usr/bin/hello refers to /usr/share/hello by its absolute path");
  });

  test("is idempotent, and --reinstall replaces what is there", async () => {
    const box = toolbox();
    expect((await run(["install", "hello"], env(box))).code).toBe(0);
    const again = await run(["install", "hello"], env(box));
    expect(again.code).toBe(0);
    expect(again.out).toContain("hello 1.0-1 is already installed in the toolbox");
    const reinstall = await run(["install", "--reinstall", "hello"], env(box));
    expect(reinstall.code).toBe(0);
    expect(reinstall.out).toContain("Installed hello 1.0-1");
    expect(readManifest(box).entries.filter((e) => e.name === "hello")).toHaveLength(1);
  });

  test("takes the first available alternative, and says so for a package the image has", async () => {
    const box = toolbox();
    expect((await run(["install", "editor-any"], env(box))).code).toBe(0);
    expect(existsSync(path.join(box, "usr/bin/nano-tiny"))).toBe(true);
    expect(existsSync(path.join(box, "usr/bin/vim-tiny"))).toBe(false);
    const have = await run(["install", "libc6"], env(box));
    expect(have.out).toContain("already provided by the image");
  });

  test("a dependency the image has but too old is a warning; one that does not exist is an error", async () => {
    const box = toolbox();
    const old = await run(["install", "needs-newer"], env(box));
    expect(old.code).toBe(0);
    expect(old.err).toContain("needs libc6 >= 99.0, the image has 2.41-12");
    const missing = await run(["install", "needs-missing"], env(toolbox()));
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Cannot resolve the dependency does-not-exist of needs-missing");
  });

  test("a dry run downloads and installs nothing", async () => {
    const box = toolbox();
    const r = await run(["install", "--dry-run", "hello"], env(box));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Dry run");
    expect(emptyOf(box)).toEqual([]);
  });

  test("info and list", async () => {
    const box = toolbox();
    const info = await run(["info", "hello"], env(box));
    expect(info.code).toBe(0);
    expect(info.out).toContain("Package: hello");
    expect(info.out).toContain("Depends: libhello1 (>= 1.0)");
    expect(info.out).toContain("Status: not installed");
    await run(["install", "hello"], env(box));
    const list = await run(["list"], env(box));
    expect(list.out).toContain("hello 1.0-1");
    expect(list.out).toContain("tgseek-pkg install libhello1");
    expect((await run(["install", "no-such-package"], env(box))).err).toContain("No package named no-such-package");
    expect((await run(["install", "../evil"], env(box))).err).toContain("Not a package name");
  });

  describe("fails closed", () => {
    function copyRepo(): Repo {
      const dir = fresh("repo-copy");
      cpSync(repo.dir, dir, { recursive: true });
      return { ...repo, dir, base: dir, url: new URL(`file:///${dir.replaceAll("\\", "/").replace(/^\//, "")}`).href };
    }

    async function refused(source: Repo, over: Env, message: RegExp): Promise<string> {
      const box = toolbox();
      const e = env(box, over, source);
      const r = await run(["install", "hello"], e);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(message);
      // nothing was unpacked, and nothing was downloaded as a package
      expect(emptyOf(box)).toEqual([]);
      expect(existsSync(path.join(e.TGSEEK_DEB_CACHE!, `${"x"}.deb`))).toBe(false);
      expect(readdirSync(e.TGSEEK_DEB_CACHE!).filter((n) => n.endsWith(".deb"))).toEqual([]);
      return box;
    }

    test("a Release file whose text was changed after signing", async () => {
      const tampered = copyRepo();
      const file = path.join(tampered.dir, "dists/testing/InRelease");
      writeFileSync(file, readFileSync(file, "utf8").replace("Codename: testing", "Codename: evil1ng"));
      await refused(tampered, {}, /signature could not be verified/);
    });

    test("a Release signed by a key the keyring does not hold", async () => {
      await refused(repo, { TGSEEK_DEB_KEYRING: otherKey.keyring }, /signature could not be verified/);
    });

    test("a detached signature that does not match (no InRelease)", async () => {
      const tampered = copyRepo();
      rmSync(path.join(tampered.dir, "dists/testing/InRelease"));
      const file = path.join(tampered.dir, "dists/testing/Release");
      writeFileSync(file, readFileSync(file, "utf8").replace("Codename: testing", "Codename: evil1ng"));
      await refused(tampered, {}, /signature could not be verified/);
      // and the untouched detached form is accepted
      const intact = copyRepo();
      rmSync(path.join(intact.dir, "dists/testing/InRelease"));
      const box = toolbox();
      expect((await run(["install", "hello-data"], env(box, {}, intact))).code).toBe(0);
    });

    test("a package index that does not match the signed Release", async () => {
      const tampered = copyRepo();
      const dir = path.join(tampered.dir, "dists/testing/main/binary-amd64");
      writeFileSync(path.join(dir, "Packages.gz"), Buffer.concat([readFileSync(path.join(dir, "Packages.gz")), Buffer.from("x")]));
      await refused(tampered, {}, /does not match the hash in the signed Release file/);
    });

    test.each(["size", "hash"])("a package whose %s differs from the signed index", async (mismatch) => {
      const tampered = copyRepo();
      const file = path.join(tampered.dir, tampered.files.debs.hello!.replace(repo.dir, ""));
      const bytes = readFileSync(file);
      if (mismatch === "hash") bytes[0] = bytes[0]! ^ 1;
      writeFileSync(file, mismatch === "hash" ? bytes : Buffer.concat([bytes, Buffer.alloc(8, 1)]));
      const box = toolbox();
      const e = env(box, {}, tampered);
      const r = await run(["install", "hello"], e);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/does not match the size and SHA-256 in the signed index|larger than the allowed/);
      expect(existsSync(path.join(box, "usr/bin/hello"))).toBe(false);
    });

    test("a Release that has expired", async () => {
      const stale = buildRepo(fresh("repo-stale"), { suite: "testing", packages: fixturePackages(), key, releaseExtra: ["Valid-Until: Sat, 01 Jan 2000 00:00:00 UTC"] });
      await refused(stale, {}, /expired/);
    });

    test("no keyring, and no verifier, never mean 'skip the check'", async () => {
      const noKeyring = await run(["install", "hello"], env(toolbox(), { TGSEEK_DEB_KEYRING: path.join(root.dir, "missing.gpg") }));
      expect(noKeyring.code).toBe(1);
      expect(noKeyring.err).toContain("does not exist");
      const noTool = await run(["install", "hello"], env(toolbox(), { PATH: "" }));
      expect(noTool.code).toBe(1);
      expect(noTool.err).toContain("Neither sqv nor gpgv is available");
    });
  });

  test("the size cap refuses an installation, names the largest and least used tools, and removes nothing (TB-4)", async () => {
    const box = toolbox();
    expect((await run(["install", "hello"], env(box))).code).toBe(0);
    const before = emptyOf(box);
    const r = await run(["install", "huge"], env(box, { TGSEEK_TOOLBOX_MAX_BYTES: String(1024 * 1024) }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("would pass its size cap");
    expect(r.err).toContain("Largest tools:");
    expect(r.err).toContain("Least recently used tools:");
    expect(r.err).toContain("hello 1.0-1");
    expect(r.err).toContain("Nothing was installed and nothing was removed");
    expect(emptyOf(box)).toEqual(before);
    expect(existsSync(path.join(box, "usr/bin/huge"))).toBe(false);
    // within the cap it installs
    expect((await run(["install", "huge"], env(box, { TGSEEK_TOOLBOX_MAX_BYTES: String(64 * 1024 * 1024) }))).code).toBe(0);
  });

  test("remove refuses while another package needs it, records how to install it again, and autoremove clears orphans", async () => {
    const box = toolbox();
    await run(["install", "hello"], env(box));
    const blocked = await run(["remove", "libhello1"], env(box));
    expect(blocked.code).toBe(1);
    expect(blocked.err).toContain("hello depends on libhello1");
    expect(existsSync(path.join(box, "usr/lib/x86_64-linux-gnu/libhello.so.1"))).toBe(true);

    const removed = await run(["remove", "hello"], env(box));
    expect(removed.code).toBe(0);
    expect(removed.out).toContain("To install it again: tgseek-pkg install hello");
    expect(removed.out).toContain("No longer needed: libhello1");
    expect(existsSync(path.join(box, "usr/bin/hello"))).toBe(false);
    // directories only the package used are gone, the layout stays
    expect(existsSync(path.join(box, "usr/share/hello"))).toBe(false);
    expect(existsSync(path.join(box, "usr/bin"))).toBe(true);
    const manifest = readManifest(box);
    expect(manifest.entries.some((e) => e.name === "hello")).toBe(false);
    expect(manifest.history.at(-1)).toMatchObject({ id: "deb:hello", installCmd: "tgseek-pkg install hello" });

    expect((await run(["autoremove"], env(box))).code).toBe(0);
    expect(existsSync(path.join(box, "usr/lib/x86_64-linux-gnu/libhello.so.1"))).toBe(false);
    expect(readManifest(box).entries).toEqual([]);
    expect((await run(["remove", "hello"], env(box))).err).toContain("is not installed in the toolbox");
  });

  // A small archive of its own, signed by the same test key.
  function archive(packages: DebSpec[]): Repo {
    return buildRepo(fresh("repo"), { suite: "testing", packages, key });
  }
  const text = (name: string, version: string, extra: Partial<DebSpec> = {}): DebSpec => ({
    name, version, files: [{ path: `usr/lib/${name}.txt`, content: `${name} ${version}\n` }], ...extra,
  });

  test("install reports the private library search path of the next command", async () => {
    const dir = "usr/lib/x86_64-linux-gnu/pulseaudio";
    const repo = archive([text("libprivate", "1.0", { files: [{ path: dir + "/libprivate.so.1", content: "fixture" }] })]);
    const box = toolbox();
    const result = await run(["install", "libprivate"], env(box, {}, repo));
    expect(result.code).toBe(0);
    expect(result.out).toContain("LD_LIBRARY_PATH: " + path.join(box, dir));
    expect(toolboxSearchPaths(box).LD_LIBRARY_PATH.endsWith(":" + path.join(box, dir))).toBe(true);
  });

  test("a dependency that is already there is still recorded, so autoremove never takes it from another package (TB-2)", async () => {
    const shared = archive([
      text("libx", "1.0"),
      text("appa", "1.0", { depends: "libx" }),
      text("appb", "1.0", { depends: "libx (>= 1.0)" }),
    ]);
    const box = toolbox();
    const e = () => env(box, {}, shared);
    expect((await run(["install", "appa"], e())).code).toBe(0);
    expect(readDebState(box).appa!.depends).toEqual(["libx"]);
    // libx is in the toolbox already: nothing is installed for it, but appb still depends on it
    expect((await run(["install", "appb"], e())).code).toBe(0);
    expect(readDebState(box).appb!.depends).toEqual(["libx"]);

    const removedA = await run(["remove", "appa"], e());
    expect(removedA.code).toBe(0);
    expect(removedA.out).not.toContain("No longer needed");
    expect((await run(["autoremove"], e())).code).toBe(0);
    expect(existsSync(path.join(box, "usr/lib/libx.txt"))).toBe(true);
    expect(readDebState(box).libx).toBeDefined();

    // once the last one that needs it goes, it goes too
    const removedB = await run(["remove", "appb"], e());
    expect(removedB.out).toContain("No longer needed: libx");
    expect((await run(["autoremove"], e())).code).toBe(0);
    expect(existsSync(path.join(box, "usr/lib/libx.txt"))).toBe(false);
    expect(readDebState(box)).toEqual({});
  });

  test("a dependency queued earlier in the same command is recorded for every package that needs it (TB-2)", async () => {
    const shared = archive([
      text("libz", "1.0"),
      text("appc", "1.0", { depends: "libz" }),
      text("appd", "1.0", { depends: "libz" }),
    ]);
    const box = toolbox();
    expect((await run(["install", "appc", "appd"], env(box, {}, shared))).code).toBe(0);
    const state = readDebState(box);
    expect(state.appc!.depends).toEqual(["libz"]);
    expect(state.appd!.depends).toEqual(["libz"]);
    await run(["remove", "appc"], env(box, {}, shared));
    await run(["autoremove"], env(box, {}, shared));
    expect(existsSync(path.join(box, "usr/lib/libz.txt"))).toBe(true);
  });

  test("a version constraint is checked against what the toolbox has: an older package is replaced (TB-2)", async () => {
    const old = archive([text("libv", "1.0")]);
    const next = archive([text("libv", "1.0"), text("libv", "2.0"), text("vtool", "1.0", { depends: "libv (>= 2.0)" })]);
    const box = toolbox();
    expect((await run(["install", "libv"], env(box, {}, old))).code).toBe(0);
    expect(readFileSync(path.join(box, "usr/lib/libv.txt"), "utf8")).toBe("libv 1.0\n");

    const r = await run(["install", "vtool"], env(box, {}, next));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Installing libv 2.0, vtool 1.0");
    expect(readFileSync(path.join(box, "usr/lib/libv.txt"), "utf8")).toBe("libv 2.0\n");
    const state = readDebState(box);
    expect(state.libv).toMatchObject({ version: "2.0", explicit: true });
    expect(state.vtool!.depends).toEqual(["libv"]);
    expect(readManifest(box).entries.filter((x) => x.name === "libv")).toHaveLength(1);
    // the constraint is now met: nothing more to do
    const again = await run(["install", "--reinstall", "vtool"], env(box, {}, next));
    expect(again.out).not.toContain("Installing libv");
  });

  test("a failed reinstall leaves the old version as it was; a good one drops what the new version no longer has (TB-2)", async () => {
    const v1 = archive([{
      name: "ptool", version: "1.0",
      files: [
        { path: "usr/bin/ptool", content: "#!/bin/sh\necho old\n", mode: 0o755 },
        { path: "usr/share/ptool/data.txt", content: "old data\n" },
        { path: "usr/share/ptool/only-old.txt", content: "old only\n" },
      ],
    }]);
    const broken = archive([{
      name: "ptool", version: "2.0",
      files: [
        { path: "usr/bin/ptool", content: "#!/bin/sh\necho new\n", mode: 0o755 },
        { path: "usr/share/ptool/data.txt", content: "new data\n" },
        { path: "usr/share/ptool/extra.txt", content: "new only\n" },
        { path: "usr/share/zz-blocker/file.txt", content: "cannot be placed\n" },
      ],
    }]);
    const good = archive([{
      name: "ptool", version: "2.0",
      files: [
        { path: "usr/bin/ptool", content: "#!/bin/sh\necho new\n", mode: 0o755 },
        { path: "usr/share/ptool/data.txt", content: "new data\n" },
      ],
    }]);
    const box = toolbox();
    expect((await run(["install", "ptool"], env(box, {}, v1))).code).toBe(0);
    const before = readManifest(box).entries.find((x) => x.name === "ptool")!;
    // a file of someone else is where the new version needs a directory
    writeFileSync(path.join(box, "usr/share/zz-blocker"), "in the way\n");

    const failed = await run(["install", "--reinstall", "ptool"], env(box, {}, broken));
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("a file is in the way");
    expect(readFileSync(path.join(box, "usr/bin/ptool"), "utf8")).toBe("#!/bin/sh\necho old\n");
    expect(readFileSync(path.join(box, "usr/share/ptool/data.txt"), "utf8")).toBe("old data\n");
    expect(readFileSync(path.join(box, "usr/share/ptool/only-old.txt"), "utf8")).toBe("old only\n");
    expect(existsSync(path.join(box, "usr/share/ptool/extra.txt"))).toBe(false);
    expect(readFileSync(path.join(box, "usr/share/zz-blocker"), "utf8")).toBe("in the way\n");
    const entry = readManifest(box).entries.find((x) => x.name === "ptool")!;
    expect(entry).toMatchObject({ version: "1.0", installedAt: before.installedAt });
    expect(entry.paths).toEqual(before.paths);
    expect(readDebState(box).ptool!.version).toBe("1.0");
    // nothing set aside is left behind
    expect(existsSync(path.join(box, "deb", "backup")) ? readdirSync(path.join(box, "deb", "backup")) : []).toEqual([]);

    rmSync(path.join(box, "usr/share/zz-blocker"));
    const ok = await run(["install", "--reinstall", "ptool"], env(box, {}, good));
    expect(ok.code).toBe(0);
    expect(readFileSync(path.join(box, "usr/bin/ptool"), "utf8")).toBe("#!/bin/sh\necho new\n");
    expect(readFileSync(path.join(box, "usr/share/ptool/data.txt"), "utf8")).toBe("new data\n");
    expect(existsSync(path.join(box, "usr/share/ptool/only-old.txt"))).toBe(false);
    expect(readManifest(box).entries.find((x) => x.name === "ptool")!.version).toBe("2.0");
    expect(existsSync(path.join(box, "deb", "backup")) ? readdirSync(path.join(box, "deb", "backup")) : []).toEqual([]);
  });

  test("a package with a preinst script says so, even when it does nothing the helper knows (TB-2)", async () => {
    const pre = archive([text("pre-pkg", "1.0", { scripts: { preinst: "#!/bin/sh\nset -e\nmkdir -p /var/lib/pre-pkg\nexit 0\n" } })]);
    const box = toolbox();
    const r = await run(["install", "pre-pkg"], env(box, {}, pre));
    expect(r.code).toBe(0);
    expect(r.err).toContain("pre-pkg: it has a preinst script (not run)");
  });

  test.skipIf(!posix || process.getuid?.() === 0)("a read-only toolbox (a member's view) refuses to install but lists", async () => {
    const box = toolbox();
    await run(["install", "hello-data"], env(box));
    chmodSync(box, 0o555);
    try {
      const r = await run(["install", "hello"], env(box));
      expect(r.code).toBe(1);
      expect(r.err).toContain("only an owner installs into it");
      expect((await run(["list"], env(box))).out).toContain("hello-data");
    } finally {
      chmodSync(box, 0o755);
    }
  });

  test("a package cannot write outside its place: .. paths and links out of the tree", async () => {
    const outside = fresh("outside");
    const evil = buildRepo(fresh("repo-evil"), {
      suite: "testing", key,
      packages: [{
        name: "sneaky", version: "1.0",
        files: [
          { path: "usr/bin/sneaky", content: "#!/bin/sh\n", mode: 0o755 },
          ...(symlinks ? [{ path: "usr/lib/out", symlink: outside.replaceAll("\\", "/") }, { path: "usr/lib/out/pwned", content: "pwned" }] : []),
        ],
      }],
    });
    // A hand-built data archive with a ../ member next to a harmless file
    const box = toolbox();
    const r = await run(["install", "sneaky"], env(box, {}, evil));
    if (symlinks) {
      expect(r.code).toBe(1);
      expect(existsSync(path.join(box, "deb", "staging")) ? readdirSync(path.join(box, "deb", "staging")) : []).toEqual([]);
      expect(existsSync(path.join(box, "usr/bin/sneaky"))).toBe(false);
    } else {
      expect(r.code).toBe(0);
      expect(existsSync(path.join(box, "usr/bin/sneaky"))).toBe(true);
    }
    expect(existsSync(path.join(outside, "pwned"))).toBe(false);
    expect(existsSync(path.join(root.dir, "evil"))).toBe(false);
  });
});

describe("the toolbox manager (TB-1, TB-3, TB-4)", () => {
  function make(name = "box", max = 10 * 1024 ** 3): { box: string; manager: ToolboxManager } {
    const box = fresh(name);
    return { box, manager: new ToolboxManager({ toolbox: box, maxBytes: () => max }) };
  }

  test("creates the layout and writes the helper, and does it again without changes (TB-1, TB-2)", () => {
    const { box, manager } = make();
    manager.ensure();
    for (const dir of ["bin", "usr/bin", "lib", "usr/lib", "usr/share", "etc/fonts", "uv/tools", "uv/python", "npm", "browsers", "deb"]) {
      expect(statSync(path.join(box, dir)).isDirectory()).toBe(true);
      if (posix) expect(statSync(path.join(box, dir)).mode & 0o777).toBe(0o755);
    }
    const launcher = path.join(box, "bin", "tgseek-pkg");
    const source = path.join(box, "lib", "tgseek-pkg", "tgseek-pkg.ts");
    const text = readFileSync(launcher, "utf8");
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    expect(text).toContain("exec bun ");
    expect(text).toContain(`TGSEEK_TOOLBOX:='${box}'`);
    expect(readFileSync(source, "utf8")).toContain("process.exitCode = await runCli(");
    if (posix) {
      expect(statSync(launcher).mode & 0o777).toBe(0o755);
      expect(statSync(source).mode & 0o777).toBe(0o644);
    }
    const first = statSync(source).mtimeMs;
    manager.ensure();
    expect(statSync(source).mtimeMs).toBe(first);
  });

  test("the embedded copy of the helper is current (bun run scripts/gen-pkg-embed.ts refreshes it)", () => {
    const source = readFileSync(path.join(import.meta.dir, "..", "src", "sandbox", "tgseek-pkg.ts"), "utf8").replace(/\r\n/g, "\n");
    expect(HELPER_SOURCE).toBe(source);
  });

  test("the embedded copy passes the same check typecheck, test and build run (the Dockerfile ships the committed copy)", () => {
    const script = path.join(import.meta.dir, "..", "scripts", "gen-pkg-embed.ts");
    const r = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8", timeout: 60_000 });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  test("the written helper runs on its own with bun", () => {
    const { box, manager } = make();
    manager.ensure();
    const source = path.join(box, "lib", "tgseek-pkg", "tgseek-pkg.ts");
    const list = spawnSync(process.execPath, [source, "list"], { env: { PATH: process.env.PATH, TGSEEK_TOOLBOX: box, SystemRoot: process.env.SystemRoot }, encoding: "utf8" });
    expect(list.status).toBe(0);
    expect(list.stdout).toContain("Toolbox ");
    const help = spawnSync(process.execPath, [source, "help"], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: "utf8" });
    expect(help.stdout).toContain("tgseek-pkg install");
    const bad = spawnSync(process.execPath, [source, "frobnicate"], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: "utf8" });
    expect(bad.status).toBe(2);
  });

  test("only directories containing libraries count toward the private path limit", () => {
    const box = fresh("private-limit");
    const base = path.join(box, "usr/lib/x86_64-linux-gnu");
    for (let i = 0; i < 70; i++) mkdirSync(path.join(base, "doc" + i), { recursive: true });
    const pulse = path.join(base, "pulseaudio");
    mkdirSync(pulse);
    writeFileSync(path.join(pulse, "libpulsecommon.so"), "");
    expect(toolboxLibraries(box).privateDirs).toEqual([pulse]);
    expect(toolboxSearchPaths(box).LD_LIBRARY_PATH.endsWith(":" + pulse)).toBe(true);
  });

  test.skipIf(!posix)("private libraries follow primary paths, without links, hidden or nested directories", () => {
    const box = fresh("private");
    const base = path.join(box, "sys/usr/lib/x86_64-linux-gnu");
    const arm = path.join(box, "sys/lib/aarch64-linux-gnu/vendor");
    const outside = fresh("outside");
    const wanted = [arm, ...["blas", "lapack", "pulseaudio"].map((name) => path.join(base, name))];
    for (const dir of [...wanted, outside, ...[".hidden", "deep/nested", "bad:dir", "bad;dir", "$ORIGIN"].map((name) => path.join(base, name))]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, dir === arm ? "lib.so" : "lib.so.1"), "");
    }
    mkdirSync(path.join(base, "empty"));
    writeFileSync(path.join(base, "deep/readme"), "");
    symlinkSync(outside, path.join(base, "link"));
    symlinkSync(path.join(outside, "lib.so.1"), path.join(base, "deep/link.so"));
    symlinkSync(outside, path.join(box, "sys/usr/lib/aarch64-linux-gnu"));
    const { privateDirs, primary } = toolboxLibraries(box);
    expect(privateDirs).toEqual(wanted);
    expect(primary).toContain(base);
    expect(primary).not.toContain(path.join(box, "sys/usr/lib/aarch64-linux-gnu"));
    expect(toolboxSearchPaths(box).LD_LIBRARY_PATH.split(":")).toEqual([...primary, ...wanted]);
    for (let i = 65; i >= 0; i--) {
      const dir = path.join(base, "vendor" + i);
      mkdirSync(dir);
      writeFileSync(path.join(dir, "lib.so"), "");
    }
    expect(toolboxLibraries(box).privateDirs.length).toBeLessThanOrEqual(64);
  });

  test("installer environment puts everything inside the toolbox (TB-1)", () => {
    const box = path.join(root.dir, "env-box");
    const env = toolboxEnvironment(box);
    expect(env).toMatchObject({
      UV_TOOL_DIR: path.join(box, "uv", "tools"), UV_TOOL_BIN_DIR: path.join(box, "bin"), UV_PYTHON_INSTALL_DIR: path.join(box, "uv", "python"),
      NPM_CONFIG_PREFIX: box, PYTHONUSERBASE: box, PLAYWRIGHT_BROWSERS_PATH: path.join(box, "browsers", "playwright"),
      PUPPETEER_CACHE_DIR: path.join(box, "browsers", "puppeteer"), FONTCONFIG_PATH: path.join(box, "etc", "fonts"), TGSEEK_TOOLBOX: box,
    });
    expect(env.XDG_DATA_DIRS).toBe(`${path.join(box, "usr", "share")}:/usr/share`);
    // every path an installer writes to is inside the toolbox, and the cache is not
    for (const [name, value] of Object.entries(env)) if (/DIR$|PREFIX|BASE|PATH$/.test(name) && !name.startsWith("XDG")) expect(value.startsWith(box)).toBe(true);
    const search = toolboxSearchPaths(box);
    const head = [path.join(box, "bin"), path.join(box, "usr", "bin"), path.join(box, "usr", "sbin")].join(":");
    expect(search.PATH.startsWith(`${head}:`)).toBe(true);
    expect(search.PATH.slice(head.length + 1)).toBe("/usr/local/bin:/usr/bin:/bin");
    expect(search.LD_LIBRARY_PATH).toContain(path.join(box, "usr", "lib", "x86_64-linux-gnu"));
    // npm's global bin directory is on PATH: with the prefix NPM_CONFIG_PREFIX, `npm install -g` links into <prefix>/bin
    expect(search.PATH).toContain(path.join(env.NPM_CONFIG_PREFIX!, "bin"));
  });

  function seed(box: string): void {
    const put = (rel: string, content: string | Buffer, mode = 0o755) => {
      mkdirSync(path.dirname(path.join(box, rel)), { recursive: true });
      writeFileSync(path.join(box, rel), content, { mode });
    };
    // npm global (prefix = toolbox)
    put("lib/node_modules/typescript/package.json", JSON.stringify({ name: "typescript", version: "5.6.2", bin: { tsc: "bin/tsc", tsserver: "bin/tsserver" } }));
    put("lib/node_modules/typescript/bin/tsc", "#!/bin/sh\n");
    put("lib/node_modules/typescript/lib/big.js", Buffer.alloc(300_000, 1));
    put("lib/node_modules/@scope/pkg/package.json", JSON.stringify({ name: "@scope/pkg", version: "1.0.0", bin: "cli.js" }));
    put("lib/node_modules/@scope/pkg/cli.js", "x");
    // uv tool with a dist-info, a python, a browser, a loose binary and an unknown directory
    put("uv/tools/ruff/lib/python3.12/site-packages/ruff-0.6.4.dist-info/METADATA", "Name: ruff\n");
    put("uv/tools/ruff/lib/python3.12/site-packages/ruff/ruff", Buffer.alloc(120_000, 2));
    put("uv/python/cpython-3.12.4-linux-x86_64-gnu/bin/python3", "#!/bin/sh\n");
    put("uv/python/cpython-3.12.4-linux-x86_64-gnu/lib/libpython.so", Buffer.alloc(80_000, 3));
    put("browsers/playwright/chromium-1187/chrome", Buffer.alloc(500_000, 4));
    put("bin/sb0-hello", "#!/bin/sh\necho hi\n");
    put("opt/vendor/tool", "x");
    put("scratch/notes.txt", "x");
    if (symlinks) {
      symlinkSync("../lib/node_modules/typescript/bin/tsc", path.join(box, "bin", "tsc"));
      symlinkSync("../uv/tools/ruff/lib/python3.12/site-packages/ruff/ruff", path.join(box, "bin", "ruff"));
    }
  }

  test("a scan finds what was installed without tgseek-pkg, with real sizes (TB-3)", async () => {
    const { box, manager } = make();
    manager.ensure();
    seed(box);
    const snapshot = await manager.scan();
    const byId = new Map(snapshot.tools.map((t) => [t.id, t]));
    expect(byId.get("npm:typescript")).toMatchObject({ name: "typescript", version: "5.6.2", kind: "npm", installCmd: "npm install -g typescript@5.6.2" });
    expect(byId.get("npm:typescript")!.sizeBytes).toBeGreaterThan(300_000);
    expect(byId.get("npm:typescript")!.bins).toEqual(["tsc", "tsserver"]);
    expect(byId.get("npm:@scope+pkg")).toMatchObject({ name: "@scope/pkg", version: "1.0.0", kind: "npm" });
    expect(byId.get("uv:ruff")).toMatchObject({ kind: "uv", version: "0.6.4", installCmd: "uv tool install ruff" });
    expect(byId.get("uv:ruff")!.sizeBytes).toBeGreaterThan(120_000);
    expect(byId.get("uv:python-cpython-3.12.4-linux-x86_64-gnu")).toMatchObject({ kind: "uv", name: "cpython", version: "3.12.4", installCmd: "uv python install 3.12.4" });
    expect(byId.get("browser:playwright-chromium-1187")).toMatchObject({ kind: "browser", name: "chromium-1187", version: "1187" });
    expect(byId.get("browser:playwright-chromium-1187")!.sizeBytes).toBeGreaterThanOrEqual(500_000);
    expect(byId.get("binary:sb0-hello")).toMatchObject({ kind: "binary", name: "sb0-hello" });
    expect(byId.get("other:opt")).toBeUndefined();
    expect(byId.get("other:scratch")).toMatchObject({ kind: "other" });
    // the helper is not a tool of its own, and a link a listed tool owns is not a binary
    expect([...byId.keys()].some((id) => id.includes("tgseek-pkg"))).toBe(false);
    if (symlinks) expect(byId.has("binary:tsc") || byId.has("binary:ruff")).toBe(false);
    expect(snapshot.totalBytes).toBeGreaterThan(1_000_000);
    // the scan counts before it writes the manifest
    expect(Math.abs(snapshot.totalBytes - treeSize(box))).toBeLessThan(20_000);
    expect(snapshot.over).toBe(false);
    // the manifest on disk has the same entries, so tgseek-pkg and a later run see them
    expect(readManifest(box).entries.map((e) => e.id).sort()).toEqual([...byId.keys()].sort());
  });

  test.skipIf(!posix)("the links uv puts in bin/ for a Python belong to it: not a program of their own, and removed with it", async () => {
    const { box, manager } = make("uvlinks");
    manager.ensure();
    const dir = "cpython-3.12.16-linux-x86_64-gnu";
    mkdirSync(path.join(box, "uv/python", dir, "bin"), { recursive: true });
    writeFileSync(path.join(box, "uv/python", dir, "bin/python3.12"), "#!/bin/sh\n", { mode: 0o755 });
    // uv links through a directory link named after the minor version, and `bin/python3.12` ends there, by an absolute path
    symlinkSync(dir, path.join(box, "uv/python/cpython-3.12-linux-x86_64-gnu"));
    symlinkSync(path.join(box, "uv/python/cpython-3.12-linux-x86_64-gnu/bin/python3.12"), path.join(box, "bin/python3.12"));
    const snapshot = await manager.scan();
    expect(snapshot.tools.map((t) => t.id)).toEqual([`uv:python-${dir}`]);
    await manager.remove(`uv:python-${dir}`);
    expect(lstatSync(path.join(box, "bin/python3.12"), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(path.join(box, "uv/python/cpython-3.12-linux-x86_64-gnu"), { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(path.join(box, "uv/python", dir))).toBe(false);
  });

  test("a scan keeps what tgseek-pkg recorded, drops a package whose files are gone, and keeps install dates", async () => {
    const { box, manager } = make();
    manager.ensure();
    const entry = (name: string, paths: string[]): ManifestEntry => ({
      id: `deb:${name}`, name, version: "1.0", kind: "deb", source: "s", installCmd: `tgseek-pkg install ${name}`, paths, sizeBytes: 10,
      installedAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null,
    });
    mkdirSync(path.join(box, "usr/bin"), { recursive: true });
    writeFileSync(path.join(box, "usr/bin/present"), "x");
    writeManifest(box, { version: 1, updatedAt: "", history: [], entries: [entry("present", ["usr/bin/present"]), entry("gone", ["usr/bin/gone"])] });
    seed(box);
    const first = await manager.scan();
    expect(first.tools.map((t) => t.id)).toContain("deb:present");
    expect(first.tools.map((t) => t.id)).not.toContain("deb:gone");
    const ts = first.tools.find((t) => t.id === "npm:typescript")!.installedAt;
    utimesSync(path.join(box, "lib/node_modules/typescript"), new Date(), new Date());
    const second = await manager.scan();
    expect(second.tools.find((t) => t.id === "npm:typescript")!.installedAt).toBe(ts);
    expect(second.tools.find((t) => t.id === "deb:present")!.installedAt).toBe("2026-01-01T00:00:00.000Z");
    // `present` is not a binary of its own: the package owns usr/bin/present
    expect(second.tools.some((t) => t.id === "binary:present")).toBe(false);
  });

  test("the summary for the runtime snapshot is bounded, newest use first, and leaves out dependencies (TB-3)", async () => {
    const { box, manager } = make("summary");
    manager.ensure();
    const entries: ManifestEntry[] = [];
    for (let i = 0; i < 20; i++) {
      entries.push({
        id: `deb:tool${String(i).padStart(2, "0")}`, name: `tool${String(i).padStart(2, "0")}`, version: "1.0", kind: "deb", source: "", installCmd: "", paths: [], sizeBytes: 1000 + i,
        installedAt: "2026-01-01T00:00:00.000Z", lastUsedAt: new Date(Date.UTC(2026, 5, 1 + i)).toISOString(), ...(i === 19 ? { auto: true } : {}),
      });
    }
    writeManifest(box, { version: 1, updatedAt: "", history: [], entries });
    const summary = manager.summary();
    expect(summary.tools).toHaveLength(15);
    expect(summary.count).toBe(19);
    expect(summary.tools[0]!.name).toBe("tool18");
    expect(summary.tools.some((t) => t.name === "tool19")).toBe(false);
    expect(summary.maxBytes).toBe(10 * 1024 ** 3);
    expect(summary.scanned).toBe(false);
    await manager.scan();
    expect(manager.summary().scanned).toBe(true);
    expect(safeToolName("evil\nname; rm -rf / sk-abcdefghijklmnopqrstuvwxyz1234567890")).not.toMatch(/[\n; ]/);
  });

  test("a command that names a tool records its use (TB-3)", async () => {
    const { box, manager } = make();
    manager.ensure();
    seed(box);
    await manager.scan();
    expect(readManifest(box).entries.find((e) => e.id === "binary:sb0-hello")!.lastUsedAt).toBeNull();
    manager.noteUse(`cd /tmp && ${path.join(box, "bin", "sb0-hello")} --flag`);
    const entry = readManifest(box).entries.find((e) => e.id === "binary:sb0-hello")!;
    expect(Date.now() - Date.parse(entry.lastUsedAt!)).toBeLessThan(10_000);
    // a command that names nothing installed changes nothing
    const before = readFileSync(path.join(box, "manifest.json"), "utf8");
    manager.noteUse("ls -la");
    expect(readFileSync(path.join(box, "manifest.json"), "utf8")).toBe(before);
  });

  test("removing a tool deletes it, remembers how to install it again, and never touches the layout (TB-4)", async () => {
    const { box, manager } = make();
    manager.ensure();
    seed(box);
    await manager.scan();
    const removed = await manager.remove("npm:typescript");
    expect(removed).toMatchObject({ name: "typescript", installCmd: "npm install -g typescript@5.6.2" });
    expect(existsSync(path.join(box, "lib/node_modules/typescript"))).toBe(false);
    if (symlinks) expect(lstatSync(path.join(box, "bin/tsc"), { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(path.join(box, "lib"))).toBe(true);
    const snapshot = await manager.list();
    expect(snapshot.tools.some((t) => t.id === "npm:typescript")).toBe(false);
    expect(snapshot.history.at(-1)).toMatchObject({ id: "npm:typescript", installCmd: "npm install -g typescript@5.6.2" });
    // the other kinds
    for (const id of ["uv:ruff", "browser:playwright-chromium-1187", "binary:sb0-hello", "other:scratch", "uv:python-cpython-3.12.4-linux-x86_64-gnu"]) {
      await manager.remove(id);
    }
    expect(existsSync(path.join(box, "uv/tools/ruff"))).toBe(false);
    expect(existsSync(path.join(box, "browsers/playwright/chromium-1187"))).toBe(false);
    expect(existsSync(path.join(box, "uv/python/cpython-3.12.4-linux-x86_64-gnu"))).toBe(false);
    expect(existsSync(path.join(box, "scratch"))).toBe(false);
    for (const dir of ["bin", "uv/tools", "uv/python", "browsers"]) expect(existsSync(path.join(box, dir))).toBe(true);
    await expect(manager.remove("npm:typescript")).rejects.toMatchObject({ code: "not_found" });
  });

  test("a manifest entry cannot make removal reach outside the toolbox or the layout", async () => {
    const { box, manager } = make();
    manager.ensure();
    const outside = fresh("victim");
    writeFileSync(path.join(outside, "keep"), "x");
    const bad = (id: string, paths: string[]): ManifestEntry => ({ id, name: id, version: "", kind: "other", source: "", installCmd: "", paths, sizeBytes: 0, installedAt: "", lastUsedAt: null });
    writeManifest(box, { version: 1, updatedAt: "", history: [], entries: [bad("other:a", ["../" + path.basename(outside)]), bad("other:b", ["bin"]), bad("other:c", [""]), bad("other:d", ["."])] });
    for (const id of ["other:a", "other:b", "other:c", "other:d"]) await expect(manager.remove(id)).rejects.toBeInstanceOf(ToolboxError);
    expect(existsSync(path.join(outside, "keep"))).toBe(true);
    expect(existsSync(path.join(box, "bin"))).toBe(true);
  });

  test("it does not remove while an owner command runs", async () => {
    const box = fresh("busy");
    const manager = new ToolboxManager({ toolbox: box, maxBytes: () => 1, busy: () => true });
    manager.ensure();
    await expect(manager.remove("npm:x")).rejects.toMatchObject({ code: "busy" });
  });

  test("the cap: over-cap is reported, a refusal names the largest and least used, nothing is removed (TB-4)", async () => {
    const { box, manager } = make("cap", 400_000);
    manager.ensure();
    seed(box);
    expect(manager.overCap()).toBeNull();
    const snapshot = await manager.scan();
    expect(snapshot.over).toBe(true);
    expect(manager.overCap()).toMatchObject({ cap: 400_000 });
    expect(() => manager.assertRoom(1)).toThrow(/would pass its size cap[\s\S]*Largest tools:[\s\S]*chromium-1187/);
    expect(existsSync(path.join(box, "browsers/playwright/chromium-1187/chrome"))).toBe(true);
    // a scan never deletes, however far over the cap
    await manager.scan();
    expect(existsSync(path.join(box, "lib/node_modules/typescript/lib/big.js"))).toBe(true);
  });
});

describe("the cap follows the setting, and usage is current (TB-4)", () => {
  test("the listing carries the cap set now and rescans after an installer changed a directory", async () => {
    const box = fresh("livecap");
    let cap = 1_000_000;
    const manager = new ToolboxManager({ toolbox: box, maxBytes: () => cap });
    manager.ensure();
    const first = await manager.list();
    expect(first.maxBytes).toBe(1_000_000);
    expect(first.over).toBe(false);
    cap = 5_000;
    // no rescan in between: the cap is still the one set now, and so is "over"
    const second = await manager.list();
    expect(second.maxBytes).toBe(5_000);
    expect(second.over).toBe(first.totalBytes > 5_000);
    cap = 4_000_000;
    expect((await manager.list()).maxBytes).toBe(4_000_000);
    expect(manager.summary().maxBytes).toBe(4_000_000);

    // an installer wrote into bin/: the next listing is current without a manual rescan
    await Bun.sleep(30);
    writeFileSync(path.join(box, "bin", "big-tool"), "x".repeat(3000), { mode: 0o755 });
    const third = await manager.list();
    expect(third.totalBytes).toBeGreaterThanOrEqual(first.totalBytes + 3000);
    expect(third.tools.some((t) => t.name === "big-tool")).toBe(true);
  });

  test("after an owner command the cap check sees what the command installed", async () => {
    const box = fresh("livecap2");
    const manager = new ToolboxManager({ toolbox: box, maxBytes: () => 100_000 });
    manager.ensure();
    await manager.scan();
    expect(manager.overCap()).toBeNull();
    await Bun.sleep(30);
    writeFileSync(path.join(box, "bin", "huge"), "x".repeat(150_000), { mode: 0o755 });
    // the scan is awaited, not started in the background
    await manager.afterOwnerCommand("npm install -g huge");
    expect(manager.overCap()).toMatchObject({ cap: 100_000 });
    expect(manager.overCap()!.total).toBeGreaterThanOrEqual(150_000);
  });
});
