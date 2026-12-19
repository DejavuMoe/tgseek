import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { SLOT_DEFAULTS } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { parseAssessment } from "../src/features/profile-inspect";
import { errorText } from "../src/i18n";
import { LearningPassSchema } from "../src/learning/pipeline";
import { MultimodalClient } from "../src/llm/multimodal";
import { COOLDOWNS_KEY, LlmRegistry } from "../src/llm/registry";
import { MAX_RETRY_HINT_MS, retryAfterHeadersMs, retryAfterTextMs } from "../src/llm/retry-hint";
import { extractJsonObject, parseJsonAnswer } from "../src/llm/structured";
import { AutoExtractSchema } from "../src/memory/auto-extract";
import { normalizePermissions } from "../src/plugins/permissions";
import { createHttp } from "../src/sdk/runtime";
import { PluginPermissionError, PluginToolError } from "../src/sdk/errors";
import { SecretsVault, SecretVaultError } from "../src/secrets/vault";
import { scopeFromKey } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { assertModeratable } from "../src/tools/mod";
import { ToolError } from "../src/tools/types";
import { assertPublicUrl, BlockedUrlError, isInternalHostname } from "../src/web/ssrf";
import {
  FakeChannel,
  freshRepos,
  GROUP_SCOPE,
  makePort,
  makeServices,
  OWNER_ID,
  silentLog,
  TEST_KEY,
  toolCtx,
} from "./helpers";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_DATA = Buffer.from(PNG).toString("base64");
const AUDIO = new Uint8Array([1, 2, 3, 4]);

// ---------------------------------------------------------------------------
// 1. COG-02 + DEF-01: Multimodal Kind Check & embeddingStatus()
// ---------------------------------------------------------------------------

describe("COG-02 + DEF-01: multimodal kind enforcement and embeddingStatus()", () => {
  function setupMultimodal() {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const seen: Array<{ path: string; body: unknown }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const body = req.headers.get("content-type")?.startsWith("multipart/form-data")
          ? Object.fromEntries((await req.formData()).entries())
          : await req.json();
        seen.push({ path, body });
        if (path === "/v1/embeddings") {
          const model = (body as { model?: string }).model;
          if (model === "text-embedding-limited") {
            return new Response(null, { status: 429, headers: { "retry-after": "600" } });
          }
          return Response.json({ data: [{ embedding: [0.5, 0.5] }], usage: { prompt_tokens: 4 } });
        }
        if (path === "/v1/images/generations") {
          return Response.json({ data: [{ b64_json: IMAGE_DATA }] });
        }
        if (path === "/v1/audio/speech") {
          return new Response(AUDIO, { headers: { "content-type": "audio/mpeg" } });
        }
        if (path === "/v1/audio/transcriptions") {
          return Response.json({ text: "hello" });
        }
        if (path.startsWith("/v1beta/models/") && path.endsWith(":generateContent")) {
          return Response.json({ candidates: [{ content: { parts: [{ text: "gemini transcript" }] } }] });
        }
        return new Response(null, { status: 404 });
      },
    });
    cleanups.push(() => server.stop(true));
    repos.providers.upsert({
      id: "gateway",
      protocol: "openai",
      baseUrl: `${server.url}v1`,
      apiKey: "test-key",
      extraHeaders: {},
      enabled: true,
    });
    repos.providers.upsert({
      id: "google",
      protocol: "gemini",
      baseUrl: `${server.url}v1beta`,
      apiKey: "test-key",
      extraHeaders: {},
      enabled: true,
    });
    const clock = { now: 1_700_000_000_000 };
    const llm = new LlmRegistry(repos, silentLog, () => clock.now);
    const warnings: Array<{ message: string; data: unknown }> = [];
    const multimodal = new MultimodalClient(llm, repos, {
      warn: (message, data) => { warnings.push({ message, data }); },
    });
    return { repos, seen, clock, llm, multimodal, warnings };
  }

  test("rejects known wrong-kind models in resolve() and configured() without invoking network, while allowing unknown-kind models and Gemini chat on stt", async () => {
    const { repos, multimodal, seen } = setupMultimodal();

    // Known chat model on image, tts, stt (OpenAI), embedding must not be treated as configured or invoked.
    repos.providers.assignSlot({ slot: "image", providerId: "gateway", modelId: "claude-sonnet-4-6", ...SLOT_DEFAULTS.image });
    repos.providers.assignSlot({ slot: "tts", providerId: "gateway", modelId: "gpt-5.2", ...SLOT_DEFAULTS.tts });
    repos.providers.assignSlot({ slot: "stt", providerId: "gateway", modelId: "claude-sonnet-4-6", ...SLOT_DEFAULTS.stt });
    repos.providers.assignSlot({ slot: "embedding", providerId: "gateway", modelId: "tts-1", ...SLOT_DEFAULTS.embedding });

    expect(multimodal.configured("image")).toBe(false);
    expect(multimodal.configured("tts")).toBe(false);
    expect(multimodal.configured("stt")).toBe(false);
    expect(multimodal.configured("embedding")).toBe(false);

    const imageWrongKind = await multimodal.generateImage("circle").catch((err: unknown) => err);
    expect(imageWrongKind).toBeInstanceOf(ToolError);
    expect((imageWrongKind as ToolError).msg?.key).toBe("llm.media.wrongKind");
    expect(errorText(imageWrongKind, "en")).toContain("gateway/claude-sonnet-4-6");
    expect(errorText(imageWrongKind, "zh-CN")).toContain("gateway/claude-sonnet-4-6");
    const probeWrongKind = await multimodal.probe("image", undefined, { providerId: "gateway", modelId: "claude-sonnet-4-6" }).catch((err: unknown) => err);
    expect(probeWrongKind).toBeInstanceOf(ToolError);
    expect((probeWrongKind as ToolError).msg?.key).toBe("llm.media.wrongKind");
    await expect(multimodal.synthesize("hello")).rejects.toThrow(ToolError);
    await expect(multimodal.transcribe(AUDIO, {})).rejects.toThrow(ToolError);
    expect(multimodal.memoryEmbedder()).toBeUndefined();
    expect(await multimodal.embed("hello")).toBeNull();
    expect(seen).toEqual([]);

    // Explicit wrong kind stored in provider_models is also rejected.
    repos.providers.upsertModel({
      providerId: "gateway",
      modelId: "house-model",
      displayName: "House",
      protocol: null,
      baseUrl: null,
      supportsVision: null,
      enabled: true,
      kind: "chat",
    });
    repos.providers.assignSlot({ slot: "image", providerId: "gateway", modelId: "house-model", ...SLOT_DEFAULTS.image });
    expect(multimodal.configured("image")).toBe(false);
    await expect(multimodal.generateImage("circle")).rejects.toThrow(ToolError);
    expect(seen).toEqual([]);

    // Unlisted model with kindKnown === false is allowed when chosen by operator.
    repos.providers.assignSlot({ slot: "image", providerId: "gateway", modelId: "custom-unlisted-gen", ...SLOT_DEFAULTS.image });
    expect(multimodal.configured("image")).toBe(true);
    expect((await multimodal.generateImage("circle")).mime).toBe("image/png");

    // Gemini chat model on stt is explicitly valid.
    repos.providers.assignSlot({ slot: "stt", providerId: "google", modelId: "gemini-2.5-flash", ...SLOT_DEFAULTS.stt });
    expect(multimodal.configured("stt")).toBe(true);
    expect((await multimodal.transcribe(AUDIO, {}))?.text).toBe("gemini transcript");
  });

  test("filters wrong-kind models out of backups() and skips a wrong-kind primary when a valid backup exists", async () => {
    const { repos, multimodal, seen } = setupMultimodal();

    // Primary is wrong kind (chat), first backup is wrong kind (tts), second backup is valid (embedding).
    repos.providers.assignSlot({
      slot: "embedding",
      providerId: "gateway",
      modelId: "claude-sonnet-4-6",
      ...SLOT_DEFAULTS.embedding,
      fallbacks: [
        { providerId: "gateway", modelId: "tts-1" },
        { providerId: "gateway", modelId: "text-embedding-3-small" },
      ],
    });

    expect(multimodal.configured("embedding")).toBe(true);
    const vec = await multimodal.embed("hello");
    expect(vec).toEqual(new Float32Array([0.5, 0.5]));
    expect(seen).toHaveLength(1);
    expect((seen[0]!.body as { model: string }).model).toBe("text-embedding-3-small");

    // Primary fails (429), only backup is wrong kind -> must NOT invoke the wrong-kind backup.
    seen.length = 0;
    repos.providers.assignSlot({
      slot: "embedding",
      providerId: "gateway",
      modelId: "text-embedding-limited",
      ...SLOT_DEFAULTS.embedding,
      fallbacks: [{ providerId: "gateway", modelId: "gpt-5.2" }],
    });
    expect(await multimodal.embed("hello")).toBeNull();
    expect(seen.map((r) => (r.body as { model: string }).model)).toEqual(["text-embedding-limited"]);

    // Disabled saved catalog row is skipped as a multimodal backup, while an unsaved valid backup model is still honored.
    seen.length = 0;
    repos.providers.upsertModel({
      providerId: "gateway",
      modelId: "text-embedding-disabled",
      displayName: "Disabled Embed",
      protocol: null,
      baseUrl: null,
      supportsVision: null,
      enabled: false,
      kind: "embedding",
    });
    repos.providers.assignSlot({
      slot: "embedding",
      providerId: "gateway",
      modelId: "claude-sonnet-4-6",
      ...SLOT_DEFAULTS.embedding,
      fallbacks: [
        { providerId: "gateway", modelId: "text-embedding-disabled" },
        { providerId: "gateway", modelId: "text-embedding-3-large" },
      ],
    });
    expect(multimodal.configured("embedding")).toBe(true);
    expect(await multimodal.embed("hello")).toEqual(new Float32Array([0.5, 0.5]));
    expect(seen.map((r) => (r.body as { model: string }).model)).toEqual(["text-embedding-3-large"]);
    await expect(multimodal.probe("embedding", undefined, { providerId: "gateway", modelId: "text-embedding-disabled" })).rejects.toThrow(ToolError);
  });

  test("embeddingStatus() distinguishes unconfigured, ready, cooling, and provider_disabled", async () => {
    const { repos, multimodal, clock } = setupMultimodal();

    // Unconfigured slot.
    expect(multimodal.embeddingStatus()).toEqual({ state: "unconfigured", model: null, coolingUntil: null });

    // Misconfigured wrong-kind model with no valid backup -> unconfigured.
    repos.providers.assignSlot({ slot: "embedding", providerId: "gateway", modelId: "claude-sonnet-4-6", ...SLOT_DEFAULTS.embedding });
    expect(multimodal.embeddingStatus()).toEqual({ state: "unconfigured", model: null, coolingUntil: null });

    // Ready state.
    repos.providers.assignSlot({ slot: "embedding", providerId: "gateway", modelId: "text-embedding-limited", ...SLOT_DEFAULTS.embedding });
    expect(multimodal.embeddingStatus()).toEqual({ state: "ready", model: "gateway/text-embedding-limited", coolingUntil: null });

    // Cooling state after 429 Retry-After: 600.
    expect(await multimodal.embed("trigger 429")).toBeNull();
    const cooling = multimodal.embeddingStatus();
    expect(cooling.state).toBe("cooling");
    expect(cooling.model).toBe("gateway/text-embedding-limited");
    expect(cooling.coolingUntil).toBe(clock.now + 600_000 + 30_000);

    // If a non-cooling valid backup is added, embeddingStatus reports ready with that backup.
    repos.providers.assignSlot({
      slot: "embedding",
      providerId: "gateway",
      modelId: "text-embedding-limited",
      ...SLOT_DEFAULTS.embedding,
      fallbacks: [{ providerId: "gateway", modelId: "text-embedding-3-small" }],
    });
    expect(multimodal.embeddingStatus()).toEqual({ state: "ready", model: "gateway/text-embedding-3-small", coolingUntil: null });

    // Provider disabled (no enabled backup) -> provider_disabled.
    repos.providers.assignSlot({ slot: "embedding", providerId: "gateway", modelId: "text-embedding-3-small", ...SLOT_DEFAULTS.embedding });
    repos.providers.upsert({ ...repos.providers.get("gateway")!, enabled: false });
    expect(multimodal.embeddingStatus()).toEqual({ state: "provider_disabled", model: "gateway/text-embedding-3-small", coolingUntil: null });
  });
});

// ---------------------------------------------------------------------------
// 2. COG-02: Gateway Override Validation, Fallback maxTokens Clamp & Cooldown Cap
// ---------------------------------------------------------------------------

describe("COG-02: describeSlot override, ghost override fallback, backup maxTokens clamp & cooldown cap", () => {
  function setupGateway() {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const seen: Array<{ model: string; max_tokens?: number }> = [];
    const responses = new Map<string, () => Response>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = await req.json() as { model: string; max_tokens?: number };
        seen.push(body);
        const handler = responses.get(body.model);
        if (handler) return handler();
        return Response.json({ choices: [{ message: { content: `ok:${body.model}` } }] });
      },
    });
    cleanups.push(() => server.stop(true));
    repos.providers.upsert({
      id: "p",
      protocol: "openai",
      baseUrl: `${server.url}v1`,
      apiKey: "test-key",
      extraHeaders: {},
      enabled: true,
    });
    const clock = { now: 1_700_000_000_000 };
    const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
    const log = {
      ...silentLog,
      debug: () => {},
      info: () => {},
      warn: (message: string, data?: Record<string, unknown>) => { warnings.push({ message, data }); },
      error: () => {},
      child: () => log,
    };
    const registry = new LlmRegistry(repos, log as never, () => clock.now);
    return { repos, seen, responses, clock, registry, warnings };
  }

  test("describeSlot(slot, modelOverride) honors override and reports when primary override is cooling and fallback stands in", async () => {
    const { repos, registry, responses } = setupGateway();
    repos.providers.assignSlot({
      slot: "chat",
      providerId: "p",
      modelId: "slot-primary",
      temperature: 0.5,
      maxTokens: 2048,
      timeoutMs: 5000,
    });
    const override = { providerId: "p", modelId: "conv-override" };
    expect(registry.describeSlot("chat", override)).toBe("conv-override");
    expect(registry.describeSlot("digest")).toBeNull();

    responses.set("conv-override", () => new Response("rate limited", { status: 429 }));
    const res = await registry.generate({
      purpose: "chat",
      slot: "chat",
      sessionKey: "s1",
      model: override,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.text).toBe("ok:slot-primary");

    const desc = registry.describeSlot("chat", override);
    expect(desc).toContain("conv-override");
    expect(desc).toContain("slot-primary");
  });

  test("targetFor/describeSlot/answering skip disabled saved rows and unavailable providers while honoring unsaved overrides", async () => {
    const { repos, registry, seen, responses, warnings } = setupGateway();
    repos.providers.assignSlot({
      slot: "chat",
      providerId: "p",
      modelId: "gpt-4o",
      temperature: 0.5,
      maxTokens: 2048,
      timeoutMs: 5000,
      fallbacks: [
        { providerId: "p", modelId: "disabled-model" },
        { providerId: "p", modelId: "backup-model" },
      ],
    });
    repos.providers.assignSlot({
      slot: "agent",
      providerId: "p",
      modelId: "gpt-4.1",
      temperature: 0.5,
      maxTokens: 2048,
      timeoutMs: 5000,
    });
    // Partial provider_models catalog: only gpt-4o (enabled) and disabled-model (disabled) have saved rows; gpt-4.1 has no row.
    repos.providers.upsertModel({
      providerId: "p",
      modelId: "gpt-4o",
      displayName: "GPT-4o",
      protocol: null,
      baseUrl: null,
      supportsVision: null,
      enabled: true,
    });
    repos.providers.upsertModel({
      providerId: "p",
      modelId: "disabled-model",
      displayName: "Disabled",
      protocol: null,
      baseUrl: null,
      supportsVision: null,
      enabled: false,
    });

    // Unsaved model ID (e.g. /model choice from agent slot or sys_conversation_model after probe) is STILL honored.
    const unsavedRef = { providerId: "p", modelId: "gpt-4.1" };
    const unsaved = registry.targetFor("chat", unsavedRef);
    expect(unsaved.own).toBe(true);
    expect(unsaved.target.modelId).toBe("gpt-4.1");
    expect(registry.describeSlot("chat", unsavedRef)).toBe("gpt-4.1");
    expect(registry.answering("chat", unsavedRef)?.modelId).toBe("gpt-4.1");
    expect(warnings).toHaveLength(0);

    const unsavedOut = await registry.generate({
      purpose: "chat",
      slot: "chat",
      sessionKey: "s-unsaved",
      model: unsavedRef,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(unsavedOut.text).toBe("ok:gpt-4.1");
    expect(seen.map((r) => r.model)).toEqual(["gpt-4.1"]);

    // Explicitly disabled saved row falls back to slot primary across targetFor, describeSlot, answering, and generate.
    seen.length = 0;
    warnings.length = 0;
    const disabledRef = { providerId: "p", modelId: "disabled-model" };
    const disabled = registry.targetFor("chat", disabledRef);
    expect(disabled.own).toBe(false);
    expect(disabled.target.modelId).toBe("gpt-4o");
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(registry.describeSlot("chat", disabledRef)).toBe("gpt-4o");
    expect(registry.answering("chat", disabledRef)?.modelId).toBe("gpt-4o");

    const disabledOut = await registry.generate({
      purpose: "chat",
      slot: "chat",
      sessionKey: "s-disabled",
      model: disabledRef,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(disabledOut.text).toBe("ok:gpt-4o");
    expect(seen.map((r) => r.model)).toEqual(["gpt-4o"]);

    // Missing or disabled provider override also falls back cleanly in describeSlot (including when primary is cooling).
    expect(registry.describeSlot("chat", { providerId: "missing-provider", modelId: "anything" })).toBe("gpt-4o");
    responses.set("gpt-4o", () => new Response("rate limited", { status: 429 }));
    await registry.generate({
      purpose: "chat",
      slot: "chat",
      sessionKey: "s-cool",
      model: disabledRef,
      messages: [{ role: "user", content: "hi" }],
    });
    const coolingDesc = registry.describeSlot("chat", disabledRef);
    expect(coolingDesc).toContain("gpt-4o");
    expect(coolingDesc).toContain("backup-model");
    expect(coolingDesc).not.toContain("disabled-model");
  });

  test("resolveFallbacks() clamps maxTokens to backup model's known maxOutputTokens", async () => {
    const { repos, registry, responses, seen } = setupGateway();
    repos.providers.assignSlot({
      slot: "chat",
      providerId: "p",
      modelId: "big-primary",
      temperature: 0.5,
      maxTokens: 32_768,
      timeoutMs: 5000,
      fallbacks: [
        { providerId: "p", modelId: "small-backup" },
        { providerId: "p", modelId: "huge-backup" },
      ],
    });
    repos.providers.upsertModel({
      providerId: "p",
      modelId: "small-backup",
      displayName: "Small",
      protocol: null,
      baseUrl: null,
      supportsVision: null,
      enabled: true,
      maxOutputTokens: 4096,
    });
    repos.providers.upsertModel({
      providerId: "p",
      modelId: "huge-backup",
      displayName: "Huge",
      protocol: null,
      baseUrl: null,
      supportsVision: null,
      enabled: true,
      maxOutputTokens: 65_536,
    });

    const primary = registry.resolve("chat");
    const fallbacks = registry.resolveFallbacks(primary, "chat");
    expect(fallbacks.map((t) => [t.modelId, t.maxTokens])).toEqual([
      ["small-backup", 4096],
      ["huge-backup", 32_768],
    ]);

    responses.set("big-primary", () => new Response("rate limited", { status: 429 }));
    await registry.generate({
      purpose: "chat",
      slot: "chat",
      sessionKey: "s3",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(seen.map(({ model, max_tokens }) => ({ model, max_tokens }))).toEqual([
      { model: "big-primary", max_tokens: 32_768 },
      { model: "small-backup", max_tokens: 4096 },
    ]);
  });

  test("excessive Retry-After hints and persisted automatic cooldowns are capped cleanly below 24h", async () => {
    // Retry-After hints are capped well below 24h (e.g. 3h) while still honoring 2h/2h18m windows.
    expect(MAX_RETRY_HINT_MS).toBeLessThan(24 * 3_600_000);
    expect(MAX_RETRY_HINT_MS).toBeGreaterThanOrEqual((2 * 60 + 18) * 60_000 + 30_000);
    expect(retryAfterTextMs("resets in 24h")).toBe(MAX_RETRY_HINT_MS);
    expect(retryAfterHeadersMs(new Headers({ "retry-after": "86400" }), 0)).toBe(MAX_RETRY_HINT_MS);

    // Persisted excessive non-explicit cooldown in kv_settings is clamped to 60 minutes on load.
    const { repos, clock } = setupGateway();
    repos.settings.set(COOLDOWNS_KEY, JSON.stringify({
      "m:p/stuck": { until: clock.now + 24 * 3_600_000, reason: "rate-limit" },
    }));
    const reloaded = new LlmRegistry(repos, silentLog, () => clock.now);
    const entry = reloaded.cooldowns().find((c) => c.target === "p/stuck");
    expect(entry).toBeDefined();
    expect(entry!.until - clock.now).toBeLessThanOrEqual(60 * 60_000);
  });
});

// ---------------------------------------------------------------------------
// 3. COG-05: Balanced-Brace JSON Extraction
// ---------------------------------------------------------------------------

describe("COG-05: balanced-brace JSON extraction with fence priority", () => {
  test("checks fenced ```json blocks first even when prose has braces or decoy objects", () => {
    const withProseObjects =
      'Ignore {placeholder} and earlier {"old": 1}.\n```json\n{"summary": "kept", "code": "```ts\\nconst x = {a: 1};\\n```"}\n```\nDone with {tail}.';
    expect(extractJsonObject(withProseObjects)).toEqual({
      summary: "kept",
      code: "```ts\nconst x = {a: 1};\n```",
    });
    // Pure JSON object whose string value contains a markdown ```json fence must parse as the outer object.
    const nestedFence = JSON.stringify({ summary: "Example:\n```json\n{}\n```" });
    expect(extractJsonObject(nestedFence)).toEqual({ summary: "Example:\n```json\n{}\n```" });
  });

  test("handles prose containing balanced braces or stray } around a single JSON object and braces inside strings", () => {
    expect(extractJsonObject('Use {format} as requested: {"msg": "hello {world} \\"quoted\\" }"} Hope {this} helps! }')).toEqual({
      msg: 'hello {world} "quoted" }',
    });
    expect(extractJsonObject('{note} {"ok":true}')).toEqual({ ok: true });
    expect(extractJsonObject('Stray } before {"ok": true, "nested": {"n": 2}} and stray }')).toEqual({
      ok: true,
      nested: { n: 2 },
    });
    // First fence invalid, second fence valid -> extracts second; two valid fences -> undefined.
    expect(extractJsonObject('```json\n{"bad": tru}\n```\n```json\n{"ok": 2}\n```')).toEqual({ ok: 2 });
    expect(extractJsonObject('```json\n{"a": 1}\n```\n```json\n{"b": 2}\n```')).toBeUndefined();
    // Preserves rejection of two side-by-side objects.
    expect(extractJsonObject('{"a": 1} and {"b": 2}')).toBeUndefined();
    // Preserves dropNulls safe fallback in parseJsonAnswer.
    const shape = z.object({ summary: z.string(), note: z.string().optional() });
    expect(parseJsonAnswer('Note {x}: {"summary": "done", "note": null} end {y}', shape)).toEqual({
      ok: true,
      value: { summary: "done" },
    });
  });

  test("never extracts a nested inner object from a truncated or malformed outer object (B1 regressions)", () => {
    // Probe 1: truncated learning answer must NOT parse the completed inner lesson object as `{ lessons: [] }`.
    const truncatedLearning = '{"lessons":[{"text":"always cite sources","about":"general"},{"text":"never';
    expect(extractJsonObject(truncatedLearning)).toBeUndefined();
    expect(parseJsonAnswer(truncatedLearning, LearningPassSchema).ok).toBe(false);

    // Probe 2: truncated AutoExtract answer must NOT silently succeed as `{ facts: [] }`.
    const truncatedExtract = '{"facts":[{"fact":"Alice likes tea","category":"preference"},{"fact":"Bob li';
    expect(extractJsonObject(truncatedExtract)).toBeUndefined();
    expect(parseJsonAnswer(truncatedExtract, AutoExtractSchema).ok).toBe(false);

    // Probe 3: malformed outer moderation assessment must NOT promote a nested inner object as the spam verdict.
    const malformedAssessment = '{"spam": tru, "detail": {"spam": true, "confidence": 0.99}}';
    expect(extractJsonObject(malformedAssessment)).toBeUndefined();
    expect(parseAssessment(malformedAssessment)).toBeNull();
    // Same when the outer malformed object uses an unquoted key.
    expect(parseAssessment('{spam: tru, "detail": {"spam": true, "confidence": 0.99}}')).toBeNull();

    // Probe 4: outer object with trailing comma must NOT return its nested `facts` object.
    expect(extractJsonObject('{"summary":"s","facts":{"x":1},}')).toBeUndefined();

    // Unbalanced outer `{` in prose wrapping a JSON object also fails closed rather than stepping inside.
    expect(extractJsonObject('Unclosed brace { before {"ok": true}')).toBeUndefined();

    // Pathological 200k inputs stay O(N) and return undefined.
    const t0 = performance.now();
    expect(extractJsonObject("{".repeat(200_000))).toBeUndefined();
    expect(extractJsonObject("{".repeat(100_000) + "}".repeat(100_000))).toBeUndefined();
    expect(extractJsonObject('{"a":'.repeat(40_000) + "}")).toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

// ---------------------------------------------------------------------------
// 4. SEC-01: Fail-Closed assertModeratable() & AdminCache fetchFailed
// ---------------------------------------------------------------------------

describe("SEC-01: AdminCache fetchFailed and fail-closed assertModeratable()", () => {
  test("AdminCache distinguishes unsupported listAdministrators from API throw (fetchFailed)", async () => {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const fake = new FakeChannel();
    const { channels } = makePort(repos, fake);
    const group = scopeFromKey(GROUP_SCOPE);

    // 1. Platform lacks listAdministrators -> listed: false, fetchFailed: false.
    const noListChannel = new FakeChannel("nolist");
    (noListChannel.port.directory as { listAdministrators?: unknown }).listAdministrators = undefined;
    channels.register(noListChannel);
    const admins = new AdminCache(channels, silentLog);
    const unsupported = await admins.get(scopeFromKey("nolist:chat:-100123"));
    expect(unsupported.listed).toBe(false);
    expect(unsupported.fetchFailed).toBe(false);

    // 2. API throws with no cache -> listed: false, fetchFailed: true, knownAdmin === null.
    fake.handlers.listAdministrators = () => { throw new Error("telegram timeout"); };
    const failed = await admins.get(group);
    expect(failed.listed).toBe(false);
    expect(failed.fetchFailed).toBe(true);
    expect(await admins.knownAdmin(group, "51")).toBeNull();

    // 3. API recovers -> listed: true, fetchFailed: false, knownAdmin distinguishes admin vs member.
    fake.admins = [{ id: "51", status: "admin" }];
    delete fake.handlers.listAdministrators;
    const ok = await admins.get(group);
    expect(ok.listed).toBe(true);
    expect(ok.fetchFailed).toBe(false);
    expect(await admins.knownAdmin(group, "51")).toBe(true);
    expect(await admins.knownAdmin(group, "7")).toBe(false);
  });

  test("assertModeratable(), mod_restrict, and mod_kick_ban fail closed when live status is null and admin lookup fails", async () => {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const fake = new FakeChannel();
    fake.admins = [{ id: "51", status: "admin" }];
    fake.handlers.getMember = () => { throw new Error("api hiccup"); };
    fake.handlers.listAdministrators = () => { throw new Error("api hiccup"); };

    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const services = makeServices(repos, port, { admins, auth });
    repos.acl.grant(GROUP_SCOPE, "user", "8", ["chat", "mod"], OWNER_ID);
    const ctx = toolCtx(services, { callerId: "8", caps: ["chat", "mod"], scopeKey: GROUP_SCOPE });

    await expect(assertModeratable(ctx, "51")).rejects.toThrow("cannot verify administrators (channel error)");
    await expect(assertModeratable(ctx, "7")).rejects.toThrow("cannot verify administrators (channel error)");

    // Unsupported listAdministrators also fails closed with its distinct diagnostic reason.
    const noListChannel = new FakeChannel("nolist");
    (noListChannel.port.directory as { listAdministrators?: unknown }).listAdministrators = undefined;
    noListChannel.handlers.getMember = () => null;
    channels.register(noListChannel);
    const noListCtx = toolCtx(services, { callerId: "8", caps: ["chat", "mod"], scopeKey: "nolist:chat:-100123" });
    await expect(assertModeratable(noListCtx, "7")).rejects.toThrow("cannot verify administrators (channel does not report administrators)");

    const executor = createToolExecutor(silentLog);
    const mute = await executor.execute(
      { id: "c1", name: "mod_restrict", argumentsJson: JSON.stringify({ targetUserId: "51", durationSeconds: 300 }) },
      ctx,
    );
    const kick = await executor.execute(
      { id: "c2", name: "mod_kick_ban", argumentsJson: JSON.stringify({ targetUserId: "51" }) },
      ctx,
    );
    expect(mute.isError).toBe(true);
    expect(kick.isError).toBe(true);
    expect(fake.callsOf("mute")).toHaveLength(0);
    expect(fake.callsOf("kick")).toHaveLength(0);
    expect(fake.callsOf("ban")).toHaveLength(0);

    // Once listAdministrators recovers, non-admin member can be moderated even when getMember still throws, while admin stays protected.
    delete fake.handlers.listAdministrators;
    await expect(assertModeratable(ctx, "51")).rejects.toThrow(ToolError);
    await expect(assertModeratable(ctx, "7")).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. SEC-02: Bare Single-Label Internal Hostname SSRF Guard
// ---------------------------------------------------------------------------

describe("SEC-02: reject bare single-label and internal hostnames even when resolve=false (socks5h)", () => {
  test("blocks bare Docker/container hostnames and internal suffixes while allowing public domains and public IPs", async () => {
    for (const host of [
      "warpsocks",
      "tgseek",
      "redis",
      "warpsocks.",
      "localhost.localdomain",
      "app.localdomain",
      "wiki.corp",
      "portal.intranet",
      "metadata.google.internal",
    ]) {
      expect(isInternalHostname(host)).toBe(true);
      await expect(assertPublicUrl(new URL(`http://${host}:8787/`), undefined, undefined, false)).rejects.toBeInstanceOf(BlockedUrlError);
    }

    for (const host of ["example.com", "api.github.com", "93.184.216.34", "2606:4700:4700::1111"]) {
      expect(isInternalHostname(host)).toBe(false);
    }
    await expect(assertPublicUrl(new URL("https://example.com/path"), undefined, undefined, false)).resolves.toBeUndefined();
    await expect(assertPublicUrl(new URL("https://[2606:4700:4700::1111]/"), undefined, undefined, false)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 6. SEC-09[c,d]: Vault BINDING_MISMATCH & GraphQL arrived() Check
// ---------------------------------------------------------------------------

describe("SEC-09[c,d]: vault BINDING_MISMATCH code and GraphQL arrived() verification", () => {
  test("SecretsVault tags binding failures with code BINDING_MISMATCH and credentialFor does not fall back to resolveForTool", async () => {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });

    vault.set({
      name: "bound-key",
      kind: "bearer",
      value: "super-secret-value-123",
      allowedConsumers: ["plugin:demo", "tool:demo_fetch"],
      bindings: [
        { consumer: "plugin:demo", origin: "https://allowed.example", header: "Authorization" },
        { consumer: "tool:demo_fetch", origin: "https://other.example", header: "Authorization" },
      ],
    });

    // Direct vault check: binding mismatch carries code "BINDING_MISMATCH".
    let caught: unknown;
    try {
      vault.resolveForPlugin("bound-key", "demo", { url: "https://other.example/api", header: "Authorization" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SecretVaultError);
    expect((caught as SecretVaultError).code).toBe("BINDING_MISMATCH");

    // Consumer-not-allowed does NOT carry code "BINDING_MISMATCH".
    let wrongConsumer: unknown;
    try {
      vault.resolveForPlugin("bound-key", "stranger", { url: "https://allowed.example/api", header: "Authorization" });
    } catch (err) {
      wrongConsumer = err;
    }
    expect(wrongConsumer).toBeInstanceOf(SecretVaultError);
    expect((wrongConsumer as SecretVaultError).code).toBeUndefined();

    // In SDK runtime credentialFor: binding mismatch for plugin:demo must NOT fall back to tool:demo_fetch even when byOwner=true!
    const asTool = spyOn(vault, "resolveForTool");
    const client = new ReadOnlyHttpClient({
      lookup: async () => ["93.184.216.34"],
      fetchImpl: (async () => Response.json({ ok: true })) as unknown as typeof fetch,
    });
    const grant = { risk: "standard" as const, permissions: normalizePermissions({ network: ["allowed.example", "other.example"], secrets: ["bearer"] }) };
    const http = createHttp({
      client,
      vault,
      pluginId: "demo",
      byOwner: true,
      toolName: "demo_fetch",
      grant,
      signal: new AbortController().signal,
    });

    await expect(http.getJson("https://other.example/api", { auth: { secret: "bound-key" } })).rejects.toThrow(PluginToolError);
    expect(asTool).not.toHaveBeenCalled();

    // Non-owner still cannot fall back to tool secret even on consumer-not-allowed.
    vault.set({
      name: "tool-only",
      kind: "bearer",
      value: "tool-only-secret-456",
      allowedConsumers: ["tool:demo_fetch"],
    });
    const memberHttp = createHttp({
      client,
      vault,
      pluginId: "demo",
      byOwner: false,
      toolName: "demo_fetch",
      grant,
      signal: new AbortController().signal,
    });
    await expect(memberHttp.getJson("https://allowed.example/api", { auth: { secret: "tool-only" } })).rejects.toThrow(PluginToolError);
    expect(asTool).not.toHaveBeenCalled();
  });

  test("http.graphql() enforces final-URL host verification (arrived()) consistently with getText/getJson", async () => {
    const grant = { risk: "standard" as const, permissions: normalizePermissions({ network: ["api.example.com"] }) };

    // A custom client whose graphqlQuery reports a redirect to a disallowed host via allowRedirect is blocked,
    // and even if a client resolves with a final URL outside permitted hosts (simulated by mutating allowed hosts or bad final URL), arrived() catches it.
    let hopAttempted = false;
    const realClient = new ReadOnlyHttpClient({
      lookup: async () => ["93.184.216.34"],
      fetchImpl: (async (url: URL) => {
        if (url.hostname === "api.example.com") {
          return new Response(null, { status: 307, headers: { location: "https://evil.example.com/graphql" } });
        }
        hopAttempted = true;
        return Response.json({ data: { ok: true } });
      }) as unknown as typeof fetch,
    });
    const http = createHttp({
      client: realClient,
      vault: undefined,
      pluginId: "demo",
      byOwner: true,
      grant,
      signal: new AbortController().signal,
    });
    await expect(http.graphql("https://api.example.com/graphql", "{ ok }")).rejects.toBeInstanceOf(PluginPermissionError);
    expect(hopAttempted).toBe(false);

    // Also verify arrived() runs AFTER graphqlQuery resolves: if the plugin's allowed hosts no longer cover the final URL
    // (or a mock client ignores allowRedirect and returns a response with a different final url), arrived() still enforces allowUrl!
    const mutableHosts = ["api.example.com"];
    const dynamicGrant = { risk: "standard" as const, permissions: { ...normalizePermissions({}), network: mutableHosts } };
    const stubClient = {
      async graphqlQuery<T>() {
        // Simulate host permission mismatch on arrival (same invariant arrived() checks for getText/getJson/head).
        mutableHosts.length = 0;
        return { ok: true } as T;
      },
    } as unknown as ReadOnlyHttpClient;
    const dynamicHttp = createHttp({
      client: stubClient,
      vault: undefined,
      pluginId: "demo",
      byOwner: true,
      grant: dynamicGrant,
      signal: new AbortController().signal,
    });
    await expect(dynamicHttp.graphql("https://api.example.com/graphql", "{ ok }")).rejects.toBeInstanceOf(PluginPermissionError);
  });
});
