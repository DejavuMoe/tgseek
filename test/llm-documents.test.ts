import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Provider } from "../src/db/repo/providers";
import { anthropicAdapter } from "../src/llm/adapters/anthropic";
import { geminiAdapter } from "../src/llm/adapters/gemini";
import { openAiAdapter } from "../src/llm/adapters/openai";
import { openAiResponsesAdapter } from "../src/llm/adapters/openai-responses";
import { modelSupportsDocuments } from "../src/llm/presets";
import { DOCUMENT_TOKENS_PER_KB, estimatePromptTokens } from "../src/llm/tokens";
import { documentFilename, messageTextOf, type AdapterRequest, type LlmContentPart, type ResolvedTarget } from "../src/llm/types";

let server: ReturnType<typeof Bun.serve>;
const captured: Array<{ path: string; body: Record<string, any> }> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({ path: new URL(req.url).pathname, body: (await req.json()) as Record<string, any> });
      return Response.json({});
    },
  });
});
afterAll(() => server.stop(true));

function target(protocol: Provider["protocol"]): ResolvedTarget {
  return {
    provider: { id: "mock", protocol, baseUrl: `http://localhost:${server.port}`, apiKey: "k", apiKeys: [], extraHeaders: {}, enabled: true, updatedAt: 0 },
    modelId: "m", temperature: 0, maxTokens: 10, timeoutMs: 5000,
  };
}

const PDF = "JVBERi0xLjQ=";
const content: LlmContentPart[] = [
  { type: "image", mimeType: "image/png", base64: "iVBORw0KGgo=" },
  { type: "document", mimeType: "application/pdf", base64: PDF, filename: "a/b\"c.PDF" },
  { type: "text", text: "read" },
];

function request(protocol: Provider["protocol"]): AdapterRequest {
  return { target: target(protocol), sessionKey: "s", messages: [{ role: "user", content }], signal: AbortSignal.timeout(5000) };
}

describe("document parts in adapters", () => {
  test("anthropic", async () => {
    captured.length = 0;
    await anthropicAdapter.generate(request("anthropic")).catch(() => {});
    expect(captured).toHaveLength(1);
    const blocks = captured[0]!.body.messages[0].content;
    expect(blocks[0].type).toBe("image");
    expect(blocks[1]).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: PDF } });
    expect(blocks[2]).toEqual({ type: "text", text: "read" });
  });

  test("gemini", async () => {
    captured.length = 0;
    await geminiAdapter.generate(request("gemini")).catch(() => {});
    expect(captured).toHaveLength(1);
    const parts = captured[0]!.body.contents[0].parts;
    expect(parts[1]).toEqual({ inlineData: { mimeType: "application/pdf", data: PDF } });
    expect(parts[2]).toEqual({ text: "read" });
  });

  test("openai chat completions", async () => {
    captured.length = 0;
    await openAiAdapter.generate(request("openai")).catch(() => {});
    expect(captured).toHaveLength(1);
    const parts = captured[0]!.body.messages[0].content;
    expect(parts[0].type).toBe("image_url");
    expect(parts[1]).toEqual({ type: "file", file: { filename: "abc.pdf", file_data: `data:application/pdf;base64,${PDF}` } });
  });

  test("openai responses", async () => {
    captured.length = 0;
    await openAiResponsesAdapter.generate(request("openai-responses")).catch(() => {});
    expect(captured).toHaveLength(1);
    const parts = captured[0]!.body.input[0].content;
    expect(parts[0].type).toBe("input_image");
    expect(parts[1]).toEqual({ type: "input_file", filename: "abc.pdf", file_data: `data:application/pdf;base64,${PDF}` });
    expect(parts[2]).toEqual({ type: "input_text", text: "read" });
  });
});

describe("document helpers", () => {
  test("filename sanitizing", () => {
    expect(documentFilename({})).toBe("document.pdf");
    expect(documentFilename({ filename: "../x\n.pdf" })).toBe("..x.pdf");
    expect(documentFilename({ filename: "" })).toBe("document.pdf");
    expect(documentFilename({ filename: "a".repeat(300) }).length).toBeLessThanOrEqual(100);
    expect(documentFilename({ filename: "a".repeat(300) }).endsWith(".pdf")).toBe(true);
  });

  test("messageTextOf ignores documents", () => {
    expect(messageTextOf(content)).toBe("read");
  });

  test("token estimate", () => {
    const base64 = "A".repeat(4000); // 3000 bytes
    const withDoc = estimatePromptTokens([{ role: "user", content: [{ type: "document", mimeType: "application/pdf", base64 }] }]);
    const empty = estimatePromptTokens([{ role: "user", content: [] }]);
    expect(withDoc - empty).toBe(3 * DOCUMENT_TOKENS_PER_KB);
  });

  test("modelSupportsDocuments matrix", () => {
    const yes = ["claude-3-5-sonnet-20241022", "claude-3-7-sonnet", "claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5", "claude-fable-5-2",
      "gemini-1.5-pro", "gemini-2.5-flash", "gemini-4-hydrogen", "gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-5", "gpt-5.1", "gpt-5-mini", "gpt-6.2-astra",
      "o3", "o4", "o4-mini", "anthropic/claude-sonnet-4"];
    const no = ["claude-3-haiku-20240307", "claude-2.1", "gemini-1.0-pro", "gpt-4o-audio-preview", "o3-mini", "o1-mini",
      "gpt-3.5-turbo", "gpt-4", "deepseek-chat", "qwen-vl-max", "", "gpt-4o-realtime-preview", "gpt-4o-mini-tts", "gpt-image-1"];
    for (const id of yes) expect([id, modelSupportsDocuments("openai", id)]).toEqual([id, true]);
    for (const id of no) expect([id, modelSupportsDocuments("openai", id)]).toEqual([id, false]);
    expect(modelSupportsDocuments("openai", "deepseek-chat", true)).toBe(true);
    expect(modelSupportsDocuments("openai", "gpt-5", false)).toBe(false);
  });
});
