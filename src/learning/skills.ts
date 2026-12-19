/**
 * Skill lifecycle. A skill stays a plain `SKILL.md`; this module adds
 * what happens to it over time:
 *
 * - Creation: when an owner's finished work used five or more tool
 *   calls in one turn, without a tool error and without being corrected, and
 *   a similar task is already among that owner's episodes, the agent drafts a
 *   skill from the two (`considerEpisode`). Not after the first time. A script
 *   that work wrote in the sandbox and then ran successfully is read from the
 *   owner's workspace, screened like learned text and attached to the draft
 *   (SK-3).
 * - Refinement: a corrected or failed owner turn that read a skill may propose
 *   a revision of it (`proposeRevision`, called by the learning pass).
 * - Retirement: a skill nobody used for 90 days, or whose uses keep failing,
 *   is disabled with a notice to the owner (`retireStale`). Nothing is deleted.
 * - Every change the agent proposes, here or through the skill tools and the
 *   reflection, is written to the learning ledger with its evidence and can be
 *   approved, rejected or undone there.
 *
 * `learningMode` decides how a change lands: `auto` applies it, `confirm`
 * stores a draft for the owner, `off` stops the agent from proposing any.
 * A skill is prompt text and its scripts are files: none of this grants a
 * tool, a capability or a scope.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import type { Episode, NewEpisode } from "../db/repo/episodes";
import type { LearningEvent, LearningEvidence, LearningEventSource } from "../db/repo/learning-events";
import type { TurnOutcome } from "../db/repo/outcomes";
import type { SessionTurn } from "../db/repo/session-events";
import type { SkillDraft } from "../db/repo/skill-evolution";
import type { Skill } from "../db/repo/skills";
import { escapeHtml } from "../format/html";
import { t } from "../i18n";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { generateStructured } from "../llm/structured";
import type { LlmClient, ModelSlotName } from "../llm/types";
import { redact, type Logger } from "../logger";
import { renderStretch } from "../memory/episodes";
import { parseScopeKey } from "../scope";
import type { LearningMode } from "../settings";
import {
  isSkillFilePath, MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, MAX_SKILL_FILES_TOTAL_BYTES, type SkillFiles,
} from "../skills/files";
import { MAX_SKILL_BYTES, SkillError, type SkillManager, type SkillProposal, type SkillProposalResult } from "../skills/manager";
import type { TaskTracker } from "../util/tasks";
import { AUTONOMOUS_PENDING_CAP } from "./autonomous";
import { LedgerError, type LearningLedger } from "./ledger";
import { budgeted, LearningBudgetExceeded, screenLearnedFile, type LearningBudget } from "./safety";
import { jaccard, termsOf } from "./text";

/** Minimum tool calls a turn needs before its work may become a skill. */
export const SKILL_MIN_TOOL_CALLS = 5;
/** Skills the agent drafts by itself per day at most. */
export const AUTO_SKILLS_PER_DAY = 2;
/** A revision of one skill is proposed at most once in this long. */
export const REVISION_COOLDOWN_MS = 86_400_000;
/** Retirement: no use for this long, or this share of at least `FAILING_MIN_USES` recent uses failed. */
export const UNUSED_SKILL_MS = 90 * 86_400_000;
export const FAILING_MIN_USES = 5;
export const FAILING_SHARE = 0.6;
/** How alike two episodes must be to count as the same kind of task. */
export const SIMILAR_TASK_TEXT = 0.35;
export const SIMILAR_TASK_TOOLS = 0.5;
export const SAME_TASK_TEXT = 0.6;
const SLOT: ModelSlotName = "digest";
const DAY_MS = 86_400_000;
const DRAFT_INPUT_CHARS = 8_000;
const CATALOG_CHARS = 3_000;
/** Characters of the attached scripts shown to the drafting model (each, and together). */
const SCRIPT_PROMPT_CHARS = 3_000;
const SCRIPTS_PROMPT_CHARS = 8_000;
/** The sandbox tools whose arguments name a file the work wrote. */
const SCRIPT_WRITE_TOOLS = new Set(["sandbox_write_file", "sandbox_edit_file"]);
const DRAFT_PREFIX = "draft:";

const SkillDraftSchema = z.object({
  worthSkill: z.boolean().catch(false),
  coveredBy: z.string().trim().max(64).nullish().catch(null),
  content: z.string().max(MAX_SKILL_BYTES).nullish().catch(null),
  reason: z.string().trim().max(500).default(""),
});

export const SKILL_DRAFT_PROMPT = `You look at work a chat assistant did for its owner more than once and decide whether the method is worth keeping as a skill (a SKILL.md the assistant reads before it does that kind of task again).
The input holds the records of the similar pieces of work, the transcript of the latest one, and the catalog of the skills that already exist.
Answer with one JSON object and nothing else:
{"worthSkill":true,"coveredBy":null,"content":"---\\nname: short-kebab-case-name\\ndescription: one line saying when to use it\\n---\\n# Title\\n\\n1. First step ...","reason":"one sentence: what repeated"}
Rules:
- "worthSkill" is true only when the pieces of work follow the same multi-step method and that method would save steps or mistakes next time. Two unrelated tasks, or a task one tool call solves, are not a skill.
- When an existing skill already covers the method, set "coveredBy" to its id and "worthSkill" to false.
- "content" is a complete SKILL.md: frontmatter between --- lines with name and description, then the steps in order, the tools to call with the arguments that worked, and what to check at the end. Describe the method, not this one occasion: no names of people, no private data, no secrets, no chat text word for word.
- A skill is instruction text for how to do a task. It never states who may do something and never changes a permission.
- When the input lists scripts, they are attached to the skill as read-only files. In the steps, run each one from $TGSEEK_SKILLS_DIR/<name>/<path> with sandbox_exec (<name> is the name in the frontmatter) instead of writing its code again; do not copy the scripts into "content".
- Write the skill in the language the owner wrote in.
${UNTRUSTED_DATA_RULE}`;

type Excerpts = { untrusted?: readonly string[]; trusted?: readonly string[] };

export interface SkillLifecycleDeps {
  enabledFor?: (scopeKey: string) => boolean;
  repos: Pick<Repos, "skills" | "skillRevisions" | "episodes" | "outcomes" | "learningEvents">
    & Partial<Pick<Repos, "owners" | "sessionEvents">>;
  skills: Pick<SkillManager, "version" | "get" | "list" | "update" | "rollback" | "proposeOrApply" | "approveDraft" | "rejectDraft">;
  ledger: LearningLedger;
  llm: LlmClient;
  slotAvailable: (slot: ModelSlotName) => boolean;
  budget: Pick<LearningBudget, "allow">;
  /** The `learningMode` runtime setting. */
  mode: () => LearningMode;
  /** Whether learning from autonomous runs (`autonomousLearningEnabled`) is on. */
  autonomousEnabled?: () => boolean;
  tasks?: TaskTracker;
  scrub?: (text: string) => string;
  /** Reads a script the owner's work wrote, from the owner's sandbox workspace (`SandboxRunner.readOwnerScript`). */
  scripts?: { readOwnerScript(relPath: string, maxBytes: number): { path: string; content: string; mtimeMs: number } | null };
  log?: Pick<Logger, "debug" | "info" | "warn">;
  signal?: AbortSignal;
  now?: () => number;
}

function eventSource(input: Pick<SkillProposal, "source" | "autonomous">): LearningEventSource {
  if (input.autonomous) return "autonomous";
  return input.source === "reflection" ? "reflection" : input.source === "learning" ? "skill-lifecycle" : "tool";
}

function toolNames(episode: Pick<Episode, "tools">): Set<string> {
  return new Set(episode.tools.map((tool) => tool.name));
}

/** Earlier episodes that are the same kind of task as `episode`, most alike first. */
export function similarEpisodes(episode: Pick<Episode, "title" | "request" | "tools">, others: readonly Episode[], limit = 3): Episode[] {
  const terms = termsOf(`${episode.title} ${episode.request}`);
  const tools = toolNames(episode);
  return others
    .map((other) => ({
      other,
      text: jaccard(terms, termsOf(`${other.title} ${other.request}`)),
      tools: jaccard(tools, toolNames(other)),
    }))
    .filter((s) => s.text >= SAME_TASK_TEXT || (s.text >= SIMILAR_TASK_TEXT && s.tools >= SIMILAR_TASK_TOOLS))
    .sort((a, b) => b.text + b.tools - (a.text + a.tools))
    .slice(0, limit)
    .map((s) => s.other);
}

/** One argument of a stored tool call; the stored JSON may have been cut, so a plain field is also found by pattern. */
function argOf(args: string, key: string): string | null {
  try {
    const value: unknown = JSON.parse(args);
    if (value && typeof value === "object" && typeof (value as Record<string, unknown>)[key] === "string") return (value as Record<string, string>)[key]!;
  } catch {
    // cut at the stored length
  }
  const match = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(args);
  if (!match) return null;
  try {
    return JSON.parse(match[1]!) as string;
  } catch {
    return null;
  }
}

function exitedCleanly(result: string): boolean {
  try {
    const value = JSON.parse(result) as { exitCode?: unknown; timedOut?: unknown };
    return value.exitCode === 0 && value.timedOut !== true;
  } catch {
    return /"exitCode"\s*:\s*0\b/.test(result) && !/"timedOut"\s*:\s*true/.test(result);
  }
}

/** Programs that run the script named by their first operand. */
const INTERPRETERS = new Set([
  "sh", "bash", "dash", "zsh", "ksh", "ash", "bun", "node", "nodejs", "deno", "tsx", "python", "python3", "perl", "ruby", "php", "lua", "Rscript",
]);
/** Words that run the rest of the command line as a command of its own. */
const PREFIXES = new Set(["exec", "command", "time", "nohup", "env", "builtin"]);
/** Options of an interpreter that take the next word as their value (that word is not the script). */
const OPTION_VALUES = new Set(["-o", "-O", "-W", "-X", "--require", "-r", "--import", "--loader", "--config", "--env-file"]);
const MAX_SHELL_DEPTH = 2;

/** Splits a shell command into simple commands of plain words (quotes removed); a word that is not plain is null. */
function simpleCommands(command: string, single: boolean): (string | null)[][] {
  const commands: (string | null)[][] = [];
  let words: (string | null)[] = [];
  let word = "";
  let inWord = false;
  let plain = true;
  const endWord = () => {
    if (inWord) words.push(plain ? word : null);
    word = "";
    inWord = false;
    plain = true;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return commands;
      word += command.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === "\"") {
      let j = i + 1;
      for (; j < command.length && command[j] !== "\""; j++) {
        if (command[j] === "\\" && j + 1 < command.length) j++;
        if (command[j] === "$" || command[j] === "`") plain = false;
      }
      if (j >= command.length) return commands;
      word += command.slice(i + 1, j).replace(/\\(.)/g, "$1");
      inWord = true;
      i = j;
    } else if (c === "\\" && i + 1 < command.length) {
      if (command[i + 1] !== "\n") word += command[i + 1];
      inWord = true;
      i++;
    } else if (c === "$" && command[i + 1] === "(") {
      if (single) return [];
      endCommand();
      i++;
    } else if (c === "&" && word.endsWith(">") && /\d/.test(command[i + 1] ?? "")) {
      word += c;
    } else if (";&|()`\n".includes(c)) {
      if (single) return [];
      endCommand();
    } else if (c === " " || c === "\t") {
      endWord();
    } else {
      if (c === "$" || c === "*" || c === "?" || c === "~" || c === "[") plain = false;
      word += c;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

/** Updates normalized `cwd` segments in place for `cd target`; false when `target` leaves the workspace. */
function applyCdSegments(cwd: string[], target: string): boolean {
  if (target.startsWith("/") || target.startsWith("@")) return false;
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!cwd.length) return false;
      cwd.pop();
    } else cwd.push(part);
  }
  return true;
}

/** Resolves `target` relative to `cwd` segments without mutating `cwd`, or null when it leaves the workspace. */
function resolveFromCwd(cwd: readonly string[] | null, target: string): string | null {
  if (cwd === null || target.startsWith("/") || target.startsWith("@")) return null;
  let depth = cwd.length;
  const tail: string[] = [];
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (tail.length > 0) tail.pop();
      else if (depth > 0) depth--;
      else return null;
    } else tail.push(part);
  }
  if (depth === 0) return tail.join("/");
  const prefix = depth === cwd.length ? cwd.join("/") : cwd.slice(0, depth).join("/");
  return tail.length ? `${prefix}/${tail.join("/")}` : prefix;
}

/**
 * The workspace paths a shell command executes as programs or scripts: `./x` or `dir/x` run directly, the first
 * operand of an interpreter (`sh x`, `python3 x`, `bun run x`), `source x` / `. x`, and the same inside `sh -c '…'`.
 * Files a command only reads (`cat x`, `grep … x`, a data operand such as `sh tidy.sh data.csv`) are not executed.
 * `cd` into a plain relative directory is followed; after any other `cd` nothing more is matched.
 */
export function executedPaths(command: string, depth = 0, single = false): Set<string> {
  const out = new Set<string>();
  let cwd: string[] | null = [];
  const add = (target: string | null) => {
    if (target === null || cwd === null) return;
    const rel = resolveFromCwd(cwd, target);
    if (rel) out.add(rel);
  };
  for (const all of simpleCommands(command, single)) {
    // Redirections and their targets are not words of the command.
    const words: (string | null)[] = [];
    for (let i = 0; i < all.length; i++) {
      const w = all[i] ?? null;
      if (w !== null && /^\d*(?:>>?|<<?|>&|<&|&>>?)$/.test(w)) {
        i++;
        continue;
      }
      if (w !== null && /^\d*(?:>>?|<<?|&>>?)./.test(w)) continue;
      words.push(w);
    }
    let i = 0;
    for (;;) {
      const w = words[i];
      if (w === undefined || w === null) break;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || PREFIXES.has(w) || (w.startsWith("-") && i > 0 && PREFIXES.has(words[i - 1] ?? ""))) i++;
      else if ((w === "timeout" || w === "nice") && words[i + 1] !== undefined) {
        i++;
        while (words[i]?.startsWith("-")) i += words[i] === "-n" ? 2 : 1;
        if (w === "timeout") i++;
      } else break;
    }
    const program = words[i];
    if (program === undefined || program === null) continue;
    const name = program.split("/").at(-1)!;
    if (program === "cd") {
      const to = words[i + 1];
      if (typeof to !== "string" || cwd === null || !applyCdSegments(cwd, to)) cwd = null;
      continue;
    }
    if (program.includes("/")) {
      add(program);
      continue;
    }
    if (program === "source" || program === ".") {
      add(words[i + 1] ?? null);
      continue;
    }
    if (!INTERPRETERS.has(name) && !/^python3(?:\.\d+)?$/.test(name)) continue;
    const shell = ["sh", "bash", "dash", "zsh", "ksh", "ash"].includes(name);
    for (let j = i + 1; j < words.length; j++) {
      const arg = words[j];
      if (arg === null || arg === undefined) break;
      if (arg === "-c" || arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") {
        // Inline code: a shell's is a command of its own, another interpreter's is not a file.
        const code = words[j + 1];
        if (shell && arg === "-c" && typeof code === "string" && depth < MAX_SHELL_DEPTH) for (const p of executedPaths(code, depth + 1, single)) add(p);
        break;
      }
      if (arg === "-m" || arg === "-") break;
      if (OPTION_VALUES.has(arg)) {
        j++;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if ((name === "bun" || name === "deno") && (arg === "run" || arg === "x")) {
        if (arg === "x") break;
        continue;
      }
      add(arg);
      break;
    }
  }
  return out;
}

/** Extensions recognised as script or code files when written inside a `sandbox_exec` command. */
const SCRIPT_EXTENSIONS = new Set([
  ".sh", ".bash", ".zsh", ".dash", ".ksh",
  ".py", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts",
  ".rb", ".pl", ".php", ".lua", ".awk", ".jq", ".r",
]);
/** Shell commands whose stdout redirection (`>` / `>>`) writes script text rather than command logs. */
const WRITE_REDIRECT_PROGRAMS = new Set(["cat", "printf", "echo", "sed", "base64", "tr", "awk", "head", "tail"]);

function isPlausibleScriptPath(rel: string): boolean {
  if (!skillPathOf(rel)) return false;
  const base = rel.split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  // Script extension, or an extensionless executable name (which still must be executed to be returned).
  if (dot < 0) return true;
  if (dot === 0) return false;
  return SCRIPT_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

/** Strips heredoc bodies from a shell command so body contents are not mistaken for commands or redirections. */
function stripHeredocs(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  const pending: Array<{ delim: string; stripTabs: boolean }> = [];
  const arithParens: number[] = [];
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (pending.length > 0) {
      const current = pending[0]!;
      const candidate = current.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === current.delim) pending.shift();
      continue;
    }
    kept.push(line);
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (arithParens.length > 0) {
        if (c === "$" && line[i + 1] === "(" && line[i + 2] === "(") {
          arithParens.push(0);
          i += 2;
        } else if (c === "(") {
          arithParens[arithParens.length - 1]!++;
        } else if (c === ")") {
          const top = arithParens[arithParens.length - 1]!;
          if (top > 0) {
            arithParens[arithParens.length - 1] = top - 1;
          } else if (line[i + 1] === ")") {
            arithParens.pop();
            i++;
          } else {
            arithParens.pop();
          }
        }
        continue;
      }
      if (c === "'") {
        const close = line.indexOf("'", i + 1);
        if (close < 0) break;
        i = close;
      } else if (c === "\"") {
        let j = i + 1;
        for (; j < line.length && line[j] !== "\""; j++) if (line[j] === "\\" && j + 1 < line.length) j++;
        if (j >= line.length) break;
        i = j;
      } else if (c === "\\" && i + 1 < line.length) {
        i++;
      } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
        break;
      } else if (c === "$" && line[i + 1] === "(" && line[i + 2] === "(") {
        arithParens.push(0);
        i += 2;
      } else if (c === "(" && line[i + 1] === "(") {
        arithParens.push(0);
        i++;
      } else if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        let j = i + 2;
        const stripTabs = line[j] === "-";
        if (stripTabs) j++;
        while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
        let delim = "";
        while (j < line.length && !/[\s;&|<>()]/.test(line[j]!)) {
          const ch = line[j]!;
          if (ch === "'" || ch === "\"") {
            const close = line.indexOf(ch, j + 1);
            if (close < 0) { delim = ""; break; }
            delim += line.slice(j + 1, close);
            j = close + 1;
          } else if (ch === "\\" && j + 1 < line.length) {
            delim += line[j + 1]!;
            j += 2;
          } else {
            delim += ch;
            j++;
          }
        }
        if (delim) pending.push({ delim, stripTabs });
        i = j - 1;
      }
    }
  }
  return kept.join("\n");
}

interface ParsedWriteCommand {
  words: (string | null)[];
  outRedirects: (string | null)[];
}

/** Splits a heredoc-stripped shell string into simple commands with stdout redirections separated cleanly. */
function tokenizeForWrites(command: string): ParsedWriteCommand[] {
  const out: ParsedWriteCommand[] = [];
  let words: (string | null)[] = [];
  let outRedirects: (string | null)[] = [];
  let pendingRedirect: "out" | "other" | null = null;
  let word = "";
  let inWord = false;
  let plain = true;
  const endWord = () => {
    if (!inWord) return;
    const value = plain ? word : null;
    if (pendingRedirect === "out") outRedirects.push(value);
    else if (pendingRedirect === null) words.push(value);
    pendingRedirect = null;
    word = "";
    inWord = false;
    plain = true;
  };
  const endCommand = () => {
    endWord();
    pendingRedirect = null;
    if (words.length || outRedirects.length) out.push({ words, outRedirects });
    words = [];
    outRedirects = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) break;
      word += command.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === "\"") {
      let j = i + 1;
      for (; j < command.length && command[j] !== "\""; j++) {
        if (command[j] === "\\" && j + 1 < command.length) j++;
        if (command[j] === "$" || command[j] === "`") plain = false;
      }
      if (j >= command.length) break;
      word += command.slice(i + 1, j).replace(/\\(.)/g, "$1");
      inWord = true;
      i = j;
    } else if (c === "\\" && i + 1 < command.length) {
      if (command[i + 1] !== "\n") {
        word += command[i + 1];
        inWord = true;
      }
      i++;
    } else if (c === "#" && !inWord) {
      const nl = command.indexOf("\n", i + 1);
      if (nl < 0) break;
      i = nl - 1;
    } else if (c === ">" || c === "<") {
      let fd = "";
      if (inWord && plain && /^(?:\d+|&)$/.test(word)) {
        fd = word;
        word = "";
        inWord = false;
        plain = true;
      } else {
        endWord();
      }
      if (c === ">") {
        if (command[i + 1] === "&") {
          i++;
          pendingRedirect = "other";
        } else {
          if (command[i + 1] === ">") i++;
          pendingRedirect = fd === "" || fd === "1" || fd === "&" ? "out" : "other";
        }
      } else {
        if (command[i + 1] === "<") {
          i++;
          if (command[i + 1] === "<" || command[i + 1] === "-") i++;
        } else if (command[i + 1] === "&") {
          i++;
        }
        pendingRedirect = "other";
      }
    } else if (c === "&" && command[i + 1] === ">") {
      endWord();
      word = "&";
      inWord = true;
      plain = true;
    } else if (c === "$" && command[i + 1] === "(") {
      endCommand();
      i++;
    } else if (";&|()`\n".includes(c)) {
      endCommand();
    } else if (c === " " || c === "\t") {
      endWord();
    } else {
      if (c === "$" || c === "*" || c === "?" || c === "~" || c === "[") plain = false;
      word += c;
      inWord = true;
    }
  }
  endCommand();
  return out;
}

/** Splits a heredoc-stripped command on top-level `\n`, `;`, `&&`; null when any unsafe operator (`||`, subshell, backtick, `$(`, background `&`) appears. */
function splitTopLevelSteps(stripped: string): string[] | null {
  const steps: string[] = [];
  let start = 0;
  let inWord = false;
  const push = (end: number) => {
    const piece = stripped.slice(start, end).trim();
    if (piece) steps.push(piece);
  };
  for (let i = 0; i < stripped.length; i++) {
    const c = stripped[i]!;
    if (c === "'") {
      const close = stripped.indexOf("'", i + 1);
      if (close < 0) return null;
      inWord = true;
      i = close;
    } else if (c === "\"") {
      let j = i + 1;
      for (; j < stripped.length && stripped[j] !== "\""; j++) {
        if (stripped[j] === "\\" && j + 1 < stripped.length) j++;
        else if (stripped[j] === "`" || (stripped[j] === "$" && stripped[j + 1] === "(")) return null;
      }
      if (j >= stripped.length) return null;
      inWord = true;
      i = j;
    } else if (c === "\\" && i + 1 < stripped.length) {
      inWord = true;
      i++;
    } else if (c === "#" && !inWord) {
      const nl = stripped.indexOf("\n", i + 1);
      if (nl < 0) {
        push(i);
        return steps;
      }
      push(i);
      start = nl + 1;
      i = nl;
    } else if (c === "(" || c === ")" || c === "`" || (c === "$" && stripped[i + 1] === "(")) {
      return null;
    } else if (c === "|" && stripped[i + 1] === "|") {
      return null;
    } else if (c === "&") {
      const prev = stripped[i - 1] ?? "";
      const next = stripped[i + 1] ?? "";
      if (next === "&") {
        push(i);
        i++;
        start = i + 1;
        inWord = false;
      } else if (prev === ">" || prev === "<" || next === ">") {
        inWord = true;
      } else {
        return null;
      }
    } else if (c === ";" || c === "\n") {
      push(i);
      start = i + 1;
      inWord = false;
    } else if (c === " " || c === "\t") {
      inWord = false;
    } else {
      inWord = true;
    }
  }
  push(stripped.length);
  return steps;
}

function inspectWriteCommand(
  cmd: ParsedWriteCommand,
  cwd: string[] | null,
): { written: string[]; invalidated: string[]; nextCwd: string[] | null; isSetup: boolean; isPipeSource: boolean } {
  const { words, outRedirects } = cmd;
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined || w === null) break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || PREFIXES.has(w) || (w.startsWith("-") && i > 0 && PREFIXES.has(words[i - 1] ?? ""))) i++;
    else if ((w === "timeout" || w === "nice") && words[i + 1] !== undefined) {
      i++;
      while (words[i]?.startsWith("-")) i += words[i] === "-n" ? 2 : 1;
      if (w === "timeout") i++;
    } else break;
  }
  const program = words[i];
  const name = typeof program === "string" ? program.split("/").at(-1)! : null;
  const resolve = (raw: string | null | undefined) => (typeof raw === "string" ? resolveFromCwd(cwd, raw) : null);
  const written: string[] = [];
  const invalidated: string[] = [];

  if (program === "cd") {
    const to = words[i + 1];
    const ok = typeof to === "string" && cwd !== null && applyCdSegments(cwd, to);
    return { written, invalidated, nextCwd: ok ? cwd : null, isSetup: ok, isPipeSource: false };
  }

  for (const target of outRedirects) {
    const rel = resolve(target);
    if (!rel) continue;
    if (name === null || WRITE_REDIRECT_PROGRAMS.has(name)) written.push(rel);
    else invalidated.push(rel);
  }

  if (name === "mkdir" || name === "chmod") {
    return { written, invalidated, nextCwd: cwd, isSetup: outRedirects.length === 0, isPipeSource: false };
  }

  const operands = (optionValues: ReadonlySet<string> = new Set()): (string | null)[] => {
    const list: (string | null)[] = [];
    let afterDash = false;
    for (let j = i + 1; j < words.length; j++) {
      const arg = words[j] ?? null;
      if (!afterDash && arg === "--") { afterDash = true; continue; }
      if (!afterDash && arg !== null && optionValues.has(arg)) { j++; continue; }
      if (!afterDash && arg !== null && arg.startsWith("-") && arg !== "-") continue;
      list.push(arg);
    }
    return list;
  };

  if (name === "tee") {
    for (const arg of operands()) {
      if (arg === "-") continue;
      const rel = resolve(arg);
      if (rel) written.push(rel);
    }
  } else if (name === "cp" || name === "mv") {
    const args = operands(new Set(["-t", "--target-directory", "-S", "--suffix"]));
    if (args.length >= 2) {
      const dst = resolve(args[args.length - 1]);
      if (dst) written.push(dst);
      if (name === "mv") {
        for (const src of args.slice(0, -1)) {
          const rel = resolve(src);
          if (rel) invalidated.push(rel);
        }
      }
    }
  } else if (name === "sed") {
    let inPlace = false;
    let hasExprFlag = false;
    const args: (string | null)[] = [];
    let afterDash = false;
    for (let j = i + 1; j < words.length; j++) {
      const arg = words[j] ?? null;
      if (!afterDash && arg === "--") { afterDash = true; continue; }
      if (!afterDash && arg !== null && (arg === "-e" || arg === "-f" || arg === "--expression" || arg === "--file")) {
        hasExprFlag = true;
        j++;
        continue;
      }
      if (!afterDash && arg !== null && (arg === "-i" || arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place="))) {
        inPlace = true;
        continue;
      }
      if (!afterDash && arg !== null && arg.startsWith("-")) continue;
      args.push(arg);
    }
    if (inPlace) {
      const targets = hasExprFlag ? args : args.slice(1);
      for (const target of targets) {
        const rel = resolve(target);
        if (rel) written.push(rel);
      }
    }
  } else if (name === "rm") {
    for (const arg of operands()) {
      const rel = resolve(arg);
      if (rel) invalidated.push(rel);
    }
  }

  return {
    written,
    invalidated,
    nextCwd: cwd,
    isSetup: false,
    isPipeSource: name !== null && WRITE_REDIRECT_PROGRAMS.has(name) && outRedirects.length === 0,
  };
}

function analyzeExecCommand(command: string, clean: boolean): { written: Set<string>; invalidated: Set<string>; ran: Set<string> } {
  const stripped = stripHeredocs(command);
  const written = new Set<string>();
  const invalidated = new Set<string>();
  const ran = new Set<string>();

  let scanCwd: string[] | null = [];
  for (const cmd of tokenizeForWrites(stripped)) {
    const info = inspectWriteCommand(cmd, scanCwd);
    scanCwd = info.nextCwd;
    for (const p of info.written) written.add(p);
    for (const p of info.invalidated) invalidated.add(p);
  }
  if (!clean) return { written, invalidated, ran };

  // Single direct invocation: its exit code 0 attests directly to the executed path.
  const direct = executedPaths(stripped, 0, true);
  if (direct.size > 0) {
    for (const p of direct) if (!written.has(p) && !invalidated.has(p)) ran.add(p);
    return { written, invalidated, ran };
  }

  // Safe write-and-run sequence (`cat > fetch.sh <<'EOF' ... EOF\nsh fetch.sh`): every step before the final one is
  // strictly a script write or setup (`mkdir`, `chmod`, `cd`), and the final step is one direct execution whose exit
  // code 0 is the shell's own exit code. Unsafe compounds (`||`, `|`, subshells, `; true`) stay rejected (AL-26).
  const steps = splitTopLevelSteps(stripped);
  if (!steps || steps.length < 2) return { written, invalidated, ran };
  let cwd: string[] | null = [];
  const preWritten = new Set<string>();
  for (const step of steps.slice(0, -1)) {
    const cmds = tokenizeForWrites(step);
    if (cmds.length === 0 || cwd === null) return { written, invalidated, ran };
    let stepWroteScript = false;
    let stepAllSetup = true;
    let stepAllowed = true;
    for (const cmd of cmds) {
      const info = inspectWriteCommand(cmd, cwd);
      cwd = info.nextCwd;
      const plausible = info.written.filter(isPlausibleScriptPath);
      if (plausible.length > 0) {
        stepWroteScript = true;
        stepAllSetup = false;
        for (const p of plausible) preWritten.add(p);
      } else if (info.isSetup) {
        // allowed setup (`mkdir`, `chmod`, `cd <rel>`)
      } else if (cmds.length > 1 && info.isPipeSource) {
        // source stage of a write pipeline such as `printf '...' | tee fetch.sh`
        stepAllSetup = false;
      } else {
        stepAllowed = false;
        break;
      }
    }
    if (!stepAllowed || cwd === null || (!stepWroteScript && !stepAllSetup)) return { written, invalidated, ran };
  }
  if (preWritten.size === 0 || cwd === null) return { written, invalidated, ran };

  const finalStep = steps[steps.length - 1]!;
  const finalExecuted = executedPaths(finalStep, 0, true);
  if (finalExecuted.size === 0) return { written, invalidated, ran };
  const finalWrites = new Set<string>();
  for (const cmd of tokenizeForWrites(finalStep)) {
    const info = inspectWriteCommand(cmd, cwd);
    for (const p of [...info.written, ...info.invalidated]) finalWrites.add(p);
  }
  for (const p of finalExecuted) {
    const rel = resolveFromCwd(cwd, p);
    if (rel && !finalWrites.has(rel)) ran.add(rel);
  }
  return { written, invalidated, ran };
}

/** A script the turn wrote and then ran successfully, and when that run ended. */
export interface TestedScript {
  path: string;
  ranAt: number;
}

/**
 * The workspace files one turn wrote (with `sandbox_write_file` / `sandbox_edit_file` or a script-writing
 * `sandbox_exec` command such as a heredoc, `tee`, `printf >`, `echo >`, `cp`, `sed >`) and afterwards executed with
 * a `sandbox_exec` that exited with status 0 (SK-3), in the order they were first written. A file counts only as the
 * version that ran: writing or editing it again after its last successful run, without another one, leaves it out.
 * Executed means run as a program or script (`executedPaths`), with exactly the written path. Paths of the external
 * mount are not workspace files and are left out.
 */
export function scriptsWrittenAndRun(turn: SessionTurn): TestedScript[] {
  const state = new Map<string, { ranAt: number | null }>();
  let pending: { name: string | null; args: string } | null = null;
  for (const event of turn.events) {
    if (event.kind === "tool_call") {
      pending = { name: event.toolName, args: event.content };
      continue;
    }
    if (event.kind !== "tool_result") continue;
    const name = event.toolName ?? pending?.name ?? null;
    const args = pending?.args ?? "";
    pending = null;
    if (!name) continue;
    if (SCRIPT_WRITE_TOOLS.has(name)) {
      const raw = argOf(args, "path")?.trim();
      const rel = raw ? resolveFromCwd([], raw) : null;
      if (!rel) continue;
      // Even a failed write may have changed the file: whatever ran before is no longer what is there.
      const entry = state.get(rel);
      if (entry) entry.ranAt = null;
      else if (event.meta.isError !== true) state.set(rel, { ranAt: null });
    } else if (name === "sandbox_exec") {
      const command = argOf(args, "command")?.trim() ?? "";
      if (!command) continue;
      const clean = event.meta.isError !== true && exitedCleanly(event.content);
      const analysis = analyzeExecCommand(command, clean);
      // Any script modified or removed by a shell command invalidates a prior run even when the command fails.
      for (const rel of [...analysis.written, ...analysis.invalidated]) {
        const entry = state.get(rel);
        if (entry) entry.ranAt = null;
      }
      if (!clean) continue;
      for (const rel of analysis.written) {
        if (!state.has(rel) && isPlausibleScriptPath(rel)) state.set(rel, { ranAt: null });
      }
      for (const [path, entry] of state) if (analysis.ran.has(path)) entry.ranAt = event.createdAt;
    }
  }
  return [...state].flatMap(([path, { ranAt }]) => (ranAt === null ? [] : [{ path, ranAt }]));
}

/** Whether a lane belongs to autonomous work (scheduled job, goal wakeup or background task). */
function isAutonomousLane(laneKey: string): boolean {
  return laneKey.startsWith("job:") || laneKey.startsWith("goal:") || laneKey.startsWith("bg:");
}

/** Whether a turn outcome proves an autonomous run was created by this owner (never event-triggered or non-owner). */
function isOwnerAutonomousOutcome(o: TurnOutcome, callerId: string): boolean {
  if (o.origin === "untrusted" || o.origin === "member" || o.origin === "moderator") return false;
  if (o.origin === "owner") return (o.creatorUserId ?? o.callerId) === callerId;
  return o.origin === "autonomous" && o.runKind !== "live" && o.creatorOrigin === "owner" && o.creatorUserId === callerId;
}

/** Slack for file systems whose modification times are coarser than the clock. */
const MTIME_SLACK_MS = 2_000;

/** The path a workspace script gets in the skill: its own when that is a valid skill path, else its file name. */
function skillPathOf(workspacePath: string): string | null {
  if (isSkillFilePath(workspacePath)) return workspacePath;
  const name = workspacePath.split("/").at(-1) ?? "";
  return isSkillFilePath(name) ? name : null;
}

export class SkillLifecycle {
  /** Drafts being resolved through the ledger right now: their resolution is not settled a second time. */
  private readonly resolving = new Map<string, { previousRevisionId: number | null; revisionId: number | null } | null>();
  /** Set while the ledger's own undo rolls a skill back, so `onRollback` leaves that entry to it. */
  private undoing = false;

  constructor(private readonly deps: SkillLifecycleDeps) {
    deps.ledger.registerKind("skill", {
      apply: (event) => this.applyPending(event),
      undo: (event) => this.undo(event),
      reject: (event) => this.rejectPending(event),
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private scrub(text: string): string {
    const once = redact(text);
    return this.deps.scrub ? this.deps.scrub(once) : once;
  }

  /** How agent-written changes land right now; null while skill learning is off. */
  private mode(): "auto" | "confirm" | null {
    const mode = this.deps.mode();
    return mode === "off" ? null : mode;
  }

  /** The proposed script files that pass the screening of learned text; the others are left out. */
  private screenFiles(files: SkillFiles, context: Excerpts = {}): SkillFiles {
    const kept: SkillFiles = {};
    for (const [path, content] of Object.entries(files)) {
      if (!isSkillFilePath(path)) continue;
      const screened = screenLearnedFile(content, { maxBytes: MAX_SKILL_FILE_BYTES, scrub: this.deps.scrub, ...context });
      if (screened.ok) kept[path] = content;
      else this.deps.log?.info("skill script was refused", { path, reason: screened.reason });
    }
    return kept;
  }

  /**
   * The scripts one turn of the owner's work wrote and ran successfully, read from the owner's workspace and screened
   * (SK-3): only the version that ran (a file changed after that run is left out), and not a file that carries a
   * secret, that redaction would change, that reads as an instruction to the agent or that was copied from what
   * another tool returned. `context` adds the other turns of the work, whose tool results also count as copied text.
   */
  collectScripts(turn: SessionTurn, context: readonly SessionTurn[] = []): SkillFiles {
    const reader = this.deps.scripts;
    if (!reader) return {};
    const untrusted: string[] = [];
    const trusted: string[] = [];
    for (const each of [turn, ...context]) {
      for (const event of each.events) {
        if (event.kind === "user") trusted.push(event.content);
        // What the sandbox printed is the work's own; what other tools returned (pages, files, answers) is not.
        if (event.kind === "tool_result" && !(event.toolName ?? "").startsWith("sandbox_")) untrusted.push(event.content);
      }
    }
    const candidates: SkillFiles = {};
    let total = 0;
    for (const { path: workspacePath, ranAt } of scriptsWrittenAndRun(turn)) {
      if (Object.keys(candidates).length >= MAX_SKILL_FILES) break;
      const target = skillPathOf(workspacePath);
      if (!target || Object.hasOwn(candidates, target)) continue;
      let file: { content: string; mtimeMs: number } | null = null;
      try {
        file = reader.readOwnerScript(workspacePath, MAX_SKILL_FILE_BYTES);
      } catch (err) {
        this.deps.log?.debug("skill script could not be read", { path: workspacePath, err });
      }
      if (!file) continue;
      if (file.mtimeMs > ranAt + MTIME_SLACK_MS) {
        this.deps.log?.info("skill script changed after it ran; not attached", { path: workspacePath });
        continue;
      }
      const bytes = Buffer.byteLength(file.content, "utf8");
      if (total + bytes > MAX_SKILL_FILES_TOTAL_BYTES) continue;
      candidates[target] = file.content;
      total += bytes;
    }
    return this.screenFiles(candidates, { untrusted, trusted });
  }

  // ---- ledger ----------------------------------------------------------------

  /** `SkillManager.onProposal`: every change the agent proposed gets its ledger entry. */
  onProposal(input: SkillProposal, result: SkillProposalResult): void {
    const reason = (input.reason ?? "").trim();
    const evidence: LearningEvidence = { ...(input.evidence ?? {}), ...(reason ? { reason } : {}) };
    const base = {
      kind: "skill" as const, scopeKey: "global", origin: "owner" as const, originUserId: input.ownerId ?? null,
      source: eventSource(input), evidence,
    };
    if (!result.applied) {
      const { draft } = result;
      // The skill tools send the draft with their own buttons; everything else is announced by the ledger.
      this.deps.ledger.record({
        ...base, action: draft.action === "create" ? "create" : "update", status: "pending", targetId: `${DRAFT_PREFIX}${draft.id}`,
        summary: `${draft.skillId}${reason ? `: ${reason}` : ""}`, after: { draftId: draft.id, skillId: draft.skillId },
      }, { silent: input.silent === true });
      return;
    }
    // Saving the text a skill already has is not a change.
    if (result.action === "update" && result.previousRevisionId !== null && result.previousRevisionId === result.revisionId) return;
    const event = this.deps.ledger.record({
      ...base, action: result.action, status: "applied", targetId: result.skill.id,
      summary: `${result.skill.id}${reason ? `: ${reason}` : ` (${result.skill.name})`}`,
      before: result.action === "update" ? { skillId: result.skill.id, revisionId: result.previousRevisionId } : null,
      after: { skillId: result.skill.id, revisionId: result.revisionId, version: this.deps.skills.version(result.skill.id) },
    });
    if (input.silent) return;
    const created = result.action === "create";
    const key = reason
      ? created ? "learning.skill.createdBecause" : "learning.skill.revisedBecause"
      : created ? "learning.skill.created" : "learning.skill.revised";
    const params = { id: escapeHtml(result.skill.id), name: escapeHtml(result.skill.name), reason: escapeHtml(reason) };
    void this.deps.ledger.notice((locale) => t(locale, key, params), event.id);
  }

  /** `SkillManager.onDraftResolved`: a draft approved or rejected on the Skills page or with the skill buttons. */
  onDraftResolved(draft: SkillDraft, status: "approved" | "rejected", applied?: { previousRevisionId: number | null; revisionId: number | null }): void {
    if (this.resolving.has(draft.id)) {
      this.resolving.set(draft.id, applied ?? null);
      return;
    }
    const event = this.deps.repos.learningEvents.latestFor("skill", `${DRAFT_PREFIX}${draft.id}`, "pending");
    if (!event) return;
    this.deps.repos.learningEvents.resolve(event.id, "pending", status === "approved" ? "applied" : "rejected", "admin", {
      ...(status === "approved"
        ? { targetId: draft.skillId, after: { skillId: draft.skillId, version: this.deps.skills.version(draft.skillId), revisionId: applied?.revisionId ?? null, previousRevisionId: applied?.previousRevisionId ?? null } }
        : {}),
      at: this.now(),
    });
  }

  private draftIdOf(event: LearningEvent): string | null {
    const id = event.after?.draftId;
    return typeof id === "string" && id ? id : null;
  }

  private applyPending(event: LearningEvent): { targetId: string; after: Record<string, unknown> } {
    const skillId = typeof event.after?.skillId === "string" ? event.after.skillId : "";
    if (event.action === "disable") {
      this.checkVersion(skillId, event);
      this.deps.skills.update(skillId, { enabled: false });
      return { targetId: skillId, after: { skillId, enabled: false, version: this.deps.skills.version(skillId) } };
    }
    const draftId = this.draftIdOf(event);
    if (!draftId) throw new LedgerError("this entry names no draft", "FAILED");
    this.resolving.set(draftId, null);
    try {
      const { skill, revisionId } = this.deps.skills.approveDraft(draftId);
      const previousRevisionId = this.resolving.get(draftId)?.previousRevisionId ?? null;
      return { targetId: skill.id, after: { skillId: skill.id, revisionId, previousRevisionId, version: this.deps.skills.version(skill.id) } };
    } catch (err) {
      if (err instanceof SkillError) throw new LedgerError(err.msg ?? err.message, "FAILED", err.status, { cause: err });
      throw err;
    } finally {
      this.resolving.delete(draftId);
    }
  }

  private rejectPending(event: LearningEvent): void {
    const draftId = this.draftIdOf(event);
    if (!draftId) return;
    this.resolving.set(draftId, null);
    try {
      this.deps.skills.rejectDraft(draftId);
    } catch (err) {
      // A draft that is gone or was resolved elsewhere needs no rejection.
      if (!(err instanceof SkillError) || (err.code !== "SKILL_DRAFT_NOT_FOUND" && err.code !== "SKILL_DRAFT_RESOLVED")) throw err;
    } finally {
      this.resolving.delete(draftId);
    }
  }

  /**
   * `SkillManager.onRollback`: a revision taken back on the Skills page or with the revert button is the same as
   * undoing its ledger entry, so the entry says so. The ledger's own undo settles its entry itself.
   */
  onRollback(skillId: string, revisionId: number): void {
    if (this.undoing) return;
    const event = this.deps.repos.learningEvents.latestFor("skill", skillId, "applied");
    if (!event || event.action !== "update") return;
    if (Number(event.before?.revisionId ?? event.after?.previousRevisionId) !== revisionId) return;
    this.deps.repos.learningEvents.resolve(event.id, "applied", "undone", "admin", { at: this.now() });
  }

  private checkVersion(id: string, event: LearningEvent): void {
    const expected = event.after;
    if (expected && Object.hasOwn(expected, "version")) {
      if (typeof expected.version === "string" && expected.version === this.deps.skills.version(id)) return;
    } else if (this.deps.skills.get(id) && (expected?.revisionId == null || expected.revisionId === this.deps.repos.skillRevisions.latest(id)?.id)) {
      return;
    }
    throw new LedgerError("the skill was changed or deleted", "FAILED");
  }

  /** Takes a skill change back: a new skill is disabled, a changed one returns to its earlier text, a disabled one is enabled. */
  private undo(event: LearningEvent): void {
    const skillId = typeof event.after?.skillId === "string" ? event.after.skillId : event.targetId ?? "";
    this.checkVersion(skillId, event);
    try {
      if (event.action === "create") {
        this.deps.skills.update(skillId, { enabled: false });
      } else if (event.action === "update") {
        const revisionId = Number(event.before?.revisionId ?? event.after?.previousRevisionId);
        if (!Number.isSafeInteger(revisionId) || revisionId <= 0) throw new LedgerError("the earlier version is not known", "FAILED");
        this.undoing = true;
        try {
          this.deps.skills.rollback(skillId, revisionId);
        } finally {
          this.undoing = false;
        }
      } else if (event.action === "disable") {
        this.deps.skills.update(skillId, { enabled: true });
      } else {
        throw new LedgerError(`a skill ${event.action} cannot be undone`, "UNSUPPORTED", 501);
      }
    } catch (err) {
      if (err instanceof SkillError) throw new LedgerError(err.msg ?? err.message, "FAILED", err.status, { cause: err });
      throw err;
    }
  }

  /**
   * A skill change the agent wrote without being asked (the learning pass, the
   * reflection, repeated work). Null while skill learning is off or the text
   * was refused; the owner is told through the ledger (`onProposal`).
   */
  propose(
    input: Omit<SkillProposal, "mode" | "source" | "silent">, source: "learning" | "reflection" = "learning", opts: Excerpts & { confirmOnly?: boolean } = {},
  ): SkillProposalResult | null {
    const configured = this.mode();
    if (!configured) return null;
    // Autonomous work waits for a person whatever the mode says (`off` still stops it).
    const mode = opts.confirmOnly ? "confirm" : configured;
    if (input.content !== undefined && !screenLearnedFile(input.content, { maxBytes: MAX_SKILL_BYTES, scrub: this.deps.scrub, ...opts }).ok) {
      this.deps.log?.info("skill text failed screening", { skill: input.skillId });
      return null;
    }
    // Model-proposed scripts pass the screening of learned text; one that fails it is not attached.
    const files = input.files !== undefined ? this.screenFiles(input.files, opts) : undefined;
    return this.deps.skills.proposeOrApply({ ...input, ...(files !== undefined ? { files } : {}), reason: this.scrub(input.reason ?? ""), source, mode });
  }

  // ---- refinement --------------------------------------------------------------

  /** A corrected or failed owner turn that read the skill proposes its revision. At most one per skill and day. */
  proposeRevision(
    input: Excerpts & { skillId: string; content: string; reason?: string; evidence?: LearningEvidence; ownerId?: string | null; autonomous?: boolean },
  ): SkillProposalResult | null {
    const skill = this.deps.skills.get(input.skillId);
    if (!skill || skill.content === input.content) return null;
    // A draft that waits for the owner is filed under its draft id, so the skill is looked up in the entry itself.
    const recent = this.deps.repos.learningEvents
      .list({ kind: "skill", since: this.now() - REVISION_COOLDOWN_MS + 1, limit: 200 })
      .some((event) => event.source !== "tool" && (event.targetId === input.skillId || event.after?.skillId === input.skillId));
    if (recent) return null;
    const { reason: _reason, ...evidence } = input.evidence ?? {};
    return this.propose(
      { skillId: input.skillId, content: input.content, reason: input.reason, evidence, ownerId: input.ownerId, expect: "update", ...(input.autonomous ? { autonomous: true } : {}) },
      "learning", { confirmOnly: input.autonomous === true, trusted: input.trusted, untrusted: input.untrusted },
    );
  }

  // ---- creation ----------------------------------------------------------

  /** Queues the check for a freshly written episode. Never throws. */
  onEpisode(episode: NewEpisode & { id: number }, turns: readonly SessionTurn[]): void {
    if (!this.mode() || this.deps.enabledFor?.(episode.scopeKey) === false) return;
    if (isAutonomousLane(episode.laneKey) && this.deps.autonomousEnabled?.() === false) return;
    const run = () => this.considerEpisode(episode, turns).then(() => undefined);
    const failed = (err: unknown) => this.deps.log?.debug("skill drafting failed", { episode: episode.id, err });
    if (this.deps.tasks) this.deps.tasks.spawn(run, failed);
    else void run().catch(failed);
  }

  /**
   * Drafts a skill from an owner's episode after a successful multi-step task recurs.
   * Returns why nothing was drafted, or the proposal.
   */
  async considerEpisode(
    episode: NewEpisode & { id: number }, turns: readonly SessionTurn[],
  ): Promise<{ skipped: string } | { proposal: SkillProposalResult }> {
    if (!this.mode() || this.deps.enabledFor?.(episode.scopeKey) === false) return { skipped: "off" };
    const authority = episode.authority as { owner?: boolean };
    const isAutonomous = isAutonomousLane(episode.laneKey);
    if (isAutonomous && this.deps.autonomousEnabled?.() === false) return { skipped: "autonomous-off" };
    if (!episode.callerId || authority.owner === false) return { skipped: "not-owner" };
    if (!isAutonomous && authority.owner !== true) return { skipped: "not-owner" };
    const instanceId = parseScopeKey(episode.scopeKey)?.instanceId;
    if (!instanceId) return { skipped: "no-instance" };
    const { outcomes, episodes, learningEvents, owners, sessionEvents } = this.deps.repos;
    if (isAutonomous) {
      if (!owners) return { skipped: "no-owner-directory" };
      if (!owners.isOwner(instanceId, episode.callerId)) return { skipped: "not-owner" };
    }
    const turnOutcomes = outcomes.byTurns(turns.map((turn) => turn.turnId));
    if (isAutonomous) {
      const outcomeByTurn = new Map(turnOutcomes.map((o) => [o.turnId, o]));
      if (turns.length === 0 || !turns.every((t) => {
        const o = outcomeByTurn.get(t.turnId);
        return o !== undefined && isOwnerAutonomousOutcome(o, episode.callerId!);
      })) {
        return { skipped: "not-owner" };
      }
    }
    const qualifying = turnOutcomes.filter((o) =>
      (isAutonomous ? isOwnerAutonomousOutcome(o, episode.callerId!) : o.origin === "owner")
      && o.status === "ok" && o.toolCalls >= SKILL_MIN_TOOL_CALLS && o.toolErrors === 0 && o.feedback >= 0 && !o.retried);
    if (qualifying.length === 0) return { skipped: "no-qualifying-turn" };
    const isOwnerEarlier = (other: Episode): boolean => {
      const otherAuth = other.authority as { owner?: unknown };
      if (otherAuth.owner === false) return false;
      if (!isAutonomousLane(other.laneKey)) return otherAuth.owner === true;
      if (this.deps.autonomousEnabled?.() === false) return false;
      if (sessionEvents && other.firstEventId > 0 && other.lastEventId >= other.firstEventId) {
        const otherTurns = sessionEvents.laneRange(other.laneKey, other.firstEventId - 1, other.lastEventId);
        if (otherTurns.length > 0 && otherTurns.length === other.turnCount) {
          const otherOutcomes = outcomes.byTurns(otherTurns.map((t) => t.turnId));
          const byTurn = new Map(otherOutcomes.map((o) => [o.turnId, o]));
          return otherTurns.every((t) => {
            const o = byTurn.get(t.turnId);
            return o !== undefined && isOwnerAutonomousOutcome(o, episode.callerId!);
          });
        }
      }
      return false;
    };
    const earlier = episodes
      .recentOfCaller(instanceId, episode.callerId)
      .filter((other) => other.id !== episode.id && this.deps.enabledFor?.(other.scopeKey) !== false && isOwnerEarlier(other) && other.outcome !== "failed");
    const similar = similarEpisodes(episode, earlier);
    if (similar.length === 0) return { skipped: "first-time" };
    const cluster = new Set([episode.id, ...similar.map((e) => e.id)]);
    const blocked = () => {
      if ([episode, ...similar].some(e => this.deps.enabledFor?.(e.scopeKey) === false)) return "off";
      if (isAutonomous) {
        if (this.deps.autonomousEnabled?.() === false) return "autonomous-off";
        if (!owners) return "no-owner-directory";
        if (!owners.isOwner(instanceId, episode.callerId!)) return "not-owner";
        if (learningEvents.countPendingBySource("autonomous") >= AUTONOMOUS_PENDING_CAP) return "autonomous-pending-cap";
      }
      const now = this.now();
      let today = 0;
      for (const event of learningEvents.all({ kind: "skill", since: now - 30 * DAY_MS })) {
        if (event.evidence.episodes?.some(id => cluster.has(id))) return "already-proposed";
        if ((event.source === "skill-lifecycle" || event.source === "autonomous") && event.action === "create" && now - event.createdAt < DAY_MS) today++;
      }
      return today >= AUTO_SKILLS_PER_DAY ? "daily-cap" : null;
    };
    const skip = blocked();
    if (skip) return { skipped: skip };
    if (!this.deps.slotAvailable(SLOT)) return { skipped: "no-model" };
    if (!this.deps.budget.allow()) return { skipped: "budget" };

    const record = (e: Pick<Episode, "title" | "request" | "actions" | "result">, label: string) =>
      `### ${label}\nTitle: ${e.title}\nRequest: ${e.request}\nWhat was done: ${e.actions}\nResult: ${e.result}`;
    let catalog = "";
    for (const skill of this.deps.skills.list()) {
      const line = `- ${skill.id}: ${skill.name} — ${skill.description.replace(/\s+/g, " ").slice(0, 160)}\n`;
      if (catalog.length + line.length > CATALOG_CHARS) break;
      catalog += line;
    }
    // Scripts the latest qualifying turn wrote and ran: attached to the draft once they passed the screening (SK-3).
    const qualifyingIds = new Set(qualifying.map((o) => o.turnId));
    const latest = turns
      .filter((turn) => qualifyingIds.has(turn.turnId))
      .reduce<SessionTurn | null>((last, turn) => (last === null || turn.startedAt >= last.startedAt ? turn : last), null);
    const scripts = latest ? this.collectScripts(latest, turns.filter((turn) => turn !== latest)) : {};
    let shown = 0;
    const scriptLines = Object.entries(scripts).map(([path, content]) => {
      const room = Math.max(0, Math.min(SCRIPT_PROMPT_CHARS, SCRIPTS_PROMPT_CHARS - shown));
      shown += Math.min(room, content.length);
      return `### ${path}\n${content.length > room ? `${content.slice(0, room)}\n[… cut]` : content}`;
    });
    const input = [
      `## Similar pieces of work (${similar.length + 1})`,
      record(episode, "The latest one"),
      ...similar.map((e, i) => record(e, `Earlier ${i + 1}`)),
      `## Transcript of the latest one\n${renderStretch(turns, DRAFT_INPUT_CHARS)}`,
      ...(scriptLines.length ? [`## Scripts the latest one wrote and ran (attached to the skill)\n${scriptLines.join("\n\n")}`] : []),
      `## Existing skills\n${catalog || "(none)"}`,
    ].join("\n\n");
    let plan: z.infer<typeof SkillDraftSchema>;
    try {
      const answer = await generateStructured(budgeted(this.deps.llm, this.deps.budget), {
        slot: SLOT,
        purpose: "learning",
        scopeKey: episode.scopeKey,
        sessionKey: "skill-draft",
        messages: [
          { role: "system", content: SKILL_DRAFT_PROMPT },
          { role: "user", content: this.scrub(input) },
        ],
        abortSignal: this.deps.signal,
      }, SkillDraftSchema);
      if (!answer.ok) return { skipped: "invalid-output" };
      plan = answer.value;
    } catch (err) {
      if (err instanceof LearningBudgetExceeded) return { skipped: "budget" };
      this.deps.log?.debug("skill draft: model unavailable", { err });
      return { skipped: "model-error" };
    }
    if (!plan.worthSkill || !plan.content?.trim()) return { skipped: plan.coveredBy ? "covered" : "not-worth" };
    try {
      const events = turns.flatMap(t => t.events);
      const untrusted = events.filter(e => e.kind === "tool_result").map(e => e.content);
      const trusted = events.filter(e => e.kind === "user").map(e => e.content);
      const stop = blocked();
      if (stop) return { skipped: stop };
      const proposal = this.propose({
        content: plan.content, reason: plan.reason || `repeated task: ${episode.title}`, expect: "create", ownerId: episode.callerId,
        ...(isAutonomous ? { autonomous: true } : {}),
        ...(Object.keys(scripts).length ? { files: scripts } : {}),
        evidence: { episodes: [...cluster], turns: qualifying.map((o) => o.turnId) },
      }, "learning", { confirmOnly: isAutonomous, untrusted, trusted });
      if (!proposal) return { skipped: "refused" };
      this.deps.log?.info("skill drafted from repeated work", { episode: episode.id, similar: similar.map((e) => e.id), applied: proposal.applied });
      return { proposal };
    } catch (err) {
      if (err instanceof SkillError) return { skipped: `refused:${err.code ?? "invalid"}` };
      throw err;
    }
  }

  // ---- retirement ---------------------------------------------------------------

  /** Why a skill should be retired, or null. */
  staleReason(skill: Skill, now = this.now()): "unused" | "failing" | null {
    if (!skill.enabled) return null;
    if (skill.recentUses >= FAILING_MIN_USES && skill.recentFails / skill.recentUses >= FAILING_SHARE) return "failing";
    const since = Math.max(skill.lastUsedAt ?? 0, skill.trackedSince ?? skill.updatedAt, skill.updatedAt);
    return now - since >= UNUSED_SKILL_MS ? "unused" : null;
  }

  /** The nightly check: disables (or proposes to disable) skills that are unused or keep failing. Returns how many it touched. */
  retireStale(now = this.now()): number {
    const mode = this.mode();
    if (!mode) return 0;
    let touched = 0;
    for (const skill of this.deps.repos.skills.listEnabled()) {
      const reason = this.staleReason(skill, now);
      if (!reason) continue;
      const pending = this.deps.repos.learningEvents.latestFor("skill", skill.id, "pending");
      if (pending?.action === "disable") continue;
      // Declined by the owner: not asked again until the skill was used or changed since (an expired proposal is asked again).
      const declined = this.deps.repos.learningEvents.latestFor("skill", skill.id, "rejected");
      if (declined?.action === "disable" && declined.resolvedBy !== "expired"
        && (declined.resolvedAt ?? declined.createdAt) >= Math.max(skill.lastUsedAt ?? 0, skill.updatedAt)) continue;
      const base = {
        kind: "skill" as const, action: "disable" as const, scopeKey: "global", targetId: skill.id, origin: "owner" as const,
        source: "skill-lifecycle" as const, summary: `${skill.id}: ${reason === "unused" ? "not used for 90 days" : "its recent uses keep failing"}`,
        evidence: { reason: reason === "unused" ? "not used for 90 days" : `${skill.recentFails} of the last ${skill.recentUses} uses failed or were corrected` },
        before: { skillId: skill.id, enabled: true }, after: { skillId: skill.id, enabled: false, version: this.deps.skills.version(skill.id) }, createdAt: now,
      };
      if (mode === "confirm") {
        this.deps.ledger.record({ ...base, status: "pending" });
      } else {
        this.deps.skills.update(skill.id, { enabled: false });
        const event = this.deps.ledger.record({ ...base, after: { ...base.after, version: this.deps.skills.version(skill.id) }, status: "applied" });
        const params = { id: escapeHtml(skill.id), name: escapeHtml(skill.name), uses: skill.recentUses, fails: skill.recentFails };
        const key = reason === "unused" ? "learning.skill.disabledUnused" : "learning.skill.disabledFailing";
        void this.deps.ledger.notice((locale) => t(locale, key, params), event.id);
      }
      touched++;
    }
    return touched;
  }
}
