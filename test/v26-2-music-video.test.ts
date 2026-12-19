import { afterEach, expect, spyOn, test } from "bun:test";
import { mediaJobsFor, mediaSessionReplyAnnotation } from "../src/agent/media-jobs";
import type { ChatAction, OutboundMedia, OutboundOptions } from "../src/channels/types";
import { SLOT_DEFAULTS } from "../src/config";
import { ActionTokenStore } from "../src/format/action-tokens";
import { requestInteraction } from "../src/llm/interactions";
import { MAX_GENERATED_MUSIC_BYTES, MAX_GENERATED_VIDEO_BYTES, MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { mediaGenerateMusic, mediaGenerateVideo } from "../src/tools/media";
import { modConfigChat } from "../src/tools/mod";
import { ToolError } from "../src/tools/types";
import { WebAdminServer } from "../src/web-admin";
import { freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS, toolCtx } from "./helpers";

const mp3 = Buffer.from("ID3-song").toString("base64");
const mp4 = Buffer.from("0000ftypisom").toString("base64");
const wav = { type: "audio", mimeType: "audio/wav", base64: wavFile(3).toString("base64"), durationSec: 3 } as const;
const images = Array.from({ length: 6 }, (_, n) => ({
  type: "image", mimeType: "image/gif", base64: Buffer.from("GIF89a" + n).toString("base64"),
} as const));
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function fixture(reply?: (path: string, model: string) => Response) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  const seen: { path: string; body: { model: string; input?: { type: string; data?: string; text?: string }[] } }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = await req.json() as typeof seen[number]["body"];
      seen.push({ path, body });
      if (reply) return reply(path, body.model);
      const music = body.model === "lyria-4";
      return Response.json({
        id: "turn-" + seen.length, steps: [{ type: "model_output", content: [
          { type: "thought", text: "hidden" }, { type: "text", text: "Chorus <b>song</b> lyric-secret-8462" },
          { type: music ? "audio" : "video", data: music ? mp3 : mp4 },
        ] }], usage: { total_input_tokens: 7, total_output_tokens: 11 },
      });
    },
  });
  cleanup.push(() => server.stop(true));
  repos.providers.upsert({ id: "google", protocol: "gemini", enabled: true, baseUrl: server.url.href + "v1/", extraHeaders: {}, apiKey: "test" });
  for (const [slot, modelId] of [["music", "lyria-4"], ["video", "gemini-omni-1.2-flash"]] as const) {
    repos.providers.assignSlot({ slot, modelId, providerId: "google", ...SLOT_DEFAULTS[slot] });
  }
  const llm = new LlmRegistry(repos, silentLog);
  const multimodal = new MultimodalClient(llm, repos);
  const { port, fake } = makePort(repos);
  const sent: { media: OutboundMedia; opts?: OutboundOptions }[] = [];
  const uploads: { chatId: string; action: ChatAction; threadId?: string }[] = [];
  fake.port.sendMedia = async (_, media, opts) => String(700 + sent.push({ media, opts }));
  fake.port.sendChatAction = async (chatId, action, threadId) => { uploads.push({ chatId, action, threadId }); };
  const services = makeServices(repos, port, { multimodal, llm });
  const owner = toolCtx(services, { scopeKey: GROUP_SCOPE });
  owner.turn = { triggerMessageId: "42", threadId: "6" };
  const member = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "7" });
  const actions = new ActionTokenStore({ repo: repos.actionTokens });
  const jobs = mediaJobsFor(repos);
  jobs.register(actions);
  return { repos, llm, seen, sent, uploads, fake, services, multimodal, owner, member, jobs, actions };
}

test("admin chat config protects and persists independent group music and video switches", async () => {
  const { repos, services, llm } = fixture();
  const credentials = { username: "admin", password: "correct horse battery" };
  const passwordHash = await Bun.password.hash(credentials.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: credentials.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, llm, owners: services.owners, jobs: services.jobs, playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
  }, { ...repos, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port + "/api/";
  const headers = new Headers({ "content-type": "application/json" });
  const call = (path: string, method = "GET", body?: unknown) => fetch(base + path, { method, headers, body: JSON.stringify(body) });
  const group = "chats/" + encodeURIComponent(GROUP_SCOPE);
  const path = group + "/config";
  const off = { allowMemberMusic: false, allowMemberVideo: false };
  const on = { allowMemberMusic: true, allowMemberVideo: true };
  expect((await call(path)).status).toBe(401);
  const login = await call("auth/login", "POST", credentials);
  headers.set("cookie", login.headers.get("set-cookie")!.split(";")[0]!);
  expect((await call(path, "PUT", on)).status).toBe(403);
  headers.set("x-csrf-token", (await login.json() as { csrfToken: string }).csrfToken);
  expect(await (await call(path)).json()).toMatchObject(off);
  expect((await call(path, "PUT", { allowMemberMusic: "true" })).status).toBe(400);
  expect(await (await call(path, "PUT", on)).json()).toMatchObject(on);
  expect(await (await call(group + "/conversation", "PUT", { allowMemberVideo: false })).json()).toMatchObject({ ...on, allowMemberVideo: false });
  expect(await (await call(path)).json()).toMatchObject({ ...on, allowMemberVideo: false });
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "Owner" });
  expect(await (await call("chats/" + encodeURIComponent(OWNER_DM) + "/config", "PUT", on)).json()).toMatchObject(off);
});

for (const [kind, tool, flag, action] of [
  ["music", mediaGenerateMusic, "allowMemberMusic", "upload_audio"],
  ["video", mediaGenerateVideo, "allowMemberVideo", "upload_video"],
] as const) {
  test(`4A: only owners toggle ${kind}, third member call hits quota and revocation is immediate`, async () => {
    const { owner, member, services, seen, repos } = fixture();
    const mod = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "8", caps: ["chat", "mod"] });
    const visible = (ctx: typeof owner) => services.tools.visibleNames(ctx).includes(tool.name);
    const run = (ctx: typeof owner) => tool.execute({ prompt: "generate" }, ctx);
    expect(visible(owner)).toBeTrue();
    await run(owner);
    expect(visible(member)).toBeFalse();
    await expect(run(member)).rejects.toThrow("unavailable");
    await expect(modConfigChat.execute({ [flag]: true }, mod)).rejects.toThrow("owner");
    await modConfigChat.execute(modConfigChat.schema.parse({ [flag]: true }), owner);
    await modConfigChat.execute({ selfRemind: true }, mod);
    expect(repos.settings.getChat(GROUP_SCOPE)?.[flag]).toBeTrue();
    expect(visible(member)).toBeTrue();
    expect((kind === "music" ? mediaGenerateVideo : mediaGenerateMusic).visible!(member)).toBeFalse();
    await expect(run(toolCtx(services, { callerId: "7" }))).rejects.toThrow("unavailable");
    await expect(run(toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "7", caps: [] }))).rejects.toThrow("unavailable");
    await run(member);
    await run(member);
    await expect(run(member)).rejects.toThrow("daily");
    await expect(modConfigChat.execute({ [flag]: false }, mod)).rejects.toThrow("owner");
    await modConfigChat.execute({ [flag]: false }, owner);
    expect(visible(member)).toBeFalse();
    await expect(run(member)).rejects.toThrow("unavailable");
    expect(seen).toHaveLength(3);
    expect(repos.usage.summarize(0).byPurpose[0]).toMatchObject({ purpose: "media", calls: 3 });
    expect(repos.usage.summarize(0).bySlot[0]).toMatchObject({ slot: kind, inputTokens: 21, outputTokens: 33 });
  });

  test(`${kind} edits stay with the caller, conversation, model and media kind`, async () => {
    const { owner, member, repos, seen, multimodal } = fixture();
    await tool.execute({ prompt: "original" }, owner);
    const root = repos.mediaSessions.getByMessage(GROUP_SCOPE, "701")!;
    expect(root).toMatchObject({ mediaKind: kind, ownerUserId: OWNER_ID, interactionId: "turn-1", parentId: null });
    expect(mediaSessionReplyAnnotation(repos, GROUP_SCOPE, "701", OWNER_ID)).toContain(tool.name + " with session_id=" + root.id);
    expect(mediaSessionReplyAnnotation(repos, GROUP_SCOPE, "701", "7")).toBeNull();
    await modConfigChat.execute({ [flag]: true }, owner);
    const edit = { prompt: "continue", session_id: root.id };
    await expect(tool.execute(edit, member)).rejects.toThrow("expired");
    await expect((kind === "music" ? mediaGenerateVideo : mediaGenerateMusic).execute(edit, owner)).rejects.toThrow("expired");
    const opts = { sessionId: root.id, scopeKey: OWNER_DM, callerId: OWNER_ID };
    await expect(kind === "music" ? multimodal.generateMusic("edit", opts) : multimodal.generateVideo("edit", opts)).rejects.toThrow("expired");
    expect(seen).toHaveLength(1);
    await tool.execute(edit, owner);
    expect(seen[1]!.body).toMatchObject({ previous_interaction_id: "turn-1" });
    expect(repos.mediaSessions.getByMessage(GROUP_SCOPE, "702")?.parentId).toBe(root.id);
  });

  for (const outcome of ["done", "failed", "cancelled"] as const) {
    test(`${action} refreshes every 4.5 seconds and clears on ${outcome}`, async () => {
      const { owner, jobs, actions, uploads, fake, repos } = fixture();
      using timers = spyOn(globalThis, "setInterval");
      using clears = spyOn(globalThis, "clearInterval");
      const ready = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const pending = jobs.run(owner, kind, async (signal) => {
        ready.resolve();
        await finish.promise;
        signal.throwIfAborted();
        if (outcome === "failed") throw new Error("failed generation");
      }, async () => true, action);
      await ready.promise;
      const index = timers.mock.calls.findIndex(([, ms]) => ms === 4500);
      const tick = timers.mock.calls[index]![0] as () => void;
      tick();
      expect(uploads).toEqual(Array(2).fill({ chatId: GROUP_ID, action, threadId: "6" }));
      await expect(tool.execute({ prompt: "duplicate" }, owner)).rejects.toThrow("already");
      const other = toolCtx(owner.services, { scopeKey: OWNER_DM });
      await expect((kind === "music" ? mediaGenerateVideo : mediaGenerateMusic).execute({ prompt: "parallel" }, other)).rejects.toThrow("already");
      if (outcome === "cancelled") {
        const data = fake.sent[0]!.opts!.buttons![0]![0]!.data!;
        await actions.get(data)!.run(owner.scope, OWNER_ID);
        tick();
        expect(uploads).toHaveLength(2);
      }
      finish.resolve();
      if (outcome === "done") expect(await pending).toBeTrue();
      else await expect(pending).rejects.toThrow(outcome);
      expect(clears).toHaveBeenCalledWith(timers.mock.results[index]!.value);
      expect(repos.durableTasks.list()[0]?.status).toBe(outcome);
    });
  }
}

test("Lyria sends only opted-in audio, returns a titled track and safely quotes the song plan", async () => {
  registerSecret("lyric-secret-8462");
  const { owner, seen, sent, uploads, fake } = fixture();
  owner.turn!.audio = [wav];
  await mediaGenerateMusic.execute({
    prompt: "piano", title: "Dawn", lyrics: "sunrise", duration_sec: 45, use_reference_audio: true,
  }, owner);
  expect(seen[0]).toMatchObject({ path: "/v1beta/interactions", body: {
    model: "lyria-4", response_modalities: ["text", "audio"], input: [
      { type: "audio", mime_type: "audio/wav", data: wav.base64 }, { type: "text", text: "piano\nDuration: 45 seconds.\nLyrics:\nsunrise" },
    ],
  } });
  expect(uploads[0]?.action).toBe("upload_audio");
  expect(sent[0]).toMatchObject({ media: { kind: "audio", filename: "music.mp3", title: "Dawn", performer: "Lyria", mime: "audio/mpeg" },
    opts: { replyTo: "42", threadId: "6" } });
  const followup = fake.sent[1]!;
  expect(followup.text).toContain("<blockquote expandable>Chorus &lt;b&gt;song&lt;/b&gt;");
  expect(followup.text).not.toContain("lyric-secret-8462");
  expect(followup.text).not.toContain("hidden");
  expect(followup.opts).toMatchObject({ replyTo: "701", threadId: "6" });
  await mediaGenerateMusic.execute({ prompt: "jazz", instrumental: true }, owner);
  expect(seen[1]!.body.input).toEqual([{ type: "text", text: expect.stringContaining("Instrumental") }]);
});

test("instrumental input rejects invalid magic, mismatches, excess size and out-of-range duration before dispatch", async () => {
  const { multimodal, seen, owner } = fixture();
  await expect(mediaGenerateMusic.execute({ prompt: "test", use_reference_audio: true }, owner)).rejects.toThrow("Attach");
  for (const durationSec of [2, 301, NaN]) {
    await expect(multimodal.generateMusic("test", { referenceAudio: { ...wav, durationSec } })).rejects.toThrow("3 to 300");
  }
  for (const base64 of [mp4, mp3, Buffer.from("OggS").toString("base64"), "a".repeat(14_000_000)]) {
    await expect(multimodal.generateMusic("test", { referenceAudio: { ...wav, base64 } })).rejects.toThrow(ToolError);
  }
  expect(seen).toHaveLength(0);
  await multimodal.generateMusic("test", { referenceAudio: { mimeType: "audio/mpeg", base64: mp3File(12500).toString("base64"), durationSec: 300 } });
  expect(seen).toHaveLength(1);
});

test("older Lyria models reject reference audio before contacting the provider", async () => {
  const { repos, multimodal, seen } = fixture();
  for (const modelId of ["lyria-3.5", "lyria-3-clip-preview", "lyria-3-pro-preview"]) {
    repos.providers.assignSlot({ slot: "music", modelId, providerId: "google", ...SLOT_DEFAULTS.music });
    await expect(multimodal.generateMusic("test", { referenceAudio: wav })).rejects.toThrow("Lyria 4");
  }
  expect(seen).toHaveLength(0);
});

function wavFile(seconds: number, format = 1, bits = 8, extensible = false) {
  const blockAlign = bits / 8;
  const size = seconds * 8000 * blockAlign;
  const fmtSize = extensible ? 40 : 16;
  const bytes = Buffer.alloc(30 + fmtSize + 8 + size);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEJUNK", 8);
  bytes.writeUInt32LE(1, 16); // One byte of metadata plus the RIFF alignment byte.
  bytes.write("fmt ", 22);
  bytes.writeUInt32LE(fmtSize, 26);
  bytes.writeUInt16LE(extensible ? 0xfffe : format, 30);
  bytes.writeUInt16LE(1, 32);
  bytes.writeUInt32LE(8000, 34);
  bytes.writeUInt32LE(8000 * blockAlign, 38);
  bytes.writeUInt16LE(blockAlign, 42);
  bytes.writeUInt16LE(bits, 44);
  if (extensible) {
    bytes.writeUInt16LE(22, 46);
    bytes.writeUInt16LE(bits, 48);
    bytes.writeUInt32LE(format, 54);
    bytes.write("00001000800000aa00389b71", 58, "hex");
  }
  bytes.write("data", 30 + fmtSize);
  bytes.writeUInt32LE(size, 34 + fmtSize);
  return bytes;
}

function mp3File(frames: number) {
  // MPEG-1 Layer III, 48 kHz (24 ms per frame), alternating 32 and 40 kbps with padding.
  const a = Buffer.alloc(96);
  a.writeUInt32BE(0xfffb1400);
  const b = Buffer.alloc(121);
  b.writeUInt32BE(0xfffb2600);
  return Buffer.concat(Array.from({ length: frames }, (_, i) => i % 2 ? b : a));
}

test("reference duration comes from padded RIFF chunks and variable-rate MP3 frames, with or without ID3v2", async () => {
  const { multimodal, seen } = fixture();
  const tag = Buffer.alloc(10 + 128);
  tag.write("ID3");
  tag[3] = 4;
  tag[8] = 1; // Synchsafe tag size 0x00 00 01 00.
  for (const [mimeType, bytes] of [
    ["audio/wav", wavFile(5)], ["audio/mpeg", Buffer.concat([tag, mp3File(209)])],
    ["audio/mpeg", mp3File(125)], ["audio/mpeg", mp3File(12500)],
  ] as const) {
    await multimodal.generateMusic("test", { referenceAudio: { mimeType, base64: bytes.toString("base64") } });
  }
  expect(seen).toHaveLength(4);
});

test("short or long WAV and MP3 are refused before fetch even when the platform claims 10 seconds", async () => {
  const { multimodal, seen } = fixture();
  for (const [mimeType, bytes] of [
    ["audio/wav", wavFile(2)], ["audio/wav", wavFile(301)],
    ["audio/mpeg", mp3File(124)], ["audio/mpeg", mp3File(12501)],
  ] as const) {
    for (const durationSec of [undefined, 10]) {
      const referenceAudio = { mimeType, base64: bytes.toString("base64"), durationSec };
      await expect(multimodal.generateMusic("test", { referenceAudio })).rejects.toThrow("3 to 300");
    }
  }
  expect(seen).toHaveLength(0);
});

test("platform duration cannot rescue truncated WAV chunks, ID3 tags or MP3 frames", async () => {
  const { multimodal, seen } = fixture();
  const noRate = wavFile(5);
  noRate.writeUInt32LE(0, 38);
  const truncated = wavFile(5).subarray(0, -1);
  truncated.writeUInt32LE(truncated.length - 8, 4);
  const invalid = wavFile(5);
  invalid.writeUInt16LE(0, 32);
  const duplicate = Buffer.concat([invalid.subarray(0, 46), wavFile(5).subarray(22)]);
  duplicate.writeUInt32LE(duplicate.length - 8, 4);
  for (const [mimeType, bytes] of [
    ["audio/wav", noRate], ["audio/wav", duplicate], ["audio/wav", truncated],
    ["audio/mpeg", Buffer.from("ID3")], ["audio/mpeg", mp3File(209).subarray(0, -1)],
  ] as const) {
    for (const durationSec of [undefined, 10]) {
      const referenceAudio = { mimeType, base64: bytes.toString("base64"), durationSec };
      await expect(multimodal.generateMusic("test", { referenceAudio })).rejects.toThrow("duration");
    }
  }
  expect(seen).toHaveLength(0);
});

test("a forged WAV byte rate cannot shrink 1000 seconds to five", async () => {
  const { multimodal, seen } = fixture();
  const bytes = wavFile(1000);
  bytes.writeUInt32LE(1_600_000, 38);
  const referenceAudio = { mimeType: "audio/wav", base64: bytes.toString("base64") };
  await expect(multimodal.generateMusic("test", { referenceAudio })).rejects.toThrow("duration");
  expect(seen).toHaveLength(0);
});

test("a forged block alignment and matching byte rate cannot shrink 8-bit mono PCM to five seconds", async () => {
  const { multimodal, seen } = fixture();
  const bytes = wavFile(1000);
  bytes.writeUInt16LE(200, 42);
  bytes.writeUInt32LE(1_600_000, 38);
  const referenceAudio = { mimeType: "audio/wav", base64: bytes.toString("base64") };
  await expect(multimodal.generateMusic("test", { referenceAudio })).rejects.toThrow("duration");
  expect(seen).toHaveLength(0);
});

test("WAV rejects IMA ADPCM, invalid sample widths and unknown or incomplete extensible subformats", async () => {
  const { multimodal, seen } = fixture();
  const unknown = wavFile(5, 1, 16, true);
  unknown[69] = 0;
  for (const bytes of [wavFile(5, 0x11), wavFile(5, 1, 64), wavFile(5, 3, 16), wavFile(5, 0xfffe), unknown]) {
    const referenceAudio = { mimeType: "audio/wav", base64: bytes.toString("base64") };
    await expect(multimodal.generateMusic("test", { referenceAudio })).rejects.toThrow("duration");
  }
  expect(seen).toHaveLength(0);
});

test("standard and extensible PCM and float WAV accept five seconds at supported sample widths", async () => {
  const { multimodal, seen } = fixture();
  for (const extensible of [false, true]) {
    for (const [format, bits] of [[1, 8], [1, 16], [1, 24], [1, 32], [3, 32], [3, 64]] as const) {
      const referenceAudio = { mimeType: "audio/wav", base64: wavFile(5, format, bits, extensible).toString("base64") };
      await multimodal.generateMusic("test", { referenceAudio });
    }
  }
  expect(seen).toHaveLength(12);
});

test("the first WAV data chunk determines duration even when both precede fmt", async () => {
  const { multimodal, seen } = fixture();
  const long = wavFile(1000);
  const bytes = Buffer.concat([long.subarray(0, 22), long.subarray(46), wavFile(5).subarray(46), long.subarray(22, 46)]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  const referenceAudio = { mimeType: "audio/wav", base64: bytes.toString("base64") };
  await expect(multimodal.generateMusic("test", { referenceAudio })).rejects.toThrow("3 to 300");
  expect(seen).toHaveLength(0);
});

test("a streaming WAV header cannot use platform duration in place of a measured duration", async () => {
  const { multimodal, seen } = fixture();
  const bytes = wavFile(5);
  bytes.writeUInt32LE(0xffffffff, 4);
  const referenceAudio = { mimeType: "audio/wav", base64: bytes.toString("base64"), durationSec: 10 };
  await expect(multimodal.generateMusic("test", { referenceAudio })).rejects.toThrow("duration");
  expect(seen).toHaveLength(0);
});

for (const status of [404, 405, 501]) {
  test(`Lyria HTTP ${status} replays the signed model audio, never the user reference`, async () => {
    const { repos, seen, owner, services } = fixture((path, model) => model === "gemini-omni-1.2-flash"
      ? Response.json({ outputs: [{ data: mp4 }] }) : path.endsWith("/interactions") ? new Response(null, { status })
      : Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: mp3 }, thoughtSignature: "opaque" }] } }] }));
    await mediaGenerateMusic.execute({ prompt: "jazz" }, owner);
    const root = repos.mediaSessions.getByMessage(GROUP_SCOPE, "701")!;
    expect(root).toMatchObject({ transport: "generateContent", thoughtSignature: "opaque" });
    owner.turn!.audio = [wav];
    const edit = { prompt: "longer", session_id: root.id, use_reference_audio: true };
    await mediaGenerateMusic.execute(edit, owner);
    expect(seen.map((r) => r.path)).toEqual(["/v1beta/interactions", ...Array(2).fill("/v1beta/models/lyria-4:generateContent")]);
    expect(seen[2]!.body).toMatchObject({ contents: [
      { role: "model", parts: [{ inlineData: { data: mp3, mimeType: "audio/mpeg" }, thoughtSignature: "opaque" }] },
      { role: "user", parts: [{ inlineData: { data: wav.base64, mimeType: "audio/wav" } }, { text: "longer" }] },
    ], generationConfig: { responseModalities: ["TEXT", "AUDIO"] } });
    services.multimodal = new MultimodalClient(services.llm, repos);
    await expect(mediaGenerateMusic.execute(edit, owner)).rejects.toThrow("original audio");
    expect(seen).toHaveLength(3);
    expect((await services.multimodal.generateVideo("test")).transport).toBe("interactions");
  });
}

test("Omni orders six reference images by keyframe, applies format controls and replies in thread", async () => {
  const { owner, seen, sent, uploads, multimodal } = fixture();
  owner.turn!.images = images;
  const args = { prompt: "timelapse", first_frame_index: 3, last_frame_index: 0, duration_sec: 8,
    resolution: "1080p", aspect_ratio: "16:9", caption: "Dusk" } as const;
  await mediaGenerateVideo.execute(args, owner);
  expect(seen[0]).toMatchObject({ path: "/v1beta/interactions", body: {
    model: "gemini-omni-1.2-flash", response_modalities: ["video"],
    generation_config: { video_config: { duration: "8s", resolution: "1080p", aspect_ratio: "16:9" } },
  } });
  expect(seen[0]!.body.input!.slice(0, -1).map((v) => v.data)).toEqual([3, 1, 2, 4, 5, 0].map((n) => images[n]!.base64));
  expect(uploads[0]?.action).toBe("upload_video");
  expect(sent[0]).toMatchObject({ media: { kind: "video", mime: "video/mp4", filename: "video.mp4", caption: "Dusk", durationSec: 8 },
    opts: { replyTo: "42", threadId: "6" } });
  await expect(multimodal.generateVideo("test", { referenceImages: [...images, images[0]!] })).rejects.toThrow("six");
  await expect(mediaGenerateVideo.execute({ ...args, last_frame_index: 3 }, owner)).rejects.toThrow("different");
  owner.turn!.images = images.slice(0, 2);
  await expect(mediaGenerateVideo.execute(args, owner)).rejects.toThrow("outside");
  await expect(mediaGenerateVideo.execute({ prompt: "test", last_frame_index: 2 }, owner)).rejects.toThrow("outside");
  expect(seen).toHaveLength(1);
});

test("native Omni uses response_format and video never falls back to generateContent", async () => {
  const { llm, repos, multimodal, seen } = fixture(() => new Response(null, { status: 404 }));
  const target = llm.resolve("video");
  target.provider.baseUrl = "https://generativelanguage.googleapis.com/v1";
  await requestInteraction(repos, target, {
    input: [{ type: "text", text: "drive" }], response_modalities: ["video"], videoConfig: { duration: "4s", resolution: "4K" },
  }, async (_, body) => {
    expect(body).toMatchObject({ response_format: { type: "video", duration: "4s", resolution: "4k" } });
    return { outputs: [{ data: mp4 }] };
  });
  await expect(multimodal.generateVideo("test")).rejects.toThrow(ToolError);
  expect(seen.map((r) => r.path)).toEqual(["/v1beta/interactions"]);
});

test("media type follows magic, including M4A and MOV session metadata, not provider labels", async () => {
  let valid = false;
  const { owner, repos, sent } = fixture((_, model) => Response.json({ outputs: [{
    data: valid ? Buffer.from(model === "lyria-4" ? "0000ftypM4A " : "0000ftypqt  ").toString("base64") : "AAAA",
  }] }));
  for (const tool of [mediaGenerateMusic, mediaGenerateVideo]) await expect(tool.execute({ prompt: "test" }, owner)).rejects.toThrow(ToolError);
  expect(sent).toHaveLength(0);
  valid = true;
  for (const tool of [mediaGenerateMusic, mediaGenerateVideo]) await tool.execute({ prompt: "test" }, owner);
  expect(sent.map((r) => r.media.filename)).toEqual(["music.m4a", "video.mov"]);
  expect(repos.mediaSessions.getByMessage(GROUP_SCOPE, "701")?.meta.mimeType).toBe("audio/mp4");
  expect(repos.mediaSessions.getByMessage(GROUP_SCOPE, "702")?.meta.mimeType).toBe("video/quicktime");
});

test("decoded audio and video caps reject one byte over 32 and 48 MiB within the JSON allowance", async () => {
  expect(MAX_GENERATED_MUSIC_BYTES).toBe(32 * 1024 * 1024);
  expect(MAX_GENERATED_VIDEO_BYTES).toBe(48 * 1024 * 1024);
  const { multimodal } = fixture((_, model) => {
    const music = model === "lyria-4";
    const bytes = Buffer.alloc((music ? MAX_GENERATED_MUSIC_BYTES : MAX_GENERATED_VIDEO_BYTES) + 1);
    bytes.write(music ? "ID3" : "0000ftypisom");
    return Response.json({ outputs: [{ data: bytes.toString("base64") }] });
  });
  await expect(multimodal.generateMusic("test")).rejects.toThrow("size limit");
  await expect(multimodal.generateVideo("test")).rejects.toThrow("size limit");
}, 20_000);
