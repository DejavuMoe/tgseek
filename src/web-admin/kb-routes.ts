/**
 * Knowledge-base console API (`/api/kb/*`): the files themselves, what the
 * index made of them (status, passages, embedding coverage), imports, the test
 * box, and which conversations may read which shared document.
 *
 * Everything here is behind the admin session. Text that goes back to the
 * browser passes the log redactor, like every other console response.
 */
import { z } from "zod";

import type { Repos } from "../db/repo";
import { errorText, LocalizedError, msg, type Msg } from "../i18n";
import { KB_GLOBAL_SCOPE, type KbDocument } from "../db/repo/kb";
import { KB_ANSWER_MODES } from "../db/repo/settings";
import { KB_IMPORT_MAX_BYTES } from "../kb/convert";
import { KbImportError, type KbImporter } from "../kb/import";
import { isReservedNote, kbConversationShare, KbIndexError, type KbIndex } from "../kb/index";
import { redact } from "../logger";
import { KB_MAX_FILE_BYTES, KB_MAX_PATH, KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { OPENCODE_GO_BASE_URLS } from "../llm/presets";
import { GLOBAL_SCOPE_KEY, isValidScopeKey } from "../scope";
import { requestLocale } from "./auth";

/** Raw upload route; its body limit is set in the server. */
export const KB_IMPORT_PATH = "/api/kb/import";
/** Body limit of the upload route (the file itself). */
export const KB_IMPORT_BODY_LIMIT = KB_IMPORT_MAX_BYTES;
/** Passages shown per page in the document preview. */
const CHUNK_PAGE = 50;
/** Longest passage text sent to the console for one search hit. */
const HIT_TEXT_CHARS = 1_200;

/**
 * Why semantic search works or does not, so the console can tell an embedding model that is resting from one that
 * was never set up (DEF-01). `model` is `provider/model`; `coolingUntil` is when the first resting model is asked again.
 */
export interface EmbeddingStatusView {
  state: "ready" | "cooling" | "provider_disabled" | "unconfigured";
  model: string | null;
  coolingUntil: number | null;
}

export interface KbApiDeps {
  kb: KnowledgeBase;
  repos: Pick<Repos, "kb" | "settings"> & Partial<Pick<Repos, "providers">>;
  index?: Pick<KbIndex, "readableFor" | "search" | "syncScope" | "tick">;
  importer?: Pick<KbImporter, "importFile" | "importUrl">;
  /** The embedding model in use right now, or null. */
  embeddingModel?: () => string | null;
  /** The gateway's own account of the embedding slot, where it gives one. */
  embeddingStatus?: () => EmbeddingStatusView;
  /** Models resting after a failure, as `provider/model`: read when the gateway gives no account of its own. */
  cooldowns?: () => ReadonlyArray<{ target: string; until: number }>;
  maxChunks?: () => number;
}

/**
 * The state of the embedding slot. The gateway's account is used as it is. Without one the same facts are read here:
 * a model in use is ready; otherwise the slot, its provider and the resting models say why none is.
 */
export function embeddingStatusOf(deps: Pick<KbApiDeps, "embeddingModel" | "embeddingStatus" | "cooldowns"> & { repos: Partial<Pick<Repos, "providers">> }): EmbeddingStatusView {
  const own = deps.embeddingStatus?.();
  if (own) return { state: own.state, model: own.model, coolingUntil: own.coolingUntil };
  const slot = deps.repos.providers?.getSlot("embedding") ?? null;
  const assigned = slot ? `${slot.providerId}/${slot.modelId}` : null;
  const key = deps.embeddingModel?.() ?? null;
  if (key) {
    // The index key of the model in use names its provider first and its model last; a backup may be the one serving.
    let serving = assigned;
    try {
      const parts: unknown = JSON.parse(key);
      if (Array.isArray(parts) && typeof parts[0] === "string" && typeof parts.at(-1) === "string") serving = `${parts[0]}/${parts.at(-1)}`;
    } catch {
      // An index key in another shape still means a model is in use.
    }
    return { state: "ready", model: serving, coolingUntil: null };
  }
  if (!slot) return { state: "unconfigured", model: null, coolingUntil: null };
  const provider = deps.repos.providers?.get(slot.providerId);
  if (provider && !provider.enabled) return { state: "provider_disabled", model: assigned, coolingUntil: null };
  const resting = deps.cooldowns?.().find((rest) => rest.target === assigned && rest.until > Date.now());
  if (resting) return { state: "cooling", model: assigned, coolingUntil: resting.until };
  return { state: "unconfigured", model: null, coolingUntil: null };
}

/** A failure of these routes; its message is worded for the console's language when the answer is sent. */
class KbRouteError extends LocalizedError {
  constructor(readonly status: number, message: string | Msg, readonly code?: string, readonly field?: string) {
    super(message);
  }
}

const json = Response.json;
const scopeInput = z.string().refine(isValidScopeKey);
const chatScopeInput = scopeInput.refine((key) => key !== GLOBAL_SCOPE_KEY);
const pathInput = z.string().min(1).max(KB_MAX_PATH);
/** A shared document, or a folder of them (ending in `/`). */
const bindingPath = z
  .string()
  .min(1)
  .max(KB_MAX_PATH)
  .refine((path) => !path.startsWith("/") && !path.includes("\\") && !path.split("/").some((part, i, all) => part === "." || part === ".." || (part === "" && i !== all.length - 1)))
  .refine((path) => path.endsWith("/") || path.toLowerCase().endsWith(".md"));

function validate<T>(schema: z.ZodType<T>, value: unknown, field?: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new KbRouteError(400, msg("api.common.invalidInput"), "INVALID_INPUT", field ?? parsed.error.issues[0]?.path.map(String).join(".") ?? "");
  }
  return parsed.data;
}

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") throw new KbRouteError(415, msg("api.common.jsonRequired"));
  return validate(schema, await req.json().catch(() => null));
}

function need<T>(value: T | undefined): T {
  if (value === undefined) throw new KbRouteError(503, msg("api.common.unavailable"));
  return value;
}

function documentView(doc: KbDocument) {
  return {
    path: doc.path,
    title: redact(doc.title),
    sourceKind: doc.sourceKind,
    sourceRef: redact(doc.sourceRef),
    bytes: doc.bytes,
    status: doc.status,
    error: redact(doc.error),
    chunkCount: doc.chunkCount,
    createdBy: doc.createdBy,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    indexedAt: doc.indexedAt,
  };
}

/** Handles `/api/kb/*`; null when the path is not one of ours. */
export async function handleKbApi(req: Request, url: URL, rest: string[], deps: KbApiDeps): Promise<Response | null> {
  try {
    return await dispatch(req, url, rest, deps);
  } catch (err) {
    // The console sends its language with each request; errors are worded for it.
    const error = errorText(err, requestLocale(req));
    if (err instanceof KbRouteError) {
      return json({ error, ...(err.code ? { code: err.code } : {}), ...(err.field ? { field: err.field } : {}) }, { status: err.status });
    }
    if (err instanceof KnowledgeBaseError) return json({ error, code: err.code }, { status: err.status });
    if (err instanceof KbImportError) return json({ error: redact(error).slice(0, 300), code: err.code }, { status: err.status });
    if (err instanceof KbIndexError) return json({ error, code: err.code }, { status: 409 });
    throw err;
  }
}

async function dispatch(req: Request, url: URL, rest: string[], deps: KbApiDeps): Promise<Response | null> {
  const { kb, repos } = deps;
  const method = req.method;
  const query = (key: string) => url.searchParams.get(key);
  const model = () => deps.embeddingModel?.() ?? null;
  const embeddingStatus = () => embeddingStatusOf(deps);
  const indexKeyFor = (target: string): string | null => {
    const slash = target.indexOf("/");
    if (slash <= 0 || slash >= target.length - 1) return null;
    const providerId = target.slice(0, slash);
    const modelId = target.slice(slash + 1);
    const provider = repos.providers?.get(providerId);
    if (!provider) return null;
    const saved = repos.providers?.getModel(providerId, modelId);
    const protocol = saved?.protocol ?? provider.protocol;
    const baseUrl =
      saved?.baseUrl ??
      (saved?.protocol && provider.id === "opencode-go" ? OPENCODE_GO_BASE_URLS[saved.protocol] : provider.baseUrl);
    return JSON.stringify([provider.id, protocol, Bun.hash(baseUrl).toString(16), modelId]);
  };
  const coverageFor = (scopeKey: string, activeModel: string | null, status: EmbeddingStatusView) => {
    if (activeModel) return repos.kb.coverage(scopeKey, activeModel);
    if (!status.model) return repos.kb.coverage(scopeKey, null);
    const derived = indexKeyFor(status.model);
    if (derived) {
      const cov = repos.kb.coverage(scopeKey, derived);
      if (cov.embedded > 0) return cov;
    }
    return repos.kb.coverage(scopeKey, status.model);
  };

  if (rest.length === 0 && method === "GET") {
    return json({ notes: kb.list(validate(scopeInput, query("scope"), "scope")) });
  }
  if (rest.length !== 1) return null;

  switch (rest[0]) {
    case "file": {
      if (method === "PUT") {
        const input = await body(req, z.object({ scope: scopeInput, path: pathInput, content: z.string().max(KB_MAX_FILE_BYTES) }));
        return json({ content: kb.write(input.scope, input.path, input.content) });
      }
      if (method !== "GET" && method !== "DELETE") return null;
      const scope = validate(scopeInput, query("scope"), "scope");
      const path = validate(pathInput, query("path"), "path");
      if (method === "GET") return json({ content: kb.read(scope, path) });
      kb.remove(scope, path);
      return json({ ok: true });
    }

    // What is indexed where, and how far the embeddings are.
    case "overview": {
      if (method !== "GET") return null;
      const activeModel = model();
      const status = embeddingStatus();
      const embeddingModel = activeModel ?? status.model;
      const scopes = [...new Set([KB_GLOBAL_SCOPE, ...repos.kb.documentScopes()])].map((scopeKey) => ({
        scopeKey,
        documents: repos.kb.countDocuments(scopeKey),
        ...coverageFor(scopeKey, activeModel, status),
      }));
      const maxChunks = deps.maxChunks?.() ?? null;
      return json({
        scopes,
        chunks: repos.kb.countChunks(),
        maxChunks,
        // What one conversation's knowledge base may hold (DU-83); `global` is bounded by `maxChunks` alone.
        conversationMaxChunks: maxChunks === null ? null : kbConversationShare(maxChunks),
        embeddingModel,
        embeddingStatus: status,
        indexing: deps.index !== undefined,
      });
    }

    case "documents": {
      if (method !== "GET") return null;
      const scope = validate(scopeInput, query("scope"), "scope");
      // The list is what the index knows; a file changed by hand shows up after this sync.
      deps.index?.syncScope(scope);
      const activeModel = model();
      const status = embeddingStatus();
      return json({
        documents: repos.kb.listDocuments(scope).map(documentView),
        coverage: coverageFor(scope, activeModel, status),
        embeddingModel: activeModel ?? status.model,
        embeddingStatus: status,
        bindings: scope === KB_GLOBAL_SCOPE ? repos.kb.listBindings() : repos.kb.boundPaths(scope).map((path) => ({ path, scopeKey: scope })),
      });
    }

    case "chunks": {
      if (method !== "GET") return null;
      const scope = validate(scopeInput, query("scope"), "scope");
      const path = validate(pathInput, query("path"), "path");
      const offset = validate(z.coerce.number().int().min(0).max(1_000_000), query("offset") ?? "0", "offset");
      const doc = repos.kb.getDocument(scope, path);
      if (!doc) throw new KbRouteError(404, msg("api.kb.notIndexed"), "KB_NOT_INDEXED");
      return json({
        document: documentView(doc),
        chunks: repos.kb.chunksOf(doc.id, CHUNK_PAGE, offset).map((chunk) => ({
          id: chunk.id,
          seq: chunk.seq,
          headingPath: redact(chunk.headingPath),
          text: redact(chunk.text),
          tokensEst: chunk.tokensEst,
        })),
        nextOffset: offset + CHUNK_PAGE < doc.chunkCount ? offset + CHUNK_PAGE : null,
      });
    }

    case "reindex": {
      if (method !== "POST") return null;
      const { scope } = await body(req, z.strictObject({ scope: scopeInput }));
      const index = need(deps.index);
      const result = index.syncScope(scope);
      index.tick();
      return json({ ...result, coverage: coverageFor(scope, model(), embeddingStatus()) });
    }

    // A file as the request body; where it goes and what it is called travel in the query.
    case "import": {
      if (method !== "POST") return null;
      const importer = need(deps.importer);
      const scope = validate(scopeInput, query("scope"), "scope");
      const filename = validate(z.string().trim().min(1).max(255), query("filename"), "filename");
      const path = query("path") === null ? undefined : validate(pathInput, query("path"), "path");
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.byteLength > KB_IMPORT_BODY_LIMIT) throw new KbRouteError(413, msg("api.common.tooLarge"), "KB_TOO_LARGE");
      const mime = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      const result = await importer.importFile({
        scopeKey: scope,
        bytes,
        filename,
        mime: mime && mime !== "application/octet-stream" ? mime : undefined,
        createdBy: "console",
        path,
      });
      return json({ document: documentView(result.document), kind: result.kind, replaced: result.replaced }, { status: 201 });
    }

    case "import-url": {
      if (method !== "POST") return null;
      const input = await body(req, z.strictObject({ scope: scopeInput, url: z.string().trim().url().max(2_048), path: pathInput.optional() }));
      // The console's operator is the owner: the address follows the owner's web access rule.
      const result = await need(deps.importer).importUrl({ scopeKey: input.scope, url: input.url, createdBy: "console", byOwner: true, path: input.path });
      return json({ document: documentView(result.document), kind: result.kind, replaced: result.replaced }, { status: 201 });
    }

    // The test box: what a question would find in a conversation, with the scores behind the order.
    case "search": {
      if (method !== "POST") return null;
      const input = await body(req, z.strictObject({
        scope: scopeInput,
        query: z.string().trim().min(1).max(500),
        limit: z.number().int().min(1).max(20).optional(),
        threshold: z.number().min(0).max(1).optional(),
        /** Search as the owner in their own direct chat (reads every shared document). */
        asOwner: z.boolean().optional(),
        /** Apply the relevance floor of automatic retrieval. */
        related: z.boolean().optional(),
      }));
      const index = need(deps.index);
      const hits = await index.search({
        readable: index.readableFor(input.scope, input.asOwner === true),
        query: input.query,
        limit: input.limit ?? 8,
        threshold: input.threshold,
        related: input.related,
      });
      const activeModel = model();
      const status = embeddingStatus();
      return json({
        embeddingModel: activeModel ?? status.model,
        embeddingStatus: status,
        hits: hits.map((hit) => ({
          chunkId: hit.chunk.id,
          scopeKey: hit.chunk.scopeKey,
          path: hit.chunk.path,
          title: redact(hit.chunk.title),
          headingPath: redact(hit.chunk.headingPath),
          text: redact(hit.chunk.text.slice(0, HIT_TEXT_CHARS)),
          score: hit.score,
          lexical: hit.lexical,
          similarity: hit.similarity ?? null,
        })),
      });
    }

    // Which conversation may read which shared (`global`) document or folder.
    case "bindings": {
      if (method === "GET") {
        const path = query("path");
        return json({ bindings: repos.kb.listBindings(path === null ? undefined : validate(bindingPath, path, "path")) });
      }
      if (method === "POST") {
        const input = await body(req, z.strictObject({ path: bindingPath, scope: chatScopeInput }));
        if (isReservedNote(input.path)) throw new KbRouteError(400, msg("api.kb.reservedNote"), "KB_PATH", "path");
        if (!repos.settings.getChat(input.scope)) throw new KbRouteError(404, msg("api.common.chatNotFound"), "CHAT_NOT_FOUND", "scope");
        const created = repos.kb.bind(input.path, input.scope, "console");
        return json({ created, bindings: repos.kb.listBindings(input.path) }, { status: created ? 201 : 200 });
      }
      if (method === "DELETE") {
        const path = validate(bindingPath, query("path"), "path");
        const scope = validate(scopeInput, query("scope"), "scope");
        if (!repos.kb.unbind(path, scope)) throw new KbRouteError(404, msg("api.kb.bindingNotFound"), "KB_BINDING_NOT_FOUND");
        return json({ deleted: true });
      }
      return null;
    }

    // How one conversation answers from its knowledge base.
    case "chat": {
      if (method !== "GET" && method !== "PUT") return null;
      const scope = validate(chatScopeInput, query("scope"), "scope");
      const chat = method === "PUT"
        ? repos.settings.updateChatConfig(scope, await body(req, z.strictObject({ kbAnswerMode: z.enum(KB_ANSWER_MODES) })))
        : repos.settings.getChat(scope);
      if (!chat) throw new KbRouteError(404, msg("api.common.chatNotFound"), "CHAT_NOT_FOUND");
      return json({
        scopeKey: scope,
        kbAnswerMode: chat.kbAnswerMode,
        documents: repos.kb.countDocuments(scope),
        boundPaths: repos.kb.boundPaths(scope),
      });
    }

    default:
      return null;
  }
}
