import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import type { ModelSlotName, Provider } from "../src/db/repo/providers";
import {
  candidateReason,
  FALLBACK_NOTICE_INTERVAL_MS,
  type FallbackCandidate,
  type FallbackDeps,
  type FallbackEvent,
  FallbackManager,
  MAX_FALLBACK_PROBES,
  MAX_MANUAL_FALLBACKS,
  type ModelInfo,
  parseModelList,
  rankCandidates,
} from "../src/llm/fallback";
import { LlmRegistry, POLICY_COOLDOWN_MS, type ProbeReport, QUOTA_COOLDOWN_MS, TRANSIENT_COOLDOWN_MS } from "../src/llm/registry";
import { CAPABILITIES } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { freshRepos, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx } from "./helpers";

const price = (input: number, output = input) => ({ text: { input: { price: input }, output: { price: output } } });

/** Trimmed from https://opencode.ai/inference/go/v1/models. */
const OPENCODE_LIST = {
  object: "list",
  data: [
    {
      id: "kimi-k2.6",
      name: "Kimi K2.6",
      type: "chat",
      capabilities: { tools: { supported: true } },
      cost: price(0.6, 2.5),
      api: { "chat-completions": {}, messages: {} },
      go: { monthly_usage: 1, training: false, zdr: true, limited_regions: false },
    },
    {
      id: "iceman-contributor-free",
      name: "Iceman Contributor (free)",
      type: "chat",
      capabilities: { tools: { supported: true } },
      cost: price(0),
      api: { "chat-completions": {} },
      go: { training: true, zdr: false, limited_regions: false },
    },
    {
      id: "beam-contributor",
      name: "Beam Contributor",
      type: "chat",
      capabilities: { tools: { supported: true } },
      cost: price(0),
      api: { "chat-completions": {} },
      go: { training: true, zdr: false, limited_regions: true },
    },
    {
      id: "subq-savant-1.4-free",
      name: "SubQ Savant 1.4 (free)",
      type: "chat",
      status: "beta",
      capabilities: { tools: { supported: true } },
      cost: price(0),
      api: { responses: {} },
      go: { training: false, zdr: true, limited_regions: false },
    },
    { id: "embed-free", type: "embedding", cost: price(0), api: { embeddings: {} } },
    { id: "no-tools-free", type: "chat", capabilities: { tools: { supported: false } }, cost: price(0) },
  ],
};

/** OpenRouter-style listing: decimal-string pricing, supported_parameters, no training flag. */
const OPENROUTER_LIST = {
  data: [
    {
      id: "meta/llama-4:free",
      name: "Llama 4 (free)",
      pricing: { prompt: "0", completion: "0" },
      supported_parameters: ["tools", "temperature"],
      architecture: { output_modalities: ["text"] },
    },
    { id: "paid/model", pricing: { prompt: "0.000001", completion: "0.000002" }, supported_parameters: ["tools"] },
    { id: "fee/model", pricing: { prompt: "0", completion: "0", request: "0.01" }, supported_parameters: ["tools"] },
    { id: "image/free", pricing: { prompt: "0", completion: "0" }, architecture: { output_modalities: ["image"] } },
    { id: "notools/free", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["temperature"] },
  ],
};

function addProvider(repos: Repos, id: string, over: Partial<Provider> = {}): Provider {
  return repos.providers.upsert({
    id,
    protocol: "openai",
    baseUrl: `https://${id}.example/v1`,
    apiKey: `sk-${id}-key-123456`,
    extraHeaders: {},
    enabled: true,
    ...over,
  });
}

const byId = (list: ModelInfo[], id: string) => list.find((m) => m.id === id);

// ---------------------------------------------------------------------------

describe("model list parsing (§5.5)", () => {
  test("reads OpenCode cost, capabilities and go metadata", () => {
    const models = parseModelList(OPENCODE_LIST);
    expect(models.map((m) => m.id)).toEqual(OPENCODE_LIST.data.map((m) => m.id));
    expect(byId(models, "kimi-k2.6")).toMatchObject({ name: "Kimi K2.6", type: "chat", tools: true, free: false, training: false });
    expect(byId(models, "iceman-contributor-free")).toMatchObject({ free: true, training: true, limitedRegions: false, beta: false, apis: ["chat-completions"] });
    expect(byId(models, "beam-contributor")).toMatchObject({ free: true, training: true, limitedRegions: true });
    expect(byId(models, "subq-savant-1.4-free")).toMatchObject({ free: true, training: false, beta: true, apis: ["responses"] });
    expect(byId(models, "embed-free")).toMatchObject({ type: "embedding", free: true, tools: null });
    expect(byId(models, "no-tools-free")?.tools).toBe(false);
  });

  test("reads OpenRouter pricing, including per-request fees", () => {
    const models = parseModelList(OPENROUTER_LIST);
    expect(byId(models, "meta/llama-4:free")).toMatchObject({ type: "chat", tools: true, free: true, training: null, apis: [] });
    expect(byId(models, "paid/model")?.free).toBe(false);
    expect(byId(models, "fee/model")?.free).toBe(false);
    expect(byId(models, "image/free")?.type).toBe("other");
    expect(byId(models, "notools/free")?.tools).toBe(false);
  });

  test("plain listings have unknown pricing; Gemini names lose the models/ prefix", () => {
    expect(parseModelList({ data: [{ id: "gpt-x" }] })[0]).toMatchObject({ id: "gpt-x", free: null, tools: null, type: null, training: null });
    expect(parseModelList({ models: [{ name: "models/gemini-2.5-flash" }] })[0]?.id).toBe("gemini-2.5-flash");
    expect(parseModelList(null)).toEqual([]);
    expect(parseModelList({ data: "nope" })).toEqual([]);
    expect(parseModelList({ data: [42, { id: 7 }, { id: "ok" }] }).map((m) => m.id)).toEqual(["ok"]);
  });
});

describe("candidate ranking (§5.5)", () => {
  const repos = freshRepos();
  const go = addProvider(repos, "opencode-go");
  const router = addProvider(repos, "openrouter");
  const all: FallbackCandidate[] = [
    ...parseModelList(OPENCODE_LIST).map((model) => ({ provider: go, model })),
    ...parseModelList(OPENROUTER_LIST).map((model) => ({ provider: router, model })),
  ];
  const ids = (list: FallbackCandidate[]) => list.map((c) => `${c.provider.id}/${c.model.id}`);

  test("keeps free chat models with tools; non-training first, training last", () => {
    expect(ids(rankCandidates(all, true))).toEqual([
      "opencode-go/subq-savant-1.4-free", // no training, despite a non-native API and beta
      "openrouter/meta/llama-4:free", // training unknown
      "opencode-go/iceman-contributor-free", // training, native, all regions
      "opencode-go/beam-contributor", // training, region-limited
    ]);
  });

  test("without training models only declared non-training ones remain", () => {
    expect(ids(rankCandidates(all, false))).toEqual(["opencode-go/subq-savant-1.4-free"]);
  });

  test("native API, regions and beta break ties in that order, then provider order", () => {
    const model = (id: string, over: Partial<ModelInfo> = {}): ModelInfo => ({
      id,
      name: id,
      type: "chat",
      tools: true,
      free: true,
      training: false,
      limitedRegions: false,
      beta: false,
      apis: [],
      ...over,
    });
    const anthropic = addProvider(repos, "claude-like", { protocol: "anthropic" });
    const list: FallbackCandidate[] = [
      { provider: go, model: model("beta", { beta: true }) },
      { provider: go, model: model("regional", { limitedRegions: true }) },
      { provider: anthropic, model: model("foreign", { apis: ["chat-completions"] }) },
      { provider: anthropic, model: model("native", { apis: ["messages"] }) },
      { provider: go, model: model("unknown-api") },
      // DU-98: a free model whose name says speech or images is no stand-in for chat, even when listed as chat.
      { provider: go, model: model("gpt-4o-mini-tts") },
      { provider: go, model: model("flux-1-schnell") },
    ];
    expect(rankCandidates(list, true).map((c) => c.model.id)).toEqual(["native", "unknown-api", "beta", "regional", "foreign"]);
  });
});

// ---------------------------------------------------------------------------

interface Harness {
  repos: Repos;
  manager: FallbackManager;
  notices: string[];
  probes: string[];
  listed: string[];
  lists: Map<string, ModelInfo[] | Error>;
  passing: Set<string>;
  clock: { t: number };
}

/** `allowTraining` stores that choice as the operator's (the default leaves training models out). */
function harness(over: Partial<FallbackDeps> = {}, opts: { allowTraining?: boolean } = {}): Harness {
  const repos = freshRepos();
  addProvider(repos, "opencode-go");
  if (opts.allowTraining !== undefined) {
    repos.settings.set("llm_fallback", JSON.stringify({ allowTraining: opts.allowTraining, allowTrainingChosen: true }));
  }
  const h: Harness = {
    repos,
    manager: null as unknown as FallbackManager,
    notices: [],
    probes: [],
    listed: [],
    lists: new Map(),
    passing: new Set(),
    clock: { t: 1_000_000 },
  };
  h.lists.set("opencode-go", parseModelList(OPENCODE_LIST));
  h.manager = new FallbackManager({
    repos,
    llm: {
      async listModelInfo(provider) {
        h.listed.push(provider.id);
        const list = h.lists.get(provider.id) ?? [];
        if (list instanceof Error) throw list;
        return list;
      },
      async probe(providerId, modelId): Promise<ProbeReport> {
        const key = `${providerId}/${modelId}`;
        h.probes.push(key);
        const ok = h.passing.has(key);
        return {
          providerId,
          modelId,
          ok,
          steps: [
            { name: "basic_inference", ok: true, latencyMs: 1, detail: "ok" },
            { name: "tool_calling", ok, latencyMs: 1, detail: ok ? "tool call ok" : "model did not call ping_probe" },
          ],
        };
      },
    },
    preferredProviderId: "opencode-go",
    log: silentLog,
    notifyOwner: async (html) => {
      h.notices.push(html);
    },
    now: () => h.clock.t,
    ...over,
  });
  return h;
}

describe("fallback discovery (§5.5)", () => {
  test("probes in rank order and keeps passing models", async () => {
    const h = harness({}, { allowTraining: true });
    h.passing.add("opencode-go/iceman-contributor-free");
    const s = await h.manager.refresh();
    expect(h.probes).toEqual(["opencode-go/subq-savant-1.4-free", "opencode-go/iceman-contributor-free", "opencode-go/beam-contributor"]);
    expect(s).toMatchObject({ mode: "auto", providerId: "opencode-go", modelId: "iceman-contributor-free", training: true, selectedAt: 1_000_000, checkedAt: 1_000_000 });
    expect(s.candidates.map((c) => c.result)).toEqual(["探针未通过（工具调用）：model did not call ping_probe", "探针通过", "探针未通过（工具调用）：model did not call ping_probe"]);
    expect(h.manager.status()).toEqual(s); // persisted
  });

  test("a training model is reported to the owner once, not on every refresh", async () => {
    const h = harness({}, { allowTraining: true });
    h.passing.add("opencode-go/iceman-contributor-free");
    await h.manager.refresh();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("iceman-contributor-free");
    expect(h.notices[0]).toContain("会把请求用于训练");
    h.clock.t += 86_400_000;
    const again = await h.manager.refresh();
    expect(h.notices).toHaveLength(1);
    expect(again.selectedAt).toBe(1_000_000); // unchanged model keeps its selection time
    expect(again.checkedAt).toBe(1_000_000 + 86_400_000);
  });

  test("switching from a non-training to a training model notifies again", async () => {
    const h = harness({}, { allowTraining: true });
    h.passing.add("opencode-go/subq-savant-1.4-free");
    h.passing.add("opencode-go/iceman-contributor-free");
    expect((await h.manager.refresh()).modelId).toBe("subq-savant-1.4-free");
    expect(h.notices).toHaveLength(1); // The training model is already usable as the second backup.
    h.passing.delete("opencode-go/subq-savant-1.4-free");
    expect((await h.manager.refresh()).modelId).toBe("iceman-contributor-free");
    expect(h.notices).toHaveLength(2);
  });

  test("the seed provider is scanned first and a failing list does not stop the scan", async () => {
    const h = harness();
    addProvider(h.repos, "aaa-router");
    addProvider(h.repos, "disabled", { enabled: false });
    h.lists.set("aaa-router", new Error("HTTP 500"));
    h.passing.add("opencode-go/subq-savant-1.4-free");
    const s = await h.manager.refresh();
    expect(h.listed).toEqual(["opencode-go", "aaa-router"]);
    expect(s.modelId).toBe("subq-savant-1.4-free");
    expect(s.note).toContain("aaa-router：HTTP 500");
  });

  test("allowTraining=false skips training models and is remembered", async () => {
    const h = harness();
    h.passing.add("opencode-go/iceman-contributor-free");
    const s = await h.manager.refresh({ force: true, allowTraining: false });
    expect(h.probes).toEqual(["opencode-go/subq-savant-1.4-free"]);
    expect(s.allowTraining).toBe(false);
    expect(s.providerId).toBeNull();
    h.probes.length = 0;
    await h.manager.refresh();
    expect(h.probes).toEqual(["opencode-go/subq-savant-1.4-free"]);
  });

  test("training models are left out by default", async () => {
    const h = harness();
    h.passing.add("opencode-go/iceman-contributor-free");
    const s = await h.manager.refresh();
    expect(h.probes).toEqual(["opencode-go/subq-savant-1.4-free"]);
    expect(s).toMatchObject({ allowTraining: false, allowTrainingChosen: false, providerId: null, backups: [] });
    expect(h.notices.join("\n")).not.toContain("iceman-contributor-free");
  });

  test("a stored true without the choice marker is the old default; false and explicit choices are kept", async () => {
    const h = harness();
    const store = (state: object) => h.repos.settings.set("llm_fallback", JSON.stringify({ mode: "auto", ...state }));
    store({ allowTraining: true });
    expect(h.manager.status()).toMatchObject({ allowTraining: false, allowTrainingChosen: false });
    store({ allowTraining: false });
    expect(h.manager.status()).toMatchObject({ allowTraining: false, allowTrainingChosen: true });
    store({ allowTraining: true, allowTrainingChosen: true });
    expect(h.manager.status()).toMatchObject({ allowTraining: true, allowTrainingChosen: true });

    store({ allowTraining: true });
    h.passing.add("opencode-go/iceman-contributor-free");
    expect(await h.manager.refresh({ allowTraining: true })).toMatchObject({ allowTraining: true, allowTrainingChosen: true, modelId: "iceman-contributor-free" });
    expect(h.manager.status()).toMatchObject({ allowTraining: true, allowTrainingChosen: true });
    // Switching to auto without a value keeps the choice; a value replaces it.
    expect(h.manager.setAuto()).toMatchObject({ allowTraining: true, allowTrainingChosen: true });
    await h.manager.refresh();
    expect(h.manager.setAuto(false)).toMatchObject({ allowTraining: false, allowTrainingChosen: true });
    await h.manager.refresh();
  });

  test("at most MAX_FALLBACK_PROBES candidates are probed per run", async () => {
    const h = harness();
    const many = Array.from({ length: MAX_FALLBACK_PROBES + 3 }, (_, i) => ({ ...parseModelList(OPENCODE_LIST)[1]!, id: `free-${i}`, training: false }));
    h.lists.set("opencode-go", many);
    await h.manager.refresh();
    expect(h.probes).toHaveLength(MAX_FALLBACK_PROBES);
  });

  test("collects three distinct passing models in rank order", async () => {
    const h = harness();
    const models = Array.from({ length: 5 }, (_, i) => ({ ...parseModelList(OPENCODE_LIST)[1]!, id: `free-${i}`, training: false }));
    h.lists.set("opencode-go", [models[0]!, ...models]);
    for (const model of models) h.passing.add(`opencode-go/${model.id}`);
    const state = await h.manager.refresh();
    expect(h.probes).toEqual(["opencode-go/free-0", "opencode-go/free-1", "opencode-go/free-2"]);
    expect(state.backups.map((backup) => backup.modelId)).toEqual(["free-0", "free-1", "free-2"]);
    expect(state.modelId).toBe("free-0");
    h.passing.clear();
    expect((await h.manager.refresh()).backups).toEqual(state.backups);
  });

  test("strict training policy removes previously selected risky backups", async () => {
    const h = harness({}, { allowTraining: true });
    h.passing.add("opencode-go/iceman-contributor-free");
    expect((await h.manager.refresh()).backups).toHaveLength(1);
    const state = await h.manager.refresh({ force: true, allowTraining: false });
    expect(state.backups).toEqual([]);
    expect(state.modelId).toBeNull();
  });

  test("keeps the previous fallback when nothing passes, without nagging", async () => {
    const h = harness();
    h.passing.add("opencode-go/subq-savant-1.4-free");
    await h.manager.refresh();
    h.passing.clear();
    const s = await h.manager.refresh();
    expect(s.modelId).toBe("subq-savant-1.4-free");
    expect(s.note).toContain("保留上一次的保底模型");
    expect(h.notices).toEqual([]);
  });

  test("tells the owner when no fallback exists at all, once per distinct reason", async () => {
    const h = harness({}, { allowTraining: true });
    h.lists.set("opencode-go", []);
    await h.manager.refresh();
    await h.manager.refresh();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain("没有发现免费的对话模型");
    h.lists.set("opencode-go", parseModelList(OPENCODE_LIST));
    await h.manager.refresh();
    expect(h.notices).toHaveLength(2);
    expect(h.notices[1]).toContain("都没有通过探针");
    // Each candidate gets a readable reason, so the owner can tell a broken model from a setting.
    expect(h.notices[1]).toContain("<code>opencode-go/subq-savant-1.4-free</code>：工具调用测试没通过");
    expect(h.notices[1]).toContain("<code>opencode-go/beam-contributor</code>");
  });

  test("candidate reasons name account-level training refusals and the failing step", () => {
    // A reason is worded from the probe's own data (failed step, its detail), never parsed back out of the stored text.
    const trains = 'upstream HTTP 400: Every provider serving this model trains on request data. Turn on "Allow paid endpoints that train on request data" to use it.';
    expect(candidateReason({ result: `探针未通过（基础推理）：${trains}`, step: "basic_inference", detail: trains })).toContain("隐私设置不允许使用");
    const invalid = "upstream HTTP 400: Upstream request failed: [validation_error] input/3/output: must be string";
    expect(candidateReason({ result: `探针未通过（工具调用）：${invalid}`, step: "tool_calling", detail: invalid })).toBe("工具调用测试没通过（上游 HTTP 400）");
    expect(candidateReason({ result: "探针未通过（基础推理）：network error: timed out", step: "basic_inference", detail: "network error: timed out" })).toBe(
      "基础推理测试没通过",
    );
    expect(candidateReason({ result: "探针出错：boom", error: "boom" })).toBe("探针出错：boom");
    // The same data, worded for an English reader.
    expect(candidateReason({ result: "", step: "basic_inference", detail: trains }, "en")).toContain("privacy settings of the provider account");
    expect(candidateReason({ result: "", step: "tool_calling", detail: invalid }, "en")).toBe("The tool calling test failed (upstream HTTP 400)");
    expect(candidateReason({ result: "", error: "boom" }, "en")).toBe("Probe error: boom");
  });

  test("owner notices are worded in each owner chat's locale; the stored note in the default one", async () => {
    const worded: Array<{ zh: string; en: string }> = [];
    const h = harness({ notifyOwners: async (compose) => { worded.push({ zh: compose("zh-CN"), en: compose("en") }); } }, { allowTraining: true });
    await h.manager.refresh();
    // The per-chat sender wins over the single-text one.
    expect(h.notices).toEqual([]);
    expect(worded).toHaveLength(1);
    expect(worded[0]!.en).toContain("⚠️ No usable free fallback model was found: None of the 3 free candidates passed the probe.");
    expect(worded[0]!.en).toContain("<code>opencode-go/subq-savant-1.4-free</code>: The tool calling test failed");
    expect(worded[0]!.en).toContain("You can name a fallback model to me in a private chat.");
    expect(worded[0]!.zh).toContain("<code>opencode-go/subq-savant-1.4-free</code>：工具调用测试没通过");
    expect(h.manager.status().note).toBe("3 个免费候选都没有通过探针");

    h.manager.reportFallbackUsed({
      slot: "chat", from: { providerId: "opencode-go", modelId: "kimi-k2.6" }, to: { providerId: "opencode-go", modelId: "glm-5" }, reason: "HTTP 429",
    });
    await Bun.sleep(0);
    expect(worded[1]!.en).toBe(
      "🛟 The primary model <code>opencode-go/kimi-k2.6</code> is unavailable for now (HTTP 429); requests of the chat slot switched to the fallback model <code>opencode-go/glm-5</code>.\n"
        + "The primary model is retried automatically after a cooldown; no further reminder for 6 hours.",
    );
    expect(worded[1]!.zh).toContain("🛟 主模型 <code>opencode-go/kimi-k2.6</code> 暂时不可用（HTTP 429）");
  });

  test("concurrent refreshes share one run", async () => {
    const h = harness();
    h.passing.add("opencode-go/subq-savant-1.4-free");
    const [a, b] = await Promise.all([h.manager.refresh(), h.manager.refresh()]);
    expect(a).toBe(b);
    expect(h.listed).toEqual(["opencode-go"]);
  });

  test("a pinned or disabled fallback is left alone unless forced", async () => {
    const h = harness();
    h.passing.add("opencode-go/kimi-k2.6");
    h.passing.add("opencode-go/subq-savant-1.4-free");
    const pinned = await h.manager.pin("opencode-go", "kimi-k2.6");
    expect(pinned.probe?.ok).toBe(true);
    expect(pinned.state).toMatchObject({ mode: "manual", modelId: "kimi-k2.6" });
    h.probes.length = 0;
    expect((await h.manager.refresh()).modelId).toBe("kimi-k2.6");
    expect(h.probes).toEqual([]);

    expect(h.manager.disable().mode).toBe("off");
    expect((await h.manager.refresh()).mode).toBe("off");
    expect(h.listed).toEqual([]);

    const forced = await h.manager.refresh({ force: true });
    expect(forced).toMatchObject({ mode: "auto", modelId: "subq-savant-1.4-free" });
  });

  test("pin refuses unknown or disabled providers and models that fail the probe", async () => {
    const h = harness();
    addProvider(h.repos, "off", { enabled: false });
    await expect(h.manager.pin("nope", "m")).rejects.toThrow("does not exist");
    await expect(h.manager.pin("off", "m")).rejects.toThrow("is disabled");
    const failed = await h.manager.pin("opencode-go", "kimi-k2.6");
    expect(failed.probe?.ok).toBe(false);
    expect(h.manager.status().providerId).toBeNull();
    const skipped = await h.manager.pin("opencode-go", "kimi-k2.6", { skipProbe: true });
    expect(skipped.probe).toBeUndefined();
    expect(skipped.state.modelId).toBe("kimi-k2.6");
  });

  test("an ordered manual chain probes each new model once; reordering and removing need no probe", async () => {
    const h = harness();
    const target = (modelId: string) => ({ providerId: "opencode-go", modelId });
    const order = () => h.manager.status().backups.map((backup) => backup.modelId);
    for (const id of ["kimi-k2.6", "beam-contributor", "subq-savant-1.4-free", "iceman-contributor-free"]) h.passing.add("opencode-go/" + id);

    const first = await h.manager.setChain([target("kimi-k2.6"), target("beam-contributor"), target("subq-savant-1.4-free")]);
    expect(first.failed).toBeUndefined();
    expect(h.probes.sort()).toEqual(["opencode-go/beam-contributor", "opencode-go/kimi-k2.6", "opencode-go/subq-savant-1.4-free"]);
    expect(first.state).toMatchObject({ mode: "manual", providerId: "opencode-go", modelId: "kimi-k2.6", note: "主人手动指定" });
    expect(order()).toEqual(["kimi-k2.6", "beam-contributor", "subq-savant-1.4-free"]);

    // Reorder and remove: the remaining models are already pinned.
    h.probes.length = 0;
    await h.manager.setChain([target("subq-savant-1.4-free"), target("kimi-k2.6")]);
    expect(h.probes).toEqual([]);
    expect(order()).toEqual(["subq-savant-1.4-free", "kimi-k2.6"]);
    expect(h.manager.status().modelId).toBe("subq-savant-1.4-free");

    // Adding one probes only that one.
    await h.manager.setChain([target("subq-savant-1.4-free"), target("kimi-k2.6"), target("iceman-contributor-free")]);
    expect(h.probes).toEqual(["opencode-go/iceman-contributor-free"]);

    // A new model that fails its probe leaves the chain as it was and is named.
    h.probes.length = 0;
    const refused = await h.manager.setChain([target("kimi-k2.6"), target("meta-unknown"), target("other-unknown")]);
    expect(refused.failed).toMatchObject({ providerId: "opencode-go", modelId: "meta-unknown", probe: { ok: false } });
    expect(h.probes.sort()).toEqual(["opencode-go/meta-unknown", "opencode-go/other-unknown"]);
    expect(order()).toEqual(["subq-savant-1.4-free", "kimi-k2.6", "iceman-contributor-free"]);

    // A probe that throws counts as a failed probe, not as a crash.
    const throwing = harness({ llm: { listModelInfo: async () => [], probe: async () => { throw new Error("socket hang up"); } } });
    const thrown = await throwing.manager.setChain([target("kimi-k2.6")]);
    expect(thrown.failed?.probe.steps[0]).toMatchObject({ ok: false, detail: "socket hang up" });
    expect(throwing.manager.status().mode).toBe("auto");

    // Automatic discovery leaves a pinned chain alone.
    h.probes.length = 0;
    expect((await h.manager.refresh()).backups.map((backup) => backup.modelId)).toEqual(["subq-savant-1.4-free", "kimi-k2.6", "iceman-contributor-free"]);
    expect(h.probes).toEqual([]);
  });

  test("a manual chain holds up to five distinct models of enabled providers", async () => {
    const h = harness();
    addProvider(h.repos, "off", { enabled: false });
    const chain = Array.from({ length: MAX_MANUAL_FALLBACKS }, (_, index) => ({ providerId: "opencode-go", modelId: "m" + index }));
    for (const item of chain) h.passing.add("opencode-go/" + item.modelId);
    await expect(h.manager.setChain([])).rejects.toThrow("at least one model");
    await expect(h.manager.setChain([...chain, { providerId: "opencode-go", modelId: "m9" }])).rejects.toThrow("at most 5 models");
    await expect(h.manager.setChain([chain[0]!, chain[0]!])).rejects.toThrow("more than once");
    await expect(h.manager.setChain([chain[0]!, { providerId: "ghost", modelId: "x" }])).rejects.toThrow("does not exist");
    await expect(h.manager.setChain([{ providerId: "off", modelId: "x" }])).rejects.toThrow("is disabled");
    expect(h.probes).toEqual([]);
    expect(h.manager.status().mode).toBe("auto");

    await h.manager.setChain(chain);
    // All five survive a reload of the stored state (auto discovery still keeps three).
    expect(h.manager.status().backups.map((backup) => backup.modelId)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    // `pin` replaces the whole chain with one model and always probes it.
    h.probes.length = 0;
    await h.manager.pin("opencode-go", "m3");
    expect(h.probes).toEqual(["opencode-go/m3"]);
    expect(h.manager.status().backups).toEqual([{ providerId: "opencode-go", modelId: "m3", training: null }]);
  });

  test("pinning keeps the training policy, and what discovery knew about a model", async () => {
    const h = harness({}, { allowTraining: true });
    h.passing.add("opencode-go/iceman-contributor-free");
    await h.manager.refresh();
    expect(h.manager.status().backups).toEqual([{ providerId: "opencode-go", modelId: "iceman-contributor-free", training: true }]);
    h.passing.add("opencode-go/kimi-k2.6");
    const { state } = await h.manager.setChain([{ providerId: "opencode-go", modelId: "kimi-k2.6" }, { providerId: "opencode-go", modelId: "iceman-contributor-free" }]);
    expect(state).toMatchObject({ mode: "manual", allowTraining: true, allowTrainingChosen: true });
    expect(state.backups).toEqual([
      { providerId: "opencode-go", modelId: "kimi-k2.6", training: null },
      { providerId: "opencode-go", modelId: "iceman-contributor-free", training: true },
    ]);
  });

  test("failover notices are throttled per primary model", () => {
    const h = harness();
    const event = (modelId: string): FallbackEvent => ({
      slot: "chat",
      from: { providerId: "opencode-go", modelId },
      to: { providerId: "opencode-go", modelId: "subq-savant-1.4-free" },
      reason: "HTTP 429",
      status: 429,
    });
    h.manager.reportFallbackUsed(event("kimi-k2.6"));
    h.manager.reportFallbackUsed(event("kimi-k2.6"));
    h.manager.reportFallbackUsed(event("glm-5"));
    expect(h.notices).toHaveLength(2);
    expect(h.notices[0]).toContain("opencode-go/kimi-k2.6");
    expect(h.notices[0]).toContain("HTTP 429");
    h.clock.t += FALLBACK_NOTICE_INTERVAL_MS;
    h.manager.reportFallbackUsed(event("kimi-k2.6"));
    expect(h.notices).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Registry failover against a local mock server

let server: ReturnType<typeof Bun.serve>;
/** Model ids in the order the mock received them. */
const hits: string[] = [];
const failures = new Map<string, number>();
/** The error text of a failing model, when the default will not do. */
const messages = new Map<string, string>();
const retryAfter = new Map<string, string>();
/** While set, the mock answers only after it resolves. */
let held: Promise<void> | null = null;
let catalogSize = 0;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname === "/v1/models") {
        return Response.json({ data: Array.from({ length: catalogSize }, (_, i) => ({ id: "model-" + i })) });
      }
      const body = (await req.json()) as { model: string; tools?: unknown[]; messages: { role: string }[] };
      if (body.model === "probe-ok" && body.tools && body.messages.at(-1)?.role === "user") {
        const call = { id: "ping", type: "function", function: { name: "ping_probe", arguments: "{}" } };
        return Response.json({ choices: [{ message: { tool_calls: [call] }, finish_reason: "tool_calls" }] });
      }
      hits.push(body.model);
      // What the mock answers is decided when the request arrives, also when the answer is held back.
      const status = failures.get(body.model);
      const wait = retryAfter.get(body.model);
      await held;
      if (status) {
        return Response.json({ error: { message: messages.get(body.model) ?? `mock failure for ${body.model}` } }, { status, headers: wait ? { "retry-after": wait } : {} });
      }
      return Response.json({ choices: [{ message: { content: `reply from ${body.model}` }, finish_reason: "stop" }] });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

async function registrySetup() {
  catalogSize = 0;
  hits.length = 0;
  failures.clear();
  messages.clear();
  retryAfter.clear();
  const repos = freshRepos();
  const baseUrl = `http://localhost:${server.port}/v1`;
  addProvider(repos, "main", { baseUrl });
  addProvider(repos, "free", { baseUrl });
  repos.providers.assignSlot({ slot: "chat", providerId: "main", modelId: "primary", temperature: 0.5, maxTokens: 100, timeoutMs: 5000 });
  const clock = { t: 5_000_000 };
  const registry = new LlmRegistry(repos, silentLog, () => clock.t);
  const events: FallbackEvent[] = [];
  registry.onFallback = (e) => events.push(e);
  const manager = new FallbackManager({
    repos,
    llm: registry,
    preferredProviderId: "main",
    log: silentLog,
    notifyOwner: async () => {},
    now: () => clock.t,
  });
  await manager.pin("free", "freebie", { skipProbe: true });
  const ask = (signal?: AbortSignal) =>
    registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }], abortSignal: signal });
  return { repos, registry, manager, events, clock, ask };
}

describe("registry failover (§5.5)", () => {
  test("a quota error moves the request to the fallback and cools the primary down", async () => {
    const { registry, events, clock, ask } = await registrySetup();
    failures.set("primary", 429);
    expect((await ask()).text).toBe("reply from freebie");
    expect(hits).toEqual(["primary", "freebie"]);
    expect(events).toEqual([
      { slot: "chat", from: { providerId: "main", modelId: "primary" }, to: { providerId: "free", modelId: "freebie" }, reason: "HTTP 429", status: 429 },
    ]);
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: clock.t + QUOTA_COOLDOWN_MS, reason: "rate-limit" }]);

    // While cooling down the fallback is asked first; the primary stays untouched.
    hits.length = 0;
    expect((await ask()).text).toBe("reply from freebie");
    expect(hits).toEqual(["freebie"]);
    expect(events).toHaveLength(1);

    // After the cooldown the primary is tried again and recovers.
    failures.clear();
    clock.t += QUOTA_COOLDOWN_MS;
    hits.length = 0;
    expect((await ask()).text).toBe("reply from primary");
    expect(hits).toEqual(["primary"]);
  });

  test("cascades through the ordered backups while recording each attempt", async () => {
    const { repos, registry, manager, ask } = await registrySetup();
    const backups = ["freebie", "second", "third"].map((modelId) => ({ providerId: "free", modelId, training: false }));
    repos.settings.set("llm_fallback", JSON.stringify({ ...manager.status(), mode: "auto", backups }));
    failures.set("primary", 429);
    failures.set("freebie", 400);
    failures.set("second", 429);
    expect((await ask()).text).toBe("reply from third");
    expect(hits).toEqual(["primary", "freebie", "second", "third"]);
    hits.length = 0;
    expect((await ask()).text).toBe("reply from third");
    // A model that refused over quota rests; one that only refused this request (400) is asked again.
    expect(hits).toEqual(["freebie", "third"]);
    expect(repos.usage.summarize(0)).toMatchObject({ calls: 6, failures: 4, fallbackCalls: 5 });
    expect(registry.clearCooldown("free")).toBe(1);
    expect(registry.clearCooldown("main")).toBe(1);
    expect(registry.cooldowns()).toEqual([]);
    await ask();
    expect(registry.clearCooldown()).toBe(2);
  });

  test("an older request that succeeds does not lift a rest a newer refusal set", async () => {
    const { registry, clock, ask } = await registrySetup();
    let release!: () => void;
    held = new Promise<void>((r) => (release = r));
    const slow = ask(); // reaches the primary and waits there
    while (hits.length < 1) await Bun.sleep(5);
    held = null;
    failures.set("primary", 429);
    retryAfter.set("primary", "7200");
    expect((await ask()).text).toBe("reply from freebie");
    release();
    expect((await slow).text).toBe("reply from primary");
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: clock.t + 7_230_000, reason: "rate-limit" }]);
  });

  test("a model without a backup of its own shares the record with the slots that have one", async () => {
    const { repos, registry, manager, clock, ask } = await registrySetup();
    repos.settings.set("llm_fallback", JSON.stringify({ ...manager.status(), mode: "off", backups: [] }));
    failures.set("primary", 429);
    retryAfter.set("primary", "7200");
    await expect(ask()).rejects.toThrow("429");
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: clock.t + 7_230_000, reason: "rate-limit" }]);
    // Alone, it is still asked: a request is never refused unsent.
    failures.clear();
    expect((await ask()).text).toBe("reply from primary");
    expect(registry.cooldowns()).toEqual([]);
  });

  test("a wait named with a retryable status is not hidden by the HTTP layer's own retry", async () => {
    const { registry, clock, ask } = await registrySetup();
    failures.set("primary", 503);
    retryAfter.set("primary", "7200");
    expect((await ask()).text).toBe("reply from freebie");
    expect(hits).toEqual(["primary", "freebie"]);
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: clock.t + 7_230_000, reason: "server" }]);
  });

  test("the model named as answering is the one the request goes to", async () => {
    const { repos, registry, manager, ask } = await registrySetup();
    const backups = ["freebie", "second"].map((modelId) => ({ providerId: "free", modelId, training: false }));
    repos.settings.set("llm_fallback", JSON.stringify({ ...manager.status(), mode: "auto", backups }));
    failures.set("primary", 429);
    retryAfter.set("primary", "7200");
    failures.set("freebie", 429);
    retryAfter.set("freebie", "7200");
    expect((await ask()).text).toBe("reply from second");
    expect(registry.answering("chat")?.modelId).toBe("second");
    expect(registry.describeSlot("chat")).toContain("second");
  });

  test("a wait the provider names is kept: the model is not asked again before it", async () => {
    const { registry, clock, ask } = await registrySetup();
    failures.set("primary", 429);
    messages.set("primary", "Usage limit reached (5-hour, resets in 2h 18m). Turn on Use balance to keep going.");
    expect((await ask()).text).toBe("reply from freebie");
    const until = clock.t + (2 * 60 + 18) * 60_000 + 30_000;
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until, reason: "rate-limit" }]);
    // Hours inside the window, a failing fallback does not send the request back to the primary.
    clock.t += 2 * 3_600_000;
    failures.set("freebie", 503);
    hits.length = 0;
    await expect(ask()).rejects.toThrow("503");
    expect(hits).toEqual(["freebie", "freebie"]);
    // The fallback recovers; the primary is asked again only once its stated wait is over.
    hits.length = 0;
    clock.t += 5 * 60_000;
    failures.delete("freebie");
    expect((await ask()).text).toBe("reply from freebie");
    clock.t = until;
    failures.delete("primary");
    hits.length = 0;
    expect((await ask()).text).toBe("reply from primary");
    expect(hits).toEqual(["primary"]);
  });

  test("a Retry-After header sets the rest", async () => {
    const { registry, clock, ask } = await registrySetup();
    failures.set("primary", 429);
    retryAfter.set("primary", "3600");
    await ask();
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: clock.t + 3_600_000 + 30_000, reason: "rate-limit" }]);
  });

  test("a fallback the provider account may not use rests for hours, and such a primary fails over", async () => {
    const { registry, clock, ask } = await registrySetup();
    const refusal = "Every provider serving this model trains on request data. An owner can allow it in the privacy settings.";
    failures.set("primary", 429);
    failures.set("freebie", 400);
    messages.set("freebie", refusal);
    await expect(ask()).rejects.toThrow("trains on request data");
    expect(registry.cooldowns()).toContainEqual({ target: "free/freebie", until: clock.t + POLICY_COOLDOWN_MS, reason: "refusal" });
    registry.clearCooldown();
    failures.clear();
    failures.set("primary", 400);
    messages.set("primary", refusal);
    expect((await ask()).text).toBe("reply from freebie");
  });

  test("requests walk a pinned manual chain in its order", async () => {
    const { repos, registry, manager, ask } = await registrySetup();
    await manager.setChain(["third", "freebie", "second"].map((modelId) => ({ providerId: "free", modelId })), { skipProbe: true });
    expect(registry.resolveFallbacks(registry.resolve("chat")).map((target) => target.modelId)).toEqual(["third", "freebie", "second"]);
    failures.set("primary", 429);
    failures.set("third", 429);
    expect((await ask()).text).toBe("reply from freebie");
    expect(hits).toEqual(["primary", "third", "freebie"]);
    expect(repos.usage.summarize(0)).toMatchObject({ calls: 3, failures: 2, fallbackCalls: 2 });
  });

  test("loads legacy settings and skips disabled and duplicate targets", async () => {
    const { repos, registry, manager } = await registrySetup();
    const { backups: _backups, ...legacy } = manager.status();
    repos.settings.set("llm_fallback", JSON.stringify(legacy));
    expect(registry.resolveFallbacks(registry.resolve("chat")).map((target) => target.modelId)).toEqual(["freebie"]);
    addProvider(repos, "disabled", { enabled: false });
    repos.settings.set("llm_fallback", JSON.stringify({ ...legacy, mode: "auto", backups: [
      { providerId: "disabled", modelId: "hidden", training: false },
      { providerId: "free", modelId: "freebie", training: false },
      { providerId: "free", modelId: "freebie", training: false },
    ] }));
    expect(registry.resolveFallbacks(registry.resolve("chat")).map((target) => target.modelId)).toEqual(["freebie"]);
  });

  test("an automatic training backup is skipped unless the operator allowed training models", async () => {
    const { repos, registry } = await registrySetup();
    const backups = [{ providerId: "free", modelId: "trainer", training: true }, { providerId: "free", modelId: "freebie", training: false }];
    const chain = () => registry.resolveFallbacks(registry.resolve("chat")).map((target) => target.modelId);
    repos.settings.set("llm_fallback", JSON.stringify({ mode: "auto", allowTraining: true, backups }));
    expect(chain()).toEqual(["freebie"]);
    repos.settings.set("llm_fallback", JSON.stringify({ mode: "auto", allowTraining: true, allowTrainingChosen: true, backups }));
    expect(chain()).toEqual(["trainer", "freebie"]);
    // A model the owner pinned is their choice, whatever it does with requests.
    repos.settings.set("llm_fallback", JSON.stringify({ mode: "manual", backups: backups.slice(0, 1) }));
    expect(chain()).toEqual(["trainer"]);
  });

  test("updating a provider clears its cooldown immediately", async () => {
    const { repos, registry, ask } = await registrySetup();
    failures.set("primary", 429);
    await ask();
    expect(registry.cooldowns()).toHaveLength(1);
    const services = makeServices(repos, makePort(repos).port, { llm: registry });
    const out = await createToolExecutor(silentLog).execute({
      id: "t", name: "sys_provider_upsert", argumentsJson: JSON.stringify({ id: "main", apiKey: "replacement-test-key" }),
    }, toolCtx(services));
    expect(out.isError).toBe(false);
    expect(registry.cooldowns()).toEqual([]);
    failures.clear();
    expect((await ask()).text).toBe("reply from primary");
  });

  test("other server errors cool down briefly", async () => {
    const { registry, clock, ask } = await registrySetup();
    failures.set("primary", 500);
    expect((await ask()).text).toBe("reply from freebie");
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: clock.t + TRANSIENT_COOLDOWN_MS, reason: "server" }]);
  });

  test("a primary that times out during HTTP retry backoff still fails over", async () => {
    const { repos, ask } = await registrySetup();
    repos.providers.assignSlot({ ...repos.providers.getSlot("chat")!, timeoutMs: 100 });
    failures.set("primary", 503);
    expect((await ask()).text).toBe("reply from freebie");
    expect(hits).toEqual(["primary", "freebie"]);
  });

  test("the primary is the last resort while cooling down, and success clears the cooldown", async () => {
    const { registry, clock, ask } = await registrySetup();
    failures.set("primary", 429);
    await ask();
    failures.set("freebie", 503);
    failures.delete("primary");
    hits.length = 0;
    expect((await ask()).text).toBe("reply from primary");
    expect(hits).toEqual(["freebie", "freebie", "primary"]); // 503 is retried once by the HTTP layer
    expect(registry.cooldowns()).toEqual([{ target: "free/freebie", until: clock.t + TRANSIENT_COOLDOWN_MS, reason: "server" }]);
  });

  test("request-shaped errors are not retried on the fallback", async () => {
    const { events, ask } = await registrySetup();
    failures.set("primary", 400);
    await expect(ask()).rejects.toThrow("HTTP 400");
    expect(hits).toEqual(["primary"]);
    expect(events).toEqual([]);
  });

  test("a caller that gave up does not fail over", async () => {
    const { ask } = await registrySetup();
    const ac = new AbortController();
    ac.abort(new Error("shutdown"));
    await expect(ask(ac.signal)).rejects.toThrow();
    expect(hits).not.toContain("freebie");
  });

  test("both failing surfaces the fallback's error", async () => {
    const { ask } = await registrySetup();
    failures.set("primary", 401);
    failures.set("freebie", 402);
    await expect(ask()).rejects.toThrow("HTTP 402");
  });

  test("no fallback when it is off, disabled or the same model as the primary", async () => {
    const { repos, registry, manager, ask } = await registrySetup();
    const primary = registry.resolve("chat");
    expect(registry.resolveFallback(primary)?.modelId).toBe("freebie");
    expect(registry.resolveFallback(primary)?.maxTokens).toBe(100); // slot settings carry over

    await manager.pin("main", "primary", { skipProbe: true });
    expect(registry.resolveFallback(primary)).toBeNull();

    await manager.pin("free", "freebie", { skipProbe: true });
    addProvider(repos, "free", { baseUrl: primary.provider.baseUrl, enabled: false });
    expect(registry.resolveFallback(primary)).toBeNull();

    addProvider(repos, "free", { baseUrl: primary.provider.baseUrl });
    manager.disable();
    expect(registry.resolveFallback(primary)).toBeNull();
    failures.set("primary", 429);
    await expect(ask()).rejects.toThrow("HTTP 429");
    expect(hits).toEqual(["primary"]);
  });
});

describe("slot fallbacks", () => {
  test("digest and planner use the chat model while unset; other slots still fail and availability stays strict", async () => {
    const { repos, registry } = await registrySetup();
    const ask = (slot: ModelSlotName) => registry.generate({ purpose: "chat", slot, sessionKey: "s", messages: [{ role: "user", content: "hi" }] });
    expect((await ask("digest")).text).toBe("reply from primary");
    expect((await ask("planner")).text).toBe("reply from primary");
    await expect(ask("guard")).rejects.toThrow('model slot "guard" is not configured');
    expect(registry.describeSlot("digest")).toBeNull();
    expect(() => registry.resolve("planner")).toThrow("not configured");
    repos.providers.assignSlot({ slot: "digest", providerId: "free", modelId: "summarizer", temperature: 0.3, maxTokens: 100, timeoutMs: 5000 });
    hits.length = 0;
    expect((await ask("digest")).text).toBe("reply from summarizer");
    expect(hits).toEqual(["summarizer"]);
  });
});

// ---------------------------------------------------------------------------

describe("sys_fallback_manage tool", () => {
  function setup() {
    const h = harness({}, { allowTraining: true });
    const repos = h.repos;
    const { port } = makePort(repos);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, {
      fallback: h.manager,
      llm: new LlmRegistry(repos, silentLog, () => h.clock.t),
    });
    const ctx = (callerId: string, scopeKey?: string): ToolContext =>
      toolCtx(services, { callerId, scopeKey, caps: CAPABILITIES, isOwner: callerId === OWNER_ID });
    const run = async (args: Record<string, unknown>, c = ctx(OWNER_ID)) => {
      const out = await executor.execute({ id: "t", name: "sys_fallback_manage", argumentsJson: JSON.stringify(args) }, c);
      return { ...out, json: out.isError ? null : (JSON.parse(out.content) as Record<string, unknown>) };
    };
    return { h, run, ctx };
  }

  test("status, refresh, set and off", async () => {
    const { h, run } = setup();
    const status = await run({ action: "status" });
    expect(status.json).toMatchObject({ mode: "auto", model: null, primariesCoolingDown: [] });

    h.passing.add("opencode-go/iceman-contributor-free");
    const refreshed = await run({ action: "refresh" });
    expect(refreshed.json).toMatchObject({ mode: "auto", model: "opencode-go/iceman-contributor-free", usesRequestsForTraining: true });

    const missing = await run({ action: "set", providerId: "opencode-go" });
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("providerId and modelId, or models");

    const failed = await run({ action: "set", providerId: "opencode-go", modelId: "kimi-k2.6" });
    expect(failed.json).toMatchObject({ ok: false });
    const unknown = await run({ action: "set", providerId: "ghost", modelId: "x" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toContain("does not exist");

    h.passing.add("opencode-go/kimi-k2.6");
    const set = await run({ action: "set", providerId: "opencode-go", modelId: "kimi-k2.6" });
    expect(set.json).toMatchObject({ ok: true, fallback: { mode: "manual", model: "opencode-go/kimi-k2.6" } });

    // An ordered chain: only the models not pinned yet are probed.
    h.passing.add("opencode-go/beam-contributor");
    h.probes.length = 0;
    const chain = await run({ action: "set", models: [{ providerId: "opencode-go", modelId: "beam-contributor" }, { providerId: "opencode-go", modelId: "kimi-k2.6" }] });
    expect(chain.json).toMatchObject({ ok: true, fallback: { mode: "manual", model: "opencode-go/beam-contributor", backups: [{ modelId: "beam-contributor" }, { modelId: "kimi-k2.6" }] } });
    expect(h.probes).toEqual(["opencode-go/beam-contributor"]);
    const refusedChain = await run({ action: "set", models: [{ providerId: "opencode-go", modelId: "kimi-k2.6" }, { providerId: "opencode-go", modelId: "subq-savant-1.4-free" }] });
    expect(refusedChain.json).toMatchObject({ ok: false, reason: expect.stringContaining("opencode-go/subq-savant-1.4-free") });
    expect(h.manager.status().modelId).toBe("beam-contributor");
    const tooLong = await run({ action: "set", models: Array.from({ length: 6 }, (_, index) => ({ providerId: "opencode-go", modelId: "m" + index })) });
    expect(tooLong.isError).toBe(true);

    const off = await run({ action: "off" });
    expect(off.json).toMatchObject({ ok: true, fallback: { mode: "off" } });

    const strict = await run({ action: "refresh", allowTraining: false });
    expect(strict.json).toMatchObject({ mode: "auto", allowTrainingModels: false });
  });

  test("only the owner, only in a private chat", async () => {
    const { run, ctx } = setup();
    expect((await run({ action: "status" }, ctx("7"))).isError).toBe(true);
    expect((await run({ action: "status" }, ctx(OWNER_ID, GROUP_SCOPE))).isError).toBe(true);
  });
});

async function systemTools() {
  const setup = await registrySetup();
  const services = makeServices(setup.repos, makePort(setup.repos).port, { llm: setup.registry, fallback: setup.manager });
  const executor = createToolExecutor(silentLog);
  const run = async (name: string, args: object, error = false) => {
    const result = await executor.execute({ id: "sys", name, argumentsJson: JSON.stringify(args) }, toolCtx(services));
    expect(result.isError).toBe(error);
    return error ? result.content : JSON.parse(result.content);
  };
  return { ...setup, run };
}

test("catalog patches keep omitted fields, clear explicit nulls and clear cooldown only on mutation", async () => {
  const { repos, registry, ask, run } = await systemTools();
  const ref = { providerId: "main", modelId: "custom" };
  const model = () => repos.providers.getModel("main", "custom");
  const fields = { protocol: "anthropic", baseUrl: "https://custom.example/v1", supportsVision: false, priceIn: 1, priceOut: 2, priceCached: 0.3 };
  const edit = (args: object) => run("sys_provider_models", { ...ref, action: "upsert", ...args });
  failures.set("primary", 429);
  await ask();
  expect(registry.cooldowns()).toHaveLength(1);
  expect((await edit(fields)).ok).toBe(true);
  expect(registry.cooldowns()).toEqual([]);
  await edit({ displayName: "Custom", enabled: false });
  expect(model()).toMatchObject({ ...fields, displayName: "Custom", enabled: false });
  const cleared = Object.fromEntries(Object.keys(fields).map(key => [key, null]));
  await edit(cleared);
  expect(model()).toMatchObject({ ...cleared, displayName: "Custom", enabled: false });
  expect((await run("sys_provider_models", { action: "list", providerId: "main" })).models).toMatchObject([{ modelId: "custom" }]);
  await ask();
  expect(await run("sys_provider_models", { ...ref, action: "delete", modelId: "missing" }, true)).toContain("no model");
  expect(registry.cooldowns()).toHaveLength(1);
  expect(model()).not.toBeNull();
  expect(await run("sys_provider_models", { ...ref, action: "delete" })).toEqual({ ok: true, deleted: "custom" });
  expect(model()).toBeNull();
  expect(registry.cooldowns()).toEqual([]);
});

test("invalid provider edits leave the provider, custom model and bound slot intact", async () => {
  const { repos, run } = await systemTools();
  const p = repos.providers;
  const baseUrl = "https://example.org/" + p.get("main")!.apiKey;
  await run("sys_provider_models", { action: "upsert", providerId: "main", modelId: "custom", baseUrl });
  const snapshot = () => [p.get("main"), p.listModels("main"), p.getSlot("chat")];
  const before = snapshot();
  for (const [args, reason] of [
    [{ enabled: false }, "still used"],
    [{ apiKey: "rotated-test-key" }, "old key"],
  ] as const) {
    expect(await run("sys_provider_upsert", { id: "main", extraHeaders: { changed: "yes" }, ...args }, true)).toContain(reason);
    expect(snapshot()).toEqual(before);
  }
});

test("fallback status and scoped and global cooldown resets reflect real provider failures", async () => {
  const { registry, ask, run } = await systemTools();
  failures.set("primary", 429);
  failures.set("freebie", 429);
  await expect(ask()).rejects.toThrow();
  const manage = (providerId?: string) => run("sys_fallback_manage", { action: "clear_cooldown", providerId });
  const status = await run("sys_fallback_manage", { action: "status" });
  expect(status.primariesCoolingDown.map((entry: { model: string }) => entry.model).sort()).toEqual(["free/freebie", "main/primary"]);
  expect((await manage("main")).cleared).toBe(1);
  expect(registry.cooldowns().map(c => c.target)).toEqual(["free/freebie"]);
  expect((await manage()).cleared).toBe(1);
  expect(registry.cooldowns()).toEqual([]);
  expect((await manage()).cleared).toBe(0);
});

test("only a successful probe resets cooldown, and only lists beyond 60 report truncation", async () => {
  const { registry, ask, run } = await systemTools();
  failures.set("primary", 429);
  await ask();
  const probe = (modelId: string) => run("sys_provider_test", { providerId: "main", modelId, listModels: true });
  catalogSize = 60;
  const failed = await probe("no-tools");
  expect(failed.ok).toBe(false);
  expect(failed.models).toHaveLength(60);
  expect(failed).not.toHaveProperty("modelsTruncated");
  expect(registry.cooldowns()).toHaveLength(1);
  catalogSize = 61;
  const passed = await probe("probe-ok");
  expect(passed).toMatchObject({ ok: true, modelsTruncated: 61, models: failed.models });
  expect(registry.cooldowns()).toEqual([]);
});

test("a failed tool probe preserves slot and chat selection, clearing the override restores the slot", async () => {
  const { repos, run } = await systemTools();
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "Owner" });
  const slot = repos.providers.getSlot("chat");
  const selected = { providerId: "main", modelId: "probe-ok" };
  expect((await run("sys_chat_model", selected)).switched).toBe(true);
  const candidate = { providerId: "main", modelId: "no-tools" };
  expect((await run("sys_slot_assign", { ...candidate, slot: "chat" })).switched).toBe(false);
  expect((await run("sys_chat_model", candidate)).switched).toBe(false);
  expect(repos.providers.getSlot("chat")).toEqual(slot);
  expect(repos.settings.getChat(OWNER_DM)?.modelOverride).toEqual(selected);
  expect(await run("sys_chat_model", { clear: true })).toMatchObject({ conversationModel: null, chatSlot: { modelId: "primary" } });
  expect(repos.settings.getChat(OWNER_DM)?.modelOverride).toBeNull();
});
