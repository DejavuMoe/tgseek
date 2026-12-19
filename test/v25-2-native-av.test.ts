import { afterEach, expect, test } from "bun:test";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { geminiAdapter, toGeminiPayload } from "../src/llm/adapters/gemini";
import { openAiResponsesAdapter } from "../src/llm/adapters/openai-responses";
import { openAiAdapter } from "../src/llm/adapters/openai";
import { toAnthropicPayload } from "../src/llm/adapters/anthropic";
import { audioMime, matchesMediaType, MAX_AUDIO_BYTES, MAX_VIDEO_BYTES, videoMime, withVideoPreview } from "../src/llm/media";
import { LlmRegistry } from "../src/llm/registry";
import type { AdapterRequest, LlmAudioPart, LlmVideoPart } from "../src/llm/types";
import { scopeFromKey } from "../src/scope";
import { RuntimeSettings } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, inbound, makePort, makeServices, silentLog } from "./helpers";

const ogg = Buffer.from("OggS\0sample");
const mp4 = Buffer.from("\0\0\0\x18ftypisom");
const audio: LlmAudioPart = { type: "audio", mimeType: "audio/ogg", base64: ogg.toString("base64") };
const video: LlmVideoPart = { type: "video", mimeType: "video/mp4", base64: mp4.toString("base64") };
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

test("audio and video signatures, declared types and actual byte limits", () => {
  const webm = Buffer.from("1a45dfa34282847765626d", "hex");
  expect([ogg, Buffer.from("RIFF1234WAVE"), Buffer.from("ID3"), Buffer.from("fffb9000", "hex"),
    Buffer.from("0000ftypM4A "), Buffer.from("fLaC"), webm].map(audioMime))
    .toEqual(["audio/ogg", "audio/wav", "audio/mpeg", "audio/mpeg", "audio/mp4", "audio/flac", "audio/webm"]);
  expect([mp4, webm, Buffer.from("0000ftypqt  "), Buffer.from("1a45dfa34282886d6174726f736b61", "hex")].map(videoMime))
    .toEqual(["video/mp4", "video/webm", "video/quicktime", "video/x-matroska"]);
  expect(audioMime(mp4)).toBeUndefined();
  expect(videoMime(Buffer.from("0000ftypavif"))).toBeUndefined();
  expect(videoMime(ogg)).toBeUndefined();
  expect(matchesMediaType("audio/wav", "audio/ogg")).toBeFalse();
  expect(matchesMediaType("audio/ogg; codecs=opus", "audio/ogg")).toBeTrue();
  const big = Buffer.alloc(MAX_VIDEO_BYTES + 1);
  big.set(ogg);
  expect(audioMime(big.subarray(0, MAX_AUDIO_BYTES))).toBe("audio/ogg");
  expect(audioMime(big.subarray(0, MAX_AUDIO_BYTES + 1))).toBeUndefined();
  big.set(mp4);
  expect(videoMime(big.subarray(0, MAX_VIDEO_BYTES))).toBe("video/mp4");
  expect(videoMime(big)).toBeUndefined();
});

function fixture(options: { files?: number; deletion?: number; responses?: number; failGemini?: boolean } = {}) {
  const paths: string[] = [];
  const bodies: Record<string, any>[] = [];
  const uploads: FormData[] = [];
  const blocks = [
    { text: "start", thoughtSignature: "text-sig" },
    { inlineData: { mimeType: "image/png", data: "iVBORw==" }, thoughtSignature: "image-sig" },
    { functionCall: { name: "lookup", args: {}, id: "tool1" }, thoughtSignature: "tool-sig" },
    { text: "end", thoughtSignature: "last-sig" },
  ];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    paths.push(`${req.method} ${path}`);
    if (req.method === "DELETE") return Response.json({ deleted: true }, { status: options.deletion ?? 200 });
    if (path === "/v1/files") {
      uploads.push(await req.formData());
      return Response.json({ id: "file-test" }, { status: options.files ?? 200 });
    }
    bodies.push(await req.json() as Record<string, any>);
    if (path.includes(":generateContent")) return Response.json({ candidates: [{ content: { parts: blocks } }] }, { status: options.failGemini ? 500 : 200 });
    if (path.endsWith("/chat/completions")) return Response.json({ choices: [{ message: { content: "ok" } }] });
    return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }, { status: options.responses ?? 200 });
  } });
  cleanup.push(() => server.stop(true));
  const req: AdapterRequest = {
    target: {
      provider: { id: "av", protocol: "openai-responses", baseUrl: `${server.url}v1`, apiKey: "test-av-key",
        apiKeys: [], extraHeaders: {}, enabled: true, updatedAt: 0 },
      modelId: "gpt-6.3-astra", temperature: 0, maxTokens: 100, timeoutMs: 5000,
    },
    caps: { audioIn: true, videoIn: true, vision: true, fixedSampling: false, reasoning: false, jsonSchema: false },
    sessionKey: "test", signal: AbortSignal.timeout(5000), messages: [{ role: "user", content: [audio, video] }],
  };
  return { paths, bodies, uploads, blocks, req };
}

test("Gemini replays signed parts in order and preserves audio, inline and file video", async () => {
  const { req, bodies, blocks } = fixture();
  req.messages = [{ role: "user", content: [audio, video, { type: "video", mimeType: "video/webm", fileUri: "gs://bucket/clip" }] }];
  const result = await geminiAdapter.generate(req);
  expect(bodies[0]!.contents[0].parts).toEqual([
    { inlineData: { mimeType: audio.mimeType, data: audio.base64 } },
    { inlineData: { mimeType: video.mimeType, data: video.base64 } },
    { fileData: { mimeType: "video/webm", fileUri: "gs://bucket/clip" } },
  ]);
  expect(result.text).toBe("startend");
  expect(result.toolCalls[0]?.providerData).toEqual({ thoughtSignature: "tool-sig" });
  expect(toGeminiPayload([...req.messages, { role: "assistant", content: result.text,
    toolCalls: result.toolCalls, providerBlocks: result.providerBlocks }]).contents[1]?.parts).toEqual(blocks);
});

for (const status of [200, 400]) test(`auto uploads once and deletes after Responses HTTP ${status}`, async () => {
  const { req, uploads, paths, bodies } = fixture({ responses: status });
  const answer = openAiResponsesAdapter.generate(req);
  if (status === 400) await expect(answer).rejects.toThrow();
  else expect((await answer).text).toBe("ok");
  expect(paths).toEqual(["POST /v1/files", "POST /v1/responses", "DELETE /v1/files/file-test"]);
  expect(uploads[0]!.get("purpose")).toBe("user_data");
  expect(await (uploads[0]!.get("file") as File).text()).toBe(mp4.toString());
  expect(bodies[0]!.input[0].content).toEqual([
    { type: "input_audio", input_audio: { data: audio.base64, format: "ogg" } },
    { type: "input_file", file_id: "file-test" },
  ]);
  expect(bodies[0]!.tools).toEqual([{ type: "video_read", execution: "server" }]);
});

test("the official endpoint uses video references and audio data URLs without client tools", async () => {
  const { req } = fixture();
  req.target.provider.baseUrl = "https://api.openai.com/v1";
  req.tools = [{ name: "lookup", description: "test", parameters: {} }];
  const original = globalThis.fetch;
  let body: Record<string, any> = {};
  cleanup.push(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/responses")) {
      body = JSON.parse(String(init?.body));
      return Response.json({ output: [] });
    }
    return Response.json({ id: "file-test", deleted: true });
  }) as typeof fetch;
  expect((await openAiResponsesAdapter.generate(req)).toolsDropped).toBeTrue();
  expect(body.tools).toEqual([{ type: "video_read", execution: "server" }]);
  expect(body.input[0].content).toEqual([
    { type: "input_audio", audio_url: `data:audio/ogg;base64,${audio.base64}` },
    { type: "input_video_reference", execution: "server", file_id: "file-test" },
  ]);
});

test("cancelling a response still deletes with an independent signal", async () => {
  const { req } = fixture();
  const controller = new AbortController();
  req.signal = controller.signal;
  const original = globalThis.fetch;
  cleanup.push(() => { globalThis.fetch = original; });
  let cleaned = false;
  globalThis.fetch = (async (url, init) => {
    if (String(url).endsWith("/responses")) {
      controller.abort();
      throw new Error("aborted");
    }
    if (init?.method === "DELETE") cleaned = init.signal?.aborted === false;
    return Response.json({ id: "file-test", deleted: true });
  }) as typeof fetch;
  await expect(openAiResponsesAdapter.generate(req)).rejects.toThrow();
  expect(cleaned).toBeTrue();
});

test("stream cleanup is bounded and warns without credentials", async () => {
  const { req, paths } = fixture({ deletion: 503 });
  const warnings: string[] = [];
  req.warn = message => warnings.push(message);
  expect((await openAiResponsesAdapter.stream(req, () => {})).text).toBe("ok");
  expect(paths.filter(p => p.startsWith("DELETE"))).toHaveLength(3);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).not.toContain(req.target.provider.apiKey);
});

test("Files 404, disabled endpoints, privacy and client modes omit uploads and video tools", async () => {
  const { req, bodies, paths } = fixture({ files: 404 });
  let unsupported = 0;
  req.onFilesUnsupported = () => unsupported++;
  for (const option of [{}, { filesEndpointSupported: false }, { strictLocalOnly: true },
    { openaiVideoReadMode: "off" as const }, { openaiVideoReadMode: "client" as const }]) {
    await openAiResponsesAdapter.generate({ ...req, ...option });
  }
  expect(unsupported).toBe(1);
  expect(paths.filter(p => p.endsWith("/files"))).toHaveLength(1);
  for (const body of bodies) {
    expect(body.tools).toBeUndefined();
    expect(body.input[0].content[1].text).toContain("[note:");
    expect(JSON.stringify(body)).not.toContain(video.base64!);
  }
});

test("client mode uses the caller's bounded sandbox preview once", async () => {
  const { req, bodies, paths } = fixture();
  let runs = 0;
  const actor = { caller: { id: "1", isOwner: true, caps: new Set<"chat">(["chat"]) }, scope: scopeFromKey("main:dm:1"), isOwnerDm: true };
  const clip = withVideoPreview(video, {
    stageUpload: name => `.inbox/${name}`,
    exec: async (cmd, opts, caller) => {
      expect(caller).toBe(actor);
      expect(opts?.timeoutSec).toBe(10);
      runs++;
      const stdout = cmd.includes("trap") ? Buffer.from("ffd8ff01ffd9", "hex").toString("base64") + "\nSUQz" : "ffmpeg";
      return { exitCode: 0, timedOut: false, truncated: false, durationMs: 1, stdout, stderr: "" };
    },
  }, actor, req.signal);
  req.messages = [{ role: "user", content: [clip] }];
  req.openaiVideoReadMode = "client";
  await openAiResponsesAdapter.generate(req);
  await openAiResponsesAdapter.generate(req);
  expect(runs).toBe(2);
  expect(paths).toEqual(["POST /v1/responses", "POST /v1/responses"]);
  expect(bodies[0]!.input[0].content.map((p: { type: string }) => p.type)).toEqual(["input_text", "input_image", "input_audio"]);
});

test("registry fallback and residual chat/Anthropic parts never transmit binary data", async () => {
  const { req, bodies } = fixture({ failGemini: true });
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.providers.upsert({ ...req.target.provider, id: "primary", protocol: "gemini" });
  repos.providers.upsert(req.target.provider);
  repos.providers.assignSlot({ ...req.target, slot: "chat", providerId: "primary", modelId: "gemini-3.1-pro-preview",
    fallbacks: [{ providerId: "av", modelId: "plain" }] });
  const registry = new LlmRegistry(repos, silentLog);
  expect(registry.answersWithAudio("chat")).toBeTrue();
  expect(registry.answersWithVideo("chat")).toBeTrue();
  expect(registry.answersWithAudio("chat", null, "audio/flac")).toBeTrue();
  req.messages = [{ role: "user", content: [audio, { ...video, fallbackText: "preview unavailable" }] }];
  const result = await registry.generate({ slot: "chat", purpose: "chat", sessionKey: "fallback", messages: req.messages });
  expect(result.fallback).toBeTrue();
  expect(JSON.stringify(bodies[0])).toContain(video.base64!);
  await openAiAdapter.generate(req);
  for (const body of [bodies[1], bodies[2], toAnthropicPayload(req.messages)]) {
    const text = JSON.stringify(body);
    expect(text).not.toContain(audio.base64);
    expect(text).not.toContain(video.base64!);
    expect(text).toContain("preview unavailable");
    expect(text).toContain("[note:");
  }
});

test("saved off mode and provider Files hook are honored on the live registry", async () => {
  const { req, paths } = fixture({ files: 404 });
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.providers.upsert(req.target.provider);
  repos.providers.assignSlot({ ...req.target, slot: "chat", providerId: "av" });
  const registry = new LlmRegistry(repos, silentLog);
  expect(registry.answersWithAudio("chat", null, "audio/flac")).toBeFalse();
  const settings = new RuntimeSettings(repos.settings);
  const run = () => registry.generate({ slot: "chat", purpose: "chat", sessionKey: "saved", messages: req.messages });
  settings.update({ openaiVideoReadMode: "off" });
  await run();
  expect(paths).toEqual(["POST /v1/responses"]);
  settings.update({ openaiVideoReadMode: "auto" });
  let refused: string | undefined;
  registry.filesEndpointSupported = id => refused !== id;
  registry.onFilesUnsupported = id => { refused = id; };
  await run();
  await run();
  expect(refused).toBe("av");
  expect(paths.filter(p => p.endsWith("/files"))).toHaveLength(1);
});

test("an authorized media-only turn validates references from the trigger and reply, then drops them", async () => {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const { port, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const auth = new AuthService(repos.acl, admins, new OwnerDirectory(repos.owners));
  const llm = Object.assign(new FakeLlm(() => ({ text: "ok" })), {
    answersWithVision: () => true, answersWithAudio: () => true, answersWithVideo: () => true,
  });
  const executor = createToolExecutor(silentLog);
  const visible = executor.visibleSpecs.bind(executor);
  let turn: ToolContext["turn"];
  executor.visibleSpecs = ctx => { turn = ctx.turn; return visible(ctx); };
  const tasks = new TaskTracker();
  const pipeline = new InboundPipeline({
    timeZone: "Asia/Shanghai", repos, port, llm, auth, admins, executor,
    services: makeServices(repos, port, { admins, channels, tools: executor }),
    verification: { startMemberVerification: async () => {}, startJoinRequestVerification: async () => {}, cancelOnLeave: async () => {}, handleAnswer: async () => {} },
    tasks, shutdown: new AbortController().signal, log: silentLog, compactor: null,
  });
  let extra = 0;
  const voice = { kind: "voice" as const, mime: "audio/ogg", load: async () => ogg };
  const clip = { kind: "video" as const, mime: "video/mp4", load: async () => mp4 };
  await pipeline.handle({ type: "message", message: inbound({
    text: "", kind: "media", attachments: [voice, { ...voice, mime: "audio/wav" },
      { ...voice, size: MAX_AUDIO_BYTES + 1, load: async () => { extra++; return ogg; } }],
    replyTo: { messageId: "100", images: [{ mime: "image/gif", load: async () => Buffer.from("GIF89a") }],
      attachments: [clip, { ...clip, load: async () => { extra++; return mp4; } }] },
  }) });
  expect(await tasks.idle(5000)).toBeTrue();
  expect(extra).toBe(0);
  expect(turn?.images).toHaveLength(1);
  expect(turn?.audio).toHaveLength(1);
  expect(turn?.video).toHaveLength(1);
  expect({ ...turn }.video).toBeUndefined();
  const first = JSON.stringify(llm.calls[0]?.messages);
  expect(first).toContain(audio.base64);
  expect(first).toContain(video.base64!);
  expect(first).toContain("mislabelled audio");
  await pipeline.handle({ type: "message", message: inbound({ text: "again" }) });
  expect(await tasks.idle(5000)).toBeTrue();
  expect(turn?.images).toBeUndefined();
  expect(turn?.audio).toBeUndefined();
  expect(turn?.video).toBeUndefined();
  expect(JSON.stringify(llm.calls.at(-1)?.messages)).not.toContain(video.base64!);
});
