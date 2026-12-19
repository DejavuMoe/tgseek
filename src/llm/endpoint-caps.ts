import type { Repos } from "../db/repo";
import type { Provider, ProviderEndpointCaps } from "../db/repo/providers";
import { pinPublicDestination } from "../web/ssrf";
import { baseHeaders, joinUrl, llmFetchOptions } from "./adapters/http";
import { PROVIDER_PRESETS } from "./presets";
import { authHeaders } from "./registry";

type Endpoint = keyof ProviderEndpointCaps;
type EndpointDefaults = Record<Endpoint, boolean | null>;
type Target = Pick<Provider, "protocol" | "baseUrl" | "endpointCaps">;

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
  for (const key of Object.keys(caps) as Endpoint[]) {
    const override = provider.endpointCaps?.[key];
    if (typeof override === "boolean") caps[key] = override;
  }
  return caps;
}

const PROBES = ["models", "responses", "decisions", "files", "interactions"] as const;
type Probe = (typeof PROBES)[number];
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
  let root = base.href;
  let options: BunFetchRequestInit;
  try {
    const route = llmFetchOptions(provider.id);
    signal.throwIfAborted();
    const headers = baseHeaders(provider, null, authHeaders(provider));
    options = { ...route, headers, signal, redirect: "error" };
    // A proxy resolves the original hostname itself. Pin only direct connections.
    if (!route.proxy) {
      const target = await pinPublicDestination(base, signal);
      root = target.url.href;
      headers.host = target.host;
      options.tls = { serverName: target.serverName };
    }
  } catch {
    throw new Error(signal.aborted ? "Endpoint probe aborted" : "Provider address blocked or unreachable");
  }
  const prefix = provider.protocol === "anthropic" ? "v1/" : "";
  const probe = async (key: Probe) => {
    const list = key === "models" || key === "files";
    try {
      const response = await fetchFn(joinUrl(root, prefix + key), { ...options, method: list ? "GET" : "POST" });
      const { status } = response;
      await response.body?.cancel().catch(() => {});
      if (response.ok || status === 400 || status === 422) report.caps[key] = true;
      else if (status === 404 || status === 405 || status === 501) report.caps[key] = false;
      else if (status === 401 || status === 403) report.errors[key] = `Authentication or permission denied (HTTP ${status})`;
      else report.errors[key] = `HTTP ${status}`;
    } catch {
      report.errors[key] = signal.aborted ? "Endpoint probe aborted" : "Endpoint request failed";
    }
  };
  for (let i = 0; i < PROBES.length; i += 3) {
    await Promise.all(PROBES.slice(i, i + 3).map(probe));
    if (signal.aborted) throw new Error("Endpoint probe aborted");
  }
  return report;
}

/** Call only on a confirmed missing route (404, 405 or 501). An explicit true wins over the observation. */
export function noteEndpointUnsupported(repos: Pick<Repos, "providers">, providerId: string, cap: Endpoint): void {
  const provider = repos.providers.get(providerId);
  if (provider && provider.endpointCaps[cap] == null) repos.providers.updateEndpointCaps(providerId, { [cap]: false });
}
