import { afterEach, expect, test } from "bun:test";
import { modelCapabilities, mediaKindOf, slotKind } from "../src/llm/model-catalog";
import { scopeFromKey } from "../src/scope";
import { sysChatModel, sysSlotAssign } from "../src/tools/system";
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
    services: { repos, llm } as any,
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
  expect(slotKind("planner")).toBe("chat");
  expect(slotKind("embedding")).toBe("embedding");
  const provider = { id: "gateway", protocol: "openai" };
  expect(modelCapabilities(provider, "claude-sonnet-4-6")).toMatchObject({ kind: "chat", kindKnown: true });
  expect(modelCapabilities(provider, "house-model")).toMatchObject({ kind: "chat", kindKnown: false });
  expect(modelCapabilities(provider, "house-model", { kind: "tts", pricePerMChars: 15 })).toMatchObject({ kind: "tts", kindKnown: true, pricePerMChars: 15 });
  // The operator's word wins over the name.
  expect(modelCapabilities(provider, "tts-1", { kind: "chat" })).toMatchObject({ kind: "chat", kindKnown: true });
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
  await expect(sysSlotAssign.execute({ slot: "tts", providerId: "gateway", modelId: "house-model", skipProbe: true }, ctx)).rejects.toThrow(ToolError);

  probes.length = 0;
  await expect(sysChatModel.execute({ providerId: "gateway", modelId: "whisper-1" }, ctx)).rejects.toThrow(ToolError);
  await expect(sysChatModel.execute({ providerId: "gateway", modelId: "house-model" }, ctx)).rejects.toThrow(ToolError);
  expect(probes).toEqual([]);
  expect(repos.settings.getChat(GROUP_SCOPE)?.modelOverride ?? null).toBeNull();
  expect(await sysChatModel.execute({ providerId: "gateway", modelId: "claude-sonnet-4-6" }, ctx)).toMatchObject({ ok: true, switched: true });
});
