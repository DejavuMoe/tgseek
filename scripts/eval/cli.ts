/**
 * Command line of `pnpm run eval:prompts`: reads the `EVAL_*` variables, runs
 * the scenarios against every configured model and writes the scorecard.
 * Prints nothing that could carry a credential: every line goes through the
 * scrubber built from the configured keys and provider addresses.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { APP_VERSION } from "../../src/config";
import { setLlmEgress } from "../../src/llm/adapters/http";
import type { LlmClient } from "../../src/llm/types";
import { registerSecret } from "../../src/logger";
import { DEFAULT_CONCURRENCY, DEFAULT_TIME_ZONE, DEFAULT_TIMEOUT_SEC, makeScrubber, parseConfig, type Env } from "./config";
import { runEvaluation, type EvalReport, type ScenarioResult } from "./runner";
import { FAMILIES, SCENARIOS, selectScenarios, type Scenario } from "./scenarios";
import { renderScorecard, renderSkipped, summaryLines, type ScorecardMeta } from "./scorecard";
import type { ModelTarget } from "./world";

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CliDeps {
  /** Test hook: a scripted model for a label (by scenario) instead of its provider. */
  clientFor?: (label: string) => ((scenario: Scenario) => LlmClient) | undefined;
  /** Commit and working-tree state for the scorecard header (default: read-only git calls). */
  gitInfo?: () => { commit: string | null; dirty: boolean };
  /** Directory a relative `EVAL_OUT` (and the default path) is resolved against. */
  cwd?: string;
}

const CONSOLE_IO: CliIo = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

export const HELP = `Prompt evaluation: runs about 30 chat scenarios through the real inbound
pipeline (in-memory database, fake channel, real ToolExecutor) against each
configured model and writes a Markdown scorecard. Opt-in: without EVAL_MODELS it
prints a "skipped" line and exits 0. Developer script only; the service never
reads these variables.

Usage:
  pnpm run eval:prompts            run (or skip when EVAL_MODELS is unset)
  pnpm run eval:prompts -- --list  list the scenarios
  pnpm run eval:prompts -- --help  this text

Models:
  EVAL_MODELS                comma-separated labels, e.g. "gpt,claude"
  EVAL_<LABEL>_PROTOCOL      openai | openai-responses | anthropic | gemini
                             (optional when the label is a preset id such as
                             openai, anthropic, gemini, deepseek, openrouter)
  EVAL_<LABEL>_BASE_URL      provider base URL (optional for preset labels and
                             for the official endpoint of the protocol)
  EVAL_<LABEL>_API_KEY       API key (never printed or written)
  EVAL_<LABEL>_MODEL         model id, e.g. gpt-5.1 or claude-sonnet-4-5
  <LABEL> is the label upper-cased with every other character turned into "_"
  ("claude-4.5" reads EVAL_CLAUDE_4_5_*).

Run:
  EVAL_ONLY          comma-separated scenario ids or families
                     (${FAMILIES.join(", ")})
  EVAL_CONCURRENCY   scenarios at a time per model, 1-8 (default ${DEFAULT_CONCURRENCY})
  EVAL_TIMEOUT_SEC   time limit of one turn, 10-600 s (default ${DEFAULT_TIMEOUT_SEC})
  EVAL_OUT           scorecard path (default eval-results/prompts-<UTC timestamp>.md)
  EVAL_STRICT=1      exit 1 when any check fails (default: only harness errors do)
  TZ                 time zone of the bot in the scenarios (default ${DEFAULT_TIME_ZONE})

The models are called directly: no proxy is configured in the evaluation's
database (proxy variables of your own shell still apply to Bun's fetch).
Transport errors are retried once per scenario; a failed check never is.
Exit code: 0 when every model's run completed, 1 on a configuration or
harness error, a model the provider refused, or (EVAL_STRICT=1) any failure.`;

function stamp(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, "Z").replace(/:/g, "").replace(/-/g, "");
}

function defaultGitInfo(cwd: string): { commit: string | null; dirty: boolean } {
  try {
    const head = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd, stdout: "pipe", stderr: "ignore" });
    const commit = head.exitCode === 0 ? head.stdout.toString().trim() || null : null;
    // Read-only: no index refresh is written back.
    const diff = Bun.spawnSync(["git", "--no-optional-locks", "diff", "--quiet", "HEAD", "--"], { cwd, stdout: "ignore", stderr: "ignore" });
    return { commit, dirty: commit !== null && diff.exitCode === 1 };
  } catch {
    return { commit: null, dirty: false };
  }
}

function progressLine(target: ModelTarget, r: ScenarioResult): string {
  const mark = r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : "!";
  const reason = r.reason ? ` — ${r.reason}` : "";
  return `[${target.label}] ${mark} ${r.id} ${(r.latencyMs / 1_000).toFixed(1)} s${reason}`;
}

/** Exit code of a finished run. */
export function exitCodeOf(report: EvalReport, strict: boolean): number {
  for (const m of report.models) {
    if (m.aborted) return 1;
    if (m.results.some((r) => r.harnessError)) return 1;
    if (m.results.length > 0 && m.results.every((r) => r.status === "error")) return 1;
    if (strict && m.results.some((r) => r.status !== "pass")) return 1;
  }
  return 0;
}

export async function runCli(argv: readonly string[], env: Env, io: CliIo = CONSOLE_IO, deps: CliDeps = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      io.out(HELP);
      return 0;
    }
    if (arg === "--list") {
      for (const s of SCENARIOS) io.out(`${s.id.padEnd(30)} ${s.family.padEnd(13)} ${s.summary}`);
      io.out(`${SCENARIOS.length} scenarios`);
      return 0;
    }
    if (arg !== "--") {
      io.err(`Unknown argument "${arg.slice(0, 40)}". Run with --help.`);
      return 1;
    }
  }

  const parsed = parseConfig(env);
  if (parsed.kind === "skip") {
    const line = renderSkipped(parsed.reason);
    io.out(line);
    const out = env.EVAL_OUT?.trim();
    if (out) {
      const path = resolve(cwd, out);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `# Prompt evaluation scorecard\n\n${line}\n`);
    }
    return 0;
  }
  if (parsed.kind === "error") {
    for (const e of parsed.errors) io.err(`eval:prompts: ${e}`);
    io.err("Run with --help for the variables.");
    return 1;
  }

  const config = parsed.config;
  const scrub = makeScrubber(config.models);
  const { scenarios, unknown } = selectScenarios(config.only);
  if (unknown.length) {
    io.err(`eval:prompts: EVAL_ONLY names unknown scenarios or families: ${unknown.map((u) => u.slice(0, 40)).join(", ")}. Run with --list.`);
    return 1;
  }
  if (scenarios.length === 0) {
    io.err("eval:prompts: no scenario selected");
    return 1;
  }

  setLlmEgress(null);
  const targets: ModelTarget[] = config.models.map((m) => {
    registerSecret(m.provider.apiKey);
    const client = deps.clientFor?.(m.label);
    return client ? { ...m, client } : m;
  });
  const outPath = resolve(cwd, config.out ?? `eval-results/prompts-${stamp(new Date())}.md`);
  io.out(`Prompt evaluation: ${scenarios.length} scenarios × ${targets.length} model(s): ${targets.map((t) => scrub(`${t.label} (${t.protocol}, ${t.modelId})`)).join(", ")}`);

  let report: EvalReport;
  try {
    report = await runEvaluation(targets, scenarios, {
      concurrency: config.concurrency,
      timeoutSec: config.timeoutSec,
      timeZone: config.timeZone,
      scrub,
      onResult: (target, result) => io.out(scrub(progressLine(target, result))),
    });
  } catch (err) {
    io.err(scrub(`eval:prompts: the run failed: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  }

  const git = deps.gitInfo?.() ?? defaultGitInfo(cwd);
  const meta: ScorecardMeta = {
    commit: git.commit,
    dirty: git.dirty,
    version: APP_VERSION,
    only: config.only,
    concurrency: config.concurrency,
    timeoutSec: config.timeoutSec,
    timeZone: config.timeZone,
  };
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, scrub(renderScorecard(report, meta, scrub)));
  } catch (err) {
    io.err(scrub(`eval:prompts: could not write the scorecard: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  }
  for (const line of summaryLines(report, scrub)) io.out(line);
  io.out(scrub(`Scorecard: ${outPath}`));
  return exitCodeOf(report, config.strict);
}
