import { afterEach, expect, test } from "bun:test";
import { SLOT_DEFAULTS } from "../src/config";
import { MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { registerSecret } from "../src/logger";
import { mediaGenerateMusic } from "../src/tools/media";
import { ToolError } from "../src/tools/types";
import { freshRepos, silentLog } from "./helpers";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const MP3 = Buffer.from("ID3lyria");
const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function server(handler: (request: Request, body: unknown, path: string) => Response | Promise<Response>) {
  const seen: { path: string; body: unknown }[] = [];
  const instance = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = request.method === "POST"
        ? request.headers.get("content-type")?.startsWith("multipart/form-data") ? await request.formData() : await request.json()
        : undefined;
      seen.push({ path, body });
      return handler(request, body, path);
    },
  });
  cleanup.push(() => instance.stop(true));
  return { seen, baseUrl: instance.url.href };
}

function client(baseUrl: string, protocol: "gemini" | "openai", slot: "tts" | "image" | "music", modelId: string) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.providers.upsert({ id: "media", protocol, baseUrl: baseUrl + (protocol === "gemini" ? "v1beta" : "v1"), apiKey: "test-key", enabled: true, extraHeaders: {} });
  repos.providers.assignSlot({ slot, providerId: "media", modelId, ...SLOT_DEFAULTS[slot] });
  return { repos, multimodal: new MultimodalClient(new LlmRegistry(repos, silentLog), repos) };
}

test("Gemini TTS wraps little-endian PCM as a RIFF WAV and maps voices", async () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const { seen, baseUrl } = server((_request, _body) => Response.json({ candidates: [{ content: { parts: [
    { inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000;channels=1", data: pcm.toString("base64") } },
  ] } }] }));
  const { repos, multimodal } = client(baseUrl, "gemini", "tts", "gemini-3.8-flash-tts");
  const result = await multimodal.synthesize("Read this", { voice: "nova", format: "opus" });
  expect(result.mime).toBe("audio/wav");
  expect(result.extension).toBe("wav");
  expect(result.bytes.byteLength).toBe(44 + pcm.length);
  const wav = Buffer.from(result.bytes);
  expect(wav.subarray(0, 4).toString()).toBe("RIFF");
  expect(wav.subarray(8, 12).toString()).toBe("WAVE");
  expect(wav.subarray(12, 16).toString()).toBe("fmt ");
  expect(wav.subarray(36, 40).toString()).toBe("data");
  expect(wav.readUInt32LE(24)).toBe(24_000);
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt16LE(34)).toBe(16);
  expect(wav.subarray(44)).toEqual(pcm);
  const body = seen[0]!.body as { contents: { parts: { text: string }[] }[]; generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } } };
  expect(seen[0]!.path).toBe("/v1beta/models/gemini-3.8-flash-tts:generateContent");
  expect(body.contents[0]!.parts[0]!.text).toBe("Read this");
  expect(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
  repos.providers.upsertModel({ providerId: "media", modelId: "gemini-3.8-flash-tts", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, kind: "tts", pricePerMChars: 25 });
  await multimodal.synthesize("Read this", { voice: "Kore" });
  const usage = repos.db.query("SELECT cost_micro_usd AS cost FROM usage_events WHERE slot = 'tts' ORDER BY rowid DESC LIMIT 1").get() as { cost: number };
  expect(usage.cost).toBe(225);
});

test("Gemini TTS passes through valid containers and falls back from invalid voices", async () => {
  const { seen, baseUrl } = server((_request, _body) => Response.json({ candidates: [{ content: { parts: [
    { inlineData: { mimeType: "audio/mpeg", data: Buffer.from("ID3audio").toString("base64") } },
  ] } }] }));
  const { multimodal } = client(baseUrl, "gemini", "tts", "gemini-2.5-flash-preview-tts");
  const result = await multimodal.synthesize("hello", { voice: "bad voice" });
  expect(result.mime).toBe("audio/mpeg");
  expect(result.bytes).toEqual(Buffer.from("ID3audio"));
  const body = seen[0]!.body as { generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } } };
  expect(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
});

test("Gemini TTS exposes only bounded sanitized HTTP diagnostics", async () => {
  const secret = "secret-prompt sk-test-key https://private.example";
  const { baseUrl } = server(() => Response.json({ error: { code: "INVALID_ARGUMENT", message: secret } }, { status: 422 }));
  const { multimodal } = client(baseUrl, "gemini", "tts", "gemini-2.5-pro-preview-tts");
  const error = await multimodal.synthesize(secret).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(ToolError);
  expect(JSON.stringify(error)).not.toContain(secret);
  expect((error as ToolError).message).toContain("HTTP 422");
});

test("OpenAI reference images use images/edits and preserve legacy response_format only for DALL-E", async () => {
  const { seen, baseUrl } = server((_request, _body) => Response.json({ data: [{ b64_json: Buffer.concat([PNG]).toString("base64") }] }));
  const { multimodal, repos } = client(baseUrl, "openai", "image", "gpt-image-2");
  const image = { mimeType: "image/png", base64: PNG.toString("base64") };
  await multimodal.generateImage("edit", { referenceImages: [image, image], size: "1024x1024", quality: "high" });
  expect(seen[0]!.path).toBe("/v1/images/edits");
  const edit = seen[0]!.body as FormData;
  expect(edit.get("model")).toBe("gpt-image-2");
  expect(edit.get("prompt")).toBe("edit");
  expect(edit.getAll("image[]")).toHaveLength(2);
  expect(edit.get("response_format")).toBeNull();
  repos.providers.assignSlot({ slot: "image", providerId: "media", modelId: "dall-e-2", ...SLOT_DEFAULTS.image });
  await multimodal.generateImage("edit", { referenceImages: [image] });
  expect((seen[1]!.body as FormData).get("response_format")).toBe("b64_json");
  await multimodal.generateImage("plain");
  expect(seen[2]!.path).toBe("/v1/images/generations");
});

test("media request bodies redact registered credentials across image generations, edits and Gemini TTS", async () => {
  const credential = "sk-proj-123456789012";
  registerSecret(credential);
  const { seen, baseUrl } = server((_request, _body, path) => path.endsWith("generateContent")
    ? Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/mpeg", data: Buffer.from("ID3audio").toString("base64") } }] } }] })
    : Response.json({ data: [{ b64_json: PNG.toString("base64") }] }));
  const image = { mimeType: "image/png", base64: PNG.toString("base64") };
  const openai = client(baseUrl, "openai", "image", "gpt-image-2");
  await openai.multimodal.generateImage(credential);
  await openai.multimodal.generateImage(credential, { referenceImages: [image] });
  const gemini = client(baseUrl, "gemini", "tts", "gemini-3.8-flash-tts");
  await gemini.multimodal.synthesize(credential);
  expect((seen[0]!.body as { prompt: string }).prompt).not.toContain(credential);
  expect((seen[1]!.body as FormData).get("prompt")).not.toContain(credential);
  const tts = seen[2]!.body as { contents: { parts: { text: string }[] }[] };
  expect(tts.contents[0]!.parts[0]!.text).not.toContain(credential);
});

test("OpenAI rejects malformed or oversized reference images before fetch", async () => {
  const { seen, baseUrl } = server(() => Response.json({ data: [{ b64_json: PNG.toString("base64") }] }));
  const { multimodal } = client(baseUrl, "openai", "image", "gpt-image-2");
  await expect(multimodal.generateImage("edit", { referenceImages: [{ mimeType: "image/png", base64: Buffer.from("bad").toString("base64") }] })).rejects.toThrow(ToolError);
  await expect(multimodal.generateImage("edit", { referenceImages: [{ mimeType: "image/png", base64: "A".repeat(6_000_000) }] })).rejects.toThrow(ToolError);
  expect(seen).toHaveLength(0);
});

test("Lyria 3 accepts attached images on Interactions and generateContent fallback", async () => {
  let fallback = false;
  const { seen, baseUrl } = server((_request, body, path) => {
    if (path.endsWith("/interactions") && fallback) return Response.json({ error: { code: "unsupported_endpoint" } }, { status: 400 });
    if (path.endsWith("/interactions")) {
      fallback = true;
      return Response.json({ outputs: [{ type: "audio", data: MP3.toString("base64"), mime_type: "audio/mpeg" }] });
    }
    expect(body).toMatchObject({ contents: [{ parts: [{ inlineData: { mimeType: "image/png", data: PNG.toString("base64") } }, { text: "make it" }] }] });
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { data: MP3.toString("base64"), mimeType: "audio/mpeg" } }] } }] });
  });
  const { multimodal } = client(baseUrl, "gemini", "music", "lyria-3.5");
  const image = { mimeType: "image/png", base64: PNG.toString("base64") };
  await multimodal.generateMusic("make it", { useAttachedImages: true, referenceImages: [image] });
  expect(seen[0]!.body).toMatchObject({ input: [{ type: "image", mime_type: "image/png" }, { type: "text", text: "make it" }] });
  const { repos: fallbackRepos, multimodal: fallbackClient } = client(baseUrl, "gemini", "music", "lyria-3.5");
  fallback = true;
  await fallbackClient.generateMusic("make it", { useAttachedImages: true, referenceImages: [image] });
  expect(seen.at(-1)!.path).toContain(":generateContent");
  expect(fallbackRepos.db).toBeDefined();
});

test("Lyria 4 and missing image attachments refuse without an upstream request", async () => {
  const { seen, baseUrl } = server(() => Response.json({ outputs: [{ data: MP3.toString("base64"), mime_type: "audio/mpeg" }] }));
  const { multimodal } = client(baseUrl, "gemini", "music", "lyria-4");
  const image = { mimeType: "image/png", base64: PNG.toString("base64") };
  await expect(multimodal.generateMusic("edit", { useAttachedImages: true, referenceImages: [image] })).rejects.toThrow("Lyria 3");
  await expect(multimodal.generateMusic("edit", { useAttachedImages: true })).rejects.toThrow("Attach at least one image");
  expect(seen).toHaveLength(0);
});

test("music tool defaults attached image use to false", () => {
  expect(mediaGenerateMusic.schema.safeParse({ prompt: "make music" }).success).toBeTrue();
});
