import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { registerSecret, type Logger } from "../logger";

/** Master key file inside `DATA_DIR`: 32 random bytes as 64 hex characters, mode 0600. */
export const KEY_FILE_NAME = ".secret_key";
const KEY_FILE_MODE = 0o600;
const KEY_HEX_RE = /^[0-9a-f]{64}$/i;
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

/** Writes a new key with mode 0600 through a temporary file and an atomic rename. */
function createKeyFile(path: string, dataDir: string): string {
  const hex = randomBytes(32).toString("hex");
  const tmp = join(dataDir, `${KEY_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", KEY_FILE_MODE);
    writeSync(fd, `${hex}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    // The umask can only narrow the mode; make it exact before the file becomes visible.
    chmodSync(tmp, KEY_FILE_MODE);
    if (existsSync(path)) throw new KeyfileError(`${path} appeared while it was being created; refusing to overwrite it.`);
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
    if (err instanceof KeyfileError) throw err;
    throw new KeyfileError(`Could not create ${path}: ${err instanceof Error ? err.message : String(err)}`);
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
  const stat = lstatSync(path, { throwIfNoEntry: false });

  if (!stat) {
    if (options.hasEncryptedData) {
      throw new KeyfileError(
        `${path} is missing, but the database holds data encrypted with it. Restore the key file from a backup; ` +
          "a new key cannot decrypt the stored secrets.",
      );
    }
    const hex = createKeyFile(path, dataDir);
    registerSecret(hex);
    log?.info("generated master key file", { path, mode: "0600" });
    return { keys: deriveMasterKeys(hex), created: true };
  }

  if (!stat.isFile()) throw new KeyfileError(`${path} must be a regular file.`);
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

  let hex: string;
  try {
    hex = readFileSync(path, "utf8").trim();
  } catch (err) {
    throw new KeyfileError(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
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
