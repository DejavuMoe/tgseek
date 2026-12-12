/**
 * Regenerates `scripts/sandbox-test/fixtures/deb-repo/`: a tiny Debian archive signed with a throw-away key, which
 * the in-image test (row 10, TB-2) installs from through `file://`. Needs `gpg` (and `gpgv` or `sqv`) on the machine
 * that runs it, never in the image; the generated files are committed, so the test itself needs neither.
 *
 *   bun run scripts/sandbox-test/make-deb-repo.ts
 *
 * Only the public keyring is kept; the private key lives in a temporary directory that is removed afterwards.
 */
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRepo, makeKey, tempDir, type DebSpec } from "../../test/deb-repo";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "deb-repo");

const script = (text: string) => `#!/bin/sh\n${text}\n`;

const packages: DebSpec[] = [
  {
    name: "sb0-deb", version: "1.0-1", depends: "sb0-deb-data (>= 1.0), libc6",
    files: [
      { path: "usr/bin/sb0-deb", content: script("cat /usr/share/sb0-deb/greeting.txt 2>/dev/null || cat \"$(dirname \"$0\")/../share/sb0-deb/greeting.txt\"\necho deb-tool-ok"), mode: 0o755 },
      { path: "usr/bin/sb0-deb-suid", content: script("echo suid"), mode: 0o4755 },
      { path: "usr/share/doc/sb0-deb/copyright", content: "test\n" },
      { path: "etc/sb0-deb/sb0-deb.conf", content: "x=1\n" },
      { path: "lib/systemd/system/sb0-deb.service", content: "[Service]\nExecStart=/usr/bin/sb0-deb\n" },
    ],
    conffiles: ["/etc/sb0-deb/sb0-deb.conf"],
    scripts: { postinst: script("ldconfig\ntouch /tmp/sb0-postinst-ran \"$HOME/sb0-postinst-ran\"\nexit 0") },
  },
  { name: "sb0-deb-data", version: "1.0", arch: "all", files: [{ path: "usr/share/sb0-deb/greeting.txt", content: "sb0-deb-data-ok\n" }] },
  { name: "sb0-deb-extra", version: "1.0", files: [{ path: "usr/bin/sb0-deb-extra", content: script("echo extra-ok"), mode: 0o755 }] },
  { name: "sb0-deb-big", version: "1.0", installedKiB: 8 * 1024, files: [{ path: "usr/bin/sb0-deb-big", content: script("echo big"), mode: 0o755 }] },
];

const work = tempDir("sb0-deb-repo-");
try {
  const key = makeKey(work.dir, "tgseek sandbox test archive");
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  buildRepo(OUT, { suite: "testing", packages, key });
  copyFileSync(key.keyring, path.join(OUT, "keyring.gpg"));
  console.log(`wrote ${OUT} (signed by ${key.fingerprint})`);
} finally {
  work.cleanup();
}
