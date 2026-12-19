import { afterEach, expect, test } from "bun:test";
import { CHAT_ACTIONS, defineChannelDriver, SDK_VERSION, type ChatAction, type OutboundMedia, z } from "@tgseek/sdk";
import { createTestChannelPort } from "@tgseek/sdk/testing";
import { ActionPort, OutboundValidationError } from "../src/channels/action-port";
import { composeChannelAdapter } from "../src/channels/drivers";
import { SLOT_DEFAULTS } from "../src/config";
import { MULTIMODAL_SLOTS } from "../src/db/repo/providers";
import { slotKind } from "../src/llm/model-catalog";
import { MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { registerSecret } from "../src/logger";
import { hiddenMarker, PrivacyGuard } from "../src/privacy";
import { sysSlotAssign } from "../src/tools/system";
import { BOT, FAKE_CAPABILITIES, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, silentLog, toolCtx } from "./helpers";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const repos = freshRepos({ owner: true });
  cleanups.push(() => repos.db.close());
  const mock = createTestChannelPort(BOT);
  const adapter = { port: mock.port, async start() {}, async stop() {} };
  const driver = defineChannelDriver({
    platform: BOT.platform, name: "Test", description: "Test", capabilities: FAKE_CAPABILITIES,
    instanceConfigSchema: z.object({}), createInstance: () => adapter,
  });
  const { port } = composeChannelAdapter(INSTANCE, driver, adapter);
  const privacy = new PrivacyGuard({ isOwnerDm: () => false, log: silentLog, detectPublicIp: false });
  const action = new ActionPort({ findPort: () => port, isRunning: () => true }, repos, silentLog, privacy);
  return { action, mock, repos };
}

const track: OutboundMedia = { kind: "audio", bytes: Uint8Array.of(1), filename: "track.mp3" };
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff);
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10);

test("SDK 2.8.0 passes scrubbed track details and JPEG/PNG covers through the driver", async () => {
  expect(SDK_VERSION).toBe("2.8.0");
  const { action, mock } = fixture();
  const secret = "private-track-token";
  registerSecret(secret);
  const title = "  A\nB\x00 " + secret + "!";
  const performer = " \x7f" + secret + "🎵".repeat(130);
  const thumbnail = new Uint8Array(200 * 1024);
  thumbnail.set(png);
  await action.sendMedia(GROUP_SCOPE, { ...track, title, performer, thumbnail });
  const sent = mock.media[0]!.media;
  expect(sent.title).toBe("AB " + hiddenMarker() + "!");
  expect(sent.performer).toStartWith(hiddenMarker());
  expect(Array.from(sent.performer!)).toHaveLength(128);
  expect(sent.thumbnail).toBe(thumbnail);
  await action.sendMedia(GROUP_SCOPE, { ...track, title: "x".repeat(129), performer: "\t\n  ", thumbnail: jpeg });
  expect(mock.media[1]!.media).toMatchObject({ title: "x".repeat(128), thumbnail: jpeg });
  expect(mock.media[1]!.media).not.toHaveProperty("performer");
  await action.sendMedia(GROUP_SCOPE, { ...track, title: "\0  " });
  expect(mock.media[2]!.media).not.toHaveProperty("title");
});

test("invalid and oversized thumbnails fail before any driver call", async () => {
  const { action, mock } = fixture();
  const oversized = new Uint8Array(200 * 1024 + 1);
  oversized.set(jpeg);
  for (const thumbnail of [oversized, new Uint8Array(), png.slice(0, 7), Buffer.from("GIF89a"), Array.from(jpeg) as unknown as Uint8Array]) {
    await expect(action.sendMedia(GROUP_SCOPE, { ...track, thumbnail })).rejects.toBeInstanceOf(OutboundValidationError);
  }
  expect(mock.media).toHaveLength(0);
});

test("invalid chat actions never reach a driver or its typing fallback", async () => {
  const { action, mock, repos } = fixture();
  const legacy = makePort(repos);
  const invalid = "invalid" as ChatAction;
  await action.sendChatAction(GROUP_SCOPE, invalid);
  await legacy.port.sendChatAction(GROUP_SCOPE, invalid);
  expect(mock.chatActions).toHaveLength(0);
  expect(legacy.fake.callsOf("sendTyping")).toHaveLength(0);
});

test("chat actions reach the driver with their thread and fall back only on legacy ports", async () => {
  expect(CHAT_ACTIONS).toEqual(["typing", "upload_photo", "upload_audio", "upload_video", "record_voice", "upload_document"]);
  const { action, mock, repos } = fixture();
  const uploads: ChatAction[] = ["upload_audio", "upload_video"];
  for (const kind of uploads) await action.sendChatAction(GROUP_SCOPE, kind, "7");
  expect(mock.chatActions).toEqual(uploads.map((action) => ({ chatId: GROUP_ID, action, threadId: "7" })));
  mock.port.sendChatAction = async () => { throw new Error("offline"); };
  await expect(action.sendChatAction(GROUP_SCOPE, "typing")).resolves.toBeUndefined();
  const legacy = makePort(repos);
  await legacy.port.sendChatAction(GROUP_SCOPE, "upload_document", "8");
  expect(legacy.fake.callsOf("sendTyping")[0]!.args).toEqual([GROUP_ID, "8"]);
  legacy.fake.handlers.sendTyping = () => { throw new Error("offline"); };
  await expect(legacy.port.sendChatAction(GROUP_SCOPE, "record_voice")).resolves.toBeUndefined();
});

test("music and video have independent models and deadlines, with no chat or plugin stand-in", async () => {
  expect(MULTIMODAL_SLOTS).toEqual(["stt", "tts", "image", "music", "video", "embedding"]);
  const { repos, action } = fixture();
  const providerId = "google";
  repos.providers.upsert({ id: providerId, protocol: "gemini", baseUrl: "https://example.test", apiKey: "", enabled: true, extraHeaders: {} });
  const llm = new LlmRegistry(repos, silentLog);
  const client = new MultimodalClient(llm, repos, silentLog, { pluginFor: () => { throw new Error("unexpected plugin lookup"); } });
  repos.providers.assignSlot({ slot: "chat", providerId, modelId: "gemini-3-flash-preview", ...SLOT_DEFAULTS.chat });
  const ctx = toolCtx(makeServices(repos, action, { llm }));
  llm.listModels = async () => ["lyria-4", "gemini-omni-1.2"];
  expect(sysSlotAssign.schema.safeParse({ slot: "chat", providerId, modelId: "chat", maxTokens: 0 }).success).toBe(false);
  for (const [slot, modelId, timeoutMs] of [["music", "lyria-4", 300_000], ["video", "gemini-omni-1.2", 240_000]] as const) {
    expect(slotKind(slot)).toBe(slot);
    expect(client.configured(slot)).toBe(false);
    expect(SLOT_DEFAULTS[slot]).toEqual({ temperature: 0.7, maxTokens: 0, timeoutMs });
    const args = sysSlotAssign.schema.parse({ slot, providerId, modelId });
    expect(sysSlotAssign.schema.safeParse({ ...args, ...SLOT_DEFAULTS[slot] }).success).toBe(true);
    expect(await sysSlotAssign.execute({ ...args, modelId: "unlisted" }, ctx)).toMatchObject({ switched: false });
    expect(repos.providers.getSlot(slot)).toBeNull();
    expect(await sysSlotAssign.execute(args, ctx)).toMatchObject({ ok: true, switched: true });
    expect(repos.providers.getSlot(slot)).toMatchObject({ modelId, providerId, ...SLOT_DEFAULTS[slot] });
    expect(client.configured(slot)).toBe(true);
    expect(llm.resolve(slot)).toMatchObject({ modelId, timeoutMs });
  }
  repos.providers.assignSlot({ slot: "music", providerId, modelId: "gemini-omni-1.2", ...SLOT_DEFAULTS.music });
  expect(client.configured("music")).toBe(false);
  expect(client.configured("video")).toBe(true);
});
