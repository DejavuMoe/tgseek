/**
 * Knowledge-base source "MCP resources": the core's own importer (owner
 * `core`, registered with `KbSyncService.registerCoreImporter`) that pulls the
 * resources of one MCP server into `sources/<folder>/` on the operator's
 * schedule.
 *
 * It reads only from a server the operator switched resources on for
 * (`resources` in its MCP settings), only `resources/list` and
 * `resources/read`, and only resources the converter handles in code:
 * Markdown, text, HTML, CSV, JSON and DOCX (`kb/convert.ts`; a PDF needs a
 * model and is left out). Everything a resource says is untrusted data: it is
 * imported through `KbImporter.importFile` like an upload, which refuses a
 * document that carries a stored secret, and the knowledge base frames its
 * passages as data, never as instructions. Documents are attributed to
 * `mcp:<serverId>`.
 *
 * A run is `complete` (documents gone from the server are then removed) only
 * when the whole list was read, no more than `max` resources matched, and no
 * resource failed to read.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { detectKind } from "../kb/convert";
import { KbSyncError, type KbCoreDocument, type KbCoreImporterRegistration } from "../kb/sync";
import { MCP_MAX_RESOURCES, type McpResource, type McpResourceContent } from "./client";
import type { McpManager, McpResourceUnavailable } from "./manager";

export const MCP_RESOURCES_IMPORTER_ID = "mcp-resources";
/** New or changed documents one run holds in memory at most; the rest follow on the next run. */
export const MCP_IMPORT_RUN_MAX_BYTES = 64 * 1024 * 1024;
const SEGMENT_MAX = 50;
const MAX_DEPTH = 6;

type Kind = KbCoreDocument["format"];
const ACCEPTED: ReadonlySet<string> = new Set<Kind>(["markdown", "text", "html", "csv", "json", "docx"]);
const EXTENSION: Record<Kind, string> = { markdown: "md", text: "txt", html: "html", csv: "csv", json: "json", docx: "docx" };

export const mcpResourceSourceSchema = z.strictObject({
  server: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/)
    .describe("Id of the MCP server to read (MCP servers page). Its resources must be switched on there."),
  uriPrefix: z.string().max(512).optional()
    .describe("Only resources whose URI starts with this text, for example file:///docs/. Empty: every resource."),
  max: z.number().int().min(1).max(MCP_MAX_RESOURCES).default(100)
    .describe("Most resources one run imports; when more match, nothing is removed on that run."),
});
type SourceConfig = z.output<typeof mcpResourceSourceSchema>;

const UNAVAILABLE: Record<McpResourceUnavailable, { code: string; message: string; status: number }> = {
  missing: { code: "KB_MCP_SERVER", message: "The MCP server of this source does not exist or is switched off.", status: 409 },
  disabled: { code: "KB_MCP_SERVER", message: "The MCP server of this source does not exist or is switched off.", status: 409 },
  off: { code: "KB_MCP_RESOURCES_OFF", message: "Resources are not switched on for this MCP server; turn them on in its MCP settings.", status: 409 },
  disconnected: { code: "KB_MCP_NOT_CONNECTED", message: "The MCP server is not connected; check its status on the MCP servers page.", status: 502 },
  unsupported: { code: "KB_MCP_NO_RESOURCES", message: "The MCP server does not offer resources.", status: 409 },
};

function unavailable(reason: McpResourceUnavailable): KbSyncError {
  const { code, message, status } = UNAVAILABLE[reason];
  return new KbSyncError(code, message, status);
}

/**
 * The kind of a resource from its MIME type and name: a kind the converter handles, null for one it does not
 * (a PDF, an image, any other binary type), undefined when nothing says yet (no type, no known extension).
 */
export function resourceKind(name: string, mime: string | undefined): Kind | null | undefined {
  const type = (mime ?? "").split(";")[0]!.trim().toLowerCase();
  const byName = detectKind(name, undefined);
  if (type && type !== "application/octet-stream") {
    const byType = detectKind(undefined, type);
    // `text/plain` says little: a name such as `guide.md` says more.
    if (byType && byType !== "text") return ACCEPTED.has(byType) ? (byType as Kind) : null;
    if (type.startsWith("text/")) return byName && byName !== "docx" && byName !== "pdf" ? byName : "text";
    if (/^application\/[\w.+-]+\+json$/.test(type)) return "json";
    if (type === "application/xml" || /^application\/[\w.+-]+\+xml$/.test(type)) return "text";
    return null;
  }
  if (byName) return ACCEPTED.has(byName) ? (byName as Kind) : null;
  return undefined;
}

/** One path segment as `sourceDocPath` keeps it: letters, digits, `._-`, no leading or trailing dot or dash. */
function segment(raw: string): string {
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch { /* a stray `%` stays as it is */ }
  return Array.from(text.normalize("NFC").replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, ""))
    .slice(0, SEGMENT_MAX).join("").replace(/[-.]+$/g, "");
}

const shortHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

/**
 * A safe relative path for a resource inside the source folder: the URI after `prefix` (else its host and
 * path), each segment percent-decoded on its own (an encoded `/` never makes a new level), no `.`/`..`, at most
 * six levels, and an extension of its kind. A query or fragment, an empty path or a path already taken in this
 * run gets a short hash of the whole URI, so two resources never share a file.
 */
export function resourcePath(uri: string, prefix: string, kind: Kind, taken: ReadonlySet<string>): string {
  const rest = prefix && uri.startsWith(prefix) ? uri.slice(prefix.length) : "";
  let raw = rest;
  if (!raw.replace(/[/\\?#]+/g, "")) {
    const url = URL.parse(uri);
    raw = url ? `${url.hostname}${url.pathname}${url.search}${url.hash}` : uri.replace(/^[a-z][a-z0-9+.-]*:/i, "");
  }
  const query = /[?#]/.test(raw);
  const parts = raw.split(/[?#]/)[0]!.split(/[/\\]+/).map(segment).filter((part) => part !== "" && part !== "." && part !== "..");
  if (parts.length > MAX_DEPTH) {
    // The outer levels become one folder name (already clean; only its length is cut again).
    const outer = Array.from(parts.slice(0, parts.length - MAX_DEPTH + 1).join("-")).slice(0, SEGMENT_MAX).join("").replace(/[-.]+$/g, "");
    parts.splice(0, parts.length - MAX_DEPTH + 1, outer);
  }
  const last = parts.pop() ?? "";
  // Keep the name's own extension when it says the same kind; otherwise add the kind's.
  const dot = last.lastIndexOf(".");
  const named = dot > 0 && detectKind(last, undefined) === kind;
  let stem = named ? last.slice(0, dot) : last;
  const ext = named ? last.slice(dot + 1) : EXTENSION[kind];
  if (!stem || query) stem = `${stem || "resource"}-${shortHash(uri)}`;
  let path = [...parts, `${stem}.${ext}`].join("/");
  if (taken.has(path)) path = [...parts, `${stem}-${shortHash(uri)}.${ext}`].join("/");
  return path;
}

function utf8(bytes: Uint8Array | undefined): string | null {
  if (!bytes) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The text or bytes of a read resource (the content entry of its own URI, else the first). `listed` is the kind
 * the listing gave; without one the content's MIME type decides, and with nothing at all valid UTF-8 is text.
 * Null when it is not a document of its kind (binary where text was expected, an empty text).
 */
function bodyOf(contents: McpResourceContent[], uri: string, name: string, listed: Kind | undefined): { kind: Kind; content?: string; bytes?: Uint8Array } | null {
  const entry = contents.find((item) => item.uri === uri) ?? contents[0];
  if (!entry) return null;
  let kind = listed;
  if (kind === undefined) {
    const byContent = resourceKind(name, entry.mimeType);
    if (byContent === null) return null;
    kind = byContent ?? "text";
  }
  if (kind === "docx") return entry.bytes && entry.bytes.byteLength > 0 ? { kind, bytes: entry.bytes } : null;
  const content = entry.text ?? utf8(entry.bytes);
  return content !== null && content.trim() ? { kind, content } : null;
}

const hashOf = (body: { content?: string; bytes?: Uint8Array }) =>
  createHash("sha256").update(body.content ?? body.bytes!).digest("hex");

/** The importer "MCP resources" over `manager`'s sessions. */
export function mcpResourceImporter(manager: Pick<McpManager, "resourceSession">): KbCoreImporterRegistration {
  return {
    id: MCP_RESOURCES_IMPORTER_ID,
    name: "MCP resources",
    description: "Imports the resources of an MCP server (read-only) that the operator switched resources on for. Markdown, text, HTML, CSV, JSON and DOCX.",
    sourceSchema: mcpResourceSourceSchema,
    origin: (config) => `mcp:${(config as SourceConfig).server}`,
    async fetch(raw, { signal, previous }) {
      const config = raw as SourceConfig;
      const prefix = config.uriPrefix ?? "";
      const opened = manager.resourceSession(config.server);
      if (!opened.ok) throw unavailable(opened.reason);
      let listing: { resources: McpResource[]; complete: boolean };
      try {
        listing = await opened.session.listResources(signal);
      } catch {
        if (signal.aborted) throw new KbSyncError("KB_SOURCE_TIMEOUT", "The source did not answer in time.", 504);
        // Switched off or disconnected meanwhile: say so; otherwise the list itself failed.
        const again = manager.resourceSession(config.server);
        if (!again.ok) throw unavailable(again.reason);
        throw new KbSyncError("KB_MCP_LIST", "The resource list of the MCP server could not be read.", 502);
      }
      let complete = listing.complete;
      const notes: string[] = [];
      if (!listing.complete) notes.push("the server's resource list was cut off or had malformed entries; nothing is removed on this run");
      const candidates: { resource: McpResource; name: string; kind: Kind | undefined }[] = [];
      for (const resource of listing.resources) {
        if (prefix && !resource.uri.startsWith(prefix)) continue;
        const name = resource.uri.split(/[?#]/)[0]!;
        const kind = resourceKind(name, resource.mimeType);
        if (kind === null) continue;
        candidates.push({ resource, name, kind });
      }
      if (candidates.length > config.max) {
        notes.push(`${candidates.length} resources match; only the first ${config.max} were read`);
        candidates.length = config.max;
        complete = false;
      }
      const documents: KbCoreDocument[] = [];
      const unchanged: string[] = [];
      const taken = new Set<string>();
      let skipped = 0;
      let held = 0;
      for (const { resource, name, kind } of candidates) {
        if (signal.aborted) throw new KbSyncError("KB_SOURCE_TIMEOUT", "The run was stopped.", 504);
        let contents: McpResourceContent[];
        try {
          contents = await opened.session.readResource(resource.uri, signal);
        } catch (error) {
          if (signal.aborted) throw new KbSyncError("KB_SOURCE_TIMEOUT", "The run was stopped.", 504);
          // Still at the server, just not readable now: its older copy must stay.
          complete = false;
          skipped++;
          const reason = error instanceof Error && error.message.startsWith("MCP ") ? error.message : "it could not be read";
          notes.push(`${resource.uri}: ${reason}`);
          continue;
        }
        const body = bodyOf(contents, resource.uri, name, kind);
        if (!body) {
          complete = false;
          skipped++;
          notes.push(`${resource.uri}: not a document the knowledge base imports`);
          continue;
        }
        const path = resourcePath(resource.uri, prefix, body.kind, taken);
        taken.add(path);
        const hash = hashOf(body);
        if (previous.get(path) === hash) {
          unchanged.push(path);
          continue;
        }
        const size = body.bytes?.byteLength ?? Buffer.byteLength(body.content ?? "");
        if (held + size > MCP_IMPORT_RUN_MAX_BYTES) {
          // Unchanged documents cost nothing on the next run, so the rest fits then.
          notes.push(`the run holds at most ${MCP_IMPORT_RUN_MAX_BYTES / (1024 * 1024)} MiB of new documents; the rest follows on the next run`);
          complete = false;
          break;
        }
        held += size;
        const title = resource.title ?? resource.name;
        documents.push({
          path,
          format: body.kind,
          ...(body.content !== undefined ? { content: body.content } : { bytes: body.bytes! }),
          ...(title ? { title } : {}),
          sourceRef: `mcp:${config.server} ${resource.uri}`,
        });
      }
      return { documents, unchanged, complete, skipped, notes };
    },
  };
}
