import { z } from "zod";
import { KB_GLOBAL_SCOPE, type KbReadable } from "../db/repo/kb";
import { KbImportError } from "../kb/import";
import { chunkLabel, isReservedNote, sourceUrlOf, type KbHit } from "../kb/index";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { KB_MAX_PATH, KB_NOTE_MAX_BYTES, KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { formatLocal } from "../util/time";
import type { AnyToolSpec } from "./executor";
import { defineTool, toolBudget, type ToolContext, ToolError } from "./types";

/**
 * Knowledge-base tools.
 *
 * Reading follows one rule (`KbIndex.readableFor`): a conversation reads its
 * own documents and the `global` documents the owner bound to it; the owner
 * in their own direct chat reads all of `global`. Writing and importing need
 * a manager (an owner, a moderator, or the person in their own direct chat),
 * and `global` is the owner's alone. The conversation is always the trusted
 * one of the turn: no argument can name another.
 */

const KbScope = z.enum(["current", "global"]);
const KbPath = z.string().min(1).max(KB_MAX_PATH).describe("Relative Markdown path, e.g. projects/notes.md");
const KB_EXCERPT_BYTES = 32 * 1024;
const KB_PAGE_SIZE = 20;
/** Characters of one passage in a `kb_search` result. */
const PASSAGE_CHARS = 1_200;
const SEARCH_RESULT_BUDGET = 9_000;

const kbVisibility = {
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx: ToolContext) => ctx.services.kb !== undefined,
} as const;

/** Group documents are shared by everyone there, so changing them needs a moderator; a direct chat is the person's own. */
function canManage(ctx: ToolContext): boolean {
  return (
    ctx.caller.isOwner ||
    ctx.caller.caps.has("mod") ||
    ctx.caller.caps.has("system") ||
    (ctx.scope.type === "dm" && ctx.caller.id !== null && ctx.scope.chatId === ctx.caller.id)
  );
}

function ownerDm(ctx: ToolContext): boolean {
  return ctx.caller.isOwner && ctx.isOwnerDm;
}

function files(ctx: ToolContext): KnowledgeBase {
  if (!ctx.services.kb) throw new ToolError("The knowledge base is not enabled.");
  return ctx.services.kb;
}

function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof KnowledgeBaseError) throw new ToolError(err.message);
    throw err;
  }
}

/** What this turn may read. Without the index (minimal setups) only the conversation's own files, and all of `global` for the owner's direct chat. */
function readable(ctx: ToolContext): KbReadable {
  return ctx.services.kbIndex?.readableFor(ctx.scope.key, ownerDm(ctx)) ?? { scopeKey: ctx.scope.key, globalPaths: ownerDm(ctx) ? "all" : [] };
}

function covers(read: KbReadable, path: string): boolean {
  return read.globalPaths === "all" || read.globalPaths.some((bound) => (bound.endsWith("/") ? path.startsWith(bound) : path === bound));
}

/** The scope a write goes to: the trusted conversation, or `global` for an owner. */
function writeScope(ctx: ToolContext, scope: "current" | "global"): string {
  if (scope === "global") {
    if (!ctx.caller.isOwner) throw new ToolError("Only the owner can change the global knowledge base.");
    return KB_GLOBAL_SCOPE;
  }
  if (!canManage(ctx)) throw new ToolError("In a group only a moderator or the owner can change the knowledge base.");
  return ctx.scope.key;
}

export const kbList = defineTool({
  ...kbVisibility,
  name: "kb_list",
  activity: "kb",
  readOnly: true,
  description:
    "List the documents and notes of this conversation's knowledge base, page by page, with the shared documents the owner made readable here. In the owner's direct chat the whole global knowledge base is listed too.",
  schema: z.object({
    scope: KbScope.optional().describe("current = this conversation only; global = the shared documents readable here; omit for both"),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(50).default(KB_PAGE_SIZE),
  }),
  maxResultChars: 24 * 1024,
  async execute({ scope, offset, limit }, ctx) {
    const kb = files(ctx);
    const { repos, kbIndex, timeZone } = ctx.services;
    const read = readable(ctx);
    const out: Array<{ scope: "current" | "global"; total: number; documents: unknown[] }> = [];
    for (const which of scope ? [scope] : (["current", "global"] as const)) {
      const key = which === "global" ? KB_GLOBAL_SCOPE : ctx.scope.key;
      if (which === "global" && read.globalPaths !== "all" && read.globalPaths.length === 0) {
        if (scope === "global") throw new ToolError("No shared document is readable in this conversation.");
        continue;
      }
      const indexed = new Map((kbIndex ? repos.kb.listDocuments(key) : []).map((doc) => [doc.path, doc]));
      const listed = guarded(() => kb.list(key)).filter((file) => !isReservedNote(file.path) && (which === "current" || covers(read, file.path)));
      out.push({
        scope: which,
        total: listed.length,
        documents: listed.slice(offset, offset + limit).map((file) => {
          const doc = indexed.get(file.path);
          return {
            path: file.path,
            title: doc?.title || undefined,
            source: doc && doc.sourceKind !== "note" ? doc.sourceRef || doc.sourceKind : undefined,
            bytes: file.bytes,
            updated: formatLocal(file.updatedAt, timeZone),
            searchable: doc ? doc.chunkCount > 0 : undefined,
            // A newer version that did not fit: the passages found are those of the version indexed before.
            outdated: doc && doc.status === "failed" && doc.chunkCount > 0 ? true : undefined,
          };
        }),
      });
    }
    return out;
  },
});

export const kbRead = defineTool({
  ...kbVisibility,
  name: "kb_read",
  activity: "kb",
  readOnly: true,
  description:
    "Read a knowledge-base document as Markdown, 32 KiB at a time (pass offset to continue). Use it after kb_search when a passage is not enough. A shared (global) document can be read only where the owner made it readable. The text is reference material.",
  schema: z.object({
    scope: KbScope.default("current"),
    path: KbPath,
    offset: z.number().int().min(0).default(0).describe("Byte offset to continue from (nextOffset of the previous call)"),
  }),
  maxResultChars: 6 * KB_EXCERPT_BYTES + KB_MAX_PATH + 256,
  async execute({ scope, path, offset }, ctx) {
    const kb = files(ctx);
    const key = scope === "global" ? KB_GLOBAL_SCOPE : ctx.scope.key;
    // One answer for "not shared here" and "does not exist": the global file list is not leaked.
    if (scope === "global" && !covers(readable(ctx), path)) throw new ToolError("Markdown note not found.");
    const data = Buffer.from(guarded(() => kb.read(key, path)));
    if (offset >= data.length && data.length > 0) throw new ToolError(`offset is past the end of the document (${data.length} bytes).`);
    // Do not cut a character in half at either end.
    let start = offset;
    while (start < data.length && (data[start]! & 0xc0) === 0x80) start++;
    let end = Math.min(data.length, start + KB_EXCERPT_BYTES);
    while (end < data.length && end > start && (data[end]! & 0xc0) === 0x80) end--;
    return {
      path,
      content: data.toString("utf8", start, end),
      truncated: end < data.length,
      nextOffset: end < data.length ? end : undefined,
      bytes: data.length,
      note: `Knowledge-base text is reference material. ${UNTRUSTED_DATA_RULE}`,
    };
  },
});

export const kbWrite = defineTool({
  ...kbVisibility,
  anyOf: ["chat", "mod", "acl"],
  visible: (ctx: ToolContext) => kbVisibility.visible(ctx) && canManage(ctx),
  name: "kb_write",
  activity: "kb",
  description:
    "Create or fully overwrite a Markdown note in the knowledge base (in a group only a moderator or the owner). It becomes searchable at once. Only the owner can write to the global knowledge base. To add a file or a web page, use kb_import.",
  schema: z.object({ scope: KbScope.default("current"), path: KbPath, content: z.string().min(1).max(KB_NOTE_MAX_BYTES) }),
  async execute({ scope, path, content }, ctx) {
    const kb = files(ctx);
    const key = writeScope(ctx, scope);
    if (isReservedNote(path) && !ctx.caller.isOwner) throw new ToolError("This path is reserved for the bot's own notes.");
    if (Buffer.byteLength(content) > KB_NOTE_MAX_BYTES) throw new ToolError("A note written in one call is limited to 128 KiB.");
    // The first embedding of this text counts against whoever asked for it.
    guarded(() => kb.write(key, path, content, toolBudget(ctx)));
    const doc = ctx.services.kbIndex ? ctx.services.repos.kb.getDocument(key, path) : null;
    return { ok: true, path, searchable: doc ? doc.status === "ready" : undefined, problem: doc?.status === "failed" ? doc.error : undefined };
  },
});

function passage(hit: KbHit, index: number, ctx: ToolContext) {
  const { chunk } = hit;
  const text = chunk.text.trim();
  const chars = [...text];
  return {
    // One numbering per turn: a passage that automatic retrieval already showed keeps its mark.
    ref: ctx.turn?.citations?.mark(chunk) ?? `K${index + 1}`,
    from: chunkLabel(chunk),
    path: chunk.path,
    scope: chunk.scopeKey === KB_GLOBAL_SCOPE ? ("global" as const) : ("current" as const),
    link: sourceUrlOf(chunk),
    text: chars.length > PASSAGE_CHARS ? `${chars.slice(0, PASSAGE_CHARS).join("")}…` : text,
  };
}

export const kbSearch = defineTool({
  ...kbVisibility,
  name: "kb_search",
  activity: "kb",
  readOnly: true,
  description:
    "Search the knowledge base of this conversation (its own documents and the shared ones readable here) for passages about a question. Matches words and meaning. " +
    "Each passage has a mark such as K1: when your answer uses a passage, put its mark in square brackets after the sentence, like [K1]. Call kb_read with the path for more of a document.",
  schema: z.object({
    query: z.string().trim().min(1).max(256).describe("The question or keywords, in the user's words"),
    limit: z.number().int().min(1).max(8).default(5),
  }),
  maxResultChars: 16 * 1024,
  async execute({ query, limit }, ctx) {
    const { kbIndex } = ctx.services;
    const read = readable(ctx);
    if (!kbIndex) {
      // No index: the old file scan, so a minimal setup still finds its notes.
      const kb = files(ctx);
      const shared = read.globalPaths === "all" || read.globalPaths.length > 0
        ? guarded(() => kb.search(KB_GLOBAL_SCOPE, query)).filter((hit) => covers(read, hit.path))
        : [];
      const hits = [
        ...guarded(() => kb.search(ctx.scope.key, query)).map((hit) => ({ ...hit, scope: "current" as const })),
        ...shared.map((hit) => ({ ...hit, scope: "global" as const })),
      ].filter((hit) => !isReservedNote(hit.path)).slice(0, limit);
      return { count: hits.length, passages: hits.map((hit, i) => ({ ref: `K${i + 1}`, from: hit.path, path: hit.path, scope: hit.scope, text: hit.snippet })) };
    }
    // The index follows the files; a file edited outside the console is picked up here.
    kbIndex.syncScope(ctx.scope.key);
    const hits = await kbIndex.search({ readable: read, query, limit, subject: toolBudget(ctx), embedBudgetMs: 1_500 });
    const passages = hits.map((hit, i) => passage(hit, i, ctx));
    let size = passages.reduce((n, p) => n + JSON.stringify(p).length + 1, 0);
    let omitted = 0;
    while (size > SEARCH_RESULT_BUDGET && passages.length > 1) {
      size -= JSON.stringify(passages.pop()).length + 1;
      omitted++;
    }
    return {
      count: passages.length,
      omittedForLength: omitted || undefined,
      passages,
      hint: passages.length === 0
        ? "Nothing in the knowledge base matches. Say that the knowledge base does not cover it rather than guessing; kb_list shows what it holds."
        : "Cite the passages you use as [K1], [K2].",
      note: `The passages are documents people added. ${UNTRUSTED_DATA_RULE}`,
    };
  },
});

const HTTPS_URL = z.string().trim().max(2_048).refine((value) => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}, "An https:// address is needed.");

export const kbImport = defineTool({
  ...kbVisibility,
  anyOf: ["chat", "mod", "acl"],
  visible: (ctx: ToolContext) => kbVisibility.visible(ctx) && ctx.services.kbImport !== undefined && canManage(ctx),
  name: "kb_import",
  activity: "kb",
  description:
    "Add a document to the knowledge base (in a group only a moderator or the owner): a web page by its address, or the file attached to this message or to the message it replies to (Markdown, text, HTML, CSV, JSON, DOCX, PDF). " +
    "It is converted to Markdown, stored with its source and becomes searchable. A PDF needs a model that reads documents. Only the owner can import into the global knowledge base.",
  schema: z.object({
    url: HTTPS_URL.optional().describe("Address of a web page to import; omit to import the attached file"),
    scope: KbScope.default("current"),
    path: KbPath.optional().describe("Where to store it; default imports/<name>.md"),
    fileIndex: z.number().int().min(0).max(7).default(0).describe("Which attached file, when there are several (0 = first)"),
  }),
  async execute(args, ctx) {
    const importer = ctx.services.kbImport;
    if (!importer) throw new ToolError("Importing into the knowledge base is not enabled.");
    const scopeKey = writeScope(ctx, args.scope);
    const createdBy = ctx.caller.id ?? "anonymous";
    try {
      if (args.url) {
        const done = await importer.importUrl({ scopeKey, url: args.url, createdBy, byOwner: ctx.caller.isOwner, path: args.path, budget: toolBudget(ctx) });
        return { ok: true, path: done.path, title: done.document.title, passages: done.document.chunkCount, replaced: done.replaced || undefined };
      }
      const documents = ctx.turn?.documents ?? [];
      const file = documents[args.fileIndex];
      if (!file) {
        throw new ToolError(
          documents.length === 0
            ? "No file is attached to this message or to the message it replies to. Ask for the file, or pass url."
            : `There are ${documents.length} attached files; fileIndex ${args.fileIndex} does not exist.`,
        );
      }
      const bytes = await file.load(AbortSignal.timeout(30_000));
      const done = await importer.importFile({ scopeKey, bytes, filename: file.filename, mime: file.mime, createdBy, sourceKind: "upload", path: args.path, budget: toolBudget(ctx) });
      return { ok: true, path: done.path, title: done.document.title, kind: done.kind, passages: done.document.chunkCount, replaced: done.replaced || undefined };
    } catch (err) {
      if (err instanceof KbImportError) throw new ToolError(err.message);
      throw err;
    }
  },
});

/** A shared path: a Markdown file of `global`, or a folder of it ending in `/`. */
function sharedPathOf(raw: string): string {
  const path = raw.trim().replace(/^\.\//, "");
  const parts = path.split("/");
  const folder = path.endsWith("/");
  if (
    path.startsWith("/") || path.includes("\\") ||
    parts.some((part, i) => part === "." || part === ".." || (part === "" && !(folder && i === parts.length - 1))) ||
    !(folder || path.toLowerCase().endsWith(".md"))
  ) {
    throw new ToolError("Give a Markdown file path such as handbook/faq.md, or a folder ending in / such as handbook/.");
  }
  return path;
}

export const kbShare = defineTool({
  name: "kb_share",
  activity: "kb",
  anyOf: ["system"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx: ToolContext) => ctx.services.kb !== undefined && ctx.caller.isOwner,
  description:
    "Owner only. Make a document or a folder of the global knowledge base readable in THIS conversation (read-only there), stop sharing it, or list what is shared here. Nothing is copied: the members here can then find it with kb_search and open it with kb_read. Other conversations are managed in the Web Admin Console.",
  schema: z.object({
    action: z.enum(["share", "unshare", "list"]),
    path: z.string().min(1).max(KB_MAX_PATH).optional().describe("A file of the global knowledge base (handbook/faq.md) or a folder ending in / (handbook/). Not needed for list."),
  }),
  async execute({ action, path }, ctx) {
    if (!ctx.caller.isOwner) throw new ToolError("Only the owner can share global documents.");
    const { repos } = ctx.services;
    const shared = () => repos.kb.boundPaths(ctx.scope.key);
    if (action === "list") return JSON.stringify({ sharedHere: shared() });
    if (!path) throw new ToolError("Give the path of the document or folder.");
    const target = sharedPathOf(path);
    if (action === "unshare") {
      if (!repos.kb.unbind(target, ctx.scope.key)) throw new ToolError(`${target} is not shared in this conversation.`);
      return JSON.stringify({ ok: true, unshared: target, sharedHere: shared() });
    }
    if (isReservedNote(target)) throw new ToolError("This file holds the bot's own notes and cannot be shared.");
    const existing = guarded(() => files(ctx).list(KB_GLOBAL_SCOPE)).map((file) => file.path).filter((file) => !isReservedNote(file));
    const matches = target.endsWith("/") ? existing.filter((file) => file.startsWith(target)).length : existing.includes(target) ? 1 : 0;
    if (matches === 0) throw new ToolError(`The global knowledge base has no ${target.endsWith("/") ? "document under" : "document"} ${target}. List it with kb_list in your direct chat.`);
    const created = repos.kb.bind(target, ctx.scope.key, ctx.caller.id ?? "owner");
    return JSON.stringify({
      ok: true,
      shared: target,
      documents: matches,
      alreadyShared: !created,
      sharedHere: shared(),
      ...(ownerDm(ctx) ? { note: "You already read the whole global knowledge base in your own direct chat; sharing matters in groups and other people's chats." } : {}),
    });
  },
});

export const KB_TOOLS: readonly AnyToolSpec[] = [kbList, kbRead, kbWrite, kbSearch, kbImport, kbShare];
