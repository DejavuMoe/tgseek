/**
 * SM-22: a save that takes several requests (create the instance, write its secrets, start it). The steps that
 * went through are remembered, so a failure part-way says how far the save got and Retry resumes after the last
 * step that worked instead of repeating it (a second create, a second secret). A step that went through is run
 * again when what it sends changed since (an edit after the failure): either the step names its input (`key`, a
 * fingerprint) and Retry sees the change, or the form calls `invalidate()`. The steps after it run again too.
 */

/** The fingerprint each finished step ran with (present when a step names one). */
export type StepKeys<Step extends string> = Readonly<Partial<Record<Step, string>>>;

export type SaveState<Step extends string> =
  | { s: "editing" }
  | { s: "saving"; step: Step; done: readonly Step[]; keys?: StepKeys<Step> }
  | { s: "partial"; done: readonly Step[]; failedAt: Step; message: string; keys?: StepKeys<Step> }
  | { s: "saved"; done: readonly Step[]; keys?: StepKeys<Step> };

export interface SaveStep<Step extends string> {
  id: Step;
  /** A fingerprint of what the step sends (the fields it writes): a finished step whose key changed runs again. */
  key?: string;
  run(): Promise<void>;
}

export const editing: { s: "editing" } = { s: "editing" };

/** The steps that went through in this save (or in the save it resumes). */
export function doneOf<Step extends string>(state: SaveState<Step>): readonly Step[] {
  return state.s === "editing" ? [] : state.done;
}

export const isSaving = <Step extends string>(state: SaveState<Step>): boolean => state.s === "saving";

/** Whether step `id` already went through: a `create` that did means later saves update instead. */
export const stepDone = <Step extends string>(state: SaveState<Step>, id: Step): boolean => doneOf(state).includes(id);

/** Validation and edits are allowed while nothing is being sent. */
export const canEdit = <Step extends string>(state: SaveState<Step>): boolean => state.s !== "saving";

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The field of step `from` was edited after it went through: `from` and every step after it (in `order`) run again
 * on Retry. Other states are returned as they are (a new save starts over anyway; one on the way is not changed).
 */
export function invalidate<Step extends string>(state: SaveState<Step>, from: Step, order: readonly Step[]): SaveState<Step> {
  if (state.s !== "partial") return state;
  const at = order.indexOf(from);
  if (at < 0 || !state.done.includes(from)) return state;
  const stale = new Set(order.slice(at));
  const done = state.done.filter((step) => !stale.has(step));
  const keys = state.keys ? dropKeys(state.keys, stale) : undefined;
  return { ...state, done, ...(keys ? { keys } : {}) };
}

function dropKeys<Step extends string>(keys: StepKeys<Step>, drop: ReadonlySet<Step>): StepKeys<Step> {
  const next: Partial<Record<Step, string>> = {};
  for (const [step, key] of Object.entries(keys) as Array<[Step, string]>) if (!drop.has(step)) next[step] = key;
  return next;
}

/** The steps of a `partial` state still valid for `steps`: up to the first one whose input changed. */
function stillDone<Step extends string>(steps: ReadonlyArray<SaveStep<Step>>, from: SaveState<Step>): Step[] {
  if (from.s !== "partial") return [];
  const keys: StepKeys<Step> = from.keys ?? ({} as StepKeys<Step>);
  const changed = steps.findIndex((step) => from.done.includes(step.id) && step.key !== undefined && keys[step.id] !== step.key);
  if (changed < 0) return [...from.done];
  const stale = new Set(steps.slice(changed).map((step) => step.id));
  return from.done.filter((step) => !stale.has(step));
}

/**
 * Runs `steps` in order, skipping the ones a `partial` state already finished with the same input (`key`). A run
 * from `saving` is refused (returns `from`); one from `editing` or `saved` starts over. Every state change goes to
 * `onState`.
 */
export async function runSteps<Step extends string>(
  steps: ReadonlyArray<SaveStep<Step>>, from: SaveState<Step>, onState: (state: SaveState<Step>) => void = () => {},
  describe: (err: unknown) => string = messageOf,
): Promise<SaveState<Step>> {
  if (from.s === "saving") return from;
  const done = stillDone(steps, from);
  const keyed = steps.some((step) => step.key !== undefined);
  const keys: Partial<Record<Step, string>> = {};
  if (from.s === "partial" && from.keys) for (const step of done) if (from.keys[step] !== undefined) keys[step] = from.keys[step];
  const withKeys = () => (keyed ? { keys: { ...keys } } : {});
  for (const step of steps) {
    if (done.includes(step.id)) continue;
    onState({ s: "saving", step: step.id, done: [...done], ...withKeys() });
    try {
      await step.run();
    } catch (err) {
      const failed: SaveState<Step> = { s: "partial", done: [...done], failedAt: step.id, message: describe(err), ...withKeys() };
      onState(failed);
      return failed;
    }
    done.push(step.id);
    if (step.key !== undefined) keys[step.id] = step.key;
  }
  const saved: SaveState<Step> = { s: "saved", done, ...withKeys() };
  onState(saved);
  return saved;
}
