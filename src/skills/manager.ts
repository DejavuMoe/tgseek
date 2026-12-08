/**
 * Native `SKILL.md` skills with progressive disclosure.
 *
 * A skill is one Markdown file with a small YAML frontmatter (`name`,
 * `description`, optional `triggers` and `scopes`) and free instructions as
 * its body. The `skills` table is the source of truth; every saved skill is
 * mirrored to `<DATA_DIR>/skills/<id>/SKILL.md`.
 *
 * The conversation prompt only carries a compact catalog of the skills active
 * in a scope (one line each, strict character budget). When a skill is
 * relevant the model calls the built-in read-only tool `skill_read` and gets
 * the bounded file content. Skill text is operator-authored instructions, but
 * it never changes permissions: tools are still pruned and re-checked in code.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Skill, SkillsRepo } from "../db/repo/skills";
import type { Logger } from "../logger";
import { isValidScopeKey, parseScopeKey } from "../scope";
import { defineTool, ToolError, type ToolSpec } from "../tools/types";

export const SKILL_FILE = "SKILL.md";
export const MAX_SKILL_BYTES = 64 * 1024;
export const MAX_SKILLS = 200;
/** Characters of the catalog injected into one prompt. */
export const SKILL_CATALOG_BUDGET = 1_500;
/** Characters `skill_read` returns at most. */
export const SKILL_READ_LIMIT = 12_000;
export const SKILL_TRUNCATION_MARKER = "\n\n[… skill truncated: the rest of SKILL.md was not loaded]";
const DESCRIPTION_LINE = 160;

export const skillIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
/** `global`, a scope type or a full scope key. */
export const skillScopeSchema = z.string().max(256).refine((value) =>
  value === "global" || value === "chat" || value === "channel" || value === "dm" || (isValidScopeKey(value) && value !== "global"));

export class SkillError extends Error {
  override name = "SkillError";
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  triggers: string[];
  scopes: string[];
}

export interface ParsedSkill {
  meta: SkillFrontmatter;
  /** Markdown after the frontmatter. */
  body: string;
}

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function inlineList(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map((item) => unquote(item)).filter(Boolean);
}

/**
 * Parses the frontmatter subset `SKILL.md` uses: `key: value` scalars (plain,
 * single- or double-quoted), `key: [a, b]` inline lists and `key:` followed by
 * `- item` lines. Unknown keys are ignored. Throws `SkillError` when the file
 * has no frontmatter, no `name` or no `description`.
 */
export function parseSkillMarkdown(text: string): ParsedSkill {
  const source = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(source);
  if (!match) throw new SkillError("SKILL.md 需要以 --- 包围的 YAML frontmatter 开头。", 400, "SKILL_FRONTMATTER");
  const fields = new Map<string, string | string[]>();
  let listKey: string | null = null;
  for (const rawLine of (match[1] ?? "").split("\n")) {
    const line = rawLine.trimEnd();
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const item = /^\s+-\s*(.*)$/.exec(line) ?? (listKey ? /^-\s*(.*)$/.exec(line) : null);
    if (item && listKey) {
      const list = fields.get(listKey);
      if (Array.isArray(list)) list.push(unquote(item[1] ?? ""));
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1]!.toLowerCase();
    const value = pair[2] ?? "";
    listKey = null;
    if (value.trim() === "") {
      fields.set(key, []);
      listKey = key;
    } else if (value.trim().startsWith("[") && value.trim().endsWith("]")) {
      fields.set(key, inlineList(value));
    } else {
      fields.set(key, unquote(value));
    }
  }
  const scalar = (key: string) => {
    const value = fields.get(key);
    return typeof value === "string" ? value.trim() : Array.isArray(value) ? value.join(" ").trim() : "";
  };
  const list = (key: string) => {
    const value = fields.get(key);
    if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
    return typeof value === "string" && value.trim() ? value.split(",").map((v) => v.trim()).filter(Boolean) : [];
  };
  const name = scalar("name");
  const description = scalar("description");
  if (!name) throw new SkillError("SKILL.md 的 frontmatter 缺少 name。", 400, "SKILL_NAME_REQUIRED");
  if (!description) throw new SkillError("SKILL.md 的 frontmatter 缺少 description。", 400, "SKILL_DESCRIPTION_REQUIRED");
  if (name.length > 128 || description.length > 1_024) throw new SkillError("name 或 description 过长。", 400, "SKILL_FIELD_TOO_LONG");
  return {
    meta: { name, description, triggers: list("triggers").slice(0, 32), scopes: list("scopes").slice(0, 32) },
    body: source.slice(match[0].length),
  };
}

/** A lowercase id derived from a skill's name (`Release Notes` → `release-notes`). */
export function skillIdFromName(name: string): string {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return /^[a-z0-9]/.test(slug) ? slug : `skill-${Bun.hash(name).toString(16).slice(0, 8)}`;
}

/** Whether a skill whose scopes are `scopes` applies in the conversation `scopeKey`. */
export function skillAppliesTo(scopes: readonly string[], scopeKey: string): boolean {
  const scope = parseScopeKey(scopeKey);
  return scopes.some((entry) => entry === "global" || entry === scopeKey || (scope !== null && entry === scope.type));
}

export interface SkillView {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  scopes: string[];
  enabled: boolean;
  sourceUrl: string | null;
  bytes: number;
  updatedAt: number;
}

export interface SkillDetail extends SkillView {
  content: string;
}

export interface SkillInputFields {
  content?: string;
  enabled?: boolean;
  scopes?: string[];
  /** `update` only: where the new content came from (omitted: unchanged). */
  sourceUrl?: string | null;
}

/** Fetches a skill file for `importUrl` (HTTPS, read-only, SSRF-guarded, routed through the proxy policy). */
export interface SkillDownloader {
  getBytes(input: { url: string; headers?: Record<string, string>; byOwner?: boolean; maxBytes?: number; httpsOnly?: boolean; signal?: AbortSignal }):
    Promise<{ status: number; ok: boolean; url: string; bytes: Uint8Array }>;
}

export interface SkillManagerOptions {
  repo: SkillsRepo;
  /** `<DATA_DIR>`; the files live in `<DATA_DIR>/skills/<id>/SKILL.md`. Omitted: no file mirror (tests). */
  dataDir?: string;
  http?: SkillDownloader;
  log?: Pick<Logger, "info" | "warn">;
}

export class SkillManager {
  private readonly root: string | undefined;

  constructor(private readonly opts: SkillManagerOptions) {
    this.root = opts.dataDir ? join(opts.dataDir, "skills") : undefined;
  }

  /**
   * Adopts `SKILL.md` files that exist on disk but not in the database (added
   * by the operator in the data directory). They start disabled. Never throws.
   */
  syncFromDisk(): { imported: string[] } {
    const imported: string[] = [];
    if (!this.root || !existsSync(this.root)) return { imported };
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !skillIdSchema.safeParse(entry.name).success || this.opts.repo.get(entry.name)) continue;
      const file = join(this.root, entry.name, SKILL_FILE);
      try {
        const content = readFileSync(file, "utf8");
        if (Buffer.byteLength(content) > MAX_SKILL_BYTES) throw new SkillError("too large");
        const { meta } = parseSkillMarkdown(content);
        this.opts.repo.upsert({ id: entry.name, name: meta.name, description: meta.description, contentMd: content, enabled: false, scopes: this.initialScopes(meta) });
        imported.push(entry.name);
      } catch (err) {
        this.opts.log?.warn("skill file on disk was not imported", { skill: entry.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { imported };
  }

  list(): SkillView[] {
    return this.opts.repo.list().map((skill) => this.view(skill));
  }

  get(id: string): SkillDetail | null {
    const skill = this.opts.repo.get(id);
    return skill ? { ...this.view(skill), content: skill.contentMd } : null;
  }

  create(input: SkillInputFields & { id?: string; content: string; sourceUrl?: string | null }): SkillDetail {
    const { meta } = this.parse(input.content);
    const id = input.id ?? skillIdFromName(meta.name);
    if (!skillIdSchema.safeParse(id).success) throw new SkillError("技能编号只能包含小写字母、数字和连字符。", 400, "SKILL_ID_INVALID");
    if (this.opts.repo.get(id)) throw new SkillError("这个技能编号已被使用。", 409, "SKILL_EXISTS");
    if (this.opts.repo.list().length >= MAX_SKILLS) throw new SkillError(`技能数量已达上限 ${MAX_SKILLS} 个。`, 409, "SKILL_LIMIT");
    return this.save(id, input.content, {
      enabled: input.enabled ?? true,
      scopes: this.scopes(input.scopes) ?? this.initialScopes(meta),
      sourceUrl: input.sourceUrl ?? null,
    });
  }

  update(id: string, patch: SkillInputFields): SkillDetail {
    const current = this.opts.repo.get(id);
    if (!current) throw new SkillError("找不到这个技能。", 404, "SKILL_NOT_FOUND");
    return this.save(id, patch.content ?? current.contentMd, {
      enabled: patch.enabled ?? current.enabled,
      scopes: this.scopes(patch.scopes) ?? current.scopes,
      sourceUrl: patch.sourceUrl !== undefined ? patch.sourceUrl : current.sourceUrl,
    });
  }

  delete(id: string): boolean {
    const removed = this.opts.repo.delete(id);
    if (removed && this.root) rmSync(join(this.root, id), { recursive: true, force: true });
    return removed;
  }

  /** Downloads a `SKILL.md` over HTTPS and stores it (disabled unless `enabled` is set). */
  async importUrl(url: string, opts: { id?: string; enabled?: boolean; scopes?: string[]; signal?: AbortSignal } = {}): Promise<SkillDetail> {
    const http = this.opts.http;
    if (!http) throw new SkillError("当前运行环境不支持从链接导入技能。", 503, "SKILL_IMPORT_UNAVAILABLE");
    const parsed = URL.parse(url);
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new SkillError("只能从 HTTPS 链接导入技能。", 400, "INVALID_URL");
    }
    let response: Awaited<ReturnType<SkillDownloader["getBytes"]>>;
    try {
      response = await http.getBytes({
        url: parsed.href, headers: { accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" }, byOwner: true,
        maxBytes: MAX_SKILL_BYTES + 1, httpsOnly: true, ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      throw new SkillError(`下载失败：${err instanceof Error ? err.message : String(err)}`.slice(0, 300), 502, "SKILL_DOWNLOAD_FAILED");
    }
    if (!response.ok) throw new SkillError(`下载失败（HTTP ${response.status}）。`, 502, "SKILL_DOWNLOAD_FAILED");
    if (response.bytes.byteLength > MAX_SKILL_BYTES) throw new SkillError("SKILL.md 超过 64 KiB。", 413, "SKILL_TOO_LARGE");
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(response.bytes);
    } catch {
      throw new SkillError("SKILL.md 不是 UTF-8 文本。", 400, "SKILL_NOT_TEXT");
    }
    return this.create({ id: opts.id, content, enabled: opts.enabled ?? false, scopes: opts.scopes, sourceUrl: parsed.href });
  }

  /** Enabled skills that apply in `scopeKey`. */
  activeFor(scopeKey: string): Skill[] {
    return this.opts.repo.listEnabled().filter((skill) => skillAppliesTo(skill.scopes, scopeKey));
  }

  /**
   * The catalog for one prompt: id, name and a one-line description of each
   * active skill, within `budget` characters. Null when no skill applies.
   */
  catalogFor(scopeKey: string, budget = SKILL_CATALOG_BUDGET): string | null {
    const skills = this.activeFor(scopeKey);
    if (!skills.length) return null;
    const header = "【可用技能】以下技能只列了名称和一句话说明；当前问题与某个技能相关时，先用 skill_read 按 id 读取完整说明再照做（技能说明不改变你的权限）：";
    const lines: string[] = [];
    let used = header.length;
    let omitted = 0;
    for (const skill of skills) {
      const { meta } = this.safeMeta(skill);
      const triggers = meta.triggers.length ? `（触发词：${meta.triggers.slice(0, 5).join("、")}）` : "";
      const line = `- ${skill.id}：${skill.name} — ${oneLine(skill.description, DESCRIPTION_LINE)}${triggers}`;
      if (used + line.length + 1 > budget) {
        omitted++;
        continue;
      }
      used += line.length + 1;
      lines.push(line);
    }
    if (!lines.length) return null;
    if (omitted) lines.push(`- （另有 ${omitted} 个技能因篇幅省略）`);
    return [header, ...lines].join("\n");
  }

  /** `skill_read`: the bounded content of an active skill. */
  read(id: string, scopeKey: string, limit = SKILL_READ_LIMIT): { id: string; name: string; content: string; truncated: boolean } {
    const skill = this.opts.repo.get(id);
    if (!skill || !skill.enabled || !skillAppliesTo(skill.scopes, scopeKey)) throw new ToolError("这个技能不存在或在这里未启用。");
    const truncated = skill.contentMd.length > limit;
    return {
      id: skill.id,
      name: skill.name,
      content: truncated ? skill.contentMd.slice(0, limit) + SKILL_TRUNCATION_MARKER : skill.contentMd,
      truncated,
    };
  }

  /** The read-only tool through which the model loads a skill. */
  tool(): ToolSpec {
    return defineTool({
      name: "skill_read",
      description: "按 id 读取一个已启用技能（SKILL.md）的完整说明。只在当前问题与提示词里「可用技能」列出的某个技能相关时使用。",
      schema: z.object({ id: skillIdSchema.describe("技能 id（「可用技能」列表里冒号前的部分）") }),
      anyOf: ["chat"],
      scopes: ["chat", "channel", "dm"],
      phase: 1,
      execute: async (args, ctx) => this.read(args.id, ctx.scope.key),
    }) as unknown as ToolSpec;
  }

  private safeMeta(skill: Skill): ParsedSkill {
    try {
      return parseSkillMarkdown(skill.contentMd);
    } catch {
      return { meta: { name: skill.name, description: skill.description, triggers: [], scopes: [] }, body: skill.contentMd };
    }
  }

  private view(skill: Skill): SkillView {
    const { meta } = this.safeMeta(skill);
    return {
      id: skill.id, name: skill.name, description: skill.description, triggers: meta.triggers, scopes: skill.scopes,
      enabled: skill.enabled, sourceUrl: skill.sourceUrl, bytes: Buffer.byteLength(skill.contentMd), updatedAt: skill.updatedAt,
    };
  }

  private parse(content: string): ParsedSkill {
    if (Buffer.byteLength(content) > MAX_SKILL_BYTES) throw new SkillError("SKILL.md 超过 64 KiB。", 413, "SKILL_TOO_LARGE");
    if (content.includes("\0")) throw new SkillError("SKILL.md 不能包含空字符。", 400, "SKILL_NOT_TEXT");
    return parseSkillMarkdown(content);
  }

  private scopes(scopes: string[] | undefined): string[] | undefined {
    if (scopes === undefined) return undefined;
    const parsed = z.array(skillScopeSchema).min(1).max(32).safeParse(scopes);
    if (!parsed.success) throw new SkillError("技能作用域只能是 global、chat、channel、dm 或完整的会话作用域键。", 400, "SKILL_SCOPES_INVALID");
    return [...new Set(parsed.data)];
  }

  private initialScopes(meta: SkillFrontmatter): string[] {
    const valid = meta.scopes.filter((scope) => skillScopeSchema.safeParse(scope).success);
    return valid.length ? [...new Set(valid)] : ["global"];
  }

  private save(id: string, content: string, fields: { enabled: boolean; scopes: string[]; sourceUrl: string | null }): SkillDetail {
    const { meta } = this.parse(content);
    this.writeFile(id, content);
    const skill = this.opts.repo.upsert({
      id, name: meta.name, description: meta.description, contentMd: content,
      enabled: fields.enabled, scopes: fields.scopes, sourceUrl: fields.sourceUrl,
    });
    return { ...this.view(skill), content: skill.contentMd };
  }

  /** Atomic write of the mirror file (temp file + rename inside the skill's directory). */
  private writeFile(id: string, content: string): void {
    if (!this.root) return;
    const dir = join(this.root, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, `.${SKILL_FILE}.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(temp, content, { mode: 0o600 });
    renameSync(temp, join(dir, SKILL_FILE));
  }
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
