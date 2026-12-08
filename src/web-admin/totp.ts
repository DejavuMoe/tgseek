import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Zero-dependency TOTP (RFC 6238 over HOTP, RFC 4226): HMAC-SHA1, 30-second
 * steps, 6 digits. These are the defaults every authenticator app assumes
 * when an `otpauth://` URI names no algorithm, digits or period.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_ISSUER = "tgseek";
export const RECOVERY_CODE_COUNT = 8;

/** RFC 4648 Base32 without padding. */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes Base32 (case-insensitive; spaces, dashes and `=` padding ignored). Null when malformed. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  if (!clean) return null;
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = ((value << 5) | idx) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new 160-bit shared secret, Base32-encoded (32 characters). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** HOTP value for one counter (RFC 4226 §5.3). */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

export function totpStep(timeMs: number): number {
  return Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS);
}

/** The code an authenticator shows at `timeMs`. Throws on a malformed secret. */
export function totpCode(secretBase32: string, timeMs = Date.now()): string {
  const secret = base32Decode(secretBase32);
  if (!secret) throw new Error("invalid TOTP secret");
  return hotp(secret, totpStep(timeMs));
}

/**
 * Checks a 6-digit code against the current step and `window` steps either
 * side (clock drift). Returns the matching step so callers can refuse a
 * replay of the same code, or null when the code is wrong.
 */
export function verifyTotp(secretBase32: string, code: string, timeMs = Date.now(), window = 1): number | null {
  const secret = base32Decode(secretBase32);
  const candidate = code.replace(/\s+/g, "");
  if (!secret || !/^\d{6}$/.test(candidate)) return null;
  const given = Buffer.from(candidate);
  const current = totpStep(timeMs);
  let matched: number | null = null;
  for (let step = current - window; step <= current + window; step++) {
    if (step < 0) continue;
    // Compare every candidate so timing does not reveal which step matched.
    if (timingSafeEqual(Buffer.from(hotp(secret, step)), given) && matched === null) matched = step;
  }
  return matched;
}

/** `otpauth://totp/tgseek:<username>?secret=<base32>&issuer=tgseek` for QR codes and manual entry. */
export function otpauthUri(username: string, secretBase32: string): string {
  return `otpauth://totp/${TOTP_ISSUER}:${encodeURIComponent(username)}?secret=${secretBase32}&issuer=${TOTP_ISSUER}`;
}

/** One-time recovery codes: 80 random bits each, shown as `xxxx-xxxx-xxxx-xxxx`. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(10)).toLowerCase();
    return raw.match(/.{4}/g)!.join("-");
  });
}

/** Canonical form of a typed recovery code: lower case, separators and spaces removed. */
export function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Only the hash of a recovery code is stored. */
export function hashRecoveryCode(code: string): string {
  return createHash("sha256").update(`tgseek-recovery:${normalizeRecoveryCode(code)}`).digest("hex");
}
