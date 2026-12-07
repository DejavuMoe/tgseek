import type { Logger } from "../logger";
import { HIDDEN } from "../privacy";

/**
 * Waits between self-check attempts. A proxy container started alongside the
 * bot (warpsocks registers a WARP device and brings its tunnel up) usually
 * needs a few seconds to tens of seconds: about two minutes in total.
 */
export const PROXY_CHECK_RETRY_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000, 60_000];

export type ProxyCheckResult = "ready" | "own-ip" | "failed" | "aborted";

export interface ProxyCheckDeps {
  /** Fetches https://www.cloudflare.com/cdn-cgi/trace through the proxy; the body has passed the privacy guard. */
  fetchTrace: (signal: AbortSignal) => Promise<string>;
  log: Logger;
  signal: AbortSignal;
  retryMs?: readonly number[];
}

function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Startup self-check of the web proxy (§6.5): Cloudflare's trace shows the
 * egress IP and whether it is WARP. A hidden `ip=` means the proxy leaves from
 * the server's own address. Failures are retried while the proxy starts up;
 * only the last one is a warning. Telegram and model API traffic never uses
 * this proxy, so nothing else waits for it.
 */
export async function checkWebProxy(deps: ProxyCheckDeps): Promise<ProxyCheckResult> {
  const retryMs = deps.retryMs ?? PROXY_CHECK_RETRY_MS;
  for (let attempt = 1; ; attempt++) {
    if (deps.signal.aborted) return "aborted";
    try {
      const body = await deps.fetchTrace(deps.signal);
      const field = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(body)?.[1]?.trim();
      if (field("ip") === HIDDEN) {
        deps.log.warn("web proxy exits from the server's own IP address; it does not hide the server");
        return "own-ip";
      }
      deps.log.info("web proxy ready", { warp: field("warp") ?? "unknown", colo: field("colo"), attempt });
      return "ready";
    } catch (err) {
      if (deps.signal.aborted) return "aborted";
      const wait = retryMs[attempt - 1];
      if (wait === undefined) {
        deps.log.warn("web proxy self-check failed; web fetches will fail until the proxy is reachable", { attempts: attempt, err });
        return "failed";
      }
      deps.log.info("web proxy not reachable yet; retrying", { attempt, retryInMs: wait, reason: (err as Error).message });
      if (!(await pause(wait, deps.signal))) return "aborted";
    }
  }
}
