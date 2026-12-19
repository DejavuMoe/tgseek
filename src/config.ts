import { join } from "node:path";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import type { Repos } from "./db/repo";
import type { ModelSlotName } from "./db/repo/providers";

declare const __TGSEEK_REVISION__: string | undefined;

export const APP_NAME = "tgseek";
/** Release version as tagged and published: always `vX.Y.Z` (package.json holds the bare semver). */
export const APP_VERSION = `v${pkg.version}`;
/** Git commit the binary was built from, injected with `bun build --define`; empty in development. */
export const APP_REVISION: string = (typeof __TGSEEK_REVISION__ === "string" ? __TGSEEK_REVISION__ : "").slice(0, 12);
export const USER_AGENT = `${APP_NAME}/${APP_VERSION} (+https://github.com/DejavuMoe/tgseek)`;

/** SQLite file inside `DATA_DIR`. */
export const DB_FILE_NAME = "tgseek.sqlite";

/** Wake keywords written into `chat_configs` the first time a group is seen. */
export const DEFAULT_WAKE_KEYWORDS: readonly string[] = [];

export const SLOT_DEFAULTS: Record<ModelSlotName, { temperature: number; maxTokens: number; timeoutMs: number }> = {
  // Reasoning models share max_tokens between thinking and visible output, so chat/digest/planner default to 16384.
  chat: { temperature: 0.7, maxTokens: 16_384, timeoutMs: 120_000 },
  guard: { temperature: 0.9, maxTokens: 4096, timeoutMs: 60_000 },
  decision: { temperature: 0, maxTokens: 512, timeoutMs: 15_000 },
  digest: { temperature: 0.3, maxTokens: 16_384, timeoutMs: 120_000 },
  planner: { temperature: 0.4, maxTokens: 16_384, timeoutMs: 120_000 },
  fast: { temperature: 0.2, maxTokens: 8192, timeoutMs: 45_000 },
  agent: { temperature: 0.5, maxTokens: 16_384, timeoutMs: 120_000 },
  stt: { temperature: 0, maxTokens: 4096, timeoutMs: 30_000 },
  tts: { temperature: 0, maxTokens: 4096, timeoutMs: 60_000 },
  image: { temperature: 0, maxTokens: 4096, timeoutMs: 120_000 },
  music: { temperature: 0.7, maxTokens: 0, timeoutMs: 300_000 },
  video: { temperature: 0.7, maxTokens: 0, timeoutMs: 240_000 },
  embedding: { temperature: 0, maxTokens: 4096, timeoutMs: 10_000 },
};

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The whole environment surface. Everything else (channels, LLM providers,
 * proxy, rate limits, admin credentials) is configured in the Web Admin
 * Console and stored in SQLite; unknown variables are ignored.
 */
const EnvSchema = z.object({
  TZ: z.preprocess(
    emptyToUndefined,
    z.string().trim().default("Asia/Shanghai").refine(isValidTimeZone, "not a valid IANA time zone"),
  ),
  ADMIN_WEB_BIND: z.preprocess(emptyToUndefined, z.string().trim().min(1).default("0.0.0.0")),
  ADMIN_WEB_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(65535).default(8787)),
  ADMIN_WEB_TRUST_PROXY_BIND: z.preprocess(emptyToUndefined, z.stringbool().default(true)),
  /** Internal: the container always uses `/data`; tests and local runs point it elsewhere. */
  DATA_DIR: z.preprocess(emptyToUndefined, z.string().trim().min(1).default("/data")),
});

export interface AdminWebConfig {
  bind: string;
  port: number;
  /** Allows a non-loopback bind: the operator vouches for the network path (container port mapping, reverse proxy). */
  trustProxyBind: boolean;
}

export interface AppConfig {
  timeZone: string;
  dataDir: string;
  dbPath: string;
  adminWeb: AdminWebConfig;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`invalid environment variables:\n  ${issues.join("\n  ")}`);
  }
  const e = parsed.data;
  return {
    timeZone: e.TZ,
    dataDir: e.DATA_DIR,
    dbPath: join(e.DATA_DIR, DB_FILE_NAME),
    adminWeb: { bind: e.ADMIN_WEB_BIND, port: e.ADMIN_WEB_PORT, trustProxyBind: e.ADMIN_WEB_TRUST_PROXY_BIND },
  };
}

/**
 * Cold-start defaults that need no operator input. Providers, model slots and
 * channels stay empty until they are added in the Web Admin Console.
 */
export function seedDefaults(repos: Repos): void {
  if (repos.settings.get("guard_session_uuid") === null) {
    repos.settings.set("guard_session_uuid", Bun.randomUUIDv7());
  }
}
