/**
 * Hybrid Playbooks as a plugin declares them: deterministic collection, an
 * optional bounded model analysis, deterministic rendering. The runner, the
 * state commit and the delivery stay in the core.
 */
import { z } from "zod";
import type { CoverageGap } from "./connectors";

export interface PlaybookCollectResult<TCollected> {
  collected: TCollected;
  /** Everything that could not be checked; never silently treated as "no risk". */
  coverageGaps: CoverageGap[];
}

export interface PlaybookRender<TState> {
  /** `deliver` sends the report and commits; `skipped` sends nothing and keeps the old state. */
  outcome: "deliver" | "skipped";
  markdown?: string;
  /** One-line run summary stored in `task_runs`. */
  summary: string;
  nextState: TState;
  /** File name for the folded-report `.md` attachment. */
  attachmentName?: string;
}

/** A vault credential a template needs before a job can be created from it. */
export interface PlaybookSecretRequirement {
  /** Param key holding the secret name; must also be listed in `secretParams`. */
  param: string;
  /** Suggested `kind` for the stored secret (`github_pat`, `bearer`, …). */
  kind: string;
  label: string;
  /** What the credential is and which permissions it needs. */
  hint: string;
  /** The template also runs without it (e.g. a public JSON endpoint). */
  optional?: boolean;
}

/** A user-facing param of the template's setup form; advanced params stay out of it. */
export interface PlaybookSetupField {
  label: string;
  hint?: string;
  placeholder?: string;
  choices?: readonly string[];
}

/**
 * Template metadata: what creating a job from this playbook takes. Both the
 * chat tool (`job_manage action=templates`) and the Web Admin "create from
 * template" form are driven by it.
 */
export interface PlaybookSetup {
  /** 5-field cron used when the user gives no schedule. */
  defaultCron: string;
  secrets?: readonly PlaybookSecretRequirement[];
  /** Form fields in display order; keys are `paramsSchema` keys. */
  fields?: Readonly<Record<string, PlaybookSetupField>>;
}

/**
 * A three-stage Hybrid Playbook over a stage context `TContext`. Throwing from
 * `collect` (or `PlaybookAbortError` anywhere) fails the run and preserves the
 * previous baseline.
 */
export interface PlaybookShape<TParams, TState, TCollected, TAnalysis, TContext> {
  id: string;
  title: string;
  description: string;
  /** Stored in `task_states.schema_version`; a mismatching stored state is treated as absent. */
  schemaVersion: number;
  paramsSchema: z.ZodType<TParams>;
  stateSchema: z.ZodType<TState>;
  /** Set by the host: the vault consumer the playbook's credentials are released to. */
  secretConsumer?: string;
  /** Param keys that bind vault secrets: only the owner may set them. */
  secretParams?: readonly string[];
  /** Template metadata for creating jobs; absent means "params only, daily 09:00". */
  setup?: PlaybookSetup;
  collect(ctx: TContext, prevState: TState | null): Promise<PlaybookCollectResult<TCollected>>;
  analyze?(ctx: TContext, collected: TCollected, prevState: TState | null): Promise<TAnalysis>;
  render(
    ctx: TContext,
    input: { collected: TCollected; analysis: TAnalysis | undefined; prevState: TState | null; coverageGaps: CoverageGap[] },
  ): PlaybookRender<TState> | Promise<PlaybookRender<TState>>;
}

/** A failure that must stop the run without touching the baseline (auth, missing secret, partial repo list). */
export class PlaybookAbortError extends Error {
  override name = "PlaybookAbortError";
  constructor(
    message: string,
    readonly coverageGaps: CoverageGap[] = [],
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- analysis tools

/** One tool definition as a model sees it. */
export interface JsonSchemaTool {
  name: string;
  description: string;
  /** JSON Schema (draft-07 subset) describing the arguments object. */
  parameters: Record<string, unknown>;
}

/** A tool call of the model, as the analysis loop hands it to a runner. */
export interface AnalysisToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

/** The tools of one analysis step: what the model may call, and how a call is answered. */
export interface AnalysisToolRunner {
  definitions(): JsonSchemaTool[];
  run(call: AnalysisToolCall): Promise<{ content: string; isError: boolean }>;
}

/** A message of an analysis step: instructions, the material, and earlier answers. */
export type AnalysisMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string };

export interface PlaybookTool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run(args: z.output<S>): Promise<unknown>;
}

const MAX_TOOL_RESULT_CHARS = 24_000;

/**
 * A closed, read-only toolset for a playbook's analysis loop: only the tools
 * given here exist, arguments are zod-validated, and failures come back as
 * error results instead of exceptions.
 */
// biome-ignore lint/suspicious/noExplicitAny: heterogeneous tool list
export function playbookToolRunner(tools: ReadonlyArray<PlaybookTool<any>>, onRun?: (name: string, ok: boolean) => void): AnalysisToolRunner {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const definitions: JsonSchemaTool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: z.toJSONSchema(t.schema, { target: "draft-07", io: "input", unrepresentable: "any" }) as Record<string, unknown>,
  }));
  return {
    definitions: () => definitions,
    async run(call) {
      const tool = byName.get(call.name);
      if (!tool) return { content: `The tool ${call.name} does not exist.`, isError: true };
      let raw: unknown;
      try {
        raw = call.argumentsJson.trim() ? JSON.parse(call.argumentsJson) : {};
      } catch {
        return { content: "The arguments are not valid JSON.", isError: true };
      }
      const parsed = tool.schema.safeParse(raw);
      if (!parsed.success) {
        onRun?.(call.name, false);
        return { content: `Invalid arguments: ${parsed.error.issues.map((i: z.core.$ZodIssue) => `${i.path.join(".") || "(arguments)"}: ${i.message}`).join("; ")}`, isError: true };
      }
      let content: string;
      try {
        const result = await tool.run(parsed.data);
        const text = typeof result === "string" ? result : JSON.stringify(result) ?? "null";
        content = text.length > MAX_TOOL_RESULT_CHARS ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}…(truncated)` : text;
      } catch (err) {
        onRun?.(call.name, false);
        return { content: `The tool failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      }
      onRun?.(call.name, true);
      return { content, isError: false };
    },
  };
}
