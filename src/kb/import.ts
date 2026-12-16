/**
 * Knowledge-base import: a file or a web page becomes a Markdown
 * file of the knowledge base, with where it came from in its frontmatter, and
 * is indexed at once.
 *
 * Markdown, text, HTML, CSV, JSON and DOCX are converted in code. A PDF is
 * transcribed by a model that reads documents natively; without one the
 * import fails with a message that says so. The stored Markdown can be read
 * and edited like any note, so what the bot knows is never a black box.
 */
import type { ModelSlotName } from "../db/repo/providers";
import type { KbDocument, KbSourceKind } from "../db/repo/kb";
import type { Repos } from "../db/repo";
import type { LlmClient } from "../llm/types";
import { KB_MAX_FILE_BYTES, KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import type { WebFetcher } from "../web/fetch";
import { convertToMarkdown, detectKind, importPathFor, KB_IMPORT_MAX_BYTES, KbConvertError, withSourceFrontmatter, type KbImportKind } from "./convert";
import { isReservedNote, KbIndexError, type KbIndex } from "./index";
import { pdfToMarkdown, PdfConvertError } from "./pdf";

export class KbImportError extends Error {
  constructor(
    /** Stable code for the console; the message is English and safe to show to a model. */
    readonly code: string,
    message: string,
    readonly status = 400,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export interface KbImportDeps {
  repos: Pick<Repos, "kb">;
  files: Pick<KnowledgeBase, "write" | "remove">;
  index: Pick<KbIndex, "indexContent">;
  web: Pick<WebFetcher, "fetchDocument">;
  llm: Pick<LlmClient, "generate">;
  /** The first text slot whose model reads PDF documents right now, or null. */
  documentSlot: () => ModelSlotName | null;
  /** True when the text carries a registered secret (a vault value, a token): such a document is refused, not stored masked. */
  carriesSecret: (text: string) => boolean;
  signal?: AbortSignal;
  now?: () => number;
}

export interface KbImportResult {
  document: KbDocument;
  path: string;
  kind: KbImportKind;
  /** True when a document already stood at this path and was replaced. */
  replaced: boolean;
}

export interface KbImportFile {
  scopeKey: string;
  bytes: Uint8Array;
  filename?: string;
  mime?: string;
  /** Who imported it (a user id, or the console's actor). */
  createdBy: string;
  /** Whose daily budgets the model work of the import counts against (a member's request through `kb_import`). */
  budget?: { callerKey?: string; exempt?: boolean };
  sourceKind?: KbSourceKind;
  /** Target path inside the knowledge base; default `imports/<name>.md`. */
  path?: string;
  /** Where the document came from, when that is not its file name (a synced source gives the page's address). */
  sourceRef?: string;
  /** The address an HTML document was read from: relative links are resolved against it. */
  url?: string;
  /** A title the source states; it wins over the one found in the document. */
  title?: string;
}

export class KbImporter {
  constructor(private readonly deps: KbImportDeps) {}

  /** Imports an uploaded or attached file. */
  async importFile(input: KbImportFile): Promise<KbImportResult> {
    if (input.bytes.byteLength === 0) throw new KbImportError("KB_EMPTY", "The file is empty.");
    if (input.bytes.byteLength > KB_IMPORT_MAX_BYTES) {
      throw new KbImportError("KB_TOO_LARGE", `The file is larger than ${KB_IMPORT_MAX_BYTES / (1024 * 1024)} MiB.`, 413);
    }
    const kind = detectKind(input.filename, input.mime);
    if (!kind) {
      throw new KbImportError("KB_UNSUPPORTED", "This file type cannot be imported. Supported: Markdown, text, HTML, CSV, JSON, DOCX and PDF.", 415);
    }
    let markdown: string;
    let title = "";
    if (kind === "pdf") {
      try {
        markdown = await pdfToMarkdown(input.bytes, input.filename, { llm: this.deps.llm, slot: this.deps.documentSlot(), signal: this.deps.signal, scopeKey: input.scopeKey, callerKey: input.budget?.callerKey, budgetExempt: input.budget?.exempt });
      } catch (err) {
        if (err instanceof PdfConvertError) throw new KbImportError(err.code, err.message, err.code === "PDF_NO_MODEL" ? 409 : err.code === "PDF_BUDGET" ? 429 : 422, { cause: err });
        throw err;
      }
    } else {
      try {
        ({ markdown, title } = convertToMarkdown({ bytes: input.bytes, kind, filename: input.filename, ...(input.url ? { url: input.url } : {}) }));
      } catch (err) {
        if (err instanceof KbConvertError) throw new KbImportError(err.code, err.message, err.code === "KB_TOO_LARGE" ? 413 : 422, { cause: err });
        throw err;
      }
    }
    return this.store(input.scopeKey, {
      markdown,
      title: input.title?.trim() || title,
      kind,
      path: input.path ?? importPathFor(input.filename, input.bytes),
      sourceKind: input.sourceKind ?? "upload",
      sourceRef: input.sourceRef ?? input.filename ?? "",
      createdBy: input.createdBy,
      charge: input.budget,
    });
  }

  /** Fetches a web page (through the usual outbound rules) and imports it. */
  async importUrl(input: { scopeKey: string; url: string; createdBy: string; byOwner: boolean; path?: string; budget?: KbImportFile["budget"] }): Promise<KbImportResult> {
    let fetched: Awaited<ReturnType<WebFetcher["fetchDocument"]>>;
    try {
      fetched = await this.deps.web.fetchDocument(input.url, this.deps.signal, { byOwner: input.byOwner });
    } catch (err) {
      throw new KbImportError("KB_FETCH_FAILED", `The address could not be fetched: ${err instanceof Error ? err.message : String(err)}`, 502, { cause: err });
    }
    if (fetched.truncated) throw new KbImportError("KB_TOO_LARGE", "The page is too large to import.", 413);
    const mime = fetched.contentType.split(";")[0]?.trim().toLowerCase();
    const name = new URL(fetched.url).pathname.split("/").filter(Boolean).pop();
    const kind = detectKind(name, mime) ?? (mime?.includes("html") ? "html" : null);
    if (!kind || kind === "pdf" || kind === "docx") {
      throw new KbImportError("KB_UNSUPPORTED", "Only web pages and text files can be imported from an address. Download a PDF or DOCX file and import the file.", 415);
    }
    const bytes = new TextEncoder().encode(fetched.body);
    let converted: ReturnType<typeof convertToMarkdown>;
    try {
      converted = convertToMarkdown({ bytes, kind, filename: name, url: fetched.url });
    } catch (err) {
      if (err instanceof KbConvertError) throw new KbImportError(err.code, err.message, err.code === "KB_TOO_LARGE" ? 413 : 422, { cause: err });
      throw err;
    }
    const host = new URL(fetched.url).hostname;
    return this.store(input.scopeKey, {
      markdown: converted.markdown,
      title: converted.title,
      kind,
      path: input.path ?? importPathFor(converted.title || `${host} ${name ?? ""}`, bytes),
      sourceKind: "url",
      sourceRef: fetched.url,
      createdBy: input.createdBy,
      charge: input.budget,
    });
  }

  private store(
    scopeKey: string,
    doc: { markdown: string; title: string; kind: KbImportKind; path: string; sourceKind: KbSourceKind; sourceRef: string; createdBy: string; charge?: KbImportFile["budget"] },
  ): KbImportResult {
    if (isReservedNote(doc.path)) throw new KbImportError("KB_PATH", "This path is reserved for the bot's own notes.");
    if (this.deps.carriesSecret(doc.markdown) || this.deps.carriesSecret(doc.sourceRef)) {
      throw new KbImportError("KB_SECRET", "The document contains a stored secret and was not imported. Remove the secret from the document first.", 422);
    }
    const content = withSourceFrontmatter(doc.markdown, {
      title: doc.title,
      source: doc.sourceRef,
      sourceKind: doc.sourceKind,
      importedAt: (this.deps.now ?? Date.now)(),
    });
    if (Buffer.byteLength(content) > KB_MAX_FILE_BYTES) {
      throw new KbImportError("KB_TOO_LARGE", "The converted document is larger than 1 MiB. Split it into parts and import them one by one.", 413);
    }
    const replaced = this.deps.repos.kb.getDocument(scopeKey, doc.path) !== null;
    let stored: string;
    try {
      // No charge here: the passages this write indexes are replaced by the call below, which carries it.
      stored = this.deps.files.write(scopeKey, doc.path, content);
    } catch (err) {
      if (err instanceof KnowledgeBaseError) throw new KbImportError(err.code, err.message, err.status, { cause: err });
      throw err;
    }
    try {
      // The write hook indexed it already; this call records where it came from (and reports a full index).
      const document = this.deps.index.indexContent(scopeKey, doc.path, stored, { sourceKind: doc.sourceKind, sourceRef: doc.sourceRef, createdBy: doc.createdBy, charge: doc.charge });
      if (!document) throw new KbImportError("KB_PATH", "This path is reserved for the bot's own notes.");
      return { document, path: doc.path, kind: doc.kind, replaced };
    } catch (err) {
      if (err instanceof KbIndexError) {
        // A document that cannot be searched would only take up space.
        if (!replaced) this.deps.files.remove(scopeKey, doc.path);
        throw new KbImportError(err.code, err.message, 409, { cause: err });
      }
      throw err;
    }
  }
}
