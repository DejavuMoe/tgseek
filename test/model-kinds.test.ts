import { afterEach, expect, test } from "bun:test";
import { SLOT_DEFAULTS } from "../src/config";
import { kindMismatch, modelCapabilities, mediaKindOf, slotKind } from "../src/llm/model-catalog";
import { scopeFromKey } from "../src/scope";
import { sysChatModel, sysFallbackManage, sysSlotAssign } from "../src/tools/system";
import { ToolError } from "../src/tools/types";
import { freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, OWNER_ID, PLATFORM, silentLog } from "./helpers";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function setup() {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  repos.providers.upsert({ id: "gateway", protocol: "openai", baseUrl: "https://models.example/v1", apiKey: "", enabled: true, extraHeaders: {} });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  const probes: string[] = [];
  const llm = {
    capabilities: (provider: { id: string; protocol: string }, modelId: string) =>
      modelCapabilities(provider, modelId, repos.providers.getModel(provider.id, modelId)),
    probe: async (providerId: string, modelId: string) => {
      probes.push(`${providerId}/${modelId}`);
      return { steps: [{ ok: true }, { ok: true }] };
    },
    clearCooldown: () => 0,
  };
  const ctx = {
    caller: { id: OWNER_ID, displayName: "Owner", caps: new Set(["system" as const]), isOwner: true },
    scope: scopeFromKey(GROUP_SCOPE)!,
    chatTitle: "Group",
    isOwnerDm: true,
    services: { repos, llm, fallback: {} } as any,
    log: silentLog,
  } as any;
  return { repos, ctx, probes };
}

test("a model's kind comes from the operator's word, else its name, else it is an assumed chat model", () => {
  expect(mediaKindOf("tts-1-hd")).toBe("tts");
  expect(mediaKindOf("whisper-large-v3")).toBe("stt");
  expect(mediaKindOf("BAAI/bge-m3")).toBe("embedding");
  expect(mediaKindOf("gpt-image-1")).toBe("image");
  expect(mediaKindOf("qwen-image")).toBe("image");
  expect(mediaKindOf("claude-sonnet-4-6")).toBeNull();
  // A recognition model whose name also says "speech" is speech to text.
  expect(mediaKindOf("TeleAI/TeleSpeechASR")).toBe("stt");
  expect(mediaKindOf("ibm-granite/granite-speech-3.3-8b")).toBe("stt");
  expect(mediaKindOf("FunAudioLLM/SenseVoiceSmall-asr")).toBe("stt");
  expect(mediaKindOf("gpt-4o-mini-tts")).toBe("tts");
  expect(mediaKindOf("gpt-4o-transcribe")).toBe("stt");
  for (const chat of ["gpt-5.2", "claude-opus-4-6", "gemini-3-flash-preview", "deepseek-v4-pro", "qwen3-max", "glm-4.6", "mistral-large-latest", "llama-4-maverick", "gemma-3n-e4b-it"]) {
    expect(mediaKindOf(chat)).toBeNull();
  }
  expect(slotKind("planner")).toBe("chat");
  expect(slotKind("embedding")).toBe("embedding");
  const provider = { id: "gateway", protocol: "openai" };
  expect(modelCapabilities(provider, "claude-sonnet-4-6")).toMatchObject({ kind: "chat", kindKnown: true });
  expect(modelCapabilities(provider, "house-model")).toMatchObject({ kind: "chat", kindKnown: false });
  expect(modelCapabilities(provider, "house-model", { kind: "tts", pricePerMChars: 15 })).toMatchObject({ kind: "tts", kindKnown: true, pricePerMChars: 15 });
  // The operator's word wins over the name.
  expect(modelCapabilities(provider, "tts-1", { kind: "chat" })).toMatchObject({ kind: "chat", kindKnown: true });
  // Gemini transcribes with a chat model: such a model may serve stt there, and only there.
  const gemini = { id: "google", protocol: "gemini" };
  expect(kindMismatch(gemini, "gemini-3-flash-preview", null, "stt")).toBeNull();
  expect(kindMismatch(provider, "claude-sonnet-4-6", null, "stt")).toBe("chat");
  expect(kindMismatch(gemini, "gemini-3-flash-preview", null, "tts")).toBe("chat");
  expect(kindMismatch(provider, "house-model", null, "image")).toBeNull();
});

test("sys_slot_assign and sys_chat_model refuse a model of another kind before probing it", async () => {
  const { repos, ctx, probes } = setup();
  const refusal = await sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "text-embedding-3-small", skipProbe: false }, ctx).catch((err: unknown) => err);
  expect(refusal).toBeInstanceOf(ToolError);
  expect(String((refusal as ToolError).message)).toContain("embedding model");
  await expect(sysSlotAssign.execute({ slot: "chat", providerId: "gateway", modelId: "tts-1", skipProbe: true }, ctx)).rejects.toThrow(ToolError);
  expect(probes).toEqual([]);
  expect(repos.providers.getSlot("tts")).toBeNull();

  expect(await sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "tts-1", skipProbe: false }, ctx)).toMatchObject({ ok: true, switched: true });
  // A name that says nothing is let through; a kind the operator stated is held to.
  expect(await sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "house-model", skipProbe: true }, ctx)).toMatchObject({ ok: true });
  repos.providers.upsertModel({ providerId: "gateway", modelId: "house-model", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "embedding" });
  // The slot holds house-model, so it is not judged again; once the slot moves on, it cannot come back.
  expect(await sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "tts-1", skipProbe: true }, ctx)).toMatchObject({ ok: true });
  await expect(sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "house-model", skipProbe: true }, ctx)).rejects.toThrow(ToolError);

  probes.length = 0;
  await expect(sysChatModel.execute({ providerId: "gateway", modelId: "whisper-1" }, ctx)).rejects.toThrow(ToolError);
  await expect(sysChatModel.execute({ providerId: "gateway", modelId: "house-model" }, ctx)).rejects.toThrow(ToolError);
  // The fallback chain stands in for chat, whether set as a chain or one model.
  await expect(sysFallbackManage.execute({ action: "set", models: [{ providerId: "gateway", modelId: "tts-1" }], skipProbe: true } as any, ctx)).rejects.toThrow("text-to-speech model");
  await expect(sysFallbackManage.execute({ action: "set", providerId: "gateway", modelId: "whisper-1", skipProbe: true } as any, ctx)).rejects.toThrow("speech-to-text model");
  expect(probes).toEqual([]);
  expect(repos.settings.getChat(GROUP_SCOPE)?.modelOverride ?? null).toBeNull();
  expect(await sysChatModel.execute({ providerId: "gateway", modelId: "claude-sonnet-4-6" }, ctx)).toMatchObject({ ok: true, switched: true });
});

test("a slot set up before kinds existed keeps its model when the owner asks again", async () => {
  const { repos, ctx } = setup();
  repos.providers.assignSlot({ slot: "tts", providerId: "gateway", modelId: "claude-sonnet-4-6", ...SLOT_DEFAULTS.tts });
  expect(await sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "claude-sonnet-4-6", timeoutMs: 45_000, skipProbe: true }, ctx)).toMatchObject({ ok: true });
  expect(repos.providers.getSlot("tts")?.timeoutMs).toBe(45_000);
  await expect(sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "claude-opus-4-6", skipProbe: true }, ctx)).rejects.toThrow("a chat model; the tts slot takes a text-to-speech model");
});

test("a model already in the fallback chain is not judged again when the chain is saved", async () => {
  const { ctx } = setup();
  ctx.services.fallback = {
    status: () => ({ mode: "manual", backups: [{ providerId: "gateway", modelId: "flux-chat-free" }] }),
    setChain: async () => { throw new Error("chain reached the manager"); },
  };
  await expect(sysFallbackManage.execute({ action: "set", models: [{ providerId: "gateway", modelId: "flux-chat-free" }], skipProbe: true } as any, ctx))
    .rejects.toThrow("chain reached the manager");
  await expect(sysFallbackManage.execute({ action: "set", models: [{ providerId: "gateway", modelId: "flux-chat-free" }, { providerId: "gateway", modelId: "tts-1" }], skipProbe: true } as any, ctx))
    .rejects.toThrow("text-to-speech model");
});
