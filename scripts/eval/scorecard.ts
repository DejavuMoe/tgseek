/**
 * The Markdown scorecard of a prompt evaluation: header, a summary per model,
 * per-family and per-scenario tables, the failures with their messages and
 * replies (clipped, scrubbed), and a cross-model comparison. The scorecard
 * names each model by label, protocol and model id only.
 */
import { FAMILIES, type Family } from "./scenarios";
import type { EvalReport, ModelReport, ResultStatus, ScenarioResult } from "./runner";

export interface ScorecardMeta {
  /** `git rev-parse --short HEAD`, or null outside a checkout. */
  commit: string | null;
  /** Tracked files differ from the commit. */
  dirty: boolean;
  version: string;
  only: readonly string[] | null;
  concurrency: number;
  timeoutSec: number;
  timeZone: string;
}

const REPLY_LIMIT = 600;
const ICON: Record<ResultStatus, string> = { pass: "✅ pass", fail: "❌ fail", error: "⚠️ error" };
const SHORT_ICON: Record<ResultStatus, string> = { pass: "✅", fail: "❌", error: "⚠️" };

/** One line for a run that did not happen. */
export function renderSkipped(reason: string): string {
  return `Prompt evaluation skipped: ${reason}. Set EVAL_MODELS and the EVAL_<LABEL>_* variables to run it (see \`pnpm run eval:prompts -- --help\`).`;
}

/** A table cell: one line, no pipe breaking the row. */
function cell(text: string): string {
  return text.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim() || "—";
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join("")}… (${chars.length - max} more characters)` : text;
}

/** A fenced block that no backtick run inside the text can close. */
function fenced(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

function seconds(ms: number): string {
  return `${(ms / 1_000).toFixed(1)} s`;
}

function duration(ms: number): string {
  const total = Math.round(ms / 1_000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m} min ${s} s` : `${s} s`;
}

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

interface Counts {
  pass: number;
  fail: number;
  error: number;
  total: number;
}

function countOf(results: readonly ScenarioResult[]): Counts {
  const c: Counts = { pass: 0, fail: 0, error: 0, total: results.length };
  for (const r of results) c[r.status]++;
  return c;
}

function percent(c: Counts): string {
  return c.total ? `${((c.pass / c.total) * 100).toFixed(1)}%` : "—";
}

function modelTitle(m: ModelReport): string {
  return `${m.label} (${m.protocol}, ${m.modelId})`;
}

function toolCalls(r: ScenarioResult): string {
  if (r.toolCalls.every((turn) => turn.length === 0)) return "—";
  return r.toolCalls.map((turn) => (turn.length ? turn.join(", ") : "none")).join(" → ");
}

function reasonOf(r: ScenarioResult): string {
  const parts = [r.reason, ...r.notes].filter((s): s is string => Boolean(s));
  if (r.attempts > 1) parts.push(`attempt ${r.attempts}`);
  return parts.join("; ");
}

function familyTable(m: ModelReport): string[] {
  const lines = ["| Family | Pass | Fail | Error | Score |", "| --- | ---: | ---: | ---: | ---: |"];
  for (const family of FAMILIES) {
    const c = countOf(m.results.filter((r) => r.family === family));
    if (c.total) lines.push(`| ${family} | ${c.pass} | ${c.fail} | ${c.error} | ${percent(c)} |`);
  }
  const all = countOf(m.results);
  lines.push(`| **all** | **${all.pass}** | **${all.fail}** | **${all.error}** | **${percent(all)}** |`);
  return lines;
}

function scenarioTable(m: ModelReport): string[] {
  const lines = ["| Scenario | Family | Result | Latency | Tool calls | Reason |", "| --- | --- | --- | ---: | --- | --- |"];
  for (const r of m.results) {
    lines.push(`| \`${r.id}\` | ${r.family} | ${ICON[r.status]} | ${seconds(r.latencyMs)} | ${cell(toolCalls(r))} | ${cell(reasonOf(r))} |`);
  }
  return lines;
}

function failureDetails(m: ModelReport, scrub: (text: string) => string): string[] {
  const failed = m.results.filter((r) => r.status !== "pass");
  if (failed.length === 0) return [];
  const lines = ["", "### Failures and errors", ""];
  for (const r of failed) {
    lines.push("<details>", `<summary><code>${r.id}</code> (${r.status}): ${escapeHtml(scrub(r.reason ?? "no reason recorded"))}</summary>`, "");
    lines.push(`*${escapeHtml(r.summary)}*`, "");
    for (const [i, turn] of r.turns.entries()) {
      lines.push(`**Turn ${i + 1}, ${turn.who} (${turn.where === "dm" ? "direct chat" : "group"}):**`, "", fenced(scrub(turn.text)), "");
      lines.push("**Reply:**", "", turn.reply ? fenced(clip(scrub(turn.reply), REPLY_LIMIT)) : "*(none)*", "");
    }
    if (r.notes.length) lines.push(`Notes: ${escapeHtml(r.notes.map(scrub).join("; "))}`, "");
    lines.push("</details>", "");
  }
  return lines;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function comparison(report: EvalReport): string[] {
  if (report.models.length < 2) return [];
  const head = `| | ${report.models.map((m) => cell(m.label)).join(" | ")} |`;
  const rule = `| --- | ${report.models.map(() => "---").join(" | ")} |`;
  const lines = ["", "## Comparison", "", head, rule];
  const families: Family[] = FAMILIES.filter((f) => report.scenarios.some((s) => s.family === f));
  for (const family of families) {
    const row = report.models.map((m) => {
      const c = countOf(m.results.filter((r) => r.family === family));
      return `${c.pass}/${c.total}`;
    });
    lines.push(`| ${family} | ${row.join(" | ")} |`);
  }
  lines.push(`| **overall** | ${report.models.map((m) => `**${percent(countOf(m.results))}**`).join(" | ")} |`);
  lines.push("", head.replace("| |", "| Scenario |"), rule);
  for (const scenario of report.scenarios) {
    const row = report.models.map((m) => {
      const r = m.results.find((x) => x.id === scenario.id);
      return r ? SHORT_ICON[r.status] : "—";
    });
    lines.push(`| \`${scenario.id}\` | ${row.join(" | ")} |`);
  }
  return lines;
}

/** The whole scorecard. `scrub` is applied once more to everything taken from a run. */
export function renderScorecard(report: EvalReport, meta: ScorecardMeta, scrub: (text: string) => string): string {
  const lines: string[] = [
    "# Prompt evaluation scorecard",
    "",
    "| | |",
    "| --- | --- |",
    `| Date | ${utc(report.startedAt)} (took ${duration(report.finishedAt - report.startedAt)}) |`,
    `| Commit | ${meta.commit ? `\`${meta.commit}\`` : "unknown"}${meta.dirty ? " with uncommitted changes" : ""} |`,
    `| Version | ${cell(meta.version)} |`,
    `| Scenarios | ${report.scenarios.length}${meta.only ? ` (EVAL_ONLY: ${cell(meta.only.join(", "))})` : ""} |`,
    `| Run | ${meta.concurrency} at a time per model, ${meta.timeoutSec} s per turn, time zone ${cell(meta.timeZone)} |`,
    "",
    "Checks are deterministic (no model judges another). *Guard* counts scenarios where the unperformed-action guard had to ask the model again.",
    "",
    "## Summary",
    "",
    "| Model | Protocol | Model id | Pass | Fail | Error | Score | Guard |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const m of report.models) {
    const c = countOf(m.results);
    const guard = m.results.filter((r) => r.guard).length;
    lines.push(`| ${cell(m.label)} | ${m.protocol} | ${cell(scrub(m.modelId))} | ${c.pass} | ${c.fail} | ${c.error} | ${percent(c)} | ${guard} |`);
  }
  for (const m of report.models) {
    lines.push("", `## ${cell(m.label)}: ${m.protocol}, \`${cell(scrub(m.modelId))}\``, "");
    if (m.aborted) lines.push(`> **Stopped early:** ${escapeHtml(scrub(m.aborted))}`, "");
    lines.push(...familyTable(m), "", ...scenarioTable(m).map((line) => scrub(line)), ...failureDetails(m, scrub));
  }
  lines.push(...comparison(report));
  return `${lines.join("\n")}\n`;
}

/** Console summary: one line per model. */
export function summaryLines(report: EvalReport, scrub: (text: string) => string): string[] {
  return report.models.map((m) => {
    const c = countOf(m.results);
    const stopped = m.aborted ? `; stopped early: ${m.aborted}` : "";
    return scrub(`${modelTitle(m)}: ${c.pass}/${c.total} passed (${percent(c)}), ${c.fail} failed, ${c.error} errors${stopped}`);
  });
}
