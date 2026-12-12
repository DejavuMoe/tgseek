/**
 * Script files of a skill (D11, SK-1).
 *
 * A skill is `SKILL.md` plus at most `MAX_SKILL_FILES` UTF-8 script files,
 * kept as a map of relative path to text in `files_json` and mirrored to
 * `<DATA_DIR>/skills/<id>/scripts/<path>`. A script is a file: it grants no
 * tool, capability or scope. It runs only in the sandbox, read-only there,
 * under the limits of whoever runs it (SK-2).
 *
 * Every file is checked here before it is stored, whoever wrote it:
 *
 * - the path is plain: `/`-separated, relative, at most three segments of
 *   safe characters, nothing hidden, no `.` or `..`;
 * - the number of files and their sizes are capped;
 * - a file that carries a registered secret, or that redaction would change,
 *   is refused (never stored masked).
 *
 * Model-written files (the learning lifecycle) pass the stricter screening of
 * learned text as well (`screenLearnedFile` in `src/learning/safety.ts`).
 */
import { msg } from "../i18n";
import { containsRegisteredSecret, redact } from "../logger";
import { SkillError } from "./errors";

/** Script files per skill. */
export const MAX_SKILL_FILES = 10;
/** Bytes of one script file. */
export const MAX_SKILL_FILE_BYTES = 64 * 1024;
/** Bytes of all script files of one skill. */
export const MAX_SKILL_FILES_TOTAL_BYTES = 256 * 1024;
/** Characters of a script path, and its segments. */
export const MAX_SKILL_FILE_PATH = 128;
export const MAX_SKILL_FILE_DEPTH = 3;
/** The directory of a skill's mirror that holds its scripts. */
export const SKILL_SCRIPTS_DIR = "scripts";

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Relative path → UTF-8 text. */
export type SkillFiles = Record<string, string>;

/** A script as the console and `skill_read` list it: never its text. */
export interface SkillFileInfo {
  path: string;
  bytes: number;
}

/** Why a script path is not acceptable, or null when it is. */
export function skillFilePathProblem(path: unknown): string | null {
  if (typeof path !== "string" || !path) return "empty";
  if (path.length > MAX_SKILL_FILE_PATH) return "too long";
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return "not a relative POSIX path";
  const segments = path.split("/");
  if (segments.length > MAX_SKILL_FILE_DEPTH) return "too deep";
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return "empty, . or .. segment";
    if (segment.startsWith(".")) return "hidden segment";
    if (!SEGMENT_RE.test(segment)) return "unsafe characters";
  }
  return null;
}

export function isSkillFilePath(path: unknown): boolean {
  return skillFilePathProblem(path) === null;
}

function refuse(code: string, key: Parameters<typeof msg>[0], params?: Parameters<typeof msg>[1]): never {
  throw new SkillError(msg(key, params), code === "SKILL_FILE_TOO_LARGE" || code === "SKILL_FILES_TOO_LARGE" ? 413 : 400, code);
}

/**
 * Validates a whole files map and returns a copy in path order. Throws
 * `SkillError` for a bad path, too many or too large files, text that is not
 * UTF-8 or carries a NUL, and any file that carries a registered secret or that
 * `redact` (and the optional extra `scrub`) would change.
 */
export function validateSkillFiles(input: unknown, opts: { scrub?: (text: string) => string } = {}): SkillFiles {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) refuse("SKILL_FILES_INVALID", "skills.error.filesInvalid");
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_SKILL_FILES) refuse("SKILL_FILES_TOO_MANY", "skills.error.filesTooMany", { max: MAX_SKILL_FILES });
  const paths = new Set<string>();
  let total = 0;
  for (const [path, content] of entries) {
    const problem = skillFilePathProblem(path);
    if (problem) refuse("SKILL_FILE_PATH_INVALID", "skills.error.filePath", { path: path.slice(0, MAX_SKILL_FILE_PATH) });
    if (typeof content !== "string") refuse("SKILL_FILE_NOT_TEXT", "skills.error.fileNotText", { path });
    if (content.includes("\0") || LONE_SURROGATE_RE.test(content)) refuse("SKILL_FILE_NOT_TEXT", "skills.error.fileNotText", { path });
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_SKILL_FILE_BYTES) refuse("SKILL_FILE_TOO_LARGE", "skills.error.fileTooLarge", { path, max: MAX_SKILL_FILE_BYTES / 1024 });
    total += bytes;
    paths.add(path);
  }
  if (total > MAX_SKILL_FILES_TOTAL_BYTES) refuse("SKILL_FILES_TOO_LARGE", "skills.error.filesTooLarge", { max: MAX_SKILL_FILES_TOTAL_BYTES / 1024 });
  // A path may not be both a file and the directory of another file (`a` and `a/b`), whatever the case.
  const lower = new Set([...paths].map((p) => p.toLowerCase()));
  if (lower.size !== paths.size) refuse("SKILL_FILE_PATH_INVALID", "skills.error.fileClash", { path: [...paths].sort()[0]! });
  for (const path of paths) {
    const parts = path.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (lower.has(dir)) refuse("SKILL_FILE_PATH_INVALID", "skills.error.fileClash", { path });
    }
  }
  for (const [path, content] of entries as Array<[string, string]>) {
    // A secret is refused, never stored masked: whoever wrote the file.
    if (containsRegisteredSecret(content) || containsRegisteredSecret(path)) refuse("SKILL_FILE_SECRET", "skills.error.fileSecret", { path });
    if (redact(content) !== content || (opts.scrub && opts.scrub(content) !== content)) refuse("SKILL_FILE_SECRET", "skills.error.fileSecret", { path });
  }
  return sortedFiles(Object.fromEntries(entries as Array<[string, string]>));
}

/** The map with its paths in order (stable JSON, stable comparison). */
export function sortedFiles(files: SkillFiles): SkillFiles {
  const out: SkillFiles = {};
  for (const path of Object.keys(files).sort()) out[path] = files[path]!;
  return out;
}

export function sameFiles(a: SkillFiles, b: SkillFiles): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

export function fileInfos(files: SkillFiles): SkillFileInfo[] {
  return Object.keys(files).sort().map((path) => ({ path, bytes: Buffer.byteLength(files[path]!, "utf8") }));
}

/** Parses a stored `files_json`; anything that is not a map of valid paths to text is dropped. */
export function parseSkillFiles(raw: string | null | undefined): SkillFiles {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: SkillFiles = {};
    for (const [path, content] of Object.entries(value as Record<string, unknown>)) {
      if (isSkillFilePath(path) && typeof content === "string") out[path] = content;
    }
    return sortedFiles(out);
  } catch {
    return {};
  }
}

export function serializeSkillFiles(files: SkillFiles | undefined): string {
  return JSON.stringify(sortedFiles(files ?? {}));
}
