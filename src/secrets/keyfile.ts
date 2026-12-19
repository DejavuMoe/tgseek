import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerSecret, type Logger } from "../logger";

/** Master key file inside `DATA_DIR`: 32 random bytes as 64 hex characters, mode 0600. */
export const KEY_FILE_NAME = ".secret_key";
const KEY_FILE_MODE = 0o600;
const KEY_HEX_RE = /^[0-9a-f]{64}$/i;
const PARTIAL_KEY_RE = /^[0-9a-f]{0,63}$/i;
const NO_HARDLINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"]);
const KEY_RACE_RETRY_MS = 10;
const KEY_RACE_RETRY_ATTEMPTS = 50;
const HKDF_SALT = "tgseek-master-key-v1";
/** `kv_settings` key holding a fingerprint of the master key the database was written with. */
export const KEY_CHECK_SETTING = "secret_key_check";

export class KeyfileError extends Error {
  override name = "KeyfileError";
}

/** Purpose-bound subkeys; the master key itself never leaves this module. */
export interface MasterKeys {
  /** AES-256-GCM key of the Secrets Vault. */
  vault: Buffer;
  /** AES-256-GCM key of the admin TOTP secret. */
  totp: Buffer;
  /** HMAC-SHA256 key of the admin session cookies. */
  session: Buffer;
  /** Fingerprint stored in the database to detect a swapped key file. */
  check: string;
}

export interface LoadMasterKeyOptions {
  /** True when the database already holds data encrypted with the master key. */
  hasEncryptedData: boolean;
  log?: Pick<Logger, "info" | "warn">;
}

function subkey(master: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, HKDF_SALT, `tgseek:${purpose}`, 32));
}

export function deriveMasterKeys(masterHex: string): MasterKeys {
  if (!KEY_HEX_RE.test(masterHex)) throw new KeyfileError("The master key must be 64 hexadecimal characters.");
  const master = Buffer.from(masterHex, "hex");
  try {
    return {
      vault: subkey(master, "vault"),
      totp: subkey(master, "totp"),
      session: subkey(master, "session"),
      check: createHmac("sha256", subkey(master, "check")).update("tgseek-key-check").digest("hex"),
    };
  } finally {
    master.fill(0);
  }
}

function writeKeyToFd(fd: number, targetPath: string, hex: string): void {
  writeFileSync(fd, `${hex}\n`);
  chmodSync(targetPath, KEY_FILE_MODE);
  fsyncSync(fd);
}

/** Fallback when the filesystem lacks hard links: O_CREAT|O_EXCL never overwrites a concurrent winner. */
function createKeyFileExclusive(path: string, hex: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", KEY_FILE_MODE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  let ok = false;
  try {
    writeKeyToFd(fd, path, hex);
    ok = true;
  } finally {
    closeSync(fd);
    if (!ok) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Best-effort cleanup of an incomplete file we exclusively created.
      }
    }
  }
  return true;
}

/** Best-effort directory fsync so the new key entry survives a power loss right after first boot. */
function fsyncDir(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems (e.g. network mounts) do not support fsync on directories.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during best-effort dir sync.
      }
    }
  }
}

/** Publish only a complete file. A hard link cannot replace a concurrent winner. */
function createKeyFile(path: string, dataDir: string): string | undefined {
  const hex = randomBytes(32).toString("hex");
  const tmp = join(dataDir, `${KEY_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", KEY_FILE_MODE);
    try {
      try {
        writeKeyToFd(fd, tmp, hex);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(tmp, path);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") return undefined;
        if (code && NO_HARDLINK_CODES.has(code)) {
          if (!createKeyFileExclusive(path, hex)) return undefined;
        } else {
          throw err;
        }
      }
    } finally {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Best-effort temp cleanup: never fail startup after publishing or mask an earlier error.
      }
    }
  } catch (err) {
    throw new KeyfileError(`Could not create ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  fsyncDir(dataDir);
  return hex;
}

function readKeyFile(path: string, raced: boolean): string {
  const attempts = raced ? KEY_RACE_RETRY_ATTEMPTS : 1;
  let hex = "";
  for (let i = 0; i < attempts; i++) {
    try {
      hex = readFileSync(path, "utf8").trim();
    } catch (err) {
      throw new KeyfileError(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (KEY_HEX_RE.test(hex) || !PARTIAL_KEY_RE.test(hex) || i + 1 >= attempts) return hex;
    Bun.sleepSync(KEY_RACE_RETRY_MS);
  }
  return hex;
}

/**
 * Loads the master key of this installation, creating it on first boot.
 *
 * - Missing file, empty database: a new key is generated.
 * - Missing or unreadable file while the database holds encrypted data: the
 *   start is refused. A new key could never decrypt that data, so it is never
 *   generated silently.
 * - Present file: a malformed key is always an error, and permissions wider
 *   than 0600 are narrowed with a warning (POSIX only).
 */
export function loadOrCreateMasterKey(dataDir: string, options: LoadMasterKeyOptions): { keys: MasterKeys; created: boolean } {
  const path = join(dataDir, KEY_FILE_NAME);
  const { log } = options;
  let stat = lstatSync(path, { throwIfNoEntry: false });
  let raced = false;

  if (!stat) {
    if (options.hasEncryptedData) {
      throw new KeyfileError(
        `${path} is missing, but the database holds data encrypted with it. Restore the key file from a backup; ` +
          "a new key cannot decrypt the stored secrets.",
      );
    }
    const hex = createKeyFile(path, dataDir);
    if (hex !== undefined) {
      registerSecret(hex);
      log?.info("generated master key file", { path, mode: "0600" });
      return { keys: deriveMasterKeys(hex), created: true };
    }
    raced = true;
    stat = lstatSync(path, { throwIfNoEntry: false });
  }

  if (!stat?.isFile()) throw new KeyfileError(`${path} must be a regular file.`);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    try {
      chmodSync(path, KEY_FILE_MODE);
    } catch (err) {
      throw new KeyfileError(
        `${path} is readable by other users (mode ${(stat.mode & 0o777).toString(8).padStart(4, "0")}) and could not be restricted: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    log?.warn("master key file was readable by other users; restricted it to 0600", {
      path,
      previousMode: (stat.mode & 0o777).toString(8).padStart(4, "0"),
    });
  }

  const hex = readKeyFile(path, raced);
  if (!KEY_HEX_RE.test(hex)) {
    throw new KeyfileError(
      `${path} is corrupt (expected 64 hexadecimal characters). Restore it from a backup` +
        (options.hasEncryptedData ? "." : "; if nothing has been encrypted yet, delete it and restart to generate a new one."),
    );
  }
  registerSecret(hex);
  return { keys: deriveMasterKeys(hex), created: false };
}

/** Minimal `kv_settings` access needed to pin the key to the database. */
interface KeyCheckStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/**
 * Pins the master key to the database: the first boot records the key's
 * fingerprint, later boots refuse a key file that does not match it (a key
 * from another installation would otherwise fail much later, secret by secret).
 */
export function bindMasterKey(store: KeyCheckStore, keys: MasterKeys, hasEncryptedData: boolean): void {
  const stored = store.get(KEY_CHECK_SETTING);
  if (stored === null) {
    store.set(KEY_CHECK_SETTING, keys.check);
    return;
  }
  const a = Buffer.from(stored);
  const b = Buffer.from(keys.check);
  if (a.length === b.length && timingSafeEqual(a, b)) return;
  if (hasEncryptedData) {
    throw new KeyfileError(
      `${KEY_FILE_NAME} does not match the key this database was encrypted with. Restore the original key file from a backup.`,
    );
  }
  // Nothing depends on the old key: adopt the new one.
  store.set(KEY_CHECK_SETTING, keys.check);
}

/** AES-256-GCM seal for one small value. Output: `v1.<iv>.<ciphertext>.<tag>` (base64url). */
export function sealValue(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), ciphertext.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

/** Opens a value sealed by `sealValue`; null when it is malformed, tampered with or sealed under another key. */
export function openValue(key: Buffer, sealed: string, aad: string): string | null {
  const [version, iv, ciphertext, tag, extra] = sealed.split(".");
  if (version !== "v1" || !iv || !ciphertext || !tag || extra !== undefined) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
