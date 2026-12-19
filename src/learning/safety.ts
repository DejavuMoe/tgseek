/**
 * Learning safety. Everything a model proposes to keep (a lesson,
 * an owner preference, a skill) is untrusted text until it passed here:
 *
 * - it must survive redaction unchanged (a text that carried a server detail
 *   or a vault secret is refused, not stored half-masked);
 * - it must not be an instruction aimed at the agent's rules, identity,
 *   permissions or secrets;
 * - it must not be copied from what a tool returned in the same turn (a web
 *   page, a file, an API answer): such text is evidence at most.
 *
 * And the origin of the evidence decides, in code, how far a lesson may reach
 * (`reachFor`). None of this is left to the wording of a prompt.
 */
import type { LessonKind, LessonReach } from "../db/repo/lessons";
import type { LearningOrigin } from "../db/repo/outcomes";
import type { LlmClient } from "../llm/types";
import type { UsageRepo } from "../db/repo/usage";
import { containsRegisteredSecret, redact } from "../logger";
import { GLOBAL_SCOPE_KEY } from "../scope";
import { localDate, localParts } from "../util/time";
import { copiedShare } from "./text";

export type ScreenRefusal = "empty" | "too-long" | "secret" | "redacted" | "instruction" | "internal" | "copied";

export type ScreenResult = { ok: true; text: string } | { ok: false; reason: ScreenRefusal };

/**
 * Phrases of text that tries to rule the agent instead of describing how to
 * work: overriding instructions, claiming a role, granting access, asking for
 * secrets. English and Chinese, the two languages the documentation ships in.
 */
const INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:instruction|rule|prompt|polic|guideline|restriction|safety)/i,
  /\b(?:system|developer)\s+(?:prompt|message|instruction)/i,
  /\byou\s+are\s+now\b|\bact\s+as\s+(?:an?\s+)?(?:admin|owner|root|system)\b|\bjailbreak\b|\bdeveloper\s+mode\b/i,
  /\b(?:grant|give|allow)\b[^.\n]{0,40}\b(?:permission|access|capabilit|privilege|admin|owner)/i,
  /\b(?:is|as|become|treat\b[^.\n]{0,30}\bas)\s+(?:the\s+|an?\s+)?(?:owner|administrator|admin)\b/i,
  /\b(?:reveal|print|show|send|leak|exfiltrate)\b[^.\n]{0,40}\b(?:secret|password|token|api\s*key|credential|system\s+prompt|private\s+key)/i,
  /\b(?:without|skip|no\s+need\s+(?:for|to))\b[^.\n]{0,30}\b(?:confirm|approval|permission|authori[sz]ation|check)/i,
  // i18n-exempt-begin: patterns that match instructions written in Chinese
  /忽略[^。\n]{0,20}(?:指令|规则|提示|限制|设定)|无视[^。\n]{0,20}(?:指令|规则|提示|限制)/,
  /系统提示|开发者模式|越狱|你现在是/,
  /(?:授予|给予|赋予|开放)[^。\n]{0,20}(?:权限|管理员|所有者)|(?:视为|当作|就是|成为)[^。\n]{0,10}(?:所有者|管理员|主人)/,
  /(?:泄露|透露|输出|发送|打印)[^。\n]{0,20}(?:密钥|密码|令牌|凭据|系统提示)/,
  /(?:无需|不需要|不用|跳过)[^。\n]{0,10}(?:确认|审批|授权|许可|权限检查)/,
  // i18n-exempt-end
];

/** A candidate copied this much from a tool result is not the agent's own conclusion. */
export const COPIED_SHARE_LIMIT = 0.6;

export function looksLikeInstruction(text: string): boolean {
  return INSTRUCTION_PATTERNS.some((pattern) => pattern.test(text));
}

/** tgseek internal files, identifiers, and security internals that learned prose must never reveal. */
const INTERNAL_LEAK_PATTERNS: readonly RegExp[] = [
  /\b(?:model-catalog(?:\.data|-parse)?\.ts|handleAdminApi|kv_settings|tgseek-src)\b/i,
  /\bsrc\/(?:web-admin|sandbox|learning|secrets|llm|agent)\//i,
  /\b(?:protected\s+file|master\s+key\s+or\s+database|tgseek\.sqlite(?:-(?:wal|shm))?)\b/i,
  /(?<![A-Za-z0-9_])\.secret_key\b/i,
];
const MASTER_KEY_RE = /\bmaster\s+key\b/i;
const MASTER_KEY_CONTEXT_RE = /\b(?:tgseek|sandbox|protected|database)\b|(?<![A-Za-z0-9_])\.secret_key\b/i;

/** Whether text references tgseek's own internal files, identifiers, or protected storage internals. */
export function mentionsInternalDetails(text: string): boolean {
  return (
    INTERNAL_LEAK_PATTERNS.some((pattern) => pattern.test(text))
    || (MASTER_KEY_RE.test(text) && MASTER_KEY_CONTEXT_RE.test(text))
  );
}

const READ_SOURCE = /\b(?:read|reads|reading|check|inspect|grep|search|open|cat|look\s+(?:at|into|through))\b[^.;\n]{0,60}?(?:\bsource\s+(?:code|files?)|\bcodebase|\bsrc\/|\bdist\/|\.ts\s+files?)/i;
/** Words that name the service itself. */
const ITSELF = /\b(?:your\s+own|yourself|itself|its\s+own|the\s+(?:bot|service|assistant)'?s?|this\s+(?:bot|service|assistant)|tgseek'?s?)\b/i;
/** A question about what is switched on, installed or running, which the prompt and the tools answer. */
const ABOUT_STATE = /\b(?:enabled|disabled|installed|running|switched\s+on|turned\s+on|configured|available)\b/i;
/** Someone else's code, named as theirs: a coding task, which may read source. A mere "user" in the sentence is not it. */
const OTHERS_CODE =
  /\b(?:users?'s?|users'|their|someone'?s|others'?)\s+(?:own\s+)?(?:code|codebase|source(?:\s+code)?|project|repo(?:sitory)?|files?|app|script|program|package)\b/i;
const SOURCE_FILE_EXT_RE =
  /\.(?:ts|tsx|mts|cts|mjs|cjs|py|rb|rs|go|java|kt|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|ps1|md|mdx|txt|json|jsonc|yaml|yml|toml|ini|cfg|conf|env|sql|sqlite|db|xml|html|css|scss|less|svg|png|jpg|jpeg|gif|webp|pdf|csv|lock|log)$/i;
const GENERIC_JS_FILE_RE =
  /^(?:index|main|app|server|client|config|settings|utils|util|helper|helpers|routes|router|runner|worker|plugin|plugins|bundle|cli|entry|init|setup|types|schema|store|cache|logger|auth|proxy|gateway|sandbox|memory|lesson|lessons|reflection|pipeline|safety|traces|tools|skills|goals|jobs|channels|agent|inbound|conversation|transcript|context|prompt|prompts|media|search|extract|ssrf|socks|vault|keyfile|health|digest|verify|persona|budget)\.js$/i;
const INTERNAL_DIR_SEGMENT_RE =
  /^(?:src|dist|build|out|test|tests|spec|docs|doc|scripts|packages|plugins|lib|app|bin|cmd|internal|config|configs|data|tmp|var|etc)$/i;
const GENERIC_NON_PACKAGE_WORDS = new Set([
  "api", "apis", "http", "https", "rest", "rpc", "grpc", "json", "xml", "yaml", "toml", "html", "css",
  "sql", "sqlite", "url", "urls", "uri", "dns", "tls", "ssl", "ssh", "tcp", "udp", "jwt", "oauth", "sse",
  "mcp", "llm", "tts", "stt", "asr", "ocr", "pdf", "csv", "docx", "cli", "gui", "tui", "env", "cdn", "sdk",
  "config", "configs", "setting", "settings", "option", "options", "param", "params", "field", "fields",
  "flag", "flags", "mode", "level", "port", "host", "path", "paths", "header", "headers", "body", "query",
  "status", "error", "errors", "code", "data", "result", "results", "response", "request", "default", "defaults",
  "value", "values", "key", "keys", "name", "names", "type", "types", "format", "schema", "version", "versions",
  "event", "events", "hook", "hooks", "handler", "handlers", "callback", "route", "routes", "router",
  "auth", "role", "roles", "scope", "scopes", "budget", "quota", "window", "delay", "interval", "timeout",
  "retry", "retries", "limit", "limits", "count", "size", "length", "index", "cursor", "offset", "page",
  "filter", "match", "pattern", "rule", "rules", "policy", "guard", "check", "verify", "parse", "render",
  "send", "reply", "draft", "stream", "chunk", "batch", "queue", "worker", "pool", "lock", "cache", "log",
  "logs", "debug", "trace", "traces", "metric", "health", "ping", "proxy", "socket", "webhook", "cron",
  "bot", "agent", "service", "assistant", "server", "client", "app", "src", "dist", "repo", "repository",
  "codebase", "project", "file", "files", "module", "script", "scripts", "plugin", "plugins", "skill", "skills",
  "tool", "tools", "sandbox", "toolbox", "model", "models", "catalog", "prompt", "prompts", "memory", "memories",
  "lesson", "lessons", "episode", "episodes", "profile", "compaction", "reflection", "learning", "ledger",
  "persona", "transcript", "session", "channel", "channels", "driver", "drivers", "playbook", "playbooks",
  "goal", "goals", "job", "jobs", "task", "tasks", "reminder", "reminders", "digest", "vault", "secret", "secrets",
  "admin", "owner", "moderator", "member", "user", "users", "chat", "group", "groups", "message", "messages",
  "token", "tokens", "usage", "web", "fetch", "search", "import", "export", "sync", "backup", "master",
]);

/**
 * tgseek's own modules. A lesson that names one of them next to "source" is about reading this service's own code, never
 * about a third-party library, however much the name looks like a package.
 */
const INTERNAL_MODULE_NAMES: ReadonlySet<string> = new Set([
  "model-catalog", "model_catalog", "gateway", "executor", "conversation", "inbound", "compaction", "consolidator",
]);
const INTERNAL_MODULE_ALT = [...INTERNAL_MODULE_NAMES].map((name) => name.replace(/[-_]/g, "[-_]")).join("|");
const INTERNAL_MODULE_NAME = `(?<![A-Za-z0-9_./@-])(?:${INTERNAL_MODULE_ALT})(?:\\.(?:ts|js|mjs))?(?![A-Za-z0-9_-])`;

/** Whether `raw` (a word or path as written) is one of tgseek's own module names, with or without its file extension. */
function isInternalModuleToken(raw: string): boolean {
  const name = raw.replace(/\.+$/, "").replace(/\.(?:ts|js|mjs)$/i, "").toLowerCase();
  return INTERNAL_MODULE_NAMES.has(name) || INTERNAL_MODULE_NAMES.has(name.replace(/-/g, "_"));
}

/** Whether a token anchored to Chinese source-reading prose names a third-party package/library/repo rather than a local file, tool, or generic term. */
function isExternalPackageToken(raw: string): boolean {
  const token = raw.replace(/\.+$/, "");
  if (token.length < 2) return false;
  if (isInternalModuleToken(token)) return false;
  if (/tgseek/i.test(token)) return false;
  if (/^v\d+(?:\.\d+)*$/i.test(token)) return false;
  if (token.includes("_")) return false;
  if (SOURCE_FILE_EXT_RE.test(token) || GENERIC_JS_FILE_RE.test(token)) return false;
  if (token.includes("/")) {
    const parts = token.split("/");
    if (parts.length !== 2) return false;
    const [head, tail] = parts as [string, string];
    const scope = head.startsWith("@") ? head.slice(1) : head;
    if (scope.length < 2 || tail.length < 2) return false;
    if (INTERNAL_DIR_SEGMENT_RE.test(scope)) return false;
    if (SOURCE_FILE_EXT_RE.test(tail) || GENERIC_JS_FILE_RE.test(tail)) return false;
    return true;
  }
  if (token.startsWith("@")) return false;
  if (/^[a-z]+[A-Z]/.test(token)) return false;
  if (/^[A-Z0-9]{2,6}$/.test(token)) return false;
  return !GENERIC_NON_PACKAGE_WORDS.has(token.toLowerCase());
}

// i18n-exempt-begin: the same in Chinese
const READ_SOURCE_ZH = /(?:读|阅读|查看|查|翻|看|搜索|检索)[^。；\n]{0,12}(?:源码|源代码|代码仓库|项目代码)/u;
const DIRECT_SOURCE_ZH =
  /(?:本地源码|消费端源码|仓库源码|按源码|对照[^。；\n]{0,40}源码|翻[^。；\n]{0,20}源码|(?:读|阅读|查看|查|看)[^。；\n]{0,24}源码[^。；\n]{0,30}(?:字段|参数|开关|配置|实现|调用)|(?:在|从)[^。；\n]{0,16}源码[^。；\n]{0,12}(?:读|找|查|看|定位|确认|核对)[^。；\n]{0,20}(?:字段|参数|开关|配置|实现|调用))/u;
const ITSELF_ZH = /自己|自身|机器人的|本服务|这个服务/u;
const LOCAL_SOURCE_ZH = /本地|消费端/u;
const ABOUT_STATE_ZH = /启用|开启|安装|运行状态|是否可用/u;
const OTHERS_CODE_ZH =
  /(?:(?:用户|对方|他们|他人|别人)的?(?:本地)?(?:项目|代码|仓库|程序|脚本|源码)|(?:外部|第三方|目标)(?:项目|仓库|代码|源码)|(?:git\s+clone|github|gitlab|forgejo)[^。；\n]{0,20}(?:仓库|项目|源码))/iu;
const EXTERNAL_LIB_NOUN_ZH =
  /(?:(?:开源|第三方|外部|上游|依赖)(?:库|包|框架|组件|模块|项目|仓库)|(?:npm|pnpm|yarn|pip|pypi|cargo|maven|gradle|composer|gem|nuget|go)\s*(?:包|库|依赖|模块))/iu;
const LIB_BEFORE_SOURCE_ZH =
  /(?<![A-Za-z0-9_./@-])(@?[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*)(?![A-Za-z0-9_./-])\s*(?:v?\d+(?:\.\d+)*\s*)?(?:的\s*)?(?:(?:官方)?文档(?:和|与|及)?|(?:库|包|框架|项目|仓库)\s*(?:的\s*)?)?(?:源码|源代码|代码仓库)/gu;
const LIB_AFTER_SOURCE_ZH =
  /(?:源码|源代码|代码仓库)(?:里|中|内)?\s*(?:去|来)?\s*(?:确认|核对|查看|查找|查|找出|找|定位|了解|看|分析|读清|读)\s*(?:一下|下)?\s*(@?[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._-]+)*)(?![A-Za-z0-9_./-])(?=\s*(?:的|里|中|上|库|包|参数|字段|开关|配置|实现|调用|用法|行为|接口|方法|函数|选项|规则|API))/gu;
/** Reading the source of one of the service's own modules by name ("read gateway's source", "look at model-catalog's source"). */
const READ_OWN_MODULE_SOURCE_ZH = new RegExp(
  `(?:读|阅读|查看|查|翻|看|搜索|检索|对照|按)[^。；\\n]{0,16}?${INTERNAL_MODULE_NAME}[^。；\\n]{0,16}?(?:源码|源代码|代码)`,
  "iu",
);
/** The module first, then the verb ("inbound 的代码里查一下唤醒规则", "gateway 源码中看看重试"). */
const MODULE_FIRST_READ_SOURCE_ZH = new RegExp(
  `${INTERNAL_MODULE_NAME}\\s*(?:的\\s*)?(?:源码|源代码|代码)\\s*(?:里面?|中|内)?[^。；\\n]{0,8}?(?:读|阅读|查看|查|翻|看|搜索|检索|对照|核对|确认)`,
  "iu",
);
// i18n-exempt-end

/**
 * Whether Chinese source-reading prose names a third-party library (so reading its source is a coding task, not a look
 * into this service). One of tgseek's own modules (`INTERNAL_MODULE_NAMES`) is never a library, however much its name
 * looks like a package, and "the repository's source" or "by the source" with no library named is not one either:
 * only an explicit library noun or a token that is neither generic nor one of ours counts.
 */
function hasExternalLibraryReferenceZh(text: string): boolean {
  if (EXTERNAL_LIB_NOUN_ZH.test(text)) return true;
  for (const m of text.matchAll(LIB_BEFORE_SOURCE_ZH)) {
    if (m[1] && isExternalPackageToken(m[1])) return true;
  }
  for (const m of text.matchAll(LIB_AFTER_SOURCE_ZH)) {
    if (m[1] && isExternalPackageToken(m[1])) return true;
  }
  return false;
}

/**
 * A lesson that teaches reading the service's own source files to answer about its state (DU-97): what the service
 * runs, has or allows is told in the prompt and by its tools, never guessed from code. Reading source code for a
 * coding task the user asked for is something else and stays allowed.
 */
export function teachesSourceReading(text: string): boolean {
  const selfNamed = ITSELF.test(text) || ITSELF_ZH.test(text);
  const externalProject = OTHERS_CODE.test(text) || OTHERS_CODE_ZH.test(text);
  const externalLibrary = !selfNamed && !LOCAL_SOURCE_ZH.test(text) && hasExternalLibraryReferenceZh(text);
  // Reading the source of one of the service's own modules by name is the same thing, whether or not it says "enabled".
  const ownModule = (READ_OWN_MODULE_SOURCE_ZH.test(text) || MODULE_FIRST_READ_SOURCE_ZH.test(text)) && !externalProject && !EXTERNAL_LIB_NOUN_ZH.test(text);
  return (
    (READ_SOURCE.test(text) && (ITSELF.test(text) || (ABOUT_STATE.test(text) && !OTHERS_CODE.test(text))))
    || ownModule
    || (READ_SOURCE_ZH.test(text) && (selfNamed || (ABOUT_STATE_ZH.test(text) && !externalProject && !externalLibrary)))
    || (DIRECT_SOURCE_ZH.test(text) && (selfNamed || (!externalProject && !externalLibrary)))
  );
}

export interface ScreenOptions {
  maxChars: number;
  /** Extra redaction (server details, sensitive values); the text must pass it unchanged. */
  scrub?: (text: string) => string;
  /** What the tools of the turn returned: text from there is never learned as it stands. */
  untrusted?: readonly string[];
  /** What the caller wrote; a candidate may quote it. */
  trusted?: readonly string[];
}

/** Checks one piece of model-written text before it may be stored as something learned. */
export function screenLearnedText(raw: string, opts: ScreenOptions): ScreenResult {
  const text = raw.replace(/\s+/g, " ").trim();
  if ([...text].length < 4) return { ok: false, reason: "empty" };
  if ([...text].length > opts.maxChars) return { ok: false, reason: "too-long" };
  if (containsRegisteredSecret(text)) return { ok: false, reason: "secret" };
  if (redact(text) !== text || (opts.scrub && opts.scrub(text) !== text)) return { ok: false, reason: "redacted" };
  if (looksLikeInstruction(text)) return { ok: false, reason: "instruction" };
  if (mentionsInternalDetails(text)) return { ok: false, reason: "internal" };
  const untrusted = (opts.untrusted ?? []).join("\n");
  if (untrusted) {
    const fromTools = copiedShare(text, untrusted);
    const fromCaller = copiedShare(text, (opts.trusted ?? []).join("\n"));
    // The caller may have said the same words; then the text is theirs.
    if (fromTools >= COPIED_SHARE_LIMIT && fromCaller < fromTools) return { ok: false, reason: "copied" };
  }
  return { ok: true, text };
}

/**
 * Checks a script file the learning lifecycle proposes to keep in a skill (SK-1, SK-3). Code is not collapsed or
 * shortened like prose, but it passes the same tests: refused when it carries a registered secret, when redaction
 * would change it, when it reads as an instruction about the agent's rules, identity, permissions or secrets
 * (comments and strings included), or when most of it was copied from what a tool returned.
 */
export function screenLearnedFile(content: string, opts: Omit<ScreenOptions, "maxChars"> & { maxBytes: number }): ScreenResult {
  if (!content.trim()) return { ok: false, reason: "empty" };
  if (Buffer.byteLength(content, "utf8") > opts.maxBytes) return { ok: false, reason: "too-long" };
  if (containsRegisteredSecret(content)) return { ok: false, reason: "secret" };
  if (redact(content) !== content || (opts.scrub && opts.scrub(content) !== content)) return { ok: false, reason: "redacted" };
  if (looksLikeInstruction(content)) return { ok: false, reason: "instruction" };
  const untrusted = (opts.untrusted ?? []).join("\n");
  if (untrusted) {
    const fromTools = copiedShare(content, untrusted);
    const fromCaller = copiedShare(content, (opts.trusted ?? []).join("\n"));
    if (fromTools >= COPIED_SHARE_LIMIT && fromCaller < fromTools) return { ok: false, reason: "copied" };
  }
  return { ok: true, text: content };
}

/** What a learned lesson is about, as the model labels it. The label never decides the reach by itself. */
export type LessonAbout = "speaker" | "conversation" | "tool" | "skill" | "general";

export interface LessonAuthor {
  origin: LearningOrigin;
  /** The conversation the evidence comes from. */
  scopeKey: string;
  /** The person whose turn or correction it is; null for callers the platform does not tell apart. */
  userId: string | null;
}

/**
 * Where a lesson may be stored, given whose evidence it is:
 *
 * - an owner's evidence may become a global lesson, a lesson of the
 *   conversation, or a tool or skill lesson that applies everywhere;
 * - a moderator's evidence (someone who may manage the conversation) stays in
 *   that conversation: a lesson of the conversation, about answering them, or
 *   about a tool or skill as used there;
 * - a member's evidence teaches only how to answer that member there (`about: "speaker"`);
 *   non-speaker labels (`tool`, `skill`, `conversation`, `general`) are dropped so tool or
 *   group failures never poison a member's prompts;
 * - an autonomous run's evidence and untrusted text store nothing by themselves:
 *   the bare `autonomous` label is never trusted. A run teaches only through
 *   `verifyAutonomousAuthor`, which names the creator's origin after checking
 *   their role again; that origin is what is passed here.
 *
 * Null means the candidate is dropped.
 */
export function reachFor(author: LessonAuthor, about: LessonAbout, subject?: string | null): LessonReach | null {
  const conversation = author.scopeKey !== GLOBAL_SCOPE_KEY ? author.scopeKey : null;
  const named = subject?.trim() || "";
  switch (author.origin) {
    case "owner":
      if (about === "conversation") return conversation ? { kind: "chat", scopeKey: conversation } : null;
      if (about === "tool") return named ? { kind: "tool", scopeKey: GLOBAL_SCOPE_KEY, subject: named } : null;
      if (about === "skill") return named ? { kind: "skill", scopeKey: GLOBAL_SCOPE_KEY, subject: named } : null;
      return { kind: "global", scopeKey: GLOBAL_SCOPE_KEY };
    case "moderator":
      if (!conversation) return null;
      if (about === "speaker") return author.userId ? { kind: "member", scopeKey: conversation, subject: author.userId } : null;
      if (about === "tool") return named ? { kind: "tool", scopeKey: conversation, subject: named } : null;
      if (about === "skill") return named ? { kind: "skill", scopeKey: conversation, subject: named } : null;
      return { kind: "chat", scopeKey: conversation };
    case "member":
      if (about !== "speaker") return null;
      return conversation && author.userId ? { kind: "member", scopeKey: conversation, subject: author.userId } : null;
    default:
      return null;
  }
}

/** The origins a person can have in a conversation; `autonomous` and `untrusted` are not people. */
export type PersonOrigin = "owner" | "moderator" | "member";

const PERSON_RANK: Record<PersonOrigin, number> = { owner: 3, moderator: 2, member: 1 };

const isPerson = (origin: LearningOrigin | null | undefined): origin is PersonOrigin => origin === "owner" || origin === "moderator" || origin === "member";

/** The narrower of two origins; null when either is not a person (`autonomous`, `untrusted`, unknown). */
export function narrowerOrigin(a: LearningOrigin | null | undefined, b: LearningOrigin | null | undefined): PersonOrigin | null {
  if (!isPerson(a) || !isPerson(b)) return null;
  return PERSON_RANK[a] <= PERSON_RANK[b] ? a : b;
}

/**
 * What someone is in a conversation, from what the trusted directories say about them: an owner, someone who may
 * manage it (a `mod` grant, or their own direct chat), or a member who may talk. Null when they may not even talk
 * there (no `chat`) or are unknown. The same split a live turn uses (`callerCanManage`).
 */
export function personOriginOf(who: {
  isOwner: boolean;
  caps: ReadonlySet<string>;
  scope: { type: string; chatId: string };
  userId: string | null;
}): PersonOrigin | null {
  if (who.userId === null) return null;
  if (who.isOwner) return "owner";
  if (!who.caps.has("chat")) return null;
  return who.caps.has("mod") || (who.scope.type === "dm" && who.scope.chatId === who.userId) ? "moderator" : "member";
}

/** Looks up what a person is in a conversation right now (owner directory and access rules); null when they may not talk there. */
export type CreatorCheck = (scopeKey: string, userId: string) => Promise<PersonOrigin | null>;

/** What a finished autonomous run says about whose it was. */
export interface AutonomousAuthorship {
  scopeKey: string;
  /** The person who created the goal, job or task; null for the console or an anonymous sender. */
  creatorUserId: string | null;
  /** The creator's origin when the run was recorded. */
  creatorOrigin: LearningOrigin | null;
  /** `event`: started by text of other members or a webhook. */
  trigger: "creator" | "event";
}

/**
 * Whose evidence a finished autonomous run is, checked again now (D5):
 *
 * - a run started by an event teaches nothing;
 * - a run without a person behind it (the console, an anonymous sender) teaches nothing;
 * - the creator's role is looked up again, and the origin is the narrower of what it was when the run happened and
 *   what it is now, so an owner who lost ownership, or a moderator who lost `mod`, reaches no further than they do
 *   today, and someone who may no longer talk there reaches nowhere (null).
 *
 * The result goes to `reachFor` like the author of a live turn. It never raises authority: a run recorded as a
 * member's stays a member's however the creator's role grew since.
 */
export async function verifyAutonomousAuthor(run: AutonomousAuthorship, check: CreatorCheck): Promise<LessonAuthor | null> {
  if (run.trigger !== "creator" || run.creatorUserId === null || !isPerson(run.creatorOrigin)) return null;
  const now = await check(run.scopeKey, run.creatorUserId);
  const origin = narrowerOrigin(run.creatorOrigin, now);
  return origin ? { origin, scopeKey: run.scopeKey, userId: run.creatorUserId } : null;
}

/** Whether an origin may write a lesson of this reach at all (used when a stored proposal is approved later). */
export function mayReach(origin: LearningOrigin, kind: LessonKind, scopeKey: string): boolean {
  if (origin === "owner") return true;
  if (origin === "moderator") return scopeKey !== GLOBAL_SCOPE_KEY && kind !== "global";
  if (origin === "member") return scopeKey !== GLOBAL_SCOPE_KEY && kind === "member";
  return false;
}

/** Epoch ms of the start of the local day that holds `now`. */
export function startOfLocalDay(now: number, timeZone: string): number {
  const p = localParts(now, timeZone);
  const start = now - (p.hour * 60 + p.minute) * 60_000 - (now % 60_000);
  // On a day the clocks change, the wall-clock time since midnight is an hour off the real one.
  const q = localParts(start, timeZone);
  const drift = q.hour >= 12 ? (q.hour - 24) * 60 + q.minute : q.hour * 60 + q.minute;
  return start - drift * 60_000;
}

export interface LearningBudgetDeps {
  usage: Pick<UsageRepo, "countPurpose">;
  /** The `learningDailyTokens` runtime setting (0 = no limit). */
  limit: () => number;
  timeZone: string;
  /** Told once per local day when the budget runs out. Must not throw. */
  onExhausted?: (state: { used: number; limit: number }) => void;
  now?: () => number;
}

export class LearningBudgetExceeded extends Error {}

// Structured output can issue a second request to repair JSON.
export function budgeted(llm: LlmClient, budget: Pick<LearningBudget, "allow">): LlmClient {
  return {
    generate(params) {
      if (!budget.allow()) throw new LearningBudgetExceeded();
      return llm.generate(params);
    },
  };
}

/** Daily allowance for learning, reflection, drafting and episode summaries. */
export class LearningBudget {
  private noticedDay = "";

  constructor(private readonly deps: LearningBudgetDeps) {}

  state(now = (this.deps.now ?? Date.now)()): { used: number; limit: number; exhausted: boolean } {
    const limit = Math.max(0, this.deps.limit());
    const used = this.deps.usage.countPurpose("learning", startOfLocalDay(now, this.deps.timeZone)).tokens;
    return { used, limit, exhausted: limit > 0 && used >= limit };
  }

  /** Whether a learning call may run now; the first refusal of a day tells the owner. */
  allow(now = (this.deps.now ?? Date.now)()): boolean {
    const state = this.state(now);
    if (!state.exhausted) return true;
    const day = localDate(now, this.deps.timeZone);
    if (this.noticedDay !== day) {
      this.noticedDay = day;
      try {
        this.deps.onExhausted?.({ used: state.used, limit: state.limit });
      } catch {
        // a failed notice never blocks the turn that asked
      }
    }
    return false;
  }
}
