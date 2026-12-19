/**
 * v0.6.21 W2-4: `@tgseek/sdk` 2.6.0. Reserved tool prefixes of the core's tool families, the typed `PluginLlmError`,
 * the exact draft id on the final message of a streamed answer (OP-49), and speech, transcription and image providers
 * registered by plugins (DU-31) with the core checking, metering and recording every call.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { DraftStreamer } from "../src/format/draft";
import { createKernel, PluginManager } from "../src/kernel";
import { BudgetExhaustedError } from "../src/llm/budget";
import { audioFormatOf, MAX_GENERATED_BYTES, MultimodalClient, PLUGIN_MEDIA_TIMEOUT_MS } from "../src/llm/multimodal";
import { PluginMediaProviders, type PluginMediaKind } from "../src/llm/plugin-media";
import { LlmRegistry } from "../src/llm/registry";
import { LlmError } from "../src/llm/types";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { PluginHooks, PluginLlmGateway, PluginScopes } from "../src/plugins";
import { definePlugin, PluginLlmError, PluginPermissionError, PluginToolError } from "../src/sdk";
import * as contract from "../src/sdk/contract";
import { PluginLlmError as ContractLlmError, PluginToolError as ContractToolError } from "../src/sdk/contract/errors";
import { isValidPluginToolName, minimumRisk, normalizePermissions, pluginPermissionsSchema, RESERVED_TOOL_PREFIXES, SDK_VERSION, type PluginManifest } from "../src/sdk/contract/manifest";
import { toPluginDefinition } from "../src/sdk/runtime";
import { createTestHost } from "../src/sdk/testing";
import { SecretsVault } from "../src/secrets/vault";
import { mediaPluginsSchema, RuntimeSettings } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { ToolError } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { FakeChannel, FakeLlm, freshRepos, GROUP_SCOPE, groupScope, makePort, silentLog, TEST_KEY } from "./helpers";

const ROOT = join(import.meta.dir, "..");

/** Why enabling a plugin failed: a set-up that throws rejects the enable, a later failure is kept in its status. */
async function enableError(manager: PluginManager, id: string): Promise<string> {
  return manager.enable(id).then((status) => status.error ?? "", (err: unknown) => (err instanceof Error ? err.message : String(err)));
}
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MP3 = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00]);
const OGG = Uint8Array.from([..."OggS"].map((c) => c.charCodeAt(0)).concat([0, 2, 0, 0, 0, 0]));
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const SECRET = "w24-plugin-media-secret-7c1e9a";
registerSecret(SECRET);

// ---------------------------------------------------------------- 1. reserved tool prefixes

describe("RESERVED_TOOL_PREFIXES", () => {
  const RESERVED = ["mod_hack", "sandbox_run", "sys_evil", "memory_steal", "context_foo", "acl_grant", "self_mute_all", "kb_wipe", "skill_inject", "job_spawn", "goal_take", "session_dump", "chat_history_steal", "media_leak"];
  const ALLOWED = ["discord_manage_role", "tg_sticker", "webhook_create", "notes_add", "feishu_send", "onebot_poke", "slack_post", "wecom_notify", "demo_echo"];

  test("lists the core's tool families and is part of the published contract", () => {
    expect(RESERVED_TOOL_PREFIXES).toEqual(["sys_", "mod_", "acl_", "sandbox_", "self_", "memory_", "kb_", "skill_", "job_", "goal_", "session_", "chat_", "context_", "media_"]);
    expect(contract.RESERVED_TOOL_PREFIXES).toBe(RESERVED_TOOL_PREFIXES);
    expect(contract.isValidPluginToolName("notes_add")).toBe(true);
  });

  test("manifest validation refuses a reserved prefix and keeps the platform and feature names", () => {
    for (const name of RESERVED) {
      expect(isValidPluginToolName(name)).toBe(false);
      expect(pluginPermissionsSchema.safeParse({ channel: [], tools: [name], storage: [], network: [], secrets: [], automation: [] }).success).toBe(false);
      expect(() => normalizePermissions({ tools: [name] })).toThrow();
    }
    for (const name of ALLOWED) {
      expect(isValidPluginToolName(name)).toBe(true);
      expect(normalizePermissions({ tools: [name] }).tools).toEqual([name]);
    }
  });

  function kernel() {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const tools = new ToolExecutor([], silentLog);
    const ctx = createKernel({
      repos, tools, playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
      http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
    }, silentLog);
    return { repos, tools, ctx };
  }

  const toolPlugin = (name: string) => definePlugin({
    id: "prefix-probe", name: "Prefix probe", description: "Registers one tool.", version: "1.0.0",
    permissions: { tools: [name] },
    configSchema: z.object({}),
    setup(api) {
      api.tool({ name, description: "A probe.", schema: z.object({}), anyOf: ["chat"], execute: async () => "ok" });
    },
  });

  test("the runtime refuses api.tool with a reserved prefix even when a manifest lists it", async () => {
    for (const name of ["mod_hack", "sandbox_run", "sys_evil", "memory_steal", "context_foo"]) {
      const { ctx, tools } = kernel();
      const plugin = toolPlugin("notes_add");
      // An installed manifest that somehow lists the name (the schema refuses it): the facade still refuses.
      const manifest = {
        schemaVersion: 2, id: plugin.id, kind: "plugin", version: "1.0.0", minCoreVersion: "0.6.4", risk: "safe", category: "general",
        name: plugin.name, description: plugin.description, author: "test", entry: "src/index.ts",
        permissions: { channel: [], tools: [name], storage: [], network: [], secrets: [], automation: [] },
      } as unknown as PluginManifest;
      const renamed = definePlugin({ ...plugin, setup(api) { api.tool({ name, description: "A probe.", schema: z.object({}), anyOf: ["chat"], execute: async () => "ok" }); } });
      const manager = new PluginManager(ctx, [toPluginDefinition(renamed, { manifest, source: "installed" })], silentLog);
      expect(await enableError(manager, plugin.id)).toContain("the prefix " + name.slice(0, name.indexOf("_") + 1) + " is reserved for core tools");
      expect(tools.has(name)).toBe(false);
      await manager.disposeAll();
    }
  });

  test("the runtime registers a tool with an allowed prefix", async () => {
    const { ctx, tools } = kernel();
    const manager = new PluginManager(ctx, [toPluginDefinition(toolPlugin("discord_manage_role"))], silentLog);
    const status = await manager.enable("prefix-probe");
    expect(status.error).toBeUndefined();
    expect(tools.has("discord_manage_role")).toBe(true);
    await manager.disposeAll();
  });

  test("the mock host refuses a reserved prefix as the real one does", async () => {
    await expect(createTestHost(toolPlugin("sandbox_run"))).rejects.toThrow();
    const host = await createTestHost(toolPlugin("tg_sticker"));
    expect([...host.tools.keys()]).toEqual(["tg_sticker"]);
    await host.stop();
  });

  test("no scaffold template or fixture plugin asks for a reserved prefix", () => {
    const sources = [
      ...["channel-driver", "command-event", "kb-importer", "observer-llm", "tool", "tool-memory-skill"].map((t) => join(ROOT, "packages", "create-tgseek-plugin", "templates", t, "src", "index.ts")),
      ...["chat-notes", "github-watch", "http-json-watch", "web-toolkit"].map((p) => join(ROOT, "test", "fixtures", "plugins", p, "index.ts")),
    ];
    for (const file of sources) {
      let text: string;
      try { text = readFileSync(file, "utf8"); } catch { continue; }
      for (const [, list] of text.matchAll(/tools:\s*\[([^\]]*)\]/g)) {
        for (const [, name] of list!.matchAll(/"([a-z][a-z0-9_]*)"/g)) expect({ file, name, ok: isValidPluginToolName(name!) }).toEqual({ file, name, ok: true });
      }
    }
  });
});

// ---------------------------------------------------------------- 2. PluginLlmError

describe("PluginLlmError", () => {
  test("the contract class carries a typed class and a retry hint, and builds its message from them only", () => {
    const limited = new ContractLlmError("rate-limit", { status: 429, reason: "rate-limit" });
    expect(limited).toBeInstanceOf(ContractToolError);
    expect(limited).toMatchObject({ name: "PluginLlmError", errorClass: "rate-limit", retryable: true, status: 429 });
    expect(limited.message).toBe("The model call failed (HTTP 429, rate-limit).");
    // A label that is not a fixed word, an impossible status and an unknown class are dropped.
    const odd = new ContractLlmError("weird" as never, { status: 9999, reason: `key ${SECRET} leaked` });
    expect(odd).toMatchObject({ errorClass: "other", retryable: false });
    expect(odd.status).toBeUndefined();
    expect(odd.message).toBe("The model call failed.");
    for (const [cls, retryable] of [["timeout", true], ["server", true], ["auth", false], ["bad-request", false], ["unavailable", false], ["budget", false]] as const) {
      expect(new ContractLlmError(cls).retryable).toBe(retryable);
    }
    expect(contract.PluginLlmError).toBe(ContractLlmError);
  });

  test("the gateway turns every non-budget failure into a typed error without the provider's words", async () => {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const cases: Array<[unknown, string, boolean, string]> = [
      [new LlmError(`rate limited https://secret.internal/v1 key=${SECRET}`, 429, SECRET), "rate-limit", true, "The model call failed (HTTP 429, rate-limit)."],
      [new LlmError(`timed out at https://secret.internal ${SECRET}`, 504, SECRET), "timeout", true, "The model call failed (HTTP 504, timeout)."],
      [new LlmError(`upstream 503 ${SECRET}`, 503, `trace ${SECRET}`), "server", true, "The model call failed (HTTP 503, server)."],
      [new TypeError("fetch failed"), "server", true, "The model call failed (network)."],
      [new LlmError(`unauthorized ${SECRET}`, 401, `Bearer ${SECRET}`), "auth", false, "The model call failed (HTTP 401, auth)."],
      [new LlmError("context_length_exceeded", 400, "prompt is too long"), "bad-request", false, "The model call failed (HTTP 400, too-long)."],
      [new LlmError("blocked by policy", undefined, "unsafe", { kind: "policy" }), "bad-request", false, "The model call failed (refusal)."],
      [new LlmError("model slot \"fast\" is not configured"), "unavailable", false, "The model call failed."],
      [new LlmError("This model cannot read documents.", undefined, undefined, { kind: "unsuitable" }), "unavailable", false, "The model call failed (unsuitable)."],
      [new BudgetExhaustedError({ kind: "global", subject: null, limit: { usd: 1, tokens: 0 }, spent: { tokens: 100, costMicroUsd: 1_000_000 } }), "budget", false, "The model call failed (budget)."],
      [Object.assign(new Error(`upstream said ${SECRET}`), { status: 429 }), "rate-limit", true, "The model call failed (HTTP 429)."],
      [new Error(`provider down ${SECRET}`), "other", false, "The model call failed."],
    ];
    for (const [thrown, errorClass, retryable, message] of cases) {
      const gateway = new PluginLlmGateway({ llm: new FakeLlm(() => { throw thrown; }), usage: repos.usage, plugins: repos.plugins, timeZone: "UTC" });
      const err = await gateway.generate("llm-probe", { purpose: "summary", messages: [{ role: "user", content: "hi" }] }, new AbortController().signal).catch((e: unknown) => e) as PluginLlmError;
      expect(err).toBeInstanceOf(PluginLlmError);
      expect(err).toBeInstanceOf(PluginToolError);
      expect(err).toBeInstanceOf(ToolError);
      expect({ errorClass: err.errorClass, retryable: err.retryable, message: err.message }).toEqual({ errorClass: errorClass as never, retryable, message });
      expect(`${err.message}\n${err.stack}`).not.toContain(SECRET);
      expect(`${err.message}`).not.toContain("secret.internal");
      expect(err.cause).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------- 3. the exact draft id

describe("draftId on the final message of a streamed answer (OP-49)", () => {
  test("DraftStreamer.finish passes its draft id, and ActionPort sends it with the first chunk only", async () => {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const fake = new FakeChannel();
    fake.capabilities = { ...fake.capabilities, maxMessageLength: 60 };
    const { port } = makePort(repos, fake);
    const streamer = new DraftStreamer(port, GROUP_SCOPE, { replyTo: "41", intervalMs: 0 });
    await streamer.update("<p>half an answer</p>");
    const long = Array.from({ length: 6 }, (_, i) => `<p>Paragraph ${i} of a long final answer.</p>`).join("");
    const ids = await streamer.finish(long);
    expect(ids.length).toBeGreaterThan(1);
    const sent = fake.sent;
    expect(sent.length).toBe(ids.length);
    expect(sent[0]!.opts?.draftId).toBe(streamer.draftId);
    expect(sent[0]!.opts?.replyTo).toBe("41");
    for (const later of sent.slice(1)) {
      expect(later.opts?.draftId).toBeUndefined();
      expect(later.opts?.replyTo).toBeUndefined();
    }
    // The preview was offered under the same id.
    expect(fake.callsOf("sendDraft")[0]!.args[1]).toBe(streamer.draftId);
  });

  test("sendPlain and replaceHtml keep the id to the first message, and a send without it carries none", async () => {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const fake = new FakeChannel();
    fake.capabilities = { ...fake.capabilities, maxMessageLength: 40 };
    const { port } = makePort(repos, fake);
    await port.sendPlain(GROUP_SCOPE, "a plain answer that is clearly longer than forty characters in all", { draftId: 7 });
    const plain = fake.sent.map((m) => m.opts?.draftId);
    expect(plain.length).toBeGreaterThan(1);
    expect(plain[0]).toBe(7);
    expect(plain.slice(1).every((id) => id === undefined)).toBe(true);
    fake.calls = [];
    await port.replaceHtml(GROUP_SCOPE, "900", Array.from({ length: 4 }, (_, i) => `<p>Part ${i} of a long reply here.</p>`).join(""), { draftId: 8 });
    // The placeholder is edited with the first chunk; the overflow chunks never repeat the id.
    expect(fake.callsOf("edit")).toHaveLength(1);
    expect(fake.sent.length).toBeGreaterThan(0);
    expect(fake.sent.every((m) => m.opts?.draftId === undefined)).toBe(true);
    fake.calls = [];
    await port.sendHtml(GROUP_SCOPE, "<p>short</p>");
    expect(fake.sent[0]!.opts?.draftId).toBeUndefined();
  });
});

// ---------------------------------------------------------------- 4. DU-31 media providers

const MEDIA_PLUGIN = "voice-box";

interface MediaBehaviour {
  tts?: (request: { text: string; voice?: string; format?: string }) => unknown;
  stt?: (request: { bytes: Uint8Array; mime: string }) => unknown;
  image?: (request: { prompt: string }) => unknown;
}

function mediaPlugin(behaviour: MediaBehaviour, permissions: string[] = ["provider:tts", "provider:stt", "provider:image"]) {
  return definePlugin({
    id: MEDIA_PLUGIN, name: "Voice box", description: "Speech, transcripts and images.", version: "1.0.0",
    permissions: { automation: permissions },
    configSchema: z.object({}),
    setup(api) {
      api.ttsProvider({ id: "edge", name: "Voice box speech", voices: ["alto", "tenor"], synthesize: async (request) => behaviour.tts!(request) as never });
      api.sttProvider({ name: "Voice box ears", transcribe: async (request) => behaviour.stt!(request) as never });
      api.imageProvider({ id: "paint", name: "Voice box paint", generate: async (request) => behaviour.image!(request) as never });
    },
  });
}

function mediaWorld(behaviour: MediaBehaviour, permissions?: string[]) {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog });
  const media = new PluginMediaProviders();
  const ctx = createKernel({
    repos, tools: new ToolExecutor([], silentLog), playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
    pluginHost: { scopes, hooks, media },
  }, silentLog);
  const chosen: Record<PluginMediaKind, string | null> = { tts: MEDIA_PLUGIN, stt: MEDIA_PLUGIN, image: MEDIA_PLUGIN };
  const llm = new LlmRegistry(repos, silentLog);
  const multimodal = new MultimodalClient(llm, repos, undefined, { voice: () => "tenor", plugins: media, pluginFor: (kind) => chosen[kind] });
  const manager = new PluginManager(ctx, [toPluginDefinition(mediaPlugin(behaviour, permissions))], silentLog);
  cleanups.push(() => manager.disposeAll());
  const usage = () => repos.db.query<{ slot: string; purpose: string; provider_id: string; model_id: string; ok: number; error_class: string; input_tokens: number; scope_key: string | null }, []>(
    "SELECT slot, purpose, provider_id, model_id, ok, error_class, input_tokens, scope_key FROM usage_events ORDER BY id").all();
  return { repos, scopes, media, multimodal, manager, chosen, usage };
}

describe("DU-31 plugin media providers", () => {
  test("the permissions are standard automation entries, and each provider needs its own", async () => {
    for (const entry of ["provider:tts", "provider:stt", "provider:image"]) {
      expect(normalizePermissions({ automation: [entry] }).automation).toEqual([entry]);
      expect(minimumRisk(normalizePermissions({ automation: [entry] }))).toBe("standard");
    }
    for (const missing of ["provider:tts", "provider:stt", "provider:image"]) {
      const w = mediaWorld({}, ["provider:tts", "provider:stt", "provider:image"].filter((entry) => entry !== missing));
      expect(await enableError(w.manager, MEDIA_PLUGIN)).toContain(`"automation" permission for ${missing}`);
      expect(w.media.list("tts")).toEqual([]);
    }
    // The mock host throws the same typed permission error.
    const probe = definePlugin({
      id: "no-media", name: "No media", description: "Asks for nothing.", version: "1.0.0", configSchema: z.object({}),
      setup(pluginApi) { pluginApi.ttsProvider({ name: "x", synthesize: async () => ({ bytes: MP3, mime: "audio/mpeg", format: "mp3" }) }); },
    });
    await expect(createTestHost(probe)).rejects.toBeInstanceOf(PluginPermissionError);
  });

  test("speech, transcripts and images go to the chosen plugin, are checked and recorded as plugin:<id>", async () => {
    const seen: unknown[] = [];
    const w = mediaWorld({
      tts: (request) => { seen.push(request); return { bytes: MP3, mime: "audio/mpeg", format: "mp3" }; },
      stt: (request) => { seen.push(request); return { text: `  heard the code ${SECRET} clearly `, language: "en" }; },
      image: (request) => { seen.push(request); return { bytes: PNG, mime: "image/png", revisedPrompt: `a cat with ${SECRET}` }; },
    });
    expect(w.multimodal.configured("tts")).toBe(false);
    await w.manager.enable(MEDIA_PLUGIN);
    for (const kind of ["tts", "stt", "image"] as const) expect(w.multimodal.configured(kind)).toBe(true);
    expect(w.multimodal.listPluginProviders("tts")).toEqual([{ pluginId: MEDIA_PLUGIN, providerId: `plugin:${MEDIA_PLUGIN}`, id: "edge", name: "Voice box speech", voices: ["alto", "tenor"] }]);
    expect(w.multimodal.listPluginProviders("stt")[0]).toMatchObject({ id: "default", name: "Voice box ears" });

    const speech = await w.multimodal.synthesize(`Say ${SECRET} out loud`, { format: "opus", voice: "soprano", subject: { scopeKey: GROUP_SCOPE } });
    expect(speech).toEqual({ bytes: MP3, mime: "audio/mpeg", extension: "mp3" });
    // The text is masked before the plugin sees it; a voice it does not list gives way to the operator's.
    expect(seen[0]).toMatchObject({ format: "opus", voice: "tenor" });
    expect((seen[0] as { text: string }).text).not.toContain(SECRET);

    const transcript = await w.multimodal.transcribe(OGG, { mime: "audio/ogg; codecs=opus", filename: "memo.ogg", subject: { scopeKey: GROUP_SCOPE } });
    expect(transcript!.text.startsWith("heard the code")).toBe(true);
    expect(transcript!.text).not.toContain(SECRET);
    expect(transcript!.language).toBe("en");
    expect(seen[1]).toMatchObject({ mime: "audio/ogg", filename: "memo.ogg" });

    const image = await w.multimodal.generateImage(`draw ${SECRET}`, { size: "1024x1024", subject: { scopeKey: GROUP_SCOPE } });
    expect(image.mime).toBe("image/png");
    expect(image.revisedPrompt).not.toContain(SECRET);
    expect((seen[2] as { prompt: string }).prompt).not.toContain(SECRET);

    expect(w.usage()).toEqual([
      expect.objectContaining({ slot: "tts", purpose: "media", provider_id: `plugin:${MEDIA_PLUGIN}`, model_id: "edge", ok: 1, scope_key: GROUP_SCOPE }),
      expect.objectContaining({ slot: "stt", purpose: "media", provider_id: `plugin:${MEDIA_PLUGIN}`, model_id: "default", ok: 1 }),
      expect.objectContaining({ slot: "image", purpose: "media", provider_id: `plugin:${MEDIA_PLUGIN}`, model_id: "paint", ok: 1 }),
    ]);
    expect(w.usage()[0]!.input_tokens).toBeGreaterThan(0);
  });

  test("what a plugin hands back is checked: size cap, real format, matching MIME type, no plugin words", async () => {
    let tts: unknown;
    let image: unknown;
    const stt: unknown = { text: 42 };
    const w = mediaWorld({ tts: () => tts, image: () => image, stt: () => stt });
    await w.manager.enable(MEDIA_PLUGIN);
    const ttsFails = async (answer: unknown, key: string) => {
      tts = answer;
      const err = await w.multimodal.synthesize("hello", { subject: { scopeKey: GROUP_SCOPE } }).catch((e: unknown) => e) as ToolError;
      expect(err).toBeInstanceOf(ToolError);
      expect(err.msg?.key as string | undefined).toBe(key);
    };
    await ttsFails({ bytes: new Uint8Array(MAX_GENERATED_BYTES + 1), mime: "audio/mpeg", format: "mp3" }, "llm.media.tooLarge");
    await ttsFails({ bytes: new Uint8Array(0), mime: "audio/mpeg", format: "mp3" }, "llm.media.noAudio");
    await ttsFails({ bytes: PNG, mime: "audio/mpeg", format: "mp3" }, "llm.media.noAudio");
    await ttsFails({ bytes: MP3, mime: "audio/ogg", format: "mp3" }, "llm.media.noAudio");
    await ttsFails({ bytes: OGG, mime: "audio/mpeg", format: "mp3" }, "llm.media.noAudio");
    await ttsFails({ bytes: MP3, mime: "audio/mpeg", format: "flac" }, "llm.media.noAudio");
    await ttsFails("not an object", "llm.media.noAudio");
    tts = { bytes: OGG, mime: "audio/opus", format: "opus" };
    expect(await w.multimodal.synthesize("hello", { format: "opus", subject: { scopeKey: GROUP_SCOPE } })).toMatchObject({ mime: "audio/ogg", extension: "ogg" });

    const imageFails = async (answer: unknown, key: string) => {
      image = answer;
      const err = await w.multimodal.generateImage("a cat", { subject: { scopeKey: GROUP_SCOPE } }).catch((e: unknown) => e) as ToolError;
      expect(err.msg?.key as string | undefined).toBe(key);
    };
    await imageFails({ bytes: new Uint8Array(MAX_GENERATED_BYTES + 1), mime: "image/png" }, "llm.media.tooLarge");
    await imageFails({ bytes: MP3, mime: "image/png" }, "llm.media.noImage");
    await imageFails({ bytes: PNG, mime: "image/jpeg" }, "llm.media.noImage");
    await imageFails({ bytes: "AAAA", mime: "image/png" }, "llm.media.noImage");

    const err = await w.multimodal.transcribe(OGG, { mime: "audio/ogg", subject: { scopeKey: GROUP_SCOPE } }).catch((e: unknown) => e) as ToolError;
    expect(err.msg?.key).toBe("llm.media.noTranscript");
    // A plugin's own exception never reaches the caller, only the fixed message of the slot.
    const failing = mediaWorld({ stt: () => { throw new Error(`backend exploded: ${SECRET}`); } });
    await failing.manager.enable(MEDIA_PLUGIN);
    const thrown = await failing.multimodal.transcribe(OGG, { mime: "audio/ogg", subject: { scopeKey: GROUP_SCOPE } }).catch((e: unknown) => e) as ToolError;
    expect(thrown.msg?.key).toBe("llm.media.failed");
    expect(thrown.message).not.toContain(SECRET);
    expect(failing.usage()).toEqual([expect.objectContaining({ slot: "stt", ok: 0, error_class: "other", provider_id: `plugin:${MEDIA_PLUGIN}` })]);
    expect(w.usage().filter((row) => row.ok === 0).length).toBeGreaterThan(5);
  });

  test("a conversation that switched the plugin off sends it nothing; a stopped plugin is gone from every slot", async () => {
    let calls = 0;
    const w = mediaWorld({ tts: () => { calls++; return { bytes: MP3, mime: "audio/mpeg", format: "mp3" }; } });
    await w.manager.enable(MEDIA_PLUGIN);
    const off = groupScope("-100777");
    w.scopes.set(MEDIA_PLUGIN, off, false, "test");
    const refused = await w.multimodal.synthesize("hi", { subject: { scopeKey: off } }).catch((e: unknown) => e) as ToolError;
    expect(refused.msg?.key).toBe("llm.media.providerUnavailable");
    expect(calls).toBe(0);
    expect(w.usage()).toEqual([]);

    // A named backend that is not registered fails; a chosen one that stopped leaves the slot to its model.
    const named = await w.multimodal.synthesize("hi", { plugin: "someone-else" }).catch((e: unknown) => e) as ToolError;
    expect(named.msg?.key).toBe("llm.media.providerUnavailable");

    await w.manager.disable(MEDIA_PLUGIN);
    for (const kind of ["tts", "stt", "image"] as const) {
      expect(w.media.list(kind)).toEqual([]);
      expect(w.multimodal.configured(kind)).toBe(false);
    }
    const unconfigured = await w.multimodal.synthesize("hi").catch((e: unknown) => e) as ToolError;
    expect(unconfigured.msg?.key).toBe("llm.media.slotMissing");
    expect(await w.multimodal.transcribe(OGG, { mime: "audio/ogg" })).toBeNull();
    expect(calls).toBe(0);
  });

  test("a plugin that never answers is not waited for past the timeout", async () => {
    let release: (value: unknown) => void = () => {};
    // The plugin never looks at its signal; it is let go at the end so the plugin can stop.
    const w = mediaWorld({ image: () => new Promise((resolve) => { release = resolve; }) });
    await w.manager.enable(MEDIA_PLUGIN);
    const controller = new AbortController();
    const pending = w.multimodal.generateImage("a slow cat", { signal: controller.signal, subject: { scopeKey: GROUP_SCOPE } }).catch((e: unknown) => e);
    await Bun.sleep(10);
    controller.abort();
    const err = await pending as ToolError;
    expect(err.msg?.key).toBe("llm.media.timeout");
    expect(w.usage()).toEqual([expect.objectContaining({ slot: "image", ok: 0, error_class: "cancelled" })]);
    expect(PLUGIN_MEDIA_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    release(undefined);
  });

  test("the operator's choice is a runtime setting that defaults to none", () => {
    const repos = freshRepos();
    cleanups.push(() => repos.db.close());
    const settings = new RuntimeSettings(repos.settings);
    expect(settings.values.mediaPlugins).toEqual({ tts: null, stt: null, image: null });
    expect(mediaPluginsSchema.safeParse({ tts: "Bad Id" }).success).toBe(false);
    expect(mediaPluginsSchema.parse({ stt: MEDIA_PLUGIN })).toEqual({ tts: null, stt: MEDIA_PLUGIN, image: null });
  });

  test("audio formats are told apart by their first bytes", () => {
    expect(audioFormatOf(MP3)).toBe("mp3");
    expect(audioFormatOf(Uint8Array.from([0xff, 0xf3, 0x44]))).toBe("mp3");
    expect(audioFormatOf(OGG)).toBe("opus");
    expect(audioFormatOf(Uint8Array.from([..."RIFF\0\0\0\0WAVEfmt "].map((c) => c.charCodeAt(0))))).toBe("wav");
    expect(audioFormatOf(PNG)).toBeUndefined();
  });

  test("the mock host of @tgseek/sdk/testing registers and runs all three provider kinds", async () => {
    const plugin = definePlugin({
      id: "mock-media", name: "Mock media", description: "All three kinds.", version: "1.0.0",
      permissions: { automation: ["provider:tts", "provider:stt", "provider:image"] },
      configSchema: z.object({}),
      setup(api) {
        api.ttsProvider({ name: "Speech", synthesize: async (request) => ({ bytes: MP3, mime: "audio/mpeg", format: request.format ?? "mp3" }) });
        api.provide("stt", { name: "Ears", transcribe: async (request) => ({ text: `${request.bytes.byteLength} bytes of ${request.mime}` }) });
        api.imageProvider({ name: "Paint", generate: async (request) => ({ bytes: PNG, mime: "image/png", revisedPrompt: request.prompt.toUpperCase() }) });
      },
    });
    const host = await createTestHost(plugin);
    expect(host.ttsProvider?.name).toBe("Speech");
    expect(host.sttProvider?.name).toBe("Ears");
    expect(host.imageProvider?.name).toBe("Paint");
    expect((await host.synthesize("hello")).format).toBe("mp3");
    expect((await host.transcribe({ bytes: OGG, mime: "audio/ogg" })).text).toBe(`${OGG.byteLength} bytes of audio/ogg`);
    expect((await host.generateImage("a cat")).revisedPrompt).toBe("A CAT");
    await host.stop();
    await expect(host.synthesize("again")).rejects.toThrow();
  });
});

// ---------------------------------------------------------------- 5. the version

test("the SDK is 2.6.0 and the packages and templates agree", () => {
  expect(SDK_VERSION).toBe("2.6.0");
  for (const pkg of ["sdk", "create-tgseek-plugin"]) {
    expect(JSON.parse(readFileSync(join(ROOT, "packages", pkg, "package.json"), "utf8")).version).toBe("2.6.0");
  }
  for (const template of ["channel-driver", "command-event", "kb-importer", "observer-llm", "tool", "tool-memory-skill"]) {
    const manifest = JSON.parse(readFileSync(join(ROOT, "packages", "create-tgseek-plugin", "templates", template, "package.json"), "utf8"));
    expect({ ...manifest.dependencies, ...manifest.devDependencies }["@tgseek/sdk"]).toBe("^2.6.0");
  }
});
