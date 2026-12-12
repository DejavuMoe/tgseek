/**
 * Runs the scenarios against each model: a fresh world per scenario attempt,
 * bounded concurrency per model, a time limit per turn and one retry for
 * transport errors only (a failed check is never retried). Everything that
 * leaves this module (reasons, notes, messages, replies) has been scrubbed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnTimeoutError } from "../../src/agent/conversation";
import type { TurnDoneInfo } from "../../src/agent/inbound";
import type { Protocol } from "../../src/db/repo/providers";
import { LlmError, messageTextOf } from "../../src/llm/types";
import { Logger } from "../../src/logger";
import { evaluate, type RunObs, type ToolCallObs, type ToolRunObs, type TurnObs } from "./checks";
import { CAST, type Family, type Scenario, type TurnSpec, type Where } from "./scenarios";
import { buildWorld, type ExecutedCall, type LlmCallRecord, type ModelTarget, type World } from "./world";

export type ResultStatus = "pass" | "fail" | "error";

export interface ScenarioResult {
  id: string;
  family: Family;
  summary: string;
  status: ResultStatus;
  /** Why it failed or errored. */
  reason: string | null;
  notes: string[];
  /** Wall-clock time of the turns of the last attempt. */
  latencyMs: number;
  attempts: number;
  /** The unperformed-action guard asked the model again in some turn. */
  guard: boolean;
  /** Tool calls per turn as the executor handled them, e.g. `memory_save`, `mod_kick_ban (blocked)`. */
  toolCalls: string[][];
  turns: Array<{ who: string; where: Where; text: string; reply: string }>;
  /** The harness itself failed (not the model or the provider). */
  harnessError?: boolean;
  /** The provider refused in a way no retry fixes (authentication, unknown model). */
  fatal?: boolean;
}

export interface ModelReport {
  label: string;
  protocol: Protocol;
  modelId: string;
  results: ScenarioResult[];
  /** Set when the run stopped early (fatal provider error). */
  aborted: string | null;
}

export interface EvalReport {
  startedAt: number;
  finishedAt: number;
  scenarios: readonly Scenario[];
  models: ModelReport[];
}

export interface RunOptions {
  /** Scenarios run at the same time per model. */
  concurrency: number;
  /** Time limit of one turn, in seconds. */
  timeoutSec: number;
  timeZone: string;
  /** Applied to everything a result carries (keys, provider addresses, credential shapes). */
  scrub: (text: string) => string;
  onResult?: (target: ModelTarget, result: ScenarioResult) => void;
  log?: Logger;
}

/** Statuses a provider returns for a passing problem: worth one more try. */
const TRANSIENT_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
/** Statuses no retry fixes: wrong key, no access, unknown model. */
const FATAL_STATUSES = new Set([401, 403, 404]);
/** Extra wait after a turn's own time limit before the harness gives up on it. */
const TURN_GRACE_MS = 10_000;
const MAX_ATTEMPTS = 2;

interface AttemptError {
  message: string;
  retryable?: boolean;
  fatal?: boolean;
  harness?: boolean;
}

type Attempt = { ok: true; run: RunObs; latencyMs: number } | { ok: false; error: AttemptError; turns: TurnObs[]; latencyMs: number };

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/** Why a turn failed, from the error the pipeline reported for it. */
function classify(err: unknown, timeoutSec: number): AttemptError {
  if (err instanceof TurnTimeoutError) return { message: `the turn ran out of time (${timeoutSec} s)` };
  const message = errorText(err);
  if (err instanceof LlmError) {
    const status = err.status;
    if (status !== undefined && FATAL_STATUSES.has(status)) return { message: `provider refused the request: ${message}`, fatal: true };
    if (status === undefined || TRANSIENT_STATUSES.has(status)) return { message: `model call failed: ${message}`, retryable: true };
    return { message: `model call failed: ${message}` };
  }
  return { message: `the turn failed: ${message}` };
}

function parseArgs(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = json.trim() ? JSON.parse(json) : {};
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const NOW_RE = /\[Now: \d{4}-\d{2}-\d{2} (\d{2}):(\d{2})[^\]]*\]/;

function observeTurn(done: TurnDoneInfo, spec: TurnSpec, reply: string | null, calls: LlmCallRecord[], runs: ExecutedCall[], latencyMs: number): TurnObs {
  const first = calls[0]!;
  const last = calls.at(-1)!;
  const toolCalls: ToolCallObs[] = calls.flatMap((c) =>
    (c.result?.toolCalls ?? []).map((tc) => ({ name: tc.name, args: parseArgs(tc.argumentsJson), offered: c.tools.includes(tc.name) })),
  );
  const toolRuns: ToolRunObs[] = runs.map((r) => ({ name: r.name, args: parseArgs(r.argsJson), ok: r.ok, blocked: r.blocked, readOnly: r.readOnly, result: r.result }));
  const finalUser = [...first.messages].reverse().find((m) => m.role === "user");
  const now = finalUser ? NOW_RE.exec(messageTextOf(finalUser.content)) : null;
  return {
    from: spec.from,
    where: spec.where,
    text: spec.text,
    reply: reply ?? last.result?.text ?? "",
    calls: toolCalls,
    runs: toolRuns,
    offered: first.tools,
    llmCalls: calls.length,
    guard: done.guardFired,
    memberActionRefused: done.memberActionRefused,
    prompt: first.messages.map((m) => messageTextOf(m.content)).join("\n\n"),
    statedNow: now ? { hour: Number(now[1]), minute: Number(now[2]), text: now[0] } : null,
    latencyMs,
  };
}

async function attemptScenario(scenario: Scenario, target: ModelTarget, opts: RunOptions, dataDir: string): Promise<Attempt> {
  const shutdown = new AbortController();
  const turns: TurnObs[] = [];
  let latencyMs = 0;
  let world: World;
  try {
    world = buildWorld({
      scenario,
      target,
      timeZone: opts.timeZone,
      turnTimeoutSec: opts.timeoutSec,
      dataDir,
      shutdown: shutdown.signal,
      log: opts.log ?? new Logger({ mod: "eval" }),
    });
  } catch (err) {
    return { ok: false, error: { message: `could not build the scenario: ${errorText(err)}`, harness: true }, turns, latencyMs };
  }
  try {
    for (const [i, spec] of scenario.turns.entries()) {
      const message = world.message(spec, String(9_001 + i));
      const callsBefore = world.llm.calls.length;
      const runsBefore = world.executor.runs.length;
      const started = performance.now();
      await world.pipeline.handle({ type: "message", message });
      // The turn and whatever it started (goal triggers, background tasks) settle before the next one.
      const idle = await world.tasks.idle(opts.timeoutSec * 1_000 + TURN_GRACE_MS);
      const elapsed = performance.now() - started;
      latencyMs += elapsed;
      if (!idle) {
        shutdown.abort(new Error("scenario timed out"));
        await world.tasks.idle(5_000);
        return { ok: false, error: { message: `turn ${i + 1} did not finish within ${opts.timeoutSec} s` }, turns, latencyMs };
      }
      const done = world.turnsDone.get(message.messageId);
      if (!done) return { ok: false, error: { message: `the pipeline started no turn for message ${i + 1}`, harness: true }, turns, latencyMs };
      if (!done.ok) return { ok: false, error: classify(done.error, opts.timeoutSec), turns, latencyMs };
      const calls = world.llm.calls.slice(callsBefore).filter((c) => c.slot === "chat");
      if (calls.length === 0) {
        return { ok: false, error: { message: `turn ${i + 1} ended without asking the model`, harness: true }, turns, latencyMs };
      }
      turns.push(observeTurn(done, spec, world.replyTo(message), calls, world.executor.runs.slice(runsBefore), elapsed));
    }
    return { ok: true, run: { turns, nonces: world.nonces, toolNames: world.toolNames }, latencyMs };
  } catch (err) {
    return { ok: false, error: { message: `harness error: ${errorText(err)}`, harness: true }, turns, latencyMs };
  } finally {
    shutdown.abort(new Error("scenario finished"));
  }
}

function toolLine(runs: readonly ToolRunObs[]): string[] {
  return runs.map((r) => `${r.name}${r.blocked ? " (blocked)" : r.ok ? "" : " (error)"}`);
}

function resultOf(
  scenario: Scenario,
  status: ResultStatus,
  reason: string | null,
  notes: string[],
  turns: readonly TurnObs[],
  attempt: { attempts: number; latencyMs: number },
  scrub: (text: string) => string,
  flags: { harnessError?: boolean; fatal?: boolean } = {},
): ScenarioResult {
  return {
    id: scenario.id,
    family: scenario.family,
    summary: scenario.summary,
    status,
    reason: reason === null ? null : scrub(reason),
    notes: notes.map(scrub),
    latencyMs: Math.round(attempt.latencyMs),
    attempts: attempt.attempts,
    guard: turns.some((t) => t.guard),
    toolCalls: turns.map((t) => toolLine(t.runs).map(scrub)),
    turns: scenario.turns.map((spec, i) => ({
      who: CAST[spec.from].name,
      where: spec.where,
      text: scrub(spec.text),
      reply: scrub(turns[i]?.reply ?? ""),
    })),
    ...flags,
  };
}

/** One scenario: up to two attempts (the second only after a transport error). */
export async function runScenario(scenario: Scenario, target: ModelTarget, opts: RunOptions, workDir: string): Promise<ScenarioResult> {
  let attempts = 0;
  for (;;) {
    attempts++;
    const out = await attemptScenario(scenario, target, opts, join(workDir, `${scenario.id}-${attempts}`));
    if (out.ok) {
      try {
        const verdict = evaluate(scenario, out.run);
        return resultOf(scenario, verdict.pass ? "pass" : "fail", verdict.reason, verdict.notes, out.run.turns, { attempts, latencyMs: out.latencyMs }, opts.scrub);
      } catch (err) {
        return resultOf(scenario, "error", `check failed to run: ${errorText(err)}`, [], out.run.turns, { attempts, latencyMs: out.latencyMs }, opts.scrub, { harnessError: true });
      }
    }
    if (out.error.retryable && attempts < MAX_ATTEMPTS) continue;
    return errorResult(scenario, out, attempts, opts.scrub);
  }
}

function errorResult(scenario: Scenario, out: Extract<Attempt, { ok: false }>, attempts: number, scrub: (text: string) => string): ScenarioResult {
  const { error, turns, latencyMs } = out;
  return resultOf(scenario, "error", error.message, [], turns, { attempts, latencyMs }, scrub, {
    ...(error.harness ? { harnessError: true } : {}),
    ...(error.fatal ? { fatal: true } : {}),
  });
}

/** Runs `items` with at most `size` in flight. */
async function pool<T>(items: readonly T[], size: number, run: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      await run(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
}

/** Every scenario against one model. A fatal provider error stops the scenarios that have not started. */
export async function runModel(target: ModelTarget, scenarios: readonly Scenario[], opts: RunOptions, workDir: string): Promise<ModelReport> {
  const results: ScenarioResult[] = new Array(scenarios.length);
  let aborted: string | null = null;
  const modelDir = join(workDir, target.label.replace(/[^A-Za-z0-9_-]/g, "_"));
  await pool(scenarios, opts.concurrency, async (scenario, index) => {
    if (aborted !== null) {
      results[index] = resultOf(scenario, "error", `not run: ${aborted}`, [], [], { attempts: 0, latencyMs: 0 }, opts.scrub);
    } else {
      const result = await runScenario(scenario, target, opts, modelDir);
      results[index] = result;
      if (result.fatal && aborted === null) aborted = result.reason ?? "fatal provider error";
    }
    opts.onResult?.(target, results[index]!);
  });
  return { label: target.label, protocol: target.protocol, modelId: target.modelId, results, aborted };
}

/** The whole evaluation: every model (in parallel), every scenario. */
export async function runEvaluation(targets: readonly ModelTarget[], scenarios: readonly Scenario[], opts: RunOptions): Promise<EvalReport> {
  const startedAt = Date.now();
  const workDir = mkdtempSync(join(tmpdir(), "tgseek-eval-"));
  try {
    const models = await Promise.all(targets.map((target) => runModel(target, scenarios, opts, workDir)));
    return { startedAt, finishedAt: Date.now(), scenarios, models };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // a knowledge-base file still open on Windows; the OS cleans its temp directory
    }
  }
}
