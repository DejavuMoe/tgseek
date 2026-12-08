import { randomBytes } from "node:crypto";
import type { OwnerIdentitiesRepo, PairingCodesRepo } from "../db/repo/channels";

/** How long a pairing code stays redeemable. */
export const PAIRING_CODE_TTL_MS = 10 * 60_000;
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIRING_RE = /^(?:\/pair\s+)?([A-HJ-NP-Z2-9]{4})-?([A-HJ-NP-Z2-9]{4})$/i;
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60_000;

/** `XXXX-XXXX` from an unambiguous 32-letter alphabet (40 bits). */
export function generatePairingCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += PAIRING_ALPHABET[bytes[i]! & 31];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** The canonical code inside a direct message, or null when the text is not a pairing attempt. */
export function parsePairingCode(text: string): string | null {
  const m = PAIRING_RE.exec(text.trim());
  return m ? `${m[1]}-${m[2]}`.toUpperCase() : null;
}

/**
 * Owner pairing: the admin creates a one-time code in the Web Admin Console and
 * sends it to the bot in a direct message; whoever sends a valid code becomes
 * an owner identity of that channel instance. Wrong guesses are throttled per
 * sender so the 40-bit code space cannot be searched.
 */
export class OwnerPairing {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly codes: Pick<PairingCodesRepo, "create" | "consume" | "purgeExpired">,
    private readonly owners: Pick<OwnerIdentitiesRepo, "add">,
  ) {}

  issue(now = Date.now()): { code: string; expiresAt: number } {
    this.codes.purgeExpired(now);
    const code = generatePairingCode();
    const { expiresAt } = this.codes.create(code, now + PAIRING_CODE_TTL_MS);
    return { code, expiresAt };
  }

  /**
   * Tries to redeem `text` as a pairing code. Returns null when the text is
   * not a code at all (the message is then handled as ordinary conversation).
   */
  redeem(
    sender: { instanceId: string; platform: string; userId: string; displayName: string },
    text: string,
    now = Date.now(),
  ): "paired" | "invalid" | "throttled" | null {
    const code = parsePairingCode(text);
    if (!code) return null;
    const key = `${sender.instanceId}:${sender.userId}`;
    const state = this.failures.get(key);
    if (state && state.resetAt <= now) this.failures.delete(key);
    else if (state && state.count >= MAX_ATTEMPTS) return "throttled";
    if (!this.codes.consume(code, now)) {
      const current = this.failures.get(key) ?? { count: 0, resetAt: now + ATTEMPT_WINDOW_MS };
      current.count++;
      this.failures.set(key, current);
      if (this.failures.size > 10_000) this.failures.clear();
      return "invalid";
    }
    this.failures.delete(key);
    this.owners.add({
      channelInstanceId: sender.instanceId,
      platform: sender.platform,
      platformUserId: sender.userId,
      displayName: sender.displayName,
      verifiedVia: "pairing_code",
    });
    return "paired";
  }
}
