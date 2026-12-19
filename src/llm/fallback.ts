import { BudgetExhaustedError } from "./budget";
import { escapeHtml } from "../format/html";
import type { Repos } from "../db/repo";
import { defaultLocale, errorParam, errorText, joinList, t, td, type Key, type Locale, type Param } from "../i18n";
import type { ModelMeta, ModelSlot, Protocol, Provider } from "../db/repo/providers";
import type { Logger } from "../logger";
import { mediaKindOf } from "./model-catalog";
import type { ProbeReport } from "./registry";
import { TRAINING_REJECTED_RE } from "./types";

/**
 * Free fallback model (§5.5). When a slot's own model fails with a quota,
 * subscription, availability or network error, the same request can try the
 * fallback chain in order. In auto mode the chain is discovered: every
 * enabled provider's model list is scanned for free chat models with tool
 * support (OpenCode `cost` / `go.*` metadata, OpenRouter `pricing`), ranked,
 * and probed to find up to three passing models. Models that train on requests (or do not say)
 * are left out unless the operator allows them (`allowTraining`); then they rank last and,
 * when selected, are reported to the owner. In manual mode the owner pins an
 * ordered chain of up to five models, each probed before it is accepted.
 */

export interface ModelInfo {
  id: string;
  name: string;
  /** `chat`, `embedding`, `decision` …; null when the listing does not say. */
  type: string | null;
  tools: boolean | null;
  /** Input and output both priced at zero; null when the listing has no pricing. */
  free: boolean | null;
  /** The provider may use requests for training; null when unknown. */
  training: boolean | null;
  limitedRegions: boolean;
  /** Tokens of the model's whole window, when the listing says. */
  contextWindow?: number | null;
  /** Largest reply in tokens, when the listing says. */
  maxOutputTokens?: number | null;
  beta: boolean;
  /** Native wire APIs (OpenCode `api` keys such as `chat-completions`). Empty when unknown. */
  apis: string[];
  /** Capabilities and prices the listing states; only what it says, nothing guessed. */
  meta?: Partial<ModelMeta>;
  /** Whether the listing says the model reads images; null or absent when it does not say. */
  vision?: boolean | null;
}

export type FallbackMode = "auto" | "manual" | "off";

const PROBE_STEP_KEYS: Record<string, Key> = { basic_inference: "llm.fallback.step.basicInference", tool_calling: "llm.fallback.step.toolCalling" };

function stepLabel(locale: Locale, step: string): string {
  const key = PROBE_STEP_KEYS[step];
  return key ? t(locale, key) : step;
}

export interface FallbackCandidateResult {
  providerId: string;
  modelId: string;
  training: boolean | null;
  /** The probe outcome as stored and shown, in the installation's default locale. */
  result: string;
}

/** A probe outcome of one discovery run, with the data its stored `result` text was written from. */
export interface FallbackProbeOutcome extends FallbackCandidateResult {
  /** The probe step that failed (`basic_inference`, `tool_calling`). */
  step?: string;
  /** What the failing step reported. */
  detail?: string;
  /** Why the probe could not run at all. */
  error?: Param;
}

/** One line, for a reader in `locale`, on why a free candidate cannot serve as the fallback. */
export function candidateReason(outcome: Pick<FallbackProbeOutcome, "result" | "step" | "detail" | "error">, locale: Locale = defaultLocale()): string {
  if (TRAINING_REJECTED_RE.test(outcome.detail ?? outcome.result)) return t(locale, "llm.fallback.reason.training");
  if (outcome.step) {
    const step = stepLabel(locale, outcome.step);
    const http = /HTTP (\d{3})/.exec(outcome.detail ?? "")?.[1];
    return http ? t(locale, "llm.fallback.reason.stepHttp", { step, status: http }) : t(locale, "llm.fallback.reason.step", { step });
  }
  const text = outcome.error !== undefined ? t(locale, "llm.fallback.probe.error", { error: outcome.error }) : outcome.result;
  return text.slice(0, 80);
}

interface BackupModel {
  providerId: string;
  modelId: string;
  training: boolean | null;
}

/** One model of a chain the owner pins. */
export interface FallbackTarget {
  providerId: string;
  modelId: string;
}

/** Why a pinned chain was refused: the first model (in chain order) whose probe failed. */
export interface FallbackChainFailure extends FallbackTarget {
  probe: ProbeReport;
}

/** Raised for a chain that cannot be pinned at all (empty, too long, repeated, unknown or disabled provider). */
export class FallbackChainError extends Error {
  override name = "FallbackChainError";
}

export interface FallbackState {
  backups: BackupModel[];
  /** auto: discovered and refreshed daily; manual: pinned by the owner; off: never used. */
  mode: FallbackMode;
  /** Whether auto discovery may pick models that train on requests (they always rank last). Off unless the operator chose it. */
  allowTraining: boolean;
  /** Set once the operator chose `allowTraining` (console or `sys_fallback_manage`); otherwise the default applies. */
  allowTrainingChosen?: boolean;
  providerId: string | null;
  modelId: string | null;
  training: boolean | null;
  selectedAt: number | null;
  checkedAt: number | null;
  note: string;
  candidates: FallbackCandidateResult[];
}

export interface FallbackEvent {
  slot: string;
  from: { providerId: string; modelId: string };
  to: { providerId: string; modelId: string };
  reason: string;
  status?: number;
}

const STATE_KEY = "llm_fallback";
export const FALLBACK_REFRESH_MS = 24 * 3_600_000;
const STARTUP_DELAY_MS = 15_000;
/** Probes per discovery run: each costs two requests on a free model. */
export const MAX_FALLBACK_PROBES = 6;
/** Models automatic discovery keeps. */
export const MAX_AUTO_FALLBACKS = 3;
/** Models an owner may pin as an ordered manual chain. */
export const MAX_MANUAL_FALLBACKS = 5;
/** Time limit of one probe while selecting or pinning a fallback model. */
const PROBE_TIMEOUT_MS = 30_000;
/** One owner notice per primary model in this window while it keeps failing over. */
export const FALLBACK_NOTICE_INTERVAL_MS = 6 * 3_600_000;

const NATIVE_API: Record<Protocol, string> = {
  openai: "chat-completions",
  "openai-responses": "responses",
  anthropic: "messages",
  gemini: "generate-content",
};

/** Free models that may train on requests are left out unless the operator allows them. */
export const DEFAULT_ALLOW_TRAINING = false;

const DEFAULT_STATE: FallbackState = {
  mode: "auto",
  backups: [],
  allowTraining: DEFAULT_ALLOW_TRAINING,
  allowTrainingChosen: false,
  providerId: null,
  modelId: null,
  training: null,
  selectedAt: null,
  checkedAt: null,
  note: "",
  candidates: [],
};

/**
 * The stored state. Every discovery run used to persist the old default
 * (`allowTraining: true`), so a stored `true` without `allowTrainingChosen`
 * cannot be told apart from that default and is treated as unset. A stored
 * `false` always differed from the old default: it was the operator's choice.
 */
export function loadFallbackState(repos: Repos): FallbackState {
  const raw = repos.settings.get(STATE_KEY);
  if (!raw) return { ...DEFAULT_STATE };
  try {
    const parsed = JSON.parse(raw) as Partial<FallbackState>;
    const backups = Array.isArray(parsed.backups)
      ? parsed.backups.slice(0, MAX_MANUAL_FALLBACKS)
      : parsed.providerId && parsed.modelId
        ? [{ providerId: parsed.providerId, modelId: parsed.modelId, training: parsed.training ?? null }]
        : [];
    const chosen = typeof parsed.allowTraining === "boolean" && (parsed.allowTrainingChosen === true || parsed.allowTraining === false);
    return {
      ...DEFAULT_STATE, ...parsed, backups, candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
      allowTraining: chosen ? parsed.allowTraining! : DEFAULT_ALLOW_TRAINING,
      allowTrainingChosen: chosen,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

/** Whether an automatically selected backup may serve under the state's training policy. */
export function backupAllowed(state: FallbackState, backup: { training: boolean | null }): boolean {
  return state.mode !== "auto" || state.allowTraining || backup.training === false;
}

export function fallbackTargets(repos: Repos, slot: ModelSlot | null): FallbackTarget[] {
  const state = loadFallbackState(repos);
  const shared = state.mode === "off" ? [] : state.backups.filter((backup) => backupAllowed(state, backup));
  return [...(slot?.fallbacks ?? []), ...shared];
}

function saveFallbackState(repos: Repos, state: FallbackState): void {
  repos.settings.set(STATE_KEY, JSON.stringify(state));
}

// ---- model list parsing ---------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), v);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

function priceOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function isFree(m: Obj): boolean | null {
  // OpenCode: cost.text.{input,output}.price in USD per million tokens.
  const cin = priceOf(at(m, "cost", "text", "input", "price"));
  const cout = priceOf(at(m, "cost", "text", "output", "price"));
  if (cin !== null && cout !== null) return cin === 0 && cout === 0;
  // OpenRouter: pricing.{prompt,completion} as decimal strings; a per-request fee also counts.
  const pin = priceOf(at(m, "pricing", "prompt"));
  const pout = priceOf(at(m, "pricing", "completion"));
  if (pin !== null && pout !== null) return pin === 0 && pout === 0 && (priceOf(at(m, "pricing", "request")) ?? 0) === 0;
  return null;
}

function modelType(m: Obj): string | null {
  if (typeof m.type === "string") return m.type;
  const out = at(m, "architecture", "output_modalities");
  if (Array.isArray(out)) return out.includes("text") ? "chat" : "other";
  return null;
}

function toolSupport(m: Obj): boolean | null {
  const flag = bool(at(m, "capabilities", "tools", "supported"));
  if (flag !== null) return flag;
  const params = m.supported_parameters;
  return Array.isArray(params) ? params.includes("tools") : null;
}

/** A price per million tokens, from a listing that prices per million (`perToken` false) or per token. */
function perMillion(v: unknown, perToken: boolean): number | null {
  const n = priceOf(v);
  if (n === null || n < 0) return null;
  const value = perToken ? n * 1_000_000 : n;
  return Number.isFinite(value) && value <= 100_000 ? Math.round(value * 1e6) / 1e6 : null;
}

/** What a provider's own listing says about a model: OpenRouter, OpenCode and Anthropic publish it; most others do not. */
function listingMeta(m: Obj, id: string): Partial<ModelMeta> | undefined {
  const meta: Partial<ModelMeta> = {};
  const methods = m.supportedGenerationMethods;
  if (Array.isArray(methods)) {
    if (methods.includes("generateContent") || methods.includes("streamGenerateContent")) {
      // Image and other media models can also use generateContent.
      if (mediaKindOf(id) === "embedding") meta.kind = "chat";
    } else if (methods.includes("embedContent") || methods.includes("batchEmbedContents")) {
      meta.kind = "embedding";
    }
  }
  const set = <K extends keyof ModelMeta>(key: K, value: ModelMeta[K] | null | undefined) => {
    if (value !== null && value !== undefined) meta[key] = value;
  };
  // Prices. OpenCode: USD per million; OpenRouter: USD per token, as decimal strings.
  set("priceIn", perMillion(at(m, "cost", "text", "input", "price"), false) ?? perMillion(at(m, "pricing", "prompt"), true));
  set("priceOut", perMillion(at(m, "cost", "text", "output", "price"), false) ?? perMillion(at(m, "pricing", "completion"), true));
  set("priceCached", perMillion(at(m, "pricing", "input_cache_read"), true));
  // Capabilities. Anthropic: `capabilities.<name>.supported`; OpenRouter: modalities and `supported_parameters`.
  const inputs = at(m, "architecture", "input_modalities");
  const params = Array.isArray(m.supported_parameters) ? (m.supported_parameters as unknown[]) : null;
  set("supportsTools", toolSupport(m));
  set("supportsDocuments", bool(at(m, "capabilities", "pdf_input", "supported")) ?? (Array.isArray(inputs) ? inputs.includes("file") : null));
  set("supportsReasoning", bool(at(m, "capabilities", "effort", "supported")) ?? (params ? params.includes("reasoning") : null));
  set("supportsJsonSchema", bool(at(m, "capabilities", "structured_outputs", "supported")) ?? (params ? params.includes("structured_outputs") : null));
  return Object.keys(meta).length ? meta : undefined;
}

/** Whether a listing says the model reads images; null when it does not say. */
function listingVision(m: Obj): boolean | null {
  const flag = bool(at(m, "capabilities", "image_input", "supported"));
  if (flag !== null) return flag;
  const inputs = at(m, "architecture", "input_modalities");
  return Array.isArray(inputs) ? inputs.includes("image") : null;
}

/** The first plausible token count among the fields different listings use; null when none carries one. */
function tokenCount(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === "number" && Number.isInteger(v) && v >= 256 && v <= 100_000_000) return v;
  }
  return null;
}

/** Normalize one page, keeping the first listing of each id across pages. */
export function parseModelList(raw: unknown, seen = new Set<string>(), limit = Infinity): ModelInfo[] {
  const list = isObj(raw) ? (Array.isArray(raw.data) ? raw.data : Array.isArray(raw.models) ? raw.models : []) : [];
  const out: ModelInfo[] = [];
  for (const item of list) {
    if (seen.size >= limit) break;
    if (!isObj(item)) continue;
    const id = typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name.replace(/^models\//, "") : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
    out.push({
      id,
      name: typeof item.name === "string" ? item.name : id,
      type: modelType(item),
      tools: toolSupport(item),
      free: isFree(item),
      training: bool(at(item, "go", "training")),
      limitedRegions: at(item, "go", "limited_regions") === true,
      contextWindow: tokenCount(
        item.context_length, item.context_window, item.max_input_tokens, item.inputTokenLimit, at(item, "limit", "context"),
        at(item, "top_provider", "context_length"),
      ),
      maxOutputTokens: tokenCount(
        item.max_output_tokens, item.outputTokenLimit, item.max_completion_tokens, at(item, "limit", "output"),
        at(item, "top_provider", "max_completion_tokens"),
      ),
      beta: ["beta", "alpha", "preview"].includes(status),
      apis: isObj(item.api) ? Object.keys(item.api) : [],
      meta: listingMeta(item, id),
      vision: listingVision(item),
    });
  }
  return out;
}

export interface FallbackCandidate {
  provider: Provider;
  model: ModelInfo;
}

const trainingRank = (t: boolean | null) => (t === false ? 0 : t === null ? 1 : 2);

/**
 * Free chat models with tool support, best first: no training → native API
 * for the provider's protocol → not region-limited → not beta → provider order.
 */
export function rankCandidates(candidates: FallbackCandidate[], allowTraining: boolean): FallbackCandidate[] {
  const native = (c: FallbackCandidate) => (c.model.apis.length === 0 || c.model.apis.includes(NATIVE_API[c.provider.protocol]) ? 0 : 1);
  return candidates
    .map((c, index) => ({ c, index }))
    .filter(({ c }) => c.model.free === true && (c.model.type === null || c.model.type === "chat") && c.model.tools !== false
      && (c.model.meta?.kind ?? mediaKindOf(c.model.id) ?? "chat") === "chat")
    .filter(({ c }) => allowTraining || c.model.training === false)
    .sort(
      (a, b) =>
        trainingRank(a.c.model.training) - trainingRank(b.c.model.training) ||
        native(a.c) - native(b.c) ||
        Number(a.c.model.limitedRegions) - Number(b.c.model.limitedRegions) ||
        Number(a.c.model.beta) - Number(b.c.model.beta) ||
        a.index - b.index,
    )
    .map(({ c }) => c);
}

// ---- manager --------------------------------------------------------------------

export interface FallbackDeps {
  repos: Repos;
  llm: {
    listModelInfo(provider: Provider, signal?: AbortSignal): Promise<ModelInfo[]>;
    probe(providerId: string, modelId: string, opts?: { timeoutMs?: number }): Promise<ProbeReport>;
  };
  /** Provider scanned first, when the operator prefers one. */
  preferredProviderId?: string;
  log: Logger;
  /**
   * Sends a notice to every owner's direct chat, worded per chat:
   * `compose(chatLocale(repos.settings, scopeKey))`. Preferred over `notifyOwner`.
   */
  notifyOwners?: (compose: (locale: Locale) => string) => Promise<void>;
  /** Sends one HTML text to every owner (worded in the installation's default locale). */
  notifyOwner?: (html: string) => Promise<void>;
  now?: () => number;
}

function trainingText(locale: Locale, training: boolean | null): string {
  return t(locale, training === true ? "llm.fallback.training.yes" : "llm.fallback.training.unknown");
}

export class FallbackManager {
  private readonly now: () => number;
  private generation = 0;
  private rediscover = false;
  private running: Promise<FallbackState> | null = null;
  private timers: Array<ReturnType<typeof setTimeout>> = [];
  private readonly abort = new AbortController();
  private readonly lastNotice = new Map<string, number>();

  constructor(private readonly deps: FallbackDeps) {
    this.now = deps.now ?? Date.now;
  }

  status(): FallbackState {
    return loadFallbackState(this.deps.repos);
  }

  /** Discovers on start (after a short delay) and then once a day. */
  start(): void {
    const run = () => void this.refresh().catch((err) => this.deps.log.warn("fallback discovery failed", { err }));
    this.timers.push(setTimeout(run, STARTUP_DELAY_MS));
    this.timers.push(setInterval(run, FALLBACK_REFRESH_MS));
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.generation++;
    this.rediscover = false;
    this.abort.abort(new Error("shutdown"));
  }

  /**
   * Re-selects the fallback. Without `force`, a pinned (manual) or disabled
   * fallback is left alone; `force` returns to automatic selection.
   */
  refresh(opts: { force?: boolean; allowTraining?: boolean } = {}): Promise<FallbackState> {
    if (this.running) return this.running;
    if (opts.force || opts.allowTraining !== undefined) this.generation++;
    this.running = this.runDiscovery(opts);
    return this.running;
  }

  private async runDiscovery(opts: { force?: boolean; allowTraining?: boolean }): Promise<FallbackState> {
    try {
      let result = await this.discover(opts);
      while (this.rediscover && !this.abort.signal.aborted && this.status().mode === "auto") {
        this.rediscover = false;
        result = await this.discover({});
      }
      return result;
    } finally {
      this.running = null;
    }
  }

  /** Pins one fallback chosen by the owner, replacing any chain (always probed first unless skipped). */
  async pin(providerId: string, modelId: string, opts: { skipProbe?: boolean } = {}): Promise<{ state: FallbackState; probe?: ProbeReport }> {
    const result = await this.setChain([{ providerId, modelId }], { skipProbe: opts.skipProbe, probeAll: true });
    return { state: result.state, probe: result.probes[0]?.probe };
  }

  /**
   * Pins an ordered chain chosen by the owner (manual mode); requests try it from the first model on.
   * A model that is not yet part of the pinned manual chain is probed first (every model with `probeAll`,
   * none with `skipProbe`); the probes run side by side. When one fails nothing changes and the first
   * failure in chain order comes back. Keeping, removing or reordering pinned models needs no probe.
   */
  async setChain(
    chain: readonly FallbackTarget[],
    opts: { skipProbe?: boolean; probeAll?: boolean } = {},
  ): Promise<{ state: FallbackState; probes: Array<FallbackTarget & { probe: ProbeReport }>; failed?: FallbackChainFailure }> {
    if (chain.length === 0) throw new FallbackChainError("A manual fallback chain needs at least one model.");
    if (chain.length > MAX_MANUAL_FALLBACKS) throw new FallbackChainError(`A manual fallback chain holds at most ${MAX_MANUAL_FALLBACKS} models.`);
    const keyOf = (target: FallbackTarget) => `${target.providerId}/${target.modelId}`;
    const seen = new Set<string>();
    for (const target of chain) {
      if (seen.has(keyOf(target))) throw new FallbackChainError(`${keyOf(target)} appears more than once in the chain.`);
      seen.add(keyOf(target));
      const provider = this.deps.repos.providers.get(target.providerId);
      if (!provider) throw new FallbackChainError(`Provider ${target.providerId} does not exist.`);
      if (!provider.enabled) throw new FallbackChainError(`Provider ${target.providerId} is disabled.`);
    }
    const generation = ++this.generation;
    const before = this.status();
    const pinned = new Set(before.mode === "manual" ? before.backups.map(keyOf) : []);
    const toProbe = opts.skipProbe ? [] : chain.filter((target) => opts.probeAll || !pinned.has(keyOf(target)));
    const probes = await Promise.all(toProbe.map(async ({ providerId, modelId }) => ({ providerId, modelId, probe: await this.probeTarget(providerId, modelId) })));
    const failed = probes.find((entry) => !entry.probe.ok);
    if (failed) return { state: this.status(), probes, failed };
    const current = this.status();
    if (generation !== this.generation || this.abort.signal.aborted) return { state: current, probes };
    for (const { providerId } of chain) {
      if (!this.deps.repos.providers.get(providerId)?.enabled) throw new FallbackChainError(`Provider ${providerId} is no longer available.`);
    }
    // What discovery learned about a model's training policy stays with it.
    const known = new Map(current.backups.map((backup) => [keyOf(backup), backup.training]));
    const backups: BackupModel[] = chain.map(({ providerId, modelId }) => ({ providerId, modelId, training: known.get(`${providerId}/${modelId}`) ?? null }));
    const first = backups[0]!;
    const state: FallbackState = {
      ...current,
      mode: "manual",
      backups,
      providerId: first.providerId,
      modelId: first.modelId,
      training: first.training,
      selectedAt: this.now(),
      note: td("llm.fallback.note.manual"),
    };
    this.rediscover = false;
    saveFallbackState(this.deps.repos, state);
    return { state, probes };
  }

  private async probeTarget(providerId: string, modelId: string): Promise<ProbeReport> {
    try {
      return await this.deps.llm.probe(providerId, modelId, { timeoutMs: PROBE_TIMEOUT_MS });
    } catch (err) {
      return { providerId, modelId, ok: false, steps: [{ name: "basic_inference", ok: false, latencyMs: 0, detail: err instanceof Error ? err.message : String(err) }] };
    }
  }

  /** True while a discovery run is in flight. */
  get refreshing(): boolean {
    return this.running !== null;
  }

  /** Switches to automatic selection right away; discovery then runs in the background. Without `allowTraining` the policy is kept. */
  setAuto(allowTraining?: boolean): FallbackState {
    this.generation++;
    const previous = this.status();
    const state: FallbackState = {
      ...previous, mode: "auto",
      ...(allowTraining !== undefined ? { allowTraining, allowTrainingChosen: true } : {}),
    };
    saveFallbackState(this.deps.repos, state);
    if (this.running && (previous.mode !== "auto" || previous.allowTraining !== state.allowTraining || previous.allowTrainingChosen !== state.allowTrainingChosen)) {
      this.rediscover = true;
    }
    void this.refresh().catch((err) => this.deps.log.warn("fallback discovery failed", { err }));
    return state;
  }

  disable(): FallbackState {
    this.generation++;
    this.rediscover = false;
    const state: FallbackState = { ...this.status(), mode: "off", note: td("llm.fallback.note.off") };
    saveFallbackState(this.deps.repos, state);
    return state;
  }

  /** Called by the registry when a request fails over; tells the owner at most once per primary per window. */
  reportFallbackUsed(e: FallbackEvent): void {
    const key = `${e.from.providerId}/${e.from.modelId}`;
    const last = this.lastNotice.get(key) ?? Number.NEGATIVE_INFINITY;
    if (this.now() - last < FALLBACK_NOTICE_INTERVAL_MS) return;
    this.lastNotice.set(key, this.now());
    const compose = (locale: Locale) => t(locale, "llm.fallback.notice.used", {
      primary: escapeHtml(key),
      reason: escapeHtml(e.reason),
      slot: escapeHtml(e.slot),
      fallback: escapeHtml(`${e.to.providerId}/${e.to.modelId}`),
    });
    this.send(compose).catch((err) => this.deps.log.warn("could not notify owner about fallback use", { err }));
  }

  private async discover(opts: { force?: boolean; allowTraining?: boolean }): Promise<FallbackState> {
    const { repos, log } = this.deps;
    const previousSetting = repos.settings.get(STATE_KEY);
    const prev = this.status();
    let state: FallbackState = { ...prev };
    if (opts.allowTraining !== undefined) {
      state.allowTraining = opts.allowTraining;
      state.allowTrainingChosen = true;
    }
    if (opts.force) state.mode = "auto";
    if (state.mode !== "auto") {
      saveFallbackState(repos, state);
      return state;
    }

    const providers = repos.providers
      .list()
      .filter((p) => p.enabled)
      .sort((a, b) => Number(b.id === this.deps.preferredProviderId) - Number(a.id === this.deps.preferredProviderId));
    const found: FallbackCandidate[] = [];
    const listErrors: Array<{ provider: string; err: unknown }> = [];
    for (const provider of providers) {
      if (this.abort.signal.aborted) return prev;
      try {
        const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)]);
        for (const model of await this.deps.llm.listModelInfo(provider, signal)) found.push({ provider, model });
      } catch (err) {
        listErrors.push({ provider: provider.id, err });
      }
    }
    const seen = new Set<string>();
    const ranked = rankCandidates(found, state.allowTraining).filter(({ provider, model }) => {
      const key = `${provider.id}/${model.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const tried: FallbackProbeOutcome[] = [];
    const backups: BackupModel[] = [];
    let budgetStopped = false;
    for (const c of ranked.slice(0, MAX_FALLBACK_PROBES)) {
      if (this.abort.signal.aborted) return prev;
      try {
        const report = await this.deps.llm.probe(c.provider.id, c.model.id, { timeoutMs: PROBE_TIMEOUT_MS });
        const failed = report.steps.find((s) => !s.ok);
        const failedStep = failed ? stepLabel(defaultLocale(), failed.name) : "";
        tried.push({
          providerId: c.provider.id,
          modelId: c.model.id,
          training: c.model.training,
          result: report.ok
            ? td("llm.fallback.probe.passed")
            : td("llm.fallback.probe.failed", { step: failedStep, detail: failed?.detail ?? td("llm.fallback.probe.unknown") }),
          ...(failed ? { step: failed.name, detail: failed.detail } : {}),
        });
        if (report.ok) {
          backups.push({ providerId: c.provider.id, modelId: c.model.id, training: c.model.training });
          if (backups.length === MAX_AUTO_FALLBACKS) break;
        }
      } catch (err) {
        if (err instanceof BudgetExhaustedError) {
          budgetStopped = true;
          break;
        }
        const error = errorParam(err);
        tried.push({ providerId: c.provider.id, modelId: c.model.id, training: c.model.training, result: td("llm.fallback.probe.error", { error }), error });
      }
    }

    if (this.abort.signal.aborted || repos.settings.get(STATE_KEY) !== previousSetting) return this.status();

    const checkedAt = this.now();
    // The stored state keeps the outcome texts; the data behind them only serves this run's notices.
    const candidates: FallbackCandidateResult[] = tried.map(({ providerId, modelId, training, result }) => ({ providerId, modelId, training, result }));
    const errorsNote = (locale: Locale) => listErrors.length
      ? t(locale, "llm.fallback.note.listErrors", {
        errors: listErrors
          .map(({ provider, err }) => t(locale, "llm.fallback.note.listError", { provider, error: errorText(err, locale) }))
          .join(t(locale, "llm.fallback.note.separator")),
      })
      : "";
    const chosen = backups[0];
    if (chosen && !budgetStopped) {
      const changed = chosen.providerId !== prev.providerId || chosen.modelId !== prev.modelId;
      state = {
        ...state,
        backups,
        ...chosen,
        selectedAt: changed ? checkedAt : (prev.selectedAt ?? checkedAt),
        checkedAt,
        note: td("llm.fallback.note.selected", { n: ranked.length, errors: errorsNote(defaultLocale()) }),
        candidates,
      };
      saveFallbackState(repos, state);
      log.info("fallback model selected", { provider: chosen.providerId, model: chosen.modelId, backups, candidates: ranked.length });
      const risks = backups.filter((backup, index) => backup.training !== false && (
        (index === 0 && changed) || !prev.backups.some((prior) =>
          prior.providerId === backup.providerId && prior.modelId === backup.modelId && prior.training === backup.training)
      ));
      if (risks.length) {
        await this.notify((locale) => {
          const labels = risks.map(({ providerId, modelId, training }) =>
            t(locale, "llm.fallback.notice.trainingModel", { model: escapeHtml(`${providerId}/${modelId}`), training: trainingText(locale, training) }));
          return t(locale, "llm.fallback.notice.trainingSelected", { models: joinList(locale, labels) });
        });
      }
      return state;
    }

    // A probe may fail for a passing reason, so a backup is kept through one. One the provider account may not
    // use at all (it trains on request data) is not: it would refuse every request until the next discovery.
    const refused = new Set(tried.filter((c) => TRAINING_REJECTED_RE.test(c.detail ?? c.result)).map((c) => `${c.providerId}/${c.modelId}`));
    const retained: BackupModel[] = [];
    for (const backup of prev.backups) {
      if (!budgetStopped && refused.has(`${backup.providerId}/${backup.modelId}`)) continue;
      const fresh = found.find(({ provider, model }) => provider.id === backup.providerId && model.id === backup.modelId)?.model;
      if (fresh && (fresh.free === false || fresh.tools === false || (fresh.type !== null && fresh.type !== "chat"))) continue;
      const updated = { ...backup, training: fresh?.training ?? backup.training };
      if (backupAllowed(state, updated)) retained.push(updated);
    }
    state = {
      ...state, backups: retained,
      providerId: retained[0]?.providerId ?? null,
      modelId: retained[0]?.modelId ?? null,
      training: retained[0]?.training ?? null,
      selectedAt: retained[0] ? prev.selectedAt : null,
    };
    // An incomplete scan can disqualify old entries from listings but cannot report a probe outcome.
    if (budgetStopped) {
      saveFallbackState(repos, state);
      return state;
    }
    const noteFor = (locale: Locale) => {
      const parts = { retained: retained.length ? t(locale, "llm.fallback.note.retained") : "", errors: errorsNote(locale) };
      return ranked.length
        ? t(locale, "llm.fallback.note.allFailed", { n: ranked.length, ...parts })
        : t(locale, "llm.fallback.note.noneFound", parts);
    };
    const note = noteFor(defaultLocale());
    state = { ...state, checkedAt, note, candidates };
    saveFallbackState(repos, state);
    const modelOf = (c: FallbackProbeOutcome) => `${c.providerId}/${c.modelId}`;
    log.warn("no fallback model available", { note, candidates: tried.map((c) => `${modelOf(c)}: ${candidateReason(c, "en")}`) });
    if (!retained.length && prev.note !== note) {
      await this.notify((locale) => [
        t(locale, "llm.fallback.notice.none", { note: escapeHtml(noteFor(locale)) }),
        ...tried.slice(0, 6).map((c) =>
          t(locale, "llm.fallback.notice.candidate", { model: escapeHtml(modelOf(c)), reason: escapeHtml(candidateReason(c, locale)) })),
        t(locale, "llm.fallback.notice.noneFooter"),
      ].join("\n"));
    }
    return state;
  }

  /** Sends an owner notice, worded per owner chat when the wiring supports it. */
  private send(compose: (locale: Locale) => string): Promise<void> {
    if (this.deps.notifyOwners) return this.deps.notifyOwners(compose);
    if (this.deps.notifyOwner) return this.deps.notifyOwner(compose(defaultLocale()));
    return Promise.resolve();
  }

  private async notify(compose: (locale: Locale) => string): Promise<void> {
    try {
      await this.send(compose);
    } catch (err) {
      this.deps.log.warn("could not notify owner about the fallback model", { err });
    }
  }
}
