import { describe, expect, test } from "bun:test";
import { documentSlot, PDF_CONVERT_PROMPT, PDF_MAX_BYTES, pdfToMarkdown, PdfConvertError } from "../src/kb/pdf";
import { FakeLlm } from "./helpers";

const pdf = (extra = "") => new TextEncoder().encode(`%PDF-1.7\n${extra}`);

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof PdfConvertError ? e.code : "other"; }
  return "none";
}

describe("pdfToMarkdown", () => {
  test("sends one document request and strips an outer fence", async () => {
    const llm = new FakeLlm(() => ({ text: "```markdown\n# Title\n\n| a | b |\n```\n", finishReason: "stop" }));
    const out = await pdfToMarkdown(pdf("x"), "doc.pdf", { llm, slot: "digest", scopeKey: "scope-1" });
    expect(out).toBe("# Title\n\n| a | b |");
    expect(llm.calls).toHaveLength(1);
    const call = llm.calls[0]!;
    expect(call.slot).toBe("digest");
    expect(call.purpose).toBe("kb-import");
    expect(call.scopeKey).toBe("scope-1");
    expect(call.messages[0]).toEqual({ role: "system", content: PDF_CONVERT_PROMPT });
    const user = call.messages[1] as { content: Array<Record<string, unknown>> };
    expect(user.content[0]).toMatchObject({ type: "document", mimeType: "application/pdf", filename: "doc.pdf" });
    expect(Buffer.from(user.content[0]!.base64 as string, "base64").toString().startsWith("%PDF-")).toBe(true);
    expect(user.content[1]).toEqual({ type: "text", text: "Transcribe this document into Markdown." });
  });

  test("keeps inner fences and plain answers", async () => {
    const inner = "text\n```ts\nx\n```";
    expect(await pdfToMarkdown(pdf(), undefined, { llm: new FakeLlm(() => ({ text: inner })), slot: "chat" })).toBe(inner);
    // A wrapper around a document with its own code block is still a wrapper.
    const fenced = "```markdown\n```ts\nx\n```\n```";
    expect(await pdfToMarkdown(pdf(), undefined, { llm: new FakeLlm(() => ({ text: fenced })), slot: "chat" })).toBe("```ts\nx\n```");
    // An odd number of fence lines inside: the last line closes a code block of the document, nothing is stripped.
    const open = "```markdown\nintro\n```\ntext\n```ts\nx\n```";
    expect(await pdfToMarkdown(pdf(), undefined, { llm: new FakeLlm(() => ({ text: open })), slot: "chat" })).toBe(open);
  });

  test("error codes", async () => {
    const ok = new FakeLlm(() => ({ text: "x" }));
    expect(await code(pdfToMarkdown(new TextEncoder().encode("hello"), undefined, { llm: ok, slot: "chat" }))).toBe("PDF_NOT_PDF");
    const big = new Uint8Array(PDF_MAX_BYTES + 1);
    big.set(pdf());
    expect(await code(pdfToMarkdown(big, undefined, { llm: ok, slot: "chat" }))).toBe("PDF_TOO_LARGE");
    expect(await code(pdfToMarkdown(pdf(), undefined, { llm: ok, slot: null }))).toBe("PDF_NO_MODEL");
    expect(ok.calls).toHaveLength(0);
    expect(await code(pdfToMarkdown(pdf(), undefined, { llm: new FakeLlm(() => ({ text: "half", finishReason: "length" })), slot: "chat" }))).toBe("PDF_TRUNCATED");
    expect(await code(pdfToMarkdown(pdf(), undefined, { llm: new FakeLlm(() => ({ text: "  \n" })), slot: "chat" }))).toBe("PDF_EMPTY");
    const cause = new Error("upstream 500");
    const failing = new FakeLlm(() => { throw cause; });
    const err = await pdfToMarkdown(pdf(), undefined, { llm: failing, slot: "chat" }).catch((e) => e);
    expect(err).toBeInstanceOf(PdfConvertError);
    expect(err.code).toBe("PDF_FAILED");
    expect(err.cause).toBe(cause);
  });

  test("no-model message tells the operator what to do", async () => {
    const err = await pdfToMarkdown(pdf(), undefined, { llm: new FakeLlm(() => ({})), slot: null }).catch((e) => e);
    expect(err.message).toContain("digest, chat or agent slot");
  });
});

describe("documentSlot", () => {
  test("returns the first capable candidate", () => {
    expect(documentSlot([
      { slot: "chat", protocolOrProvider: "openai", modelId: "deepseek-chat" },
      { slot: "digest", protocolOrProvider: "anthropic", modelId: "claude-sonnet-4-5" },
      { slot: "agent", protocolOrProvider: "openai", modelId: "gpt-5" },
    ])).toBe("digest");
    expect(documentSlot([{ slot: "chat", protocolOrProvider: "openai", modelId: "gpt-4o-mini", override: true }])).toBe("chat");
    expect(documentSlot([{ slot: "chat", protocolOrProvider: "openai", modelId: "gpt-3.5-turbo" }])).toBeNull();
    expect(documentSlot([])).toBeNull();
  });
});
