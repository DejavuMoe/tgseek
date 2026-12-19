import { afterEach, expect, test } from "bun:test";
import { SLOT_DEFAULTS } from "../src/config";
import { MODEL_SLOTS, TEXT_MODEL_SLOTS, type Protocol } from "../src/db/repo/providers";
import { joinUrl } from "../src/llm/adapters/http";
import { parseModelList, rankCandidates } from "../src/llm/fallback";
import {
  kindServes, modelCapabilities, modelSnapshotInfo, modelSupportsDocuments, modelSupportsVision, slotKind,
} from "../src/llm/model-catalog";
import { MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry, SLOT_FALLBACKS } from "../src/llm/registry";
import { freshRepos, silentLog } from "./helpers";

const openai = { id: "openai", protocol: "openai" };

test("specialized models never inherit chat tools, PDF input or a provider's vision default", () => {
  for (const [kind, vision, ids] of [
    ["stt", false, ["gpt-4o-transcribe-diarize", "gpt-4o-mini-transcribe", "whisper-1", "granite-speech"]],
    ["realtime", false, ["gpt-live-1.1", "gpt-live-1.2", "gpt-realtime-mini", "gemini-live-voice"]],
    ["tts", false, ["tts-1-hd-1106", "tts-1-hd-1106:free", "tts-1", "gpt-4o-mini-tts", "gpt-5.4-tts"]],
    ["embedding", false, ["text-embedding-3-large", "vendor/bge-m3"]],
    ["decision", true, ["gpt-5.6-luna", "gpt-6-luna", "openai/gpt-6-luna-2026-11-11", "gpt-6-luna@20250101"]],
    ["decision", true, ["gpt-6-luna@20250101:free", "gpt-6-luna-2025-11-13:free", "gpt-6-luna:free"]],
    ["decision", false, ["vendor/reranker-v2"]],
    ["music", true, ["lyria-3.5", "lyria-3-clip-preview"]],
    ["music", false, ["lyria-4", "lyria@20250101", "lyria-4@20260101:free"]],
    ["video", true, ["gemini-omni-1.2-flash"]],
    ["video", false, ["veo-3", "sora-2", "veo@20250101"]],
    ["image", true, ["gemini-nano-banana-3", "gpt-image-1"]],
    ["image", true, ["gemini-2.5-flash-image", "gemini-3-pro-image", "gemini-3.1-flash-image"]],
    ["image", false, ["imagen-4"]],
    ["moderation", true, ["omni-moderation-latest"]],
    ["moderation", false, ["text-moderation-stable"]],
  ] as const) {
    for (const id of ids) {
      const caps = modelCapabilities(openai, id);
      expect(caps).toMatchObject({ kind, kindKnown: true, vision, tools: false, documents: false });
      expect(modelSupportsVision("openai", id)).toBe(vision);
      expect(modelSupportsDocuments("openai", id)).toBe(false);
      for (const slot of TEXT_MODEL_SLOTS) expect(kindServes(caps.kind, slot, "openai")).toBe(false);
      for (const slot of ["image", "tts", "decision"] as const) expect(kindServes(caps.kind, slot, "openai")).toBe(kind === slot);
    }
  }
  expect(modelCapabilities(openai, "gpt-6-luna").jsonSchema).toBe(true);
  expect(modelCapabilities(openai, "gpt-5.1-2025-11-13")).toMatchObject({ kind: "chat", vision: true });
  expect(modelCapabilities(openai, "gpt-5-2025-08-07:free")).toMatchObject({ kind: "chat", vision: true });
  expect(modelCapabilities(openai, "gpt-5:live")).toMatchObject({ kind: "chat" });
  for (const id of ["gpt-4o-audio-preview", "gpt-5.4-audio", "gpt-5.4-text-only"]) {
    expect(modelCapabilities(openai, id)).toMatchObject({ vision: false, documents: false });
  }
});

test("Gemini embedding methods only imply an embedding model without chat generation", () => {
  const models = parseModelList({ models: [
    { name: "models/mixed", supportedGenerationMethods: ["generateContent", "embedContent"] },
    { name: "models/stream", supportedGenerationMethods: ["batchEmbedContents", "streamGenerateContent"] },
    { name: "models/vectors", supportedGenerationMethods: ["embedContent"] },
    { name: "models/batch", supportedGenerationMethods: ["batchEmbedContents"] },
  ] });
  expect(models.map((m) => m.meta?.kind)).toEqual([undefined, undefined, "embedding", "embedding"]);
});

test("Gemini generation overrides embedding names only and keeps chat candidates eligible", () => {
  const { provider } = fixture("gemini", () => new Response(null, { status: 404 }));
  const models = parseModelList({ models: [
    { name: "models/gemini-embed-chat-0-0", supportedGenerationMethods: ["generateContent", "embedContent"] },
    { name: "models/gemini-embed-stream", supportedGenerationMethods: ["streamGenerateContent"] },
    { name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] },
  ] });
  expect(models.map((m) => m.meta?.kind)).toEqual(["chat", "chat", undefined]);
  expect(models.map((m) => modelCapabilities(provider, m.id, m.meta).kind)).toEqual(["chat", "chat", "image"]);
  const candidates = models.map((model) => ({ provider, model: { ...model, free: true } }));
  expect(rankCandidates(candidates, true).map((c) => c.model.id)).toEqual(["gemini-embed-chat-0-0", "gemini-embed-stream"]);
});

test("manual settings win over listing metadata, which wins over guesses", () => {
  const [anthropic, router] = parseModelList({ data: [
    { id: "claude-sonnet-4-6", capabilities: { image_input: { supported: false } } },
    { id: "deepseek-chat", architecture: { input_modalities: ["text", "image"] } },
  ] });
  expect(modelCapabilities(openai, anthropic!.id, { supportsVision: null }, anthropic!.vision).vision).toBe(false);
  expect(modelSupportsVision("deepseek", router!.id, undefined, router!.vision)).toBe(true);
  expect(modelSupportsVision("openai", "gpt-5", false, true)).toBe(false);
  expect(modelCapabilities(openai, "whisper-1", {
    supportsVision: true, supportsDocuments: true, supportsTools: true,
  }, false)).toMatchObject({ vision: true, documents: true, tools: true });
  expect(modelCapabilities(openai, "tts-1", { kind: "chat" })).toMatchObject({ kind: "chat", tools: true });
});

test("snapshot grouping preserves prefixes and does not split dimensions or invalid MMDD tags", () => {
  for (const [id, baseId, snapshotTag] of [
    ["gpt-5.1-2025-11-13", "gpt-5.1", "2025-11-13"],
    ["claude-3-5-sonnet-20241022", "claude-3-5-sonnet", "20241022"],
    ["Vertex/Claude@20241022", "Vertex/Claude", "20241022"],
    ["tts-1-hd-1106", "tts-1-hd", "1106"],
    ["gpt-4-0613", "gpt-4", "0613"],
    ["gpt-6-luna@20250101:free", "gpt-6-luna:free", "20250101"],
    ["gpt-6-luna-2025-11-13:free", "gpt-6-luna:free", "2025-11-13"],
    ["gpt-5-2025-08-07:free", "gpt-5:free", "2025-08-07"],
    ["vendor/model-20250101:beta", "vendor/model:beta", "20250101"],
    ["tts-1-hd-1106:exacto", "tts-1-hd:exacto", "1106"],
  ] as const) expect(modelSnapshotInfo(id)).toEqual({ baseId, snapshotTag });
  for (const id of ["model-3072", "model-1599", "model-1024", "model-0100", "model-1232", "lyria-3.5", "gpt-6-luna:free", "model:beta-1106"]) {
    expect(modelSnapshotInfo(id)).toEqual({ baseId: id, snapshotTag: null });
  }
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function fixture(protocol: Protocol, fetch: (req: Request) => Response | Promise<Response>) {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  cleanups.push(() => server.stop(true));
  repos.providers.upsert({ id: "mock", protocol, baseUrl: server.url + "v1", apiKey: "", enabled: true, extraHeaders: {} });
  const provider = repos.providers.get("mock")!;
  const llm = new LlmRegistry(repos, silentLog);
  return { repos, provider, llm };
}

test("decision is a separate optional slot and never borrows a shared chat fallback", async () => {
  const { llm, repos } = fixture("openai", () => new Response(null, { status: 404 }));
  expect(MODEL_SLOTS).toContain("decision");
  expect(slotKind("decision")).toBe("decision");
  expect(SLOT_FALLBACKS.decision).toEqual([]);
  expect(SLOT_DEFAULTS.decision).toEqual({ temperature: 0, maxTokens: 512, timeoutMs: 15_000 });
  const chat = { providerId: "mock", modelId: "gpt-5" };
  repos.providers.assignSlot({ slot: "chat", ...chat, ...SLOT_DEFAULTS.chat });
  repos.settings.set("llm_fallback", JSON.stringify({ mode: "manual", backups: [{ ...chat, training: false }] }));
  expect(llm.servingSlot("decision")).toBeNull();
  repos.providers.assignSlot({ slot: "decision", providerId: "mock", modelId: "gpt-6-luna", ...SLOT_DEFAULTS.decision });
  const target = llm.resolve("decision");
  expect(llm.resolveFallbacks(target, "decision")).toEqual([]);
  expect(llm.resolveFallbacks(target, "guard")).toHaveLength(1);
  const media = new MultimodalClient(llm, repos, silentLog);
  await expect(media.probe("video", undefined, { ...chat, modelId: "veo-3" })).rejects.toThrow();
});

test("both model list APIs return all 350 ids and stop at 2,000 unique ids", async () => {
  let count: number;
  const { llm, provider } = fixture("openai", () => Response.json({
    data: [{ id: "0" }, ...Array.from({ length: count }, (_, i) => ({ id: String(i) }))],
  }));
  for (count of [350, 2_100]) {
    const ids = await llm.listModels(provider);
    expect(ids).toHaveLength(Math.min(count, 2_000));
    expect(ids.at(-1)).toBe(String(ids.length - 1));
    expect((await llm.listModelInfo(provider)).map((m) => m.id)).toEqual(ids);
  }
});

for (const protocol of ["gemini", "anthropic"] as const) {
  test(protocol + " follows encoded cursors, deduplicates pages and stops after five", async () => {
    const gemini = protocol === "gemini";
    const urls: URL[] = [];
    let pages = 2;
    const { llm, provider } = fixture(protocol, (req) => {
      urls.push(new URL(req.url));
      const page = urls.length;
      const next = "page+" + page + "&x=y";
      return Response.json(gemini ? {
        models: [{ name: "models/common", supportedGenerationMethods: ["embedContent"] }, { name: "models/" + page }],
        nextPageToken: page < pages ? next : undefined,
      } : {
        data: [{ id: "common" }, { id: String(page) }], has_more: page < pages, last_id: next,
      });
    });
    const models = await llm.listModelInfo(provider);
    expect(models.map((m) => m.id)).toEqual(["common", "1", "2"]);
    expect(urls.map((url) => url.pathname)).toEqual(["/v1/models", "/v1/models"]);
    expect(urls.map((url) => url.searchParams.get(gemini ? "pageSize" : "limit"))).toEqual(["1000", "1000"]);
    expect(urls.map((url) => url.searchParams.get(gemini ? "pageToken" : "after_id"))).toEqual([null, "page+1&x=y"]);
    if (gemini) {
      expect(models[0]?.meta?.kind).toBe("embedding");
      expect(rankCandidates([{ provider, model: { ...models[0]!, free: true } }], true)).toEqual([]);
    }
    urls.length = 0;
    pages = 10;
    expect(await llm.listModels(provider)).toEqual(["common", "1", "2", "3", "4", "5"]);
    expect(urls).toHaveLength(5);
  });
}

test("speech forwards valid speed and omits invalid or missing values", async () => {
  const bodies: unknown[] = [];
  const { repos, llm } = fixture("openai", async (req) => {
    if (new URL(req.url).pathname !== "/v1/audio/speech") return new Response(null, { status: 404 });
    bodies.push(await req.json());
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
  });
  repos.providers.assignSlot({ slot: "tts", providerId: "mock", modelId: "tts-1", ...SLOT_DEFAULTS.tts });
  const media = new MultimodalClient(llm, repos, silentLog);
  for (const speed of [1.25, 0.25, 4]) {
    await media.synthesize("hi", { speed });
    expect(bodies.at(-1)).toMatchObject({ input: "hi", speed });
  }
  for (const speed of [undefined, 0.24, 4.1, NaN]) {
    await media.synthesize("hi", { speed });
    expect(bodies.at(-1)).not.toHaveProperty("speed");
  }
});

test("pasted model endpoints are replaced without duplicating the version", () => {
  for (const tail of ["decisions", "interactions", "images/edits", "videos", "rerank"]) {
    expect(joinUrl("https://example.test/v1/" + tail + "/", "v1/models")).toBe("https://example.test/v1/models");
  }
});
