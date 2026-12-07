import { describe, expect, test } from "bun:test";
import { Logger } from "../src/logger";
import { HIDDEN } from "../src/privacy";
import { checkWebProxy, PROXY_CHECK_RETRY_MS } from "../src/web/proxy-check";
import { logLines } from "./helpers";

const TRACE = "fl=1\nip=104.28.1.2\ncolo=NRT\nwarp=on\n";

function linesFrom(start: number, tag: string): Array<{ level: string; msg: string; [k: string]: unknown }> {
  return logLines
    .slice(start)
    .map((l) => JSON.parse(l) as { level: string; msg: string; t?: string })
    .filter((l) => l.t === tag);
}

describe("web proxy self-check (§6.5)", () => {
  test("waits for a proxy that is still starting, then reports it ready", async () => {
    const start = logLines.length;
    let calls = 0;
    const result = await checkWebProxy({
      fetchTrace: async () => {
        calls++;
        if (calls < 3) throw new Error("经代理请求失败：connect ECONNREFUSED 172.18.0.2:1080");
        return TRACE;
      },
      log: new Logger({ t: "ready" }),
      signal: new AbortController().signal,
      retryMs: [1, 1, 1],
    });
    expect(result).toBe("ready");
    expect(calls).toBe(3);
    const lines = linesFrom(start, "ready");
    expect(lines.map((l) => [l.level, l.msg])).toEqual([
      ["info", "web proxy not reachable yet; retrying"],
      ["info", "web proxy not reachable yet; retrying"],
      ["info", "web proxy ready"],
    ]);
    expect(lines[0]?.reason).toContain("ECONNREFUSED");
    expect(lines[2]).toMatchObject({ warp: "on", colo: "NRT", attempt: 3 });
  });

  test("warns only after the last retry", async () => {
    const start = logLines.length;
    let calls = 0;
    const result = await checkWebProxy({
      fetchTrace: async () => {
        calls++;
        throw new Error("代理规则不允许该连接");
      },
      log: new Logger({ t: "failed" }),
      signal: new AbortController().signal,
      retryMs: [1, 1],
    });
    expect(result).toBe("failed");
    expect(calls).toBe(3);
    expect(linesFrom(start, "failed").map((l) => l.level)).toEqual(["info", "info", "warn"]);
  });

  test("a proxy that leaves from the server's own address is flagged", async () => {
    const result = await checkWebProxy({
      fetchTrace: async () => `ip=${HIDDEN}\nwarp=off\n`,
      log: new Logger({ t: "own" }),
      signal: new AbortController().signal,
    });
    expect(result).toBe("own-ip");
  });

  test("shutdown interrupts the wait between attempts", async () => {
    const stop = new AbortController();
    const started = performance.now();
    const pending = checkWebProxy({
      fetchTrace: async () => {
        throw new Error("down");
      },
      log: new Logger({ t: "abort" }),
      signal: stop.signal,
      retryMs: [60_000],
    });
    await Bun.sleep(10);
    stop.abort();
    expect(await pending).toBe("aborted");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("the default schedule gives a starting proxy about two minutes", () => {
    const total = PROXY_CHECK_RETRY_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(90_000);
    expect(total).toBeLessThanOrEqual(180_000);
  });
});
