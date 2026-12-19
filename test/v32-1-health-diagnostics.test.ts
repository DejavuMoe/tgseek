import { afterEach, describe, expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { healthHints, collectHealthHints, describeHint, dismissHint, hintId, isHintId } from "../src/features/health";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import { freshRepos, TEST_KEY } from "./helpers";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function repos() {
  const value = freshRepos();
  cleanup.push(() => value.db.close());
  return value;
}

function mediaUsage(r: ReturnType<typeof repos>, values: { at: number; ok: boolean; errorClass?: string }[]) {
  for (const value of values) r.usage.record({
    createdAt: value.at, slot: "tts", purpose: "media", providerId: "gemini", modelId: "gemini-3.8-flash-tts",
    ok: value.ok, errorClass: value.errorClass, latencyMs: 1,
  });
}

describe("v0.6.32 actionable health hints", () => {
  test("reports only an existing unmanaged owner tmp directory when sandbox is enabled", () => {
    const r = repos();
    const state = { enabled: true, tmpState: () => "unmanaged_existing" };
    expect(healthHints({ repos: r, sandbox: state })).toContainEqual({ code: "sandbox_tmp_unmanaged" });
    expect(healthHints({ repos: r, sandbox: { ...state, enabled: false } })).not.toContainEqual({ code: "sandbox_tmp_unmanaged" });
    for (const tmpState of ["managed", "missing"]) expect(healthHints({ repos: r, sandbox: { enabled: true, tmpState: () => tmpState } })).not.toContainEqual({ code: "sandbox_tmp_unmanaged" });
    expect(isHintId("sandbox_tmp_unmanaged")).toBe(true);
    expect(describeHint({ code: "sandbox_tmp_unmanaged" })).toContain("System → Sandbox");
  });

  test("deduplicates disabled providers into the configured slot names", () => {
    const r = repos();
    const base = { temperature: 0, maxTokens: 1, timeoutMs: 1000 };
    r.providers.upsert({ id: "off", protocol: "gemini", baseUrl: "https://example.test", apiKey: "k", extraHeaders: {}, enabled: false });
    r.providers.assignSlot({ slot: "chat", providerId: "off", modelId: "chat", ...base });
    r.providers.assignSlot({ slot: "tts", providerId: "off", modelId: "voice", ...base });
    r.providers.upsert({ id: "on", protocol: "gemini", baseUrl: "https://example.test", apiKey: "k", extraHeaders: {}, enabled: true });
    r.providers.assignSlot({ slot: "digest", providerId: "on", modelId: "chat", ...base });
    const hints = healthHints({ repos: r }).filter((hint) => hint.code === "slot_provider_disabled");
    if (hints.length !== 1) throw new Error("disabled=" + JSON.stringify(hints));
    expect(hints[0]).toEqual({ code: "slot_provider_disabled", slots: ["chat", "tts"] });
    expect(hintId(hints[0]!)).toBe("slot_provider_disabled");
    expect(describeHint(hints[0]!)).toContain("chat, tts");
  });

  test("reports only all-failed media rows with at least two known-class failures", () => {
    const r = repos();
    r.providers.upsert({ id: "gemini", protocol: "gemini", baseUrl: "https://example.test", apiKey: "k", extraHeaders: {}, enabled: true });
    r.providers.assignSlot({ slot: "tts", providerId: "gemini", modelId: "gemini-3.8-flash-tts", temperature: 0, maxTokens: 1, timeoutMs: 1000 });
    const now = Date.now();
    mediaUsage(r, [{ at: now - 1000, ok: false, errorClass: "auth" }, { at: now - 500, ok: false, errorClass: "auth" }]);
    const positive = healthHints({ repos: r, now: () => now }).find((hint) => hint.code === "media_slot_failing");
    expect(positive).toEqual({ code: "media_slot_failing", slots: [{ slot: "tts", providerId: "gemini", modelId: "gemini-3.8-flash-tts" }] });
    expect(describeHint(positive!)).toContain("authentication");
    dismissHint(r.settings, hintId(positive!));
    expect(collectHealthHints({ repos: r, now: () => now }).hints.some((hint) => hint.code === "media_slot_failing")).toBe(false);
    const r1 = repos();
    r1.providers.upsert({ id: "gemini", protocol: "gemini", baseUrl: "https://example.test", apiKey: "k", extraHeaders: {}, enabled: true });
    r1.providers.assignSlot({ slot: "tts", providerId: "gemini", modelId: "gemini-3.8-flash-tts", temperature: 0, maxTokens: 1, timeoutMs: 1000 });
    mediaUsage(r1, [{ at: now - 1000, ok: false, errorClass: "auth" }]);
    expect(healthHints({ repos: r1, now: () => now }).some((hint) => hint.code === "media_slot_failing")).toBe(false);
    mediaUsage(r1, [{ at: now - 500, ok: true }]);
    expect(healthHints({ repos: r1, now: () => now }).some((hint) => hint.code === "media_slot_failing")).toBe(false);
  });
});

describe("v0.6.32 Gemini TTS batch expense guard", () => {
  test("skips Gemini TTS by default and probes it only with includeExpensive", async () => {
    const r = repos();
    r.providers.upsert({ id: "gemini", protocol: "gemini", baseUrl: "https://example.test", apiKey: "k", extraHeaders: {}, enabled: true });
    for (const modelId of ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"]) r.providers.upsertModel({ providerId: "gemini", modelId, displayName: modelId, protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "tts" });
    let probes = 0;
    const deps: WebAdminDeps = {
      repos: r, owners: new OwnerDirectory(r.owners), secrets: new SecretsVault(r.secrets, { key: TEST_KEY }), playbooks: new PlaybookRegistry(),
      llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }), listModelInfo: async () => ids.map((id) => ({ id, name: id, type: null, tools: null, free: null, training: null, limitedRegions: false, beta: false, apis: [] })) },
      multimodal: { probe: async () => { probes++; return { ok: true, latencyMs: 1 }; } },
      jobs: { nextRun: () => null, setEnabled: async () => null, runNow: () => true },
    };
    const call = async (input: object) => {
      const url = new URL("/api/providers/gemini/models/probe-batch", "http://localhost");
      const response = await handleAdminApi(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }), url, deps);
      const body = await response.json() as { results?: Array<{ kind: string; mode: string; skippedExpensive?: boolean; reason?: string }>; error?: string };
      if (!body.results) throw new Error("batch=" + response.status + ":" + JSON.stringify(body));
      return body as { results: Array<{ kind: string; mode: string; skippedExpensive?: boolean; reason?: string }> };
    };
    const ids = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"];
    expect((await call({ modelIds: ids, includeExpensive: true })).results.every((result) => result.kind === "tts" && result.mode === "live")).toBe(true);
    expect(probes).toBe(2);
    probes = 0;
    expect((await call({ modelIds: ids })).results).toEqual(ids.map((modelId) => ({ modelId, kind: "tts", ok: true, mode: "presence", latencyMs: expect.any(Number), skippedExpensive: true })));
    expect(probes).toBe(0);
  });
});
