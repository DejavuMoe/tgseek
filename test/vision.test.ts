import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { Message, PhotoSize } from "grammy/types";
import { collectMessageImages, MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES, type CollectMessageImagesOptions } from "../src/bot/media";
import { anthropicAdapter } from "../src/llm/adapters/anthropic";
import { geminiAdapter } from "../src/llm/adapters/gemini";
import { openAiAdapter } from "../src/llm/adapters/openai";
import { openAiResponsesAdapter } from "../src/llm/adapters/openai-responses";
import { runAgentLoop } from "../src/llm/agent-loop";
import { modelSupportsVision } from "../src/llm/presets";
import { messageTextOf, userPartsOf, type LlmContentPart, type LlmImagePart, type LlmMessage } from "../src/llm/types";

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const webp = new TextEncoder().encode("RIFF\x04\x00\x00\x00WEBP");
const data = Buffer.from(png).toString("base64");
const dataUrl = `data:image/png;base64,${data}`;
const parts: LlmContentPart[] = [
  { type: "text", text: "看图" },
  { type: "image", mimeType: "image/png", base64: data },
];

describe("vision adapter payloads", () => {
  const protocols = {
    openai: {
      adapter: openAiAdapter, field: "messages", response: { choices: [{ message: { content: "ok" } }] },
      mixed: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: dataUrl } }],
      plain: "plain", emptyString: "", emptyParts: [],
    },
    "openai-responses": {
      adapter: openAiResponsesAdapter, field: "input", response: { output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] },
      mixed: [{ type: "input_text", text: "看图" }, { type: "input_image", image_url: dataUrl }],
      plain: "plain", emptyString: "", emptyParts: [],
    },
    anthropic: {
      adapter: anthropicAdapter, field: "messages", response: { content: [{ type: "text", text: "ok" }] },
      mixed: [{ type: "text", text: "看图" }, { type: "image", source: { type: "base64", media_type: "image/png", data } }],
      plain: [{ type: "text", text: "plain" }],
      emptyString: [{ type: "text", text: "(空消息)" }], emptyParts: [{ type: "text", text: "(空消息)" }],
    },
    gemini: {
      adapter: geminiAdapter, field: "contents", response: { candidates: [{ content: { parts: [{ text: "ok" }] } }] },
      mixed: [{ text: "看图" }, { inlineData: { mimeType: "image/png", data } }],
      plain: [{ text: "plain" }], emptyString: [{ text: "(空消息)" }], emptyParts: [{ text: "(空消息)" }],
    },
  } as const;
  let server: ReturnType<typeof Bun.serve>;
  let payload: Record<string, unknown>;
  let response: unknown;
  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        payload = await req.json() as Record<string, unknown>;
        return Response.json(response);
      },
    });
  });
  afterAll(() => server.stop(true));

  for (const protocol of Object.keys(protocols) as (keyof typeof protocols)[]) {
    test(protocol + " serializes a tool image after all textual tool results", async () => {
      const fixture = protocols[protocol];
      response = fixture.response;
      const initial: LlmMessage[] = [{ role: "user", content: "看工具抓取的图片" }];
      let generation = 0;
      const calls = ["first", "second"].map((id) => ({ id, name: "web_inspect_images", argumentsJson: "{}" }));
      const outcome = await runAgentLoop({
        async generate(params) {
          if (generation++ === 0) return { text: "", toolCalls: calls, latencyMs: 0 };
          expect(params.messages.slice(-3).map((m) => m.role)).toEqual(["tool", "tool", "user"]);
          const result = await fixture.adapter.generate({
            ...params,
            target: {
              provider: { id: "mock", protocol, baseUrl: server.url.origin, apiKey: "mock", extraHeaders: {}, enabled: true, updatedAt: 0 },
              modelId: "mock", temperature: 0.5, maxTokens: 100, timeoutMs: 5000,
            },
            signal: AbortSignal.timeout(5000),
          });
          return { ...result, latencyMs: 0 };
        },
      }, {
        slot: "chat", sessionKey: "vision", messages: initial,
        tools: {
          definitions: () => [{ name: "web_inspect_images", description: "", parameters: { type: "object" } }],
          run: async ({ id }) => ({
            content: JSON.stringify({ result: "image-result-" + id }),
            isError: false,
            images: id === "second" ? [parts[1] as LlmImagePart] : undefined,
          }),
        },
      });
      const wire = JSON.stringify(payload[fixture.field]);
      expect(wire).toContain("image-result-first");
      expect(wire.indexOf("image-result-second")).toBeLessThan(wire.indexOf(data));
      expect(wire).toContain(data);
      expect(outcome.text).toBe("ok");
      expect(JSON.stringify(outcome)).not.toContain(data);
      expect(initial).toEqual([{ role: "user", content: "看工具抓取的图片" }]);
    });

    test(`${protocol} serializes images and preserves plain strings`, async () => {
      const fixture = protocols[protocol];
      response = fixture.response;
      const result = await fixture.adapter.generate({
        target: {
          provider: { id: "mock", protocol, baseUrl: server.url.origin, apiKey: "mock", extraHeaders: {}, enabled: true, updatedAt: 0 },
          modelId: "mock", temperature: 0.5, maxTokens: 100, timeoutMs: 5000,
        },
        sessionKey: "vision",
        messages: [
          { role: "user", content: parts },
          { role: "assistant", content: "ok" },
          { role: "user", content: "plain" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "" },
          { role: "assistant", content: "ok" },
          { role: "user", content: [] },
        ],
        signal: AbortSignal.timeout(5000),
      });
      expect(result.text).toBe("ok");
      const turns = payload[fixture.field] as { role: string }[];
      expect(turns.filter((turn) => turn.role === "user")).toEqual(
        [fixture.mixed, fixture.plain, fixture.emptyString, fixture.emptyParts].map((content) =>
          protocol === "gemini" ? { role: "user", parts: content } : { role: "user", content }),
      );
    });
  }
});

test("message text excludes image bytes and preserves text order", () => {
  expect(messageTextOf([...parts, { type: "text", text: "下一段" }])).toBe("看图\n下一段");
  expect(messageTextOf(" plain ")).toBe(" plain ");
  expect(userPartsOf("plain")).toEqual([{ type: "text", text: "plain" }]);
  expect(userPartsOf(parts)).toEqual(parts);
});

test.each([
  ["openai", "gpt-4o-mini", true],
  ["openai-responses", "gpt-5", true],
  ["anthropic", "claude-sonnet-4-6", true],
  ["gemini", "models/gemini-2.5-flash", true],
  ["deepseek", "deepseek-chat", false],
  ["openai", "deepseek/deepseek-reasoner", false],
  ["openai-responses", "gpt-4", false],
  ["openrouter", "custom-model", true],
  ["opencode-go", "custom-model", true],
  ["xai", "custom-model", true],
  ["ollama", "qwen2.5vl:7b", true],
  ["ollama", "llava:13b", true],
  ["groq", "meta-llama/llama-4-scout-17b-16e-instruct", true],
  ["groq", "llama-3.3-70b-versatile", false],
  ["unknown", "custom-model", false],
] as const)("%s model %s vision defaults to %s", (provider, model, expected) => {
  expect(modelSupportsVision(provider, model)).toBe(expected);
  expect(modelSupportsVision(provider, model, !expected)).toBe(!expected);
});

function message(overrides: Partial<NonNullable<Message["reply_to_message"]>>): NonNullable<Message["reply_to_message"]>;
function message(overrides: Partial<Message>): Message;
function message(overrides: Partial<Message> = {}): Message {
  return { message_id: 1, date: 0, chat: { id: 1, type: "private", first_name: "test" }, ...overrides };
}

function photo(id: string, side: number, file_size?: number): PhotoSize {
  return { file_id: id, file_unique_id: id, width: side, height: side, file_size };
}

function document(mime_type: string, file_size?: number): NonNullable<Message["reply_to_message"]> {
  return message({ document: { file_id: "document", file_unique_id: "document", mime_type, file_size } });
}

function mediaFixture(makeResponse: (path: string) => Response = () => new Response(jpeg)) {
  const lookups: string[] = [];
  const downloads: string[] = [];
  const opts = {
    supportsVision: true,
    async getFile(id: string) {
      lookups.push(id);
      return { file_path: id };
    },
    async fetchFile(path: string) {
      downloads.push(path);
      return makeResponse(path);
    },
  } satisfies CollectMessageImagesOptions;
  return { opts, lookups, downloads };
}

test("selects the largest eligible photo and looks at the replied-to photo", async () => {
  const { opts, downloads } = mediaFixture();
  const result = await collectMessageImages(message({
    photo: [photo("largest-eligible", 800), photo("too-big", 900, MAX_IMAGE_BYTES + 1), photo("small", 100, 24)],
    reply_to_message: message({ photo: [photo("reply", 80, 32)] }),
  }), opts);
  expect(downloads).toEqual(["largest-eligible", "reply"]);
  expect(result.images).toHaveLength(2);
  expect(result.notes).toEqual([]);
});

test("has an eight-image limit and skips forum topic creation replies", async () => {
  expect(MAX_IMAGES_PER_TURN).toBe(8);
  const { opts, downloads } = mediaFixture();
  await collectMessageImages(message({
    photo: [photo("one", 12)],
    reply_to_message: message({ photo: [photo("two", 12)], document: document("image/jpeg").document }),
  }), opts);
  expect(downloads).toEqual(["one", "two", "document"]);
  expect(await collectMessageImages(message({
    reply_to_message: message({ photo: [photo("ignored", 10)], forum_topic_created: { name: "topic", icon_color: 0x6fb9f0 } }),
  }), opts)).toEqual({ images: [], notes: [] });
  expect(downloads).toEqual(["one", "two", "document"]);
});

test("text-only model receives a note with zero file lookups and downloads", async () => {
  const { opts, lookups, downloads } = mediaFixture();
  expect(await collectMessageImages(message({ photo: [photo("x", 50)] }), { ...opts, supportsVision: false })).toEqual({
    images: [],
    notes: ["[提示：消息包含图片，但当前聊天模型不支持视觉识别，无法查看图片内容]"],
  });
  expect(lookups).toEqual([]);
  expect(downloads).toEqual([]);
});

test("rejects oversized photos and documents and unsupported MIME before lookup", async () => {
  const { opts, lookups, downloads } = mediaFixture();
  const result = await collectMessageImages(message({
    photo: [photo("oversized-photo", 1000, MAX_IMAGE_BYTES + 1)],
    reply_to_message: document("image/png", MAX_IMAGE_BYTES + 1),
  }), opts);
  expect(result).toEqual({ images: [], notes: ["[提示：图片超过 4 MB，已跳过]", "[提示：图片超过 4 MB，已跳过]"] });
  expect(await collectMessageImages(document("application/pdf"), opts)).toEqual({
    images: [], notes: ["[提示：附件格式不受支持，已跳过]"],
  });
  expect(lookups).toEqual([]);
  expect(downloads).toEqual([]);
});

test("rejects oversized files reported by getFile or HTTP headers", async () => {
  const { opts, downloads } = mediaFixture(() => new Response(jpeg, {
    headers: { "content-length": String(MAX_IMAGE_BYTES + 1) },
  }));
  const result = await collectMessageImages(document("image/jpeg"), {
    ...opts,
    getFile: async () => ({ file_path: "too-big", file_size: MAX_IMAGE_BYTES + 1 }),
  });
  expect(downloads).toEqual([]);
  expect(result).toEqual({ images: [], notes: ["[提示：图片超过 4 MB，已跳过]"] });
  expect(await collectMessageImages(document("image/jpeg"), opts)).toEqual(result);
});

test("cancels a chunked download beyond 4 MB without draining the stream", async () => {
  let canceled = false;
  const { opts } = mediaFixture(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_IMAGE_BYTES));
      controller.enqueue(Uint8Array.of(1));
    },
    cancel() { canceled = true; },
  })));
  const result = await collectMessageImages(document("image/jpeg"), opts);
  expect(result).toEqual({ images: [], notes: ["[提示：图片超过 4 MB，已跳过]"] });
  expect(canceled).toBe(true);
});

test("uses a 15-second deadline and cancels a stalled response body on abort", async () => {
  const abort = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
  let canceled = false;
  try {
    const { opts } = mediaFixture(() => new Response(new ReadableStream<Uint8Array>({
      pull() { abort.abort(); },
      cancel() { canceled = true; },
    })));
    const result = await collectMessageImages(document("image/jpeg"), opts);
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(result).toEqual({ images: [], notes: ["[提示：图片下载失败，已跳过]"] });
    expect(canceled).toBe(true);
  } finally {
    timeout.mockRestore();
  }
});

test.each([
  ["image/jpeg", jpeg],
  ["image/png", png],
  ["image/webp", webp],
] as const)("validates %s by its signature", async (mimeType, bytes) => {
  const { opts } = mediaFixture(() => new Response(bytes));
  expect(await collectMessageImages(document(mimeType), opts)).toEqual({
    images: [{ type: "image", mimeType, base64: Buffer.from(bytes).toString("base64") }],
    notes: [],
  });
  const spoof = mediaFixture(() => new Response("<html>", { headers: { "content-type": mimeType } }));
  const result = await collectMessageImages(document(mimeType), spoof.opts);
  expect(result).toEqual({ images: [], notes: ["[提示：图片格式与文件内容不符，已跳过]"] });
});

test("rejects a mismatched signature and reports failed downloads", async () => {
  const mismatch = mediaFixture(() => new Response(png));
  expect(await collectMessageImages(document("image/jpeg"), mismatch.opts)).toEqual({
    images: [], notes: ["[提示：图片格式与文件内容不符，已跳过]"],
  });
  const failure = mediaFixture(() => new Response("error", { status: 500 }));
  expect(await collectMessageImages(document("image/jpeg"), failure.opts)).toEqual({
    images: [], notes: ["[提示：图片下载失败，已跳过]"],
  });
});

test("default Telegram downloader uses the configured file endpoint and rejects redirects", async () => {
  const urls: string[] = [];
  const fileServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      urls.push(pathname);
      if (pathname.endsWith("/redirect")) return Response.redirect(new URL("/unexpected", req.url).href);
      return new Response(jpeg);
    },
  });
  try {
    const opts = {
      supportsVision: true,
      token: "mock",
      apiRoot: `${fileServer.url.origin}/telegram/`,
      getFile: async (id: string) => ({ file_path: `photos/${id}` }),
    };
    const result = await collectMessageImages(message({
      photo: [photo("file name.jpg", 24)],
      reply_to_message: message({ photo: [photo("redirect", 24)] }),
    }), opts);
    expect(urls).toEqual(["/telegram/file/botmock/photos/file%20name.jpg", "/telegram/file/botmock/photos/redirect"]);
    expect(result.images).toHaveLength(1);
    expect(result.notes).toEqual(["[提示：图片下载失败，已跳过]"]);
  } finally {
    fileServer.stop(true);
  }
});
