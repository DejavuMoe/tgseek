import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { loadMasterKeys, openStorage } from "../src/bootstrap";
import { DB_FILE_NAME } from "../src/config";
import { closeDatabase } from "../src/db/client";
import {
  bindMasterKey, deriveMasterKeys, KEY_CHECK_SETTING, KEY_FILE_NAME, KeyfileError, loadOrCreateMasterKey, openValue, sealValue,
} from "../src/secrets/keyfile";
import { SecretsVault } from "../src/secrets/vault";

const posix = process.platform !== "win32";
const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-key-"));
  dirs.push(dir);
  return dir;
}

function recorder() {
  const lines: Array<{ level: string; msg: string; fields: unknown }> = [];
  return {
    lines,
    log: {
      info: (msg: string, fields?: unknown) => { lines.push({ level: "info", msg, fields }); },
      warn: (msg: string, fields?: unknown) => { lines.push({ level: "warn", msg, fields }); },
    },
  };
}

const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("master key file", () => {
  test("first boot generates 32 random bytes as hex, atomically", () => {
    const dir = tempDir();
    const { lines, log } = recorder();
    const first = loadOrCreateMasterKey(dir, { hasEncryptedData: false, log });
    const path = join(dir, KEY_FILE_NAME);
    expect(KEY_FILE_NAME).toBe(".secret_key");
    expect(first.created).toBe(true);
    const content = readFileSync(path, "utf8");
    expect(content).toMatch(/^[0-9a-f]{64}\n$/);
    // No temporary file is left behind, and the key itself is never logged.
    expect(readdirSync(dir)).toEqual([KEY_FILE_NAME]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "info", msg: "generated master key file" });
    expect(JSON.stringify(lines)).not.toContain(content.trim());

    const second = loadOrCreateMasterKey(dir, { hasEncryptedData: true, log });
    expect(second.created).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(content);
    expect(second.keys).toEqual(first.keys);
    expect(lines).toHaveLength(1);
    // Two installations never share a key.
    const other = loadOrCreateMasterKey(tempDir(), { hasEncryptedData: false });
    expect(other.keys.check).not.toBe(first.keys.check);
  });

  test("falls back to O_EXCL when hard links are unsupported and handles a concurrent winner without overwriting", () => {
    const errno = (code: string) => Object.assign(new Error(`${code}: operation not permitted`), { code });

    // First boot succeeds via O_EXCL for every unsupported-hardlink errno.
    for (const code of ["EPERM", "ENOTSUP", "ENOSYS", "EXDEV"]) {
      const dir = tempDir();
      const keyPath = join(dir, KEY_FILE_NAME);
      const linkHook = spyOn(fs, "linkSync").mockImplementation(() => { throw errno(code); });
      try {
        const first = loadOrCreateMasterKey(dir, { hasEncryptedData: false });
        expect(first.created).toBe(true);
        const content = readFileSync(keyPath, "utf8");
        expect(content).toMatch(/^[0-9a-f]{64}\n$/);
        if (posix) expect(modeOf(keyPath)).toBe(0o600);
        expect(readdirSync(dir)).toEqual([KEY_FILE_NAME]);
        expect(loadOrCreateMasterKey(dir, { hasEncryptedData: true })).toEqual({ keys: first.keys, created: false });
      } finally {
        linkHook.mockRestore();
      }
    }

    // Racing EEXIST on the O_EXCL fallback yields cleanly to the winner and never overwrites it.
    for (const code of ["EPERM", "ENOTSUP"]) {
      const dir = tempDir();
      const keyPath = join(dir, KEY_FILE_NAME);
      const init = () => loadOrCreateMasterKey(dir, { hasEncryptedData: false });
      let peer: ReturnType<typeof init> | undefined;
      let racing = false;
      const realOpen = fs.openSync;
      const linkHook = spyOn(fs, "linkSync").mockImplementation(() => { throw errno(code); });
      const openHook = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
        if (!racing && target === keyPath && flags === "wx") {
          racing = true;
          peer = init();
        }
        return realOpen(target, flags, mode);
      });
      try {
        const local = init();
        expect(peer?.created).toBe(true);
        expect(local.created).toBe(false);
        expect(local.keys.check).toBe(peer!.keys.check);
        expect(init().keys.check).toBe(peer!.keys.check);
        expect(readdirSync(dir)).toEqual([KEY_FILE_NAME]);
      } finally {
        openHook.mockRestore();
        linkHook.mockRestore();
      }
    }

    // A racing loser that briefly observes an empty file before the O_EXCL winner finishes writing retries and succeeds.
    {
      const dir = tempDir();
      const keyPath = join(dir, KEY_FILE_NAME);
      const init = () => loadOrCreateMasterKey(dir, { hasEncryptedData: false });
      let peer: ReturnType<typeof init> | undefined;
      let racing = false;
      let emptyReads = 0;
      const realOpen = fs.openSync;
      const realRead = fs.readFileSync;
      const linkHook = spyOn(fs, "linkSync").mockImplementation(() => { throw errno("EPERM"); });
      const openHook = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
        if (!racing && target === keyPath && flags === "wx") {
          racing = true;
          peer = init();
        }
        return realOpen(target, flags, mode);
      });
      const readHook = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
        if (args[0] === keyPath && emptyReads === 0) {
          emptyReads++;
          return "";
        }
        return realRead(...args);
      }) as typeof fs.readFileSync);
      try {
        const local = init();
        expect(emptyReads).toBe(1);
        expect(peer?.created).toBe(true);
        expect(local.created).toBe(false);
        expect(local.keys.check).toBe(peer!.keys.check);
      } finally {
        readHook.mockRestore();
        openHook.mockRestore();
        linkHook.mockRestore();
      }
    }
  });

  test.skipIf(!posix)("the new key file is 0600 whatever the umask", () => {
    const previous = process.umask(0o000);
    try {
      const dir = tempDir();
      loadOrCreateMasterKey(dir, { hasEncryptedData: false });
      expect(modeOf(join(dir, KEY_FILE_NAME))).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });

  test.skipIf(!posix)("a key file readable by others is restricted to 0600 with a warning", () => {
    const dir = tempDir();
    const path = join(dir, KEY_FILE_NAME);
    const { keys } = loadOrCreateMasterKey(dir, { hasEncryptedData: false });
    for (const loose of [0o644, 0o640, 0o604, 0o660]) {
      chmodSync(path, loose);
      const { lines, log } = recorder();
      const again = loadOrCreateMasterKey(dir, { hasEncryptedData: true, log });
      expect(modeOf(path)).toBe(0o600);
      expect(again.keys).toEqual(keys);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: "warn", fields: { previousMode: loose.toString(8).padStart(4, "0") } });
    }
    // 0600 and 0400 are already private: nothing to fix, nothing to say.
    for (const tight of [0o600, 0o400]) {
      chmodSync(path, tight);
      const { lines, log } = recorder();
      loadOrCreateMasterKey(dir, { hasEncryptedData: true, log });
      expect(modeOf(path)).toBe(tight);
      expect(lines).toEqual([]);
    }
    chmodSync(path, 0o600);
  });

  test("a missing key file with encrypted rows refuses to start and never mints a new key", () => {
    const dir = tempDir();
    expect(() => loadOrCreateMasterKey(dir, { hasEncryptedData: true })).toThrow(KeyfileError);
    expect(() => loadOrCreateMasterKey(dir, { hasEncryptedData: true })).toThrow("Restore the key file from a backup");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a corrupt key file is always an error and is left untouched", () => {
    const dir = tempDir();
    const path = join(dir, KEY_FILE_NAME);
    for (const content of ["", "\n", "not-hex", "ab".repeat(31), "ab".repeat(33), "zz".repeat(32), "ab".repeat(32) + "\nextra"]) {
      writeFileSync(path, content, { mode: 0o600 });
      for (const hasEncryptedData of [true, false]) {
        expect(() => loadOrCreateMasterKey(dir, { hasEncryptedData })).toThrow(KeyfileError);
        expect(() => loadOrCreateMasterKey(dir, { hasEncryptedData })).toThrow("corrupt");
      }
      expect(readFileSync(path, "utf8")).toBe(content);
    }
    // Surrounding whitespace and upper-case hex are fine.
    writeFileSync(path, "  " + "AB".repeat(32) + "\r\n", { mode: 0o600 });
    expect(loadOrCreateMasterKey(dir, { hasEncryptedData: true }).keys).toEqual(deriveMasterKeys("ab".repeat(32)));

    const occupied = tempDir();
    mkdirSync(join(occupied, KEY_FILE_NAME));
    expect(() => loadOrCreateMasterKey(occupied, { hasEncryptedData: false })).toThrow("must be a regular file");
  });

  test("HKDF-SHA256 derives independent vault, totp and session subkeys", () => {
    const a = deriveMasterKeys("01".repeat(32));
    expect(deriveMasterKeys("01".repeat(32))).toEqual(a);
    for (const key of [a.vault, a.totp, a.session]) expect(key).toHaveLength(32);
    const material = [a.vault, a.totp, a.session].map((key) => key.toString("hex"));
    expect(new Set([...material, a.check, "01".repeat(32)]).size).toBe(5);
    const b = deriveMasterKeys("02".repeat(32));
    expect(b.vault.equals(a.vault) || b.totp.equals(a.totp) || b.session.equals(a.session) || b.check === a.check).toBe(false);
    for (const bad of ["", "01".repeat(31), "xy".repeat(32)]) expect(() => deriveMasterKeys(bad)).toThrow(KeyfileError);
    // RFC 5869 extract-and-expand with the purpose as `info`: the subkey can be reproduced independently.
    const { hkdfSync } = require("node:crypto") as typeof import("node:crypto");
    const expected = Buffer.from(hkdfSync("sha256", Buffer.from("01".repeat(32), "hex"), "tgseek-master-key-v1", "tgseek:vault", 32));
    expect(a.vault.equals(expected)).toBe(true);
  });

  test("sealed values open only with the same key and context", () => {
    const { totp, vault } = deriveMasterKeys("03".repeat(32));
    const sealed = sealValue(totp, "JBSWY3DPEHPK3PXP", "admin_auth:totp_secret");
    expect(sealed).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sealed).not.toContain("JBSWY3DPEHPK3PXP");
    expect(sealValue(totp, "JBSWY3DPEHPK3PXP", "admin_auth:totp_secret")).not.toBe(sealed);
    expect(openValue(totp, sealed, "admin_auth:totp_secret")).toBe("JBSWY3DPEHPK3PXP");
    expect(openValue(vault, sealed, "admin_auth:totp_secret")).toBeNull();
    expect(openValue(totp, sealed, "another:context")).toBeNull();
    const parts = sealed.split(".");
    parts[2] = parts[2]!.startsWith("A") ? "B" + parts[2]!.slice(1) : "A" + parts[2]!.slice(1);
    expect(openValue(totp, parts.join("."), "admin_auth:totp_secret")).toBeNull();
    for (const junk of ["", "v1", "v2.a.b.c", sealed + ".x"]) expect(openValue(totp, junk, "admin_auth:totp_secret")).toBeNull();
  });

  test("the key is pinned to the database it encrypted", () => {
    const store = new Map<string, string>();
    const kv = { get: (key: string) => store.get(key) ?? null, set: (key: string, value: string) => { store.set(key, value); } };
    const original = deriveMasterKeys("04".repeat(32));
    const foreign = deriveMasterKeys("05".repeat(32));
    bindMasterKey(kv, original, false);
    expect(store.get(KEY_CHECK_SETTING)).toBe(original.check);
    bindMasterKey(kv, original, true);
    expect(() => bindMasterKey(kv, foreign, true)).toThrow(KeyfileError);
    expect(() => bindMasterKey(kv, foreign, true)).toThrow("does not match");
    expect(store.get(KEY_CHECK_SETTING)).toBe(original.check);
    // With nothing encrypted yet, a replaced key file is simply adopted.
    bindMasterKey(kv, foreign, false);
    expect(store.get(KEY_CHECK_SETTING)).toBe(foreign.check);
  });
});

describe("startup with stored secrets", () => {
  function install() {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, DB_FILE_NAME) };
    const storage = openStorage(config);
    closers.push(() => closeDatabase(storage.db));
    return { ...storage, config, keyPath: join(dataDir, KEY_FILE_NAME) };
  }

  test("a fresh data directory gets a database and a key file; restarts reuse both", () => {
    const { repos, config, keyPath } = install();
    expect(existsSync(config.dbPath)).toBe(true);
    expect(existsSync(keyPath)).toBe(false);
    const keys = loadMasterKeys(config, repos);
    expect(existsSync(keyPath)).toBe(true);
    expect(repos.settings.get(KEY_CHECK_SETTING)).toBe(keys.check);
    expect(loadMasterKeys(config, repos)).toEqual(keys);
  });

  test("vault rows keep the instance from starting without the key that encrypted them", () => {
    const { repos, config, keyPath } = install();
    const keys = loadMasterKeys(config, repos);
    const vault = new SecretsVault(repos.secrets, { key: keys.vault });
    vault.set({ name: "bot-token", kind: "bot_token", value: "channel-credential-value", allowedConsumers: ["channel:main"] });
    const original = readFileSync(keyPath, "utf8");

    rmSync(keyPath);
    expect(() => loadMasterKeys(config, repos)).toThrow(KeyfileError);
    expect(existsSync(keyPath)).toBe(false);

    writeFileSync(keyPath, "truncated", { mode: 0o600 });
    expect(() => loadMasterKeys(config, repos)).toThrow("corrupt");
    expect(readFileSync(keyPath, "utf8")).toBe("truncated");

    // A well-formed key from another installation is refused before it can fail secret by secret.
    writeFileSync(keyPath, "0f".repeat(32) + "\n", { mode: 0o600 });
    expect(() => loadMasterKeys(config, repos)).toThrow("does not match");

    writeFileSync(keyPath, original, { mode: 0o600 });
    const restored = loadMasterKeys(config, repos);
    expect(new SecretsVault(repos.secrets, { key: restored.vault }).resolveForChannel("bot-token", "main").value).toBe("channel-credential-value");
  });

  test("an encrypted authenticator secret counts as encrypted data too", () => {
    const { repos, config, keyPath } = install();
    const keys = loadMasterKeys(config, repos);
    repos.adminAuth.beginSetup("hash");
    repos.adminAuth.update({ mustSetup: false, totpEnabled: true, totpSecretEnc: sealValue(keys.totp, "JBSWY3DPEHPK3PXP", "admin_auth:totp_secret") });
    rmSync(keyPath);
    expect(() => loadMasterKeys(config, repos)).toThrow(KeyfileError);
    expect(existsSync(keyPath)).toBe(false);
  });

  test("with nothing encrypted, a lost key file is replaced by a new one", () => {
    const { repos, config, keyPath } = install();
    const first = loadMasterKeys(config, repos);
    rmSync(keyPath);
    const second = loadMasterKeys(config, repos);
    expect(second.check).not.toBe(first.check);
    expect(repos.settings.get(KEY_CHECK_SETTING)).toBe(second.check);
  });
});
