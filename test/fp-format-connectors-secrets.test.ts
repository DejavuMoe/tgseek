import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdvisoryLookupClient } from "../src/connectors/advisory";
import { GitHubReadOnlyClient } from "../src/connectors/github";
import { ReadOnlyHttpClient, type RequestJsonInput } from "../src/connectors/http-ro";
import type { StoredActionToken } from "../src/db/repo/action-tokens";
import { ActionTokenStore } from "../src/format/action-tokens";
import { DraftStreamer } from "../src/format/draft";
import { htmlToPlain, markdownToHtml, splitHtml } from "../src/format/html";
import { completeMarkdown } from "../src/format/partial";
import { spokenText } from "../src/format/spoken";
import { KEY_FILE_NAME, loadOrCreateMasterKey } from "../src/secrets/keyfile";

test("FP-03 a peer publishing at the last instant wins both initializations", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "tgseek-key-race-"));
  const init = () => loadOrCreateMasterKey(dir, { hasEncryptedData: false });
  let peer: ReturnType<typeof init> | undefined;
  let racing = false;
  const hooks = (["renameSync", "linkSync"] as const).map((method) => {
    const publish = fs[method];
    return spyOn(fs, method).mockImplementation((from, to) => {
      if (!racing && to === join(dir, KEY_FILE_NAME)) {
        racing = true;
        peer = init();
      }
      publish(from, to);
    });
  });
  try {
    const local = init();
    expect(peer?.created).toBe(true);
    expect(local.created).toBe(false);
    expect(local.keys.check === peer?.keys.check).toBe(true);
    expect(init().keys.check === peer?.keys.check).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([KEY_FILE_NAME]);
  } finally {
    for (const hook of hooks) hook.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mockHttp(reply: (req: RequestJsonInput) => unknown) {
  return {
    async requestJson<T>(req: RequestJsonInput) {
      const value = await reply(req);
      if (value && typeof value === "object" && "__status" in value) {
        const { __status: status, data = null } = value as { __status: number; data?: unknown };
        return { data: data as T, status, ok: status >= 200 && status < 300, url: req.url, headers: new Headers(), rawText: "" };
      }
      return { data: value as T, status: 200, ok: true, url: req.url, headers: new Headers(), rawText: "" };
    },
    async paginateRest(): Promise<never> { throw new Error("unexpected pagination"); },
  };
}

const ids = Array.from({ length: 6 }, (_, i) => "CVE-2025-100" + i);
const ghsa = "GHSA-2345-6789-cfgh";

function advisory(aliases: string[], hits: string[], opts: { nvdStatus?: number; kevStatus?: number } = {}) {
  const queries: string[] = [];
  const client = new AdvisoryLookupClient(mockHttp(({ url }) => {
    if (url.includes("/v1/vulns/")) return { aliases };
    if (url.includes("/advisories/")) return { ghsa_id: ghsa, cve_id: ids[5] };
    const id = new URL(url).searchParams.get("cveId");
    if (!id) {
      if (opts.kevStatus) return { __status: opts.kevStatus, data: { message: "unavailable" } };
      return { vulnerabilities: hits.map((cveID) => ({ cveID })) };
    }
    queries.push(id);
    if (opts.nvdStatus) return { __status: opts.nvdStatus, data: { message: "rate limited" } };
    return { vulnerabilities: [{ cve: { id } }] };
  }));
  return { client, queries };
}

test("FP-04 the NVD cap never hides a sixth KEV match and inKev reflects KEV availability alone", async () => {
  for (const hits of [ids.slice(5), []]) {
    const { client, queries } = advisory([ids[0]!.toLowerCase(), ...ids], hits);
    const result = await client.lookupAdvisory("GO-123");
    expect(result.cveIds).toEqual(ids);
    expect(result.aliases).toEqual(ids);
    expect(queries).toEqual(ids.slice(0, 5));
    expect(result.sources.nvd).toBe("error");
    expect(result.sources.kev).toBe("ok");
    expect(result.inKev).toBe(hits.length > 0);
    expect(result.kevEntries.map((entry) => entry.cveId)).toEqual(hits);
    expect(result.gaps.some((gap) => gap.area === "nvd" && gap.reason.includes(ids[5]!))).toBe(true);
    expect(result.gaps[0]?.coverage).toEqual([{ check: "nvd", checked: 5, requested: 6 }]);
  }

  // NVD failing while KEV succeeds with no hits still reports inKev: false.
  const nvdFailed = await advisory(ids.slice(0, 2), [], { nvdStatus: 503 }).client.lookupAdvisory("GO-123");
  expect(nvdFailed.sources.nvd).toBe("error");
  expect(nvdFailed.sources.kev).toBe("ok");
  expect(nvdFailed.inKev).toBe(false);

  // Only an unavailable KEV catalog makes inKev null.
  const kevDown = await advisory(ids.slice(0, 2), [], { kevStatus: 502 }).client.lookupAdvisory("GO-123");
  expect(kevDown.sources.kev).toBe("error");
  expect(kevDown.inKev).toBeNull();
  expect(kevDown.gaps.some((gap) => gap.area === "cisa-kev" && gap.status === 502)).toBe(true);
});

test("FP-13 secondary GHSA contributes CVEs to both checks", async () => {
  const { client, queries } = advisory([ghsa], ids);
  const result = await client.lookupAdvisory("GO-123");
  expect(result.cveIds).toEqual(ids.slice(5));
  expect(result.aliases).toContain(ids[5]!);
  expect(queries).toEqual(result.cveIds);
  expect(result.inKev).toBe(true);
});

for (const cancel of [0, 1]) {
  test("FP-14 cancel only KEV waiter " + cancel, async () => {
    const refresh = Promise.withResolvers<unknown>();
    let calls = 0;
    const client = new AdvisoryLookupClient(mockHttp(({ signal }) => {
      calls++;
      signal?.addEventListener("abort", () => refresh.reject(new Error("refresh canceled")));
      return refresh.promise;
    }));
    const controller = new AbortController();
    const waits = [0, 1].map((i) => client.isInCisaKev(ids[0]!, i === cancel ? controller.signal : undefined));
    controller.abort();
    try {
      expect(await Promise.race([waits[cancel]!.then((r) => !!r.gap), Bun.sleep(300).then(() => false)])).toBe(true);
    } finally {
      refresh.resolve({ vulnerabilities: [{ cveID: ids[0] }] });
    }
    expect((await waits[1 - cancel]!).inKev).toBe(true);
    expect(calls).toBe(1);
  });
}

test("FP-09 links respect the remaining budget or unwrap cleanly", () => {
  const text = "中😀&amp;&#1114111;".repeat(15);
  for (const n of [5, 6, 12]) {
    const open = '<a href="https://a.co/' + "&amp;".repeat(n) + '">';
    const chunks = splitHtml(open + text + "</a>", 64);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(64);
      expect(chunk.startsWith(open)).toBe(chunk.endsWith("</a>"));
      expect(chunk.replace(open, "")).not.toMatch(/&(?!amp;|#1114111;)|[\uD800-\uDFFF]/u);
    }
    expect(chunks.map(htmlToPlain).join("")).toBe(htmlToPlain(text));
    if (n === 5) expect(chunks.every((c) => c.startsWith(open))).toBe(true);
    if (n === 12) expect(chunks.join("")).toBe(text);
  }
  const label = "one two three ".repeat(20).trim();
  expect(splitHtml('<a href="https://example.org/long">' + label + "</a>", 24).join("")).toBe(label);
});

test("FP-10 preserve comparisons and literal tags in code", () => {
  const expr = "if (x<y) return 1;";
  for (const s of [expr, "x<b", "`" + expr + "`", "`<b`", "```js\n" + expr + "\n```"]) expect(completeMarkdown(s)).toBe(s);
  expect(completeMarkdown("use `<b")).toBe("use `<b`");
  expect(completeMarkdown("<b>text</b")).toBe("<b>text");
  expect(completeMarkdown("at <tg-time unix=\"17")).toBe("at ");
});

test("FP-11 short tables retain addresses", () => {
  expect(markdownToHtml("Name | Link\n--- | ---\nA | [manual](https://example.org/start)")).toContain("https://example.org/start");
});

test("FP-12 stalled DNS honors timeout, cancellation and pre-abort", async () => {
  let calls = 0;
  const lookup = () => { calls++; return new Promise<string[]>(() => {}); };
  const http = new ReadOnlyHttpClient({ lookup });
  const controller = new AbortController();
  const url = "https://example.org/";
  const stalled = new ReadOnlyHttpClient({ timeoutMs: 30, lookup }).requestJson({ url });
  const canceled = http.requestJson({ url, signal: controller.signal });
  controller.abort();
  const pre = http.requestJson({ url, signal: controller.signal });
  const done = Promise.allSettled([stalled, canceled, pre]).then((rs) => rs.map((r) => r.status));
  expect(await Promise.race([done, Bun.sleep(500)])).toEqual(["rejected", "rejected", "rejected"]);
  expect(calls).toBe(2);
});

test("FP-12 timeout also covers the redirected host's DNS", async () => {
  const hosts: string[] = [];
  const http = new ReadOnlyHttpClient({
    timeoutMs: 50,
    lookup: async (host) => {
      hosts.push(host);
      return hosts.length === 1 ? ["8.8.8.8"] : new Promise<string[]>(() => {});
    },
    fetchImpl: Object.assign(async () => Response.redirect("https://example.net/"), { preconnect: fetch.preconnect }),
  });
  const request = http.requestJson({ url: "https://example.org/" });
  await expect(Promise.race([request, Bun.sleep(500)])).rejects.toThrow();
  expect(hosts).toEqual(["example.org", "example.net"]);
});

test("FP-22 the first draft cancellation wins", async () => {
  for (const local of [true, false]) {
    const receipt = Promise.withResolvers<"stopped">();
    const draft = new DraftStreamer({
      sendDraft: () => receipt.promise, sendTyping: async () => {}, sendHtml: async () => ["sent"],
    }, "test:dm:1");
    const pending = draft.update("partial");
    if (local) draft.abort();
    receipt.resolve("stopped");
    await pending;
    expect(draft.stopped).toBe(!local);
    expect(await draft.finish("partial")).toEqual(local ? [] : ["sent"]);
  }
});

test("FP-23 failed issues and recoverable tokens preserve inline actions and the cache bound", () => {
  const rows = new Map<string, StoredActionToken>();
  const repo = {
    get: (id: string) => rows.get(id) ?? null,
    delete: (id: string) => rows.delete(id),
    save(row: StoredActionToken) {
      if (row.createdBy === "fail") throw new Error("save failed");
      rows.set(row.token, row);
    },
  };
  const store = new ActionTokenStore({ maxTokens: 1, repo });
  store.registerKind("test", () => {});
  const spec = { kind: "test", scopeKey: "test:dm:1", requiredCaps: [], payload: null };
  const inline = store.issue({ ...spec, handler: () => {} });
  expect(() => store.issue({ ...spec, ttlMs: 0 })).toThrow();
  expect(() => store.issue({ ...spec, createdBy: "fail" })).toThrow();
  expect(store.get(inline)).toBeDefined();
  const saved = [store.issue(spec), store.issue(spec)];
  for (const id of saved) {
    const token = store.get(id);
    expect(token).toBeDefined();
    expect(store.get(id)).toBe(token);
    expect(store.get(inline)).toBeDefined();
    expect(store["tokens"].size).toBe(1);
  }
  store.revoke(inline);
  for (const id of saved) expect(store.get(id)).toBeDefined();
  expect(store["tokens"].size).toBe(1);
});

test("FP-24 raw pre blocks are silent and inline code remains spoken", () => {
  const text = spokenText("Start <pre>hidden</pre> next\n<pre><code>hidden\n\nhidden</code></pre>\nend <code>inline</code>");
  expect(text).not.toContain("  ");
  expect(text.replace(/\s+/g, " ")).toBe("Start next end inline");
  expect(spokenText("Intro <pre>hidden</pre> outro")).toBe("Intro outro");
  expect(spokenText("`<pre>literal</pre>`")).toBe("<pre>literal</pre>");
});

test("FP-25 byte caps drop only the incomplete UTF-8 suffix", async () => {
  const content = Buffer.from("A中文").toString("base64");
  const client = new GitHubReadOnlyClient(mockHttp(() => ({ type: "file", encoding: "base64", content })));
  expect(await client.readRepoFile("a/b", "file", { maxBytes: 5 })).toMatchObject({ content: "A中", truncated: true });
});
