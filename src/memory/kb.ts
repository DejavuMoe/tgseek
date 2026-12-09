import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { redact } from "../logger";
import { GLOBAL_SCOPE_KEY, isValidScopeKey } from "../scope";

export const KB_MAX_FILE_BYTES = 128 * 1024;
export const KB_MAX_PATH = 512;
const MAX_FILES = 200;
const LINUX = process.platform === "linux";
const INVALID_SEGMENT = /[<>:"\\|?*\p{Cc}]|^\.{1,2}$|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

export interface KnowledgeNote {
  path: string;
  bytes: number;
  updatedAt: number;
}

export class KnowledgeBaseError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const badPath = () => new KnowledgeBaseError(400, "KB_PATH", "Use a relative Markdown path inside this knowledge base.");
const tooLarge = () => new KnowledgeBaseError(413, "KB_SIZE", "Markdown notes are limited to 128 KiB.");
const notFound = () => new KnowledgeBaseError(404, "KB_NOT_FOUND", "Markdown note not found.");

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function validSegments(parts: string[]): boolean {
  return parts.every((part) => part && Buffer.byteLength(part) <= 255 && !INVALID_SEGMENT.test(part));
}

/** Keep every Linux lookup relative to a directory that was opened without following symlinks. */
function within<T>(dir: string, run: (anchored: string) => T): T {
  if (!LINUX) {
    const resolved = realpathSync(dir);
    if (process.platform === "win32" ? resolved.toLowerCase() !== dir.toLowerCase() : resolved !== dir) throw badPath();
    return run(resolved);
  }
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    return run(`/proc/self/fd/${fd}`);
  } finally {
    closeSync(fd);
  }
}

function descend<T>(dir: string, parts: string[], create: boolean, run: (dir: string) => T): T | undefined {
  const [part, ...rest] = parts;
  if (part === undefined) return run(dir);
  const next = join(dir, part);
  const entry = stat(next);
  if (!entry) {
    if (!create) return undefined;
    mkdirSync(next, { mode: 0o700 });
  } else if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw badPath();
  }
  return within(next, (anchored) => descend(anchored, rest, create, run));
}

function checkFile(entry: NonNullable<ReturnType<typeof stat>>) {
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) throw badPath();
}

export class KnowledgeBase {
  private readonly dataDir: string;

  constructor(dataDir: string, private readonly scrub: (text: string) => string = redact) {
    this.dataDir = resolve(dataDir);
  }

  private redact(text: string): string {
    return this.scrub(redact(text));
  }

  private pathParts(path: string): string[] {
    const parts = path.split("/");
    if (path.length > KB_MAX_PATH || !path.endsWith(".md") || !validSegments(parts) || this.redact(path) !== path) {
      throw badPath();
    }
    return parts;
  }

  private inNamespace<T>(scope: string, create: boolean, run: (dir: string) => T): T | undefined {
    if (!isValidScopeKey(scope)) throw new KnowledgeBaseError(400, "KB_SCOPE", "Invalid knowledge base scope.");
    const parts = scope === GLOBAL_SCOPE_KEY
      ? ["memory", "global"]
      : ["memory", "scopes", createHash("sha256").update(scope).digest("hex").slice(0, 24)];
    if (!stat(this.dataDir)) {
      if (!create) return undefined;
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }
    // DATA_DIR is operator-configured and may itself be a mounted or linked directory.
    return within(realpathSync(this.dataDir), (dir) => descend(dir, parts, create, run));
  }

  private notes(dir: string, prefix = "", result: KnowledgeNote[] = []): KnowledgeNote[] {
    for (const name of readdirSync(dir)) {
      const path = prefix + name;
      if (path.length > KB_MAX_PATH || !validSegments([name])) continue;
      const file = join(dir, name);
      const entry = stat(file);
      if (!entry || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) within(file, (child) => this.notes(child, path + "/", result));
      else if (entry.isFile() && entry.nlink === 1 && path.endsWith(".md")) {
        result.push({ path, bytes: entry.size, updatedAt: Math.trunc(entry.mtimeMs) });
      }
      if (result.length >= MAX_FILES) break;
    }
    return result;
  }

  list(scope: string): KnowledgeNote[] {
    return this.inNamespace(scope, false, (dir) => this.notes(dir)
      .filter(({ path }) => this.redact(path) === path)
      .sort((a, b) => a.path.localeCompare(b.path))) ?? [];
  }

  read(scope: string, path: string): string {
    const parts = this.pathParts(path);
    const name = parts.pop()!;
    const content = this.inNamespace(scope, false, (root) => descend(root, parts, false, (dir) => {
      const file = join(dir, name);
      const entry = stat(file);
      if (!entry) throw notFound();
      checkFile(entry);
      const fd = openSync(file, LINUX ? constants.O_NOFOLLOW | constants.O_NONBLOCK : constants.O_RDONLY);
      try {
        const opened = fstatSync(fd);
        checkFile(opened);
        if (opened.dev !== entry.dev || opened.ino !== entry.ino) throw badPath();
        if (opened.size > KB_MAX_FILE_BYTES) throw tooLarge();
        const data = Buffer.alloc(KB_MAX_FILE_BYTES + 1);
        let length = 0;
        while (length < data.length) {
          const count = readSync(fd, data, length, data.length - length, null);
          if (count === 0) break;
          length += count;
        }
        if (length > KB_MAX_FILE_BYTES) throw tooLarge();
        const sanitized = this.redact(data.toString("utf8", 0, length));
        if (Buffer.byteLength(sanitized) > KB_MAX_FILE_BYTES) throw tooLarge();
        return sanitized;
      } finally {
        closeSync(fd);
      }
    }));
    if (content === undefined) throw notFound();
    return content;
  }

  write(scope: string, path: string, content: string): string {
    const parts = this.pathParts(path);
    const name = parts.pop()!;
    if (Buffer.byteLength(content) > KB_MAX_FILE_BYTES) throw tooLarge();
    const safe = this.redact(content);
    if (Buffer.byteLength(safe) > KB_MAX_FILE_BYTES) throw tooLarge();
    this.inNamespace(scope, true, (root) => {
      const exists = descend(root, parts, false, (dir) => !!stat(join(dir, name)));
      if (!exists && this.notes(root).length >= MAX_FILES) {
        throw new KnowledgeBaseError(409, "KB_LIMIT", "This knowledge base already contains 200 notes.");
      }
      descend(root, parts, true, (dir) => {
        const target = join(dir, name);
        const existing = stat(target);
        if (existing) checkFile(existing);
        const temp = join(dir, `.kb-${randomUUID()}.tmp`);
        const fd = openSync(temp, "wx", 0o600);
        try {
          try {
            writeFileSync(fd, safe, "utf8");
          } finally {
            closeSync(fd);
          }
          renameSync(temp, target);
        } catch (err) {
          unlinkSync(temp);
          throw err;
        }
      });
    });
    return safe;
  }

  remove(scope: string, path: string): void {
    const parts = this.pathParts(path);
    const name = parts.pop()!;
    const removed = this.inNamespace(scope, false, (root) => descend(root, parts, false, (dir) => {
      const file = join(dir, name);
      const entry = stat(file);
      if (!entry) return false;
      checkFile(entry);
      unlinkSync(file);
      return true;
    }));
    if (!removed) throw notFound();
  }

  search(scope: string, query: string): Array<KnowledgeNote & { snippet: string }> {
    const clean = this.redact(query.trim()).slice(0, 256);
    if (!clean) return [];
    const pattern = new RegExp(RegExp.escape(clean), "iu");
    const hits: Array<KnowledgeNote & { snippet: string }> = [];
    for (const note of this.list(scope)) {
      if (note.bytes > KB_MAX_FILE_BYTES) continue;
      let content: string;
      try {
        content = this.read(scope, note.path);
      } catch (err) {
        if (err instanceof KnowledgeBaseError && (err.status === 404 || err.status === 413)) continue;
        throw err;
      }
      const index = content.search(pattern);
      if (index < 0 && !pattern.test(note.path)) continue;
      const start = Math.max(0, index - 60);
      hits.push({ ...note, snippet: content.slice(start, start + 200).trim() });
      if (hits.length >= 20) break;
    }
    return hits;
  }
}
