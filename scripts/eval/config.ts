/**
 * `EVAL_*` configuration of the prompt evaluation. These variables belong to
 * this developer script only; the service never reads them. Credentials are
 * kept in the parsed targets and never echoed in an error message.
 */
import { PROTOCOLS, type Protocol } from "../../src/db/repo/providers";
import { PROVIDER_PRESETS, type ProviderPresetId } from "../../src/llm/presets";
import { redact } from "../../src/logger";
import type { ModelTarget } from "./world";

export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_TIMEOUT_SEC = 90;
export const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const CONCURRENCY_RANGE = [1, 8] as const;
const TIMEOUT_RANGE = [10, 600] as const;

export interface EvalConfig {
  models: Array<ModelTarget & { provider: NonNullable<ModelTarget["provider"]> }>;
  /** `EVAL_ONLY`: scenario ids or family names; null runs everything. */
  only: string[] | null;
  /** `EVAL_OUT`, as given; null picks `eval-results/prompts-<UTC timestamp>.md`. */
  out: string | null;
  concurrency: number;
  timeoutSec: number;
  strict: boolean;
  timeZone: string;
}

export type ConfigResult =
  | { kind: "skip"; reason: string }
  | { kind: "error"; errors: string[] }
  | { kind: "ok"; config: EvalConfig };

/** `EVAL_<LABEL>_…`: the label upper-cased, every other character an underscore. */
export function envKey(label: string): string {
  return label.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function value(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function intIn(env: Env, name: string, fallback: number, [min, max]: readonly [number, number], errors: string[]): number {
  const raw = value(env, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} must be a whole number from ${min} to ${max}`);
    return fallback;
  }
  return n;
}

function presetOf(id: string): (typeof PROVIDER_PRESETS)[ProviderPresetId] | null {
  return Object.hasOwn(PROVIDER_PRESETS, id) ? PROVIDER_PRESETS[id as ProviderPresetId] : null;
}

/** Reads the `EVAL_*` variables. No `EVAL_MODELS` means the run is skipped. */
export function parseConfig(env: Env): ConfigResult {
  const list = value(env, "EVAL_MODELS");
  if (!list) return { kind: "skip", reason: "EVAL_MODELS is not set" };
  const errors: string[] = [];
  const labels = list.split(",").map((s) => s.trim()).filter(Boolean);
  if (labels.length === 0) return { kind: "skip", reason: "EVAL_MODELS lists no model" };

  const models: EvalConfig["models"] = [];
  const keys = new Map<string, string>();
  for (const label of labels) {
    if (!LABEL_RE.test(label)) {
      errors.push(`EVAL_MODELS: "${label.slice(0, 40)}" is not a usable label (letters, digits, '.', '_' and '-', at most 40)`);
      continue;
    }
    const key = envKey(label);
    const clash = keys.get(key);
    if (clash !== undefined) {
      errors.push(`EVAL_MODELS: "${label}" and "${clash}" both read EVAL_${key}_*`);
      continue;
    }
    keys.set(key, label);
    const providerId = label.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const preset = presetOf(providerId);
    const prefix = `EVAL_${key}_`;

    const protocolRaw = value(env, `${prefix}PROTOCOL`)?.toLowerCase() ?? preset?.protocol;
    let protocol: Protocol | null = null;
    if (!protocolRaw) errors.push(`${prefix}PROTOCOL is not set (one of ${PROTOCOLS.join(", ")})`);
    else if (!(PROTOCOLS as readonly string[]).includes(protocolRaw)) errors.push(`${prefix}PROTOCOL must be one of ${PROTOCOLS.join(", ")}`);
    else protocol = protocolRaw as Protocol;

    const modelId = value(env, `${prefix}MODEL`);
    if (!modelId) errors.push(`${prefix}MODEL is not set (the provider's model id)`);

    const baseUrl = value(env, `${prefix}BASE_URL`) ?? preset?.baseUrl ?? (protocol ? presetOf(protocol)?.baseUrl : undefined);
    if (!baseUrl) {
      errors.push(`${prefix}BASE_URL is not set`);
    } else {
      let ok = false;
      try {
        const url = new URL(baseUrl);
        ok = url.protocol === "https:" || url.protocol === "http:";
      } catch {
        ok = false;
      }
      // The address may carry credentials: never repeat it.
      if (!ok) errors.push(`${prefix}BASE_URL is not an http(s) URL`);
    }

    const apiKey = env[`${prefix}API_KEY`]?.trim() ?? "";
    if (protocol && modelId && baseUrl) {
      models.push({ label, protocol, modelId, provider: { id: providerId, baseUrl, apiKey } });
    }
  }

  const concurrency = intIn(env, "EVAL_CONCURRENCY", DEFAULT_CONCURRENCY, CONCURRENCY_RANGE, errors);
  const timeoutSec = intIn(env, "EVAL_TIMEOUT_SEC", DEFAULT_TIMEOUT_SEC, TIMEOUT_RANGE, errors);
  const onlyRaw = value(env, "EVAL_ONLY");
  const only = onlyRaw ? onlyRaw.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const strictRaw = value(env, "EVAL_STRICT")?.toLowerCase();
  const strict = strictRaw === "1" || strictRaw === "true" || strictRaw === "yes";
  const tz = value(env, "TZ");
  const timeZone = tz && isValidTimeZone(tz) ? tz : DEFAULT_TIME_ZONE;

  if (errors.length) return { kind: "error", errors };
  return { kind: "ok", config: { models, only: only?.length ? only : null, out: value(env, "EVAL_OUT") ?? null, concurrency, timeoutSec, strict, timeZone } };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The scrubber for everything the run prints or writes: the API keys (raw and
 * URL-encoded), every provider address with its parts (host, user, password),
 * then the shared credential patterns of the logger.
 */
export function makeScrubber(models: ReadonlyArray<Pick<ModelTarget, "provider">>): (text: string) => string {
  const literals = new Set<string>();
  for (const { provider } of models) {
    if (!provider) continue;
    const key = provider.apiKey;
    if (key.length >= 4) {
      literals.add(key);
      literals.add(encodeURIComponent(key));
    }
    literals.add(provider.baseUrl);
    literals.add(provider.baseUrl.replace(/\/+$/, ""));
    try {
      const url = new URL(provider.baseUrl);
      literals.add(url.origin);
      literals.add(url.host);
      if (url.password.length >= 4) {
        literals.add(url.password);
        literals.add(decodeURIComponent(url.password));
      }
      if (url.username.length >= 8) {
        literals.add(url.username);
        literals.add(decodeURIComponent(url.username));
      }
    } catch {
      // not a URL: the literal above covers it
    }
  }
  const ordered = [...literals].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  const re = ordered.length ? new RegExp(ordered.map(escapeRe).join("|"), "gi") : null;
  return (text: string) => redact(re ? text.replace(re, "<redacted>") : text);
}
