import { join } from "node:path";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import type { Repos } from "./db/repo";
import { MODEL_SLOTS, PROTOCOLS, type ModelSlotName, type Protocol } from "./db/repo/providers";
import { PROVIDER_PRESETS, type ProviderPresetId } from "./llm/presets";
import { DEFAULT_PERSONA, LEGACY_DEFAULT_PERSONAS } from "./llm/prompts";
import { registerSecret, type Logger } from "./logger";
import type { DirectAccess } from "./web/fetch";
import { parseProxyUrl, ProxyConfigError, type ProxySetting } from "./web/socks";

declare const __TGSEEK_REVISION__: string | undefined;

export const APP_NAME = "tgseek";
/** Release version as tagged and published: always `vX.Y.Z` (package.json holds the bare semver). */
export const APP_VERSION = `v${pkg.version}`;
/** Git commit the binary was built from, injected with `bun build --define`; empty in development. */
export const APP_REVISION: string = (typeof __TGSEEK_REVISION__ === "string" ? __TGSEEK_REVISION__ : "").slice(0, 12);
export const USER_AGENT = `${APP_NAME}/${APP_VERSION} (+https://github.com/DejavuMoe/tgseek)`;

export const SEED_PROVIDER_ID = "opencode-go";

/** Wake keywords written into `chat_configs` the first time the bot sees a group. */
export const DEFAULT_WAKE_KEYWORDS: readonly string[] = ["本鲸", "大肥鱼", "肥鱼", "胖头鱼", "鲸鱼娘"];

/** Sticker pack synced on every start; other packs can be added by the owner. */
export const DEFAULT_STICKER_PACK = "deepseek_whale_girl";

/** Official OpenCode Go endpoints per wire protocol (https://opencode.ai/docs/go/). */
export const OPENCODE_GO_BASE_URLS: Record<Protocol, string> = {
  openai: PROVIDER_PRESETS["opencode-go"].baseUrl,
  "openai-responses": PROVIDER_PRESETS["opencode-go"].baseUrl,
  anthropic: "https://opencode.ai/inference/go/anthropic",
  gemini: "https://opencode.ai/inference/go/google/v1beta",
};

/** The guard slot budget seeded by v0.1.0 and v0.1.1. */
const LEGACY_GUARD_BUDGET = { maxTokens: 1024, timeoutMs: 20_000 } as const;

export const SLOT_DEFAULTS: Record<ModelSlotName, { temperature: number; maxTokens: number; timeoutMs: number }> = {
  chat: { temperature: 0.7, maxTokens: 4096, timeoutMs: 45_000 },
  // Reasoning models spend much of the budget thinking before the JSON question appears.
  guard: { temperature: 0.9, maxTokens: 4096, timeoutMs: 60_000 },
  digest: { temperature: 0.3, maxTokens: 8192, timeoutMs: 120_000 },
  planner: { temperature: 0.4, maxTokens: 4096, timeoutMs: 60_000 },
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

const optionalString = z.preprocess(emptyToUndefined, z.string().trim().min(1).optional());
const optionalUrl = z.preprocess(emptyToUndefined, z.url({ protocol: /^https?$/ }).optional());
const rateLimit = z.coerce.number().int().nonnegative();
const adminFlag = z.preprocess(emptyToUndefined, z.stringbool().default(false));

const EnvSchema = z.object({
  TG_BOT_TOKEN: z.string().trim().regex(/^\d+:[A-Za-z0-9_-]{20,}$/, "不是合法的 BotFather Token"),
  OWNER_TG_ID: z.coerce.number().int().positive(),
  OPENCODE_GO_API_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  OPENCODE_GO_DEFAULT_MODEL: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  OPENCODE_GO_PROTOCOL: z.preprocess(emptyToUndefined, z.enum(PROTOCOLS).default("openai")),
  OPENCODE_GO_BASE_URL: z.preprocess(emptyToUndefined, z.url({ protocol: /^https?$/ }).optional()),
  LLM_PROVIDER_ID: z.preprocess(emptyToUndefined, z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/).optional()),
  LLM_PROTOCOL: z.preprocess(emptyToUndefined, z.enum(PROTOCOLS).optional()),
  LLM_BASE_URL: optionalUrl,
  LLM_API_KEY: optionalString,
  LLM_DEFAULT_MODEL: optionalString,
  LLM_PRESET: z.preprocess(emptyToUndefined, z.enum(Object.keys(PROVIDER_PRESETS) as ProviderPresetId[]).optional()),
  RATE_LIMIT_CHAT_PER_MIN: z.preprocess(emptyToUndefined, rateLimit.default(20)),
  RATE_LIMIT_USER_PER_MIN: z.preprocess(emptyToUndefined, rateLimit.default(8)),
  DATA_DIR: z.preprocess(emptyToUndefined, z.string().default("/data")),
  SECRET_ENCRYPTION_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  ADMIN_WEB_ENABLED: adminFlag,
  ADMIN_WEB_BIND: z.preprocess(emptyToUndefined, z.string().trim().min(1).default("127.0.0.1")),
  ADMIN_WEB_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(65535).default(8787)),
  ADMIN_WEB_TRUST_PROXY_BIND: adminFlag,
  ADMIN_AUTH_TOKEN: optionalString,
  ADMIN_PASSWORD_HASH: optionalString,
  TZ: z.preprocess(
    emptyToUndefined,
    z.string().default("Asia/Shanghai").refine(isValidTimeZone, "不是合法的 IANA 时区"),
  ),
  LOG_LEVEL: z.preprocess(emptyToUndefined, z.enum(["debug", "info", "warn", "error"]).default("info")),
  TG_API_ROOT: z.preprocess(emptyToUndefined, z.url({ protocol: /^https?$/ }).optional()),
  WEB_PROXY: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  WEB_DIRECT_ACCESS: z.preprocess(emptyToUndefined, z.enum(["owner", "all", "none"]).default("owner")),
  SENSITIVE_VALUES: z.preprocess(emptyToUndefined, z.string().default("")),
  DETECT_PUBLIC_IP: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .toLowerCase()
      .refine((v) => ["true", "false", "1", "0", "on", "off", "yes", "no"].includes(v), "只能是 true 或 false")
      .transform((v) => ["true", "1", "on", "yes"].includes(v))
      .default(true),
  ),
});

export interface AppConfig {
  botToken: string;
  ownerId: number;
  dataDir: string;
  dbPath: string;
  secrets: { encryptionKey?: string };
  adminWeb: AdminWebConfig;
  timeZone: string;
  logLevel: "debug" | "info" | "warn" | "error";
  /** Self-hosted Bot API server root (defaults to https://api.telegram.org). */
  telegramApiRoot: string | undefined;
  rateLimit: { chatPerMin: number; userPerMin: number };
  seed: {
    providerId: string;
    apiKey: string | undefined;
    model: string | undefined;
    protocol: Protocol;
    baseUrl: string;
  };
  /** The bot's own web requests (web_fetch_clean, web push, agent jobs). */
  web: {
    proxy: ProxySetting | undefined;
    /** Without a proxy: who may make the bot fetch pages directly. */
    directAccess: DirectAccess;
  };
  privacy: {
    /** Extra values (IPs, domains, host names) never shown outside the owner's private chat. */
    sensitiveValues: string[];
    detectPublicIp: boolean;
  };
}

export interface AdminWebConfig {
  enabled: boolean;
  bind: string;
  port: number;
  trustProxyBind: boolean;
  authToken?: string;
  passwordHash?: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`环境变量校验失败：\n  ${issues.join("\n  ")}`);
  }
  const e = parsed.data;
  registerSecret(e.ADMIN_AUTH_TOKEN);
  registerSecret(e.ADMIN_PASSWORD_HASH);
  let proxy: ProxySetting | undefined;
  try {
    proxy = e.WEB_PROXY ? parseProxyUrl(e.WEB_PROXY) : undefined;
  } catch (err) {
    if (err instanceof ProxyConfigError) throw new ConfigError(err.message);
    throw err;
  }
  const preset = e.LLM_PRESET ? PROVIDER_PRESETS[e.LLM_PRESET] : undefined;
  const protocol = e.LLM_PROTOCOL ?? preset?.protocol ?? e.OPENCODE_GO_PROTOCOL;
  const providerId = e.LLM_PROVIDER_ID ?? preset?.id ??
    (e.LLM_BASE_URL || e.LLM_PROTOCOL ? protocol : SEED_PROVIDER_ID);
  const presetUrl = preset?.id === SEED_PROVIDER_ID ? OPENCODE_GO_BASE_URLS[protocol] : preset?.baseUrl;
  return {
    botToken: e.TG_BOT_TOKEN,
    ownerId: e.OWNER_TG_ID,
    dataDir: e.DATA_DIR,
    dbPath: join(e.DATA_DIR, "bot.sqlite"),
    secrets: { encryptionKey: e.SECRET_ENCRYPTION_KEY },
    adminWeb: {
      enabled: e.ADMIN_WEB_ENABLED,
      bind: e.ADMIN_WEB_BIND,
      port: e.ADMIN_WEB_PORT,
      trustProxyBind: e.ADMIN_WEB_TRUST_PROXY_BIND,
      authToken: e.ADMIN_AUTH_TOKEN,
      passwordHash: e.ADMIN_PASSWORD_HASH,
    },
    timeZone: e.TZ,
    logLevel: e.LOG_LEVEL,
    telegramApiRoot: e.TG_API_ROOT?.replace(/\/+$/, ""),
    rateLimit: { chatPerMin: e.RATE_LIMIT_CHAT_PER_MIN, userPerMin: e.RATE_LIMIT_USER_PER_MIN },
    seed: {
      providerId,
      apiKey: e.LLM_API_KEY ?? (preset?.requiresApiKey === false ? preset.id : e.OPENCODE_GO_API_KEY),
      model: e.LLM_DEFAULT_MODEL ?? e.OPENCODE_GO_DEFAULT_MODEL,
      protocol,
      baseUrl: e.LLM_BASE_URL ?? presetUrl ?? e.OPENCODE_GO_BASE_URL ??
        (providerId === SEED_PROVIDER_ID ? OPENCODE_GO_BASE_URLS[protocol] : PROVIDER_PRESETS[protocol].baseUrl),
    },
    web: { proxy, directAccess: e.WEB_DIRECT_ACCESS },
    privacy: {
      sensitiveValues: e.SENSITIVE_VALUES.split(",")
        .map((v) => v.trim())
        .filter(Boolean),
      detectPublicIp: e.DETECT_PUBLIC_IP,
    },
  };
}

/**
 * Cold-start seeding (§2.3): the `.env` provider is written only while the
 * `providers` table is empty, and only missing slots are filled. Everything
 * seeded here can be changed at runtime afterwards without touching `.env`.
 */
export function seedDefaults(repos: Repos, cfg: AppConfig, log: Logger): void {
  if (repos.providers.count() === 0) {
    if (!cfg.seed.apiKey) {
      throw new ConfigError("providers 表为空：首次启动必须提供 LLM_API_KEY 或 OPENCODE_GO_API_KEY");
    }
    repos.providers.upsert({
      id: cfg.seed.providerId,
      protocol: cfg.seed.protocol,
      baseUrl: cfg.seed.baseUrl,
      apiKey: cfg.seed.apiKey,
      extraHeaders: {},
      enabled: true,
    });
    log.info("seeded provider from environment", { provider: cfg.seed.providerId, protocol: cfg.seed.protocol });
  }

  const fallbackProvider =
    repos.providers.get(cfg.seed.providerId)?.id ?? repos.providers.list().find((p) => p.enabled)?.id;
  for (const slot of MODEL_SLOTS) {
    if (repos.providers.getSlot(slot)) continue;
    if (!cfg.seed.model || !fallbackProvider) {
      throw new ConfigError(`模型槽位 ${slot} 尚未配置：首次启动必须提供 LLM_DEFAULT_MODEL 或 OPENCODE_GO_DEFAULT_MODEL`);
    }
    repos.providers.assignSlot({ slot, providerId: fallbackProvider, modelId: cfg.seed.model, ...SLOT_DEFAULTS[slot] });
    log.info("seeded model slot", { slot, provider: fallbackProvider, model: cfg.seed.model });
  }

  // v0.1.0–v0.1.1 seeded guard with 1024 tokens / 20 s, which reasoning models exhaust
  // (finish "length", empty JSON). Raise it unless the owner tuned the slot.
  const guard = repos.providers.getSlot("guard");
  if (guard && guard.maxTokens === LEGACY_GUARD_BUDGET.maxTokens && guard.timeoutMs === LEGACY_GUARD_BUDGET.timeoutMs) {
    repos.providers.assignSlot({ ...guard, maxTokens: SLOT_DEFAULTS.guard.maxTokens, timeoutMs: SLOT_DEFAULTS.guard.timeoutMs });
    log.info("raised guard slot token budget", { maxTokens: SLOT_DEFAULTS.guard.maxTokens, timeoutMs: SLOT_DEFAULTS.guard.timeoutMs });
  }

  const persona = repos.settings.get("base_persona");
  if (persona === null || LEGACY_DEFAULT_PERSONAS.includes(persona)) {
    // Fresh install, or still on an earlier built-in default the owner never customized.
    repos.settings.set("base_persona", DEFAULT_PERSONA);
    if (persona !== null) log.info("upgraded built-in default persona");
  }
  if (repos.settings.get("guard_session_uuid") === null) {
    repos.settings.set("guard_session_uuid", Bun.randomUUIDv7());
  }
}
