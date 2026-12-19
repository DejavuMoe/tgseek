import type { Repos } from "../db/repo";
import type { Provider, ProviderEndpointCaps } from "../db/repo/providers";
import { baseHeaders, joinUrl, llmFetchOptions } from "./adapters/http";
import { PROVIDER_PRESETS } from "./presets";

type Endpoint = keyof ProviderEndpointCaps;
type EndpointDefaults = Record<Endpoint, boolean | null>;
type Target = Pick<Provider, "protocol" | "baseUrl" | "endpointCaps"> & { id?: string };
type Protocol = Provider["protocol"];
type Probe = "models" | "files" | "responses" | "decisions" | "interactions";

export function applicableEndpointCaps(protocol: Protocol): readonly Endpoint[] {
  if (protocol === "anthropic") return ["models"];
  if (protocol === "gemini") return ["models", "interactions", "files", "images", "embeddings"];
  return ["models", "chatCompletions", "responses", "decisions", "files", "audioSpeech", "audioTranscriptions", "images", "embeddings"];
}

export function probeableEndpointCaps(protocol: Protocol): readonly Probe[] {
  if (protocol === "anthropic") return ["models"];
  if (protocol === "gemini") return ["models", "interactions", "files"];
  return ["models", "responses", "decisions", "files"];
}

const observations = new Map<string, { id: string; value: boolean; until: number }>();
export function endpointKey(provider: Target, key: Endpoint) {
  const base = URL.parse(provider.baseUrl)?.href ?? provider.baseUrl;
  return JSON.stringify([provider.id, provider.protocol, joinUrl(base, ""), key]);
}

export function clearEndpointObservations(id: string) {
  for (const [key, entry] of observations) if (entry.id === id) observations.delete(key);
}

function observe(provider: Provider, cap: Endpoint, value: boolean) {
  const key = endpointKey(provider, cap);
  observations.delete(key);
  observations.set(key, { id: provider.id, value, until: Date.now() + 86_400_000 });
  if (observations.size > 500) observations.delete(observations.keys().next().value!);
}

export function detectedEndpointCaps(provider: Target): ProviderEndpointCaps {
  const caps: ProviderEndpointCaps = {};
  for (const cap of applicableEndpointCaps(provider.protocol)) {
    const key = endpointKey(provider, cap);
    const entry = observations.get(key);
    if (entry && entry.until > Date.now()) caps[cap] = entry.value;
    else if (entry) observations.delete(key);
  }
  return caps;
}

export function defaultEndpointCaps(provider: Target): EndpointDefaults {
  const { protocol } = provider;
  const openai = protocol === "openai" || protocol === "openai-responses";
  const caps: EndpointDefaults = {
    chatCompletions: openai, models: true, responses: protocol === "openai-responses" ? true : null,
    decisions: null, interactions: null, files: null, audioSpeech: null, audioTranscriptions: null,
    images: null, embeddings: null,
  };
  const host = URL.parse(provider.baseUrl)?.hostname;
  if (openai && host === new URL(PROVIDER_PRESETS.openai.baseUrl).hostname) {
    return { ...caps, responses: true, decisions: true, files: true, audioSpeech: true,
      audioTranscriptions: true, images: true, embeddings: true };
  }
  if (protocol === "gemini" && host === new URL(PROVIDER_PRESETS.gemini.baseUrl).hostname) {
    return { ...caps, interactions: true, files: true, images: true, embeddings: true };
  }
  return caps;
}

export function effectiveEndpointCaps(provider: Target): EndpointDefaults {
  const caps = defaultEndpointCaps(provider);
  const detected = detectedEndpointCaps(provider);
  const applicable = applicableEndpointCaps(provider.protocol);
  for (const key of Object.keys(caps) as Endpoint[]) {
    caps[key] = applicable.includes(key) ? provider.endpointCaps?.[key] ?? detected[key] ?? caps[key] : false;
  }
  return caps;
}

export interface EndpointProbeReport {
  /** Only conclusive observations. An auth or network failure must not clear existing overrides. */
  caps: ProviderEndpointCaps;
  errors: Partial<Record<Probe, string>>;
}

/** Check route availability without a model, prompt or upload. No provider response text enters the report. */
export async function probeProviderEndpoints(
  provider: Provider,
  fetchFn: (url: string, init: BunFetchRequestInit) => Promise<Response> = fetch,
  signal: AbortSignal = AbortSignal.timeout(15_000),
): Promise<EndpointProbeReport> {
  const report: EndpointProbeReport = { caps: {}, errors: {} };
  const base = URL.parse(provider.baseUrl);
  if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Invalid provider address");
  }
  let options: BunFetchRequestInit;
  try {
    const { authHeaders } = await import("./registry");
    const route = llmFetchOptions(provider.id);
    signal.throwIfAborted();
    const headers = baseHeaders(provider, null, authHeaders(provider));
    options = { ...route, headers, signal, redirect: "error" };
  } catch {
    throw new Error(signal.aborted ? "Endpoint probe aborted" : "Provider address blocked or unreachable");
  }
  const probes = probeableEndpointCaps(provider.protocol);
  const { geminiBetaUrl } = await import("./interactions");
  const prefix = provider.protocol === "anthropic" ? "v1/" : "";
  const probe = async (key: Probe) => {
    const list = key === "models" || key === "files";
    try {
      const url = provider.protocol === "gemini" ? geminiBetaUrl(base.href, key) : joinUrl(base.href, prefix + key);
      const headers = { ...options.headers } as Record<string, string>;
      if (key === "interactions" && base.hostname === "generativelanguage.googleapis.com") headers["api-revision"] ??= "2026-05-20";
      const response = await fetchFn(url, { ...options, headers, method: list ? "GET" : "POST" });
      const { status } = response;
      if (response.ok || status === 400 || status === 422) {
        const data = await boundedJson(response, signal, list && response.ok ? 4 * 1024 * 1024 : 8192);
        const error = data?.error;
        const plausible = response.ok
          ? list ? Array.isArray(data?.data) || Array.isArray(data?.[key]) : typeof data?.id === "string"
          : !list && error && typeof error === "object" && (
            ["model", "input", ...(key === "decisions" ? ["questions"] : [])].includes(error.param)
            || (typeof error.message === "string" && /\b(?:missing|required|provide)\b.{0,50}\b(?:model|input)\b|\b(?:model|input)\b.{0,20}\brequired\b/i.test(error.message)));
        if (plausible) report.caps[key] = true;
        else report.errors[key] = `HTTP ${status}`;
      } else {
        void response.body?.cancel().catch(() => {});
        if (status === 404 || status === 405 || status === 501) report.caps[key] = false;
        else if (status === 401 || status === 403) report.errors[key] = `Authentication or permission denied (HTTP ${status})`;
        else report.errors[key] = `HTTP ${status}`;
      }
    } catch {
      report.errors[key] = signal.aborted ? "Endpoint probe aborted" : "Endpoint request failed";
    }
  };
  for (let i = 0; i < probes.length; i += 3) {
    await Promise.all(probes.slice(i, i + 3).map(probe));
    if (signal.aborted) throw new Error("Endpoint probe aborted");
  }
  for (const key of probes) {
    const value = report.caps[key];
    if (typeof value === "boolean") observe(provider, key, value);
  }
  return report;
}

/** Call only on a confirmed missing route (404, 405 or 501). An explicit true wins over the observation. */
export function noteEndpointUnsupported(repos: Pick<Repos, "providers">, providerId: string, cap: Endpoint, target?: Provider): void {
  const provider = target ?? repos.providers.get(providerId);
  if (provider && applicableEndpointCaps(provider.protocol).includes(cap)) observe(provider, cap, false);
}

/** Limit decoded response bytes even for chunked/compressed bodies. Never propagate a provider's parse error. */
export async function boundedJson(response: Response, signal: AbortSignal, limit: number) {
  if (Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        if (!signal.aborted) return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
        return;
      }
      size += value.byteLength;
      if (size > limit) return;
      chunks.push(value);
    }
  } catch {
    return;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
