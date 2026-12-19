/**
 * Documentation checks (`pnpm run docs:check`).
 *
 *   1. Stamps: the version and schema numbers written in the docs match
 *      `package.json` and `LATEST_SCHEMA_VERSION` (see `checkStamps` for the
 *      exact list; changelogs and the "Shipped" part of the roadmap are history
 *      and are never checked).
 *   2. Links: relative Markdown links and their `#anchors` resolve, with GitHub's
 *      anchor rules (CJK headings included).
 *   3. Names: a backticked identifier that looks like a registered tool, a
 *      runtime setting or an environment variable exists in the code.
 *   4. Companions: each Chinese file has the same heading structure as its
 *      English file.
 *   5. Reference: the generated pages under `docs/reference/` say what the
 *      code says now (`pnpm run docs:gen` writes them).
 *
 * Scope: README*.md, AGENTS.md, CLAUDE.md and docs/**\/*.md, except anything
 * under an `archive/` directory. `docs/roadmap.md` and `docs/zh-CN/roadmap.md`
 * describe planned tools and settings that do not exist yet, so they are exempt
 * from check 3 (and only from check 3).
 *
 * Prints one `file:line: message` per problem and exits 1 when there are any.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LATEST_SCHEMA_VERSION } from "../src/db/migrations";
import { staleReference } from "./gen-reference";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface Problem {
  file: string;
  line: number;
  message: string;
}

/** Roadmaps describe planned, not-yet-existing tools and settings: exempt from check 3. */
export const NAME_CHECK_EXEMPT = new Set([
  "docs/roadmap.md",
  "docs/zh-CN/roadmap.md",
  // A changelog is history: it names tools, settings and environment variables that were later removed or renamed.
  "docs/zh-CN/CHANGELOG.md",
]);

/**
 * Identifiers that look like tools or settings but are something else. Each
 * entry says why. Keep this list short and specific.
 */
export const NAME_ALLOW: readonly { token: string; reason: string }[] = [
  { token: "access_closed", reason: "dashboard health code in src/features/health.ts" },
  { token: "access_guide_ignored", reason: "settings key in src/auth/chat-access.ts" },
  { token: "access_token", reason: "OneBot v11 WebSocket query parameter" },
  { token: "web_search_options", reason: "OpenAI Chat Completions request field" },
  { token: "deepseek_web_search", reason: "DeepSeek server tool type, not a tool of ours" },
  { token: "mod_curfew", reason: "scheduled job kind, not a tool" },
  { token: "web_push", reason: "scheduled job kind, not a tool" },
  { token: "active_chat", reason: "scheduled job kind, not a tool" },
  { token: "chat_configs", reason: "database table" },
  { token: "chat_changed", reason: "service message kind (SERVICE_MESSAGE_KINDS), not a tool" },
  { token: "chat_history", reason: "tool family name used in prose" },
  { token: "memory_embeddings", reason: "database table" },
  { token: "memory_extract", reason: "pipeline step name, not a tool" },
  { token: "skill_revisions", reason: "database table" },
  { token: "skill_drafts", reason: "database table" },
  { token: "chat_admin", reason: "ACL subject role, not a tool" },
  { token: "context_token", reason: "WeChat iLink reply field, not a tool" },
  { token: "context_length", reason: "provider model-listing field, not a tool" },
];

// ---------------------------------------------------------------- file access

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}

/** Every Markdown file the checks cover, as repository-relative POSIX paths. */
export function docFiles(): string[] {
  const roots = readdirSync(ROOT).filter((n) => /^README.*\.md$/.test(n) || n === "AGENTS.md" || n === "CLAUDE.md");
  const docs = walk("docs").filter((p) => p.endsWith(".md") && !p.split("/").includes("archive"));
  return [...roots, ...docs].sort();
}

/** Lines of a Markdown file with fenced code blocks blanked (line numbers are kept). */
function proseLines(text: string): string[] {
  let fence: string | null = null;
  return text.split(/\r?\n/).map((line) => {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (fence === null) fence = m[1]![0]!;
      else if (m[1]![0] === fence) fence = null;
      return "";
    }
    return fence === null ? line : "";
  });
}

const sourceFiles = (dirs: string[]) =>
  dirs.flatMap((d) => (existsSync(join(ROOT, d)) ? walk(d) : [])).filter((p) => /\.(ts|tsx|mjs|js)$/.test(p) && !p.endsWith(".generated.ts"));

// ---------------------------------------------------------------- 1. stamps

const pkgVersion = (): string => (JSON.parse(read("package.json")) as { version: string }).version;

/**
 * Stamps checked, and nothing else:
 *   - README.md / README.zh-CN.md: the `TGSEEK_VERSION` default in the settings table.
 *   - docs/README.md / docs/zh-CN/README.md: the spec row (spec version, tgseek `v0.M.x`, schema) and the roadmap row (baseline).
 *   - AGENTS.md: §2 `src/db/` row and invariant 4 (schema), §6 spec line (spec version, tgseek series).
 *   - docs/spec.md / docs/zh-CN/spec.md: head (spec version, tgseek series; Chinese must equal English) and §4 schema line.
 *   - docs/roadmap.md / docs/zh-CN/roadmap.md: the "Current baseline" line (version and schema).
 *   - docs/manual-test.md / docs/zh-CN/manual-test.md: title series, expected `healthz` version, `--version` output, `schemaTo`.
 *   - docs/plugin-sdk.md / docs/zh-CN/plugin-sdk.md: the status line (schema).
 */
export function checkStamps(): Problem[] {
  const problems: Problem[] = [];
  const version = pkgVersion();
  const series = `v${version.split(".").slice(0, 2).join(".")}.x`;
  const schema = LATEST_SCHEMA_VERSION;
  const specVersion = /Specification version\*\*:\s*`(v\d+\.\d+\.\d+)`/.exec(read("docs/spec.md"))?.[1];

  const need = (file: string, pattern: RegExp, expected: string, what: string, opts: { min?: number } = {}) => {
    const lines = read(file).split(/\r?\n/);
    let found = 0;
    lines.forEach((line, i) => {
      for (const m of line.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))) {
        found++;
        if (m[1] !== expected) problems.push({ file, line: i + 1, message: `${what} is ${m[1]}, expected ${expected}` });
      }
    });
    if (found < (opts.min ?? 1)) problems.push({ file, line: 1, message: `stamp not found: ${what}` });
  };

  if (!specVersion) problems.push({ file: "docs/spec.md", line: 1, message: "stamp not found: Specification version" });
  const spec = specVersion ?? "";
  /**
   * The roadmap baseline names the released version (`package.json`) and its schema. While a migration that is
   * not released yet is in the tree, the line keeps the released schema and names the new one as unreleased
   * ("schema `v6` (unreleased: `v7`)" / "数据库结构 `v6`（未发布：`v7`）"). Without that note the schema must
   * equal `LATEST_SCHEMA_VERSION`, so the note has to go when the release moves the baseline.
   */
  const ahead = (file: string, pattern: string) => new RegExp(pattern).test(read(file)) ? `v${schema - 1}` : `v${schema}`;
  const roadmapSchema = ahead("docs/roadmap.md", `Current baseline\\*\\*: [^\\n]*?schema \`v${schema - 1}\` \\(unreleased: \`v${schema}\`\\)`);
  const roadmapSchemaZh = ahead("docs/zh-CN/roadmap.md", `当前基线\\*\\*：[^\\n]*?数据库结构 \`v${schema - 1}\`（未发布：\`v${schema}\`）`);

  for (const file of ["README.md", "README.zh-CN.md"]) {
    need(file, /\| `TGSEEK_VERSION` \| `(v[^`]+)` \|/, `v${version}`, "TGSEEK_VERSION default");
  }

  need("docs/README.md", /DB schema \(`(v\d+)`\)/, `v${schema}`, "schema in the spec row");
  need("docs/zh-CN/README.md", /数据库结构（`(v\d+)`）/, `v${schema}`, "schema in the spec row");
  need("docs/README.md", /Web Admin API \(`(v\d+\.\d+\.\d+)`/, spec, "spec version in the spec row");
  need("docs/zh-CN/README.md", /Web 管理 API（`(v\d+\.\d+\.\d+)`/, spec, "spec version in the spec row");
  need("docs/README.md", /Web Admin API \(`v[\d.]+`, tgseek `(v\d+\.\d+\.x)`\)/, series, "tgseek series in the spec row");
  need("docs/zh-CN/README.md", /对应 tgseek `(v\d+\.\d+\.x)`/, series, "tgseek series in the spec row");
  need("docs/README.md", /Current `(v\d+\.\d+\.\d+)` baseline/, `v${version}`, "baseline in the roadmap row");
  need("docs/zh-CN/README.md", /当前 `(v\d+\.\d+\.\d+)` 基线/, `v${version}`, "baseline in the roadmap row");

  need("AGENTS.md", /currently \*\*(v\d+)\*\*/, `v${schema}`, "schema in the src/db row");
  need("AGENTS.md", /current schema: \*\*(v\d+)\*\*/, `v${schema}`, "schema in invariant 4");
  need("AGENTS.md", /specification \(`(v\d+\.\d+\.\d+)`, tgseek/, spec, "spec version in section 6");
  need("AGENTS.md", /specification \(`v[\d.]+`, tgseek `(v\d+\.\d+\.x)`\)/, series, "tgseek series in section 6");

  need("docs/spec.md", /describes tgseek `(v\d+\.\d+\.x)`/, series, "tgseek series in the head");
  need("docs/spec.md", /\*\*Schema `(v\d+)`\*\* \(`LATEST_SCHEMA_VERSION = \d+`\)/, `v${schema}`, "schema in section 4");
  need("docs/spec.md", /\*\*Schema `v\d+`\*\* \(`LATEST_SCHEMA_VERSION = (\d+)`\)/, String(schema), "LATEST_SCHEMA_VERSION in section 4");
  need("docs/zh-CN/spec.md", /规范版本\*\*[：:]\s*`(v\d+\.\d+\.\d+)`/, spec, "spec version in the head");
  need("docs/zh-CN/spec.md", /对应 tgseek `(v\d+\.\d+\.x)`/, series, "tgseek series in the head", { min: 1 });
  need("docs/zh-CN/spec.md", /\*\*结构 `(v\d+)`\*\*（`LATEST_SCHEMA_VERSION = \d+`）/, `v${schema}`, "schema in section 4");
  need("docs/zh-CN/spec.md", /\*\*结构 `v\d+`\*\*（`LATEST_SCHEMA_VERSION = (\d+)`）/, String(schema), "LATEST_SCHEMA_VERSION in section 4");

  need("docs/roadmap.md", /Current baseline\*\*: `(v\d+\.\d+\.\d+)`/, `v${version}`, "version in the Current baseline line");
  need("docs/roadmap.md", /Current baseline\*\*: `v[\d.]+`[^\n]*?schema `(v\d+)`/, roadmapSchema, "schema in the Current baseline line");
  need("docs/zh-CN/roadmap.md", /当前基线\*\*：[^\n]*?\*\*`(v\d+\.\d+\.\d+)`\*\*/, `v${version}`, "version in the 当前基线 line");
  need("docs/zh-CN/roadmap.md", /当前基线\*\*：[^\n]*?数据库结构 `(v\d+)`/, roadmapSchemaZh, "schema in the 当前基线 line");

  for (const file of ["docs/manual-test.md", "docs/zh-CN/manual-test.md"]) {
    need(file, /^# (v\d+\.\d+\.x) /, series, "series in the title");
    need(file, /"version":"(v\d+\.\d+\.\d+)"/, `v${version}`, "expected healthz version");
    need(file, /`(v\d+\.\d+\.\d+) \(<commit>\)`/, `v${version}`, "expected --version output");
    need(file, /`schemaTo: (\d+)`/, String(schema), "expected schemaTo");
  }

  need("docs/plugin-sdk.md", /database schema `(v\d+)`/, `v${schema}`, "schema in the status line");
  need("docs/zh-CN/plugin-sdk.md", /数据库 schema `(v\d+)`/, `v${schema}`, "schema in the status line");

  return problems;
}

// ---------------------------------------------------------------- 2. links

/** GitHub's heading slug: lowercase, drop everything but letters, digits, spaces, `-` and `_`, spaces become `-`. */
export function githubSlug(heading: string): string {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*]/g, "")
    .replace(/(^|[^\w])_+|_+($|[^\w])/g, "$1$2")
    .trim();
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Nl}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

export interface Heading {
  level: number;
  text: string;
  line: number;
}

export function headingsOf(text: string): Heading[] {
  const out: Heading[] = [];
  proseLines(text).forEach((line, i) => {
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (m) out.push({ level: m[1]!.length, text: m[2]!, line: i + 1 });
  });
  return out;
}

/** Anchors GitHub generates for a file, with `-1`, `-2` suffixes for repeated headings. */
export function anchorsOf(text: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const h of headingsOf(text)) {
    const slug = githubSlug(h.text);
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    anchors.add(n === 0 ? slug : `${slug}-${n}`);
  }
  return anchors;
}

export function checkLinks(files: string[] = docFiles()): Problem[] {
  const problems: Problem[] = [];
  const anchorCache = new Map<string, Set<string>>();
  const anchorsFor = (path: string) => {
    let set = anchorCache.get(path);
    if (!set) anchorCache.set(path, (set = anchorsOf(read(path))));
    return set;
  };
  for (const file of files) {
    proseLines(read(file)).forEach((raw, i) => {
      const line = raw.replace(/`[^`]*`/g, "");
      for (const m of line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
        const target = m[1]!;
        if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(target) || target.startsWith("/")) continue;
        const [pathPart = "", anchorRaw] = target.split("#") as [string, string | undefined];
        let decoded = pathPart;
        try {
          decoded = decodeURIComponent(pathPart);
        } catch {
          // keep the raw path
        }
        const targetPath = decoded === "" ? file : relative(ROOT, resolve(ROOT, dirname(file), decoded)).split(sep).join("/");
        if (targetPath.startsWith("..") || !existsSync(join(ROOT, targetPath))) {
          problems.push({ file, line: i + 1, message: `broken link: ${target}` });
          continue;
        }
        if (anchorRaw === undefined || anchorRaw === "" || !targetPath.endsWith(".md")) continue;
        let anchor = anchorRaw;
        try {
          anchor = decodeURIComponent(anchorRaw);
        } catch {
          // keep the raw anchor
        }
        if (!anchorsFor(targetPath).has(anchor.toLowerCase())) problems.push({ file, line: i + 1, message: `broken anchor: ${target}` });
      }
    });
  }
  return problems;
}

// ---------------------------------------------------------------- 3. names

/** Tool names registered by the core: `name: "x_y"` in the tool, skill and agent sources. */
export function registeredTools(): Set<string> {
  const names = new Set<string>();
  const files = [...sourceFiles(["src/tools", "src/agent", "src/sandbox"]), "src/skills/manager.ts"];
  for (const f of files) {
    for (const m of read(f).matchAll(/\bname:\s*"([a-z][a-z0-9]*(?:_[a-z0-9]+)+)"/g)) names.add(m[1]!);
  }
  return names;
}

/** Top-level keys of the runtime settings schema plus the `proxyRouting` keys. */
export function runtimeSettingKeys(): Set<string> {
  const src = read("src/settings.ts");
  const keys = new Set<string>();
  const block = (start: string) => {
    const from = src.indexOf(start);
    if (from < 0) return;
    const body = src.slice(from).split(/\n\}\);?/)[0]!;
    for (const m of body.matchAll(/^ {2}([a-zA-Z][a-zA-Z0-9]*):/gm)) keys.add(m[1]!);
  };
  block("export const runtimeSettingsSchema");
  block("export const proxyRoutingSchema");
  return keys;
}

/** camelCase names that belong to the runtime settings: a doc identifier starting like one must be a real key. */
const SETTING_FAMILY = /^(budgetDaily|budgetMember|budgetChat|budgetOwners|sandbox|rateLimit|learning|reflection|autoExtract|chatMax|bgMax|webDirect|webProxy|detectPublic|allowDangerous|proxyRouting|channelsDefault|webAndPlugins)/;

/** Where an environment variable may be read or set. The last one is the plugin author's build tool, not the service. */
const ENV_SOURCES = ["src/config.ts", "src/bootstrap.ts", "src/index.ts", "Dockerfile", "compose.yaml", ".env.example", "mise.toml", ".github/workflows/ci.yml", "packages/sdk/src/cli.ts"];

function envNames(): Set<string> {
  const names = new Set<string>();
  const files = [...ENV_SOURCES.filter((f) => existsSync(join(ROOT, f))), ...walk("scripts")];
  for (const f of files) for (const m of read(f).matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\bTZ\b/g)) names.add(m[0]);
  return names;
}

/** ALL_CAPS words used as error codes, constants or signals anywhere in `src/` (not environment variables). */
function codeConstants(): Set<string> {
  const names = new Set<string>();
  for (const f of sourceFiles(["src"])) for (const m of read(f).matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) names.add(m[0]);
  return names;
}

export function checkNames(files: string[] = docFiles()): Problem[] {
  const problems: Problem[] = [];
  const tools = registeredTools();
  const prefixes = new Set([...tools].map((t) => t.split("_")[0]!));
  const settings = runtimeSettingKeys();
  const env = envNames();
  const constants = codeConstants();
  const allowed = new Set(NAME_ALLOW.map((a) => a.token));
  // Database tables and columns are snake_case too; they are not tools.
  for (const m of read("src/db/migrations.ts").matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) allowed.add(m[0]);

  for (const file of files) {
    if (NAME_CHECK_EXEMPT.has(file)) continue;
    proseLines(read(file)).forEach((line, i) => {
      for (const m of line.matchAll(/`([^`\n]+)`/g)) {
        const token = m[1]!.trim();
        const at = (message: string) => problems.push({ file, line: i + 1, message });
        if (allowed.has(token)) continue;
        if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(token) && prefixes.has(token.split("_")[0]!)) {
          if (!tools.has(token)) at(`\`${token}\` looks like a tool name but no registered tool has it`);
        } else if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(token) && SETTING_FAMILY.test(token)) {
          if (!settings.has(token)) at(`\`${token}\` looks like a runtime setting but src/settings.ts has no such key`);
        } else if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(token)) {
          if (!env.has(token) && !constants.has(token)) at(`\`${token}\` is not read by src/config.ts, a script, the Dockerfile or compose.yaml, and is not a constant in src/`);
        }
      }
    });
  }
  return problems;
}

// ---------------------------------------------------------------- 4. companions

/** English file and its Chinese companion. */
export function companionPairs(files: string[] = docFiles()): [string, string][] {
  const pairs: [string, string][] = [];
  for (const zh of files) {
    let en: string | null = null;
    if (zh === "README.zh-CN.md") en = "README.md";
    else if (zh.startsWith("docs/zh-CN/")) en = zh === "docs/zh-CN/CHANGELOG.md" ? "CHANGELOG.md" : `docs/${zh.slice("docs/zh-CN/".length)}`;
    if (en) pairs.push([en, zh]);
  }
  return pairs;
}

/**
 * Companion pairs left out of check 4, with the reason. The two changelogs are history written release by
 * release; their sub-headings drifted before this check existed (docs/zh-CN/CHANGELOG.md has 114 headings,
 * CHANGELOG.md 109, all from the older releases). Fixing that means editing release notes, so it is
 * reported here instead. The release sections themselves are covered by `scripts/check-release-notes.ts`.
 */
export const COMPANION_ALLOW: ReadonlyMap<string, string> = new Map([["docs/zh-CN/CHANGELOG.md", "heading drift in old release notes"]]);

export function checkCompanions(pairs: [string, string][] = companionPairs()): Problem[] {
  const problems: Problem[] = [];
  for (const [en, zh] of pairs) {
    if (COMPANION_ALLOW.has(zh)) continue;
    if (!existsSync(join(ROOT, en))) {
      problems.push({ file: zh, line: 1, message: `English file ${en} does not exist` });
      continue;
    }
    const a = headingsOf(read(en));
    const b = headingsOf(read(zh));
    const n = Math.min(a.length, b.length);
    let mismatch = false;
    for (let i = 0; i < n; i++) {
      if (a[i]!.level !== b[i]!.level) {
        problems.push({ file: zh, line: b[i]!.line, message: `heading ${i + 1} is level ${b[i]!.level}, ${en}:${a[i]!.line} is level ${a[i]!.level} ("${a[i]!.text}")` });
        mismatch = true;
        break;
      }
    }
    if (!mismatch && a.length !== b.length) {
      const where = b[n - 1]?.line ?? 1;
      problems.push({ file: zh, line: where, message: `${b.length} headings, ${en} has ${a.length}${a.length > b.length ? ` (first missing: "${a[n]!.text}" at ${en}:${a[n]!.line})` : ` (first extra at line ${b[n]!.line})`}` });
    }
  }
  return problems;
}

// ---------------------------------------------------------------- 5. generated reference

/** A page of `docs/reference/` that is missing or no longer matches the code. */
export function checkReference(): Problem[] {
  return staleReference().map((file) => ({ file, line: 1, message: "the generated reference is stale: run `pnpm run docs:gen`" }));
}

// ---------------------------------------------------------------- main

export function checkAll(): Problem[] {
  return [...checkStamps(), ...checkLinks(), ...checkNames(), ...checkCompanions(), ...checkReference()];
}

export function format(problem: Problem): string {
  return `${problem.file}:${problem.line}: ${problem.message}`;
}

if (import.meta.main) {
  const problems = checkAll();
  for (const p of problems) console.log(format(p));
  if (problems.length > 0) {
    console.error(`docs:check: ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
    process.exit(1);
  }
  console.log("docs:check: ok");
}
