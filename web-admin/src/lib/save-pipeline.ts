/**
 * SM-22: a save that takes several requests (create the instance, write its secrets, start it). The steps that
 * went through are remembered, so a failure part-way says how far the save got and Retry resumes after the last
 * step that worked instead of repeating it (a second create, a second secret).
 */

export type SaveState<Step extends string> =
  | { s: "editing" }
  | { s: "saving"; step: Step; done: readonly Step[] }
  | { s: "partial"; done: readonly Step[]; failedAt: Step; message: string }
  | { s: "saved"; done: readonly Step[] };

export interface SaveStep<Step extends string> {
  id: Step;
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
 * Runs `steps` in order, skipping the ones a `partial` state already finished. A run from `saving` is refused
 * (returns `from`); one from `editing` or `saved` starts over. Every state change goes to `onState`.
 */
export async function runSteps<Step extends string>(
  steps: ReadonlyArray<SaveStep<Step>>, from: SaveState<Step>, onState: (state: SaveState<Step>) => void = () => {},
  describe: (err: unknown) => string = messageOf,
): Promise<SaveState<Step>> {
  if (from.s === "saving") return from;
  const done: Step[] = from.s === "partial" ? [...from.done] : [];
  for (const step of steps) {
    if (done.includes(step.id)) continue;
    onState({ s: "saving", step: step.id, done: [...done] });
    try {
      await step.run();
    } catch (err) {
      const failed: SaveState<Step> = { s: "partial", done: [...done], failedAt: step.id, message: describe(err) };
      onState(failed);
      return failed;
    }
    done.push(step.id);
  }
  const saved: SaveState<Step> = { s: "saved", done };
  onState(saved);
  return saved;
}
