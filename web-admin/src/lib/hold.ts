/**
 * SM-10: the hold-to-act button. Held for `HOLD_MS` it acts; let go earlier it says how it works; a button that
 * turns disabled while held stops; once the component is gone (`gone`) nothing more happens, not even `ondone`.
 * Pure: the component owns the one timer and runs the effects.
 */

export const HOLD_MS = 900;
export const HINT_MS = 1800;
export const DONE_MS = 650;

export type HoldPhase = "idle" | "holding" | "hint" | "busy" | "done" | "gone";

export type HoldEvent =
  | { type: "press"; disabled?: boolean }
  | { type: "release" }
  /** The armed timer ran out. */
  | { type: "elapsed" }
  | { type: "settled"; ok: boolean }
  | { type: "disabled" }
  | { type: "unmount" };

export type HoldEffect =
  | { type: "arm"; ms: number }
  | { type: "clear" }
  /** Run the action. */
  | { type: "fire" }
  /** Tell the parent (refresh the list). */
  | { type: "ondone" };

export interface HoldStep { next: HoldPhase; effects: HoldEffect[] }

const stay = (phase: HoldPhase): HoldStep => ({ next: phase, effects: [] });

export function holdReducer(phase: HoldPhase, event: HoldEvent): HoldStep {
  if (phase === "gone") return stay(phase);
  if (event.type === "unmount") return { next: "gone", effects: [{ type: "clear" }] };
  switch (phase) {
    case "idle":
    case "hint":
      if (event.type === "press" && !event.disabled) return { next: "holding", effects: [{ type: "clear" }, { type: "arm", ms: HOLD_MS }] };
      if (phase === "hint" && (event.type === "elapsed" || event.type === "disabled")) return { next: "idle", effects: [{ type: "clear" }] };
      return stay(phase);
    case "holding":
      if (event.type === "release") return { next: "hint", effects: [{ type: "clear" }, { type: "arm", ms: HINT_MS }] };
      if (event.type === "disabled") return { next: "idle", effects: [{ type: "clear" }] };
      if (event.type === "elapsed") return { next: "busy", effects: [{ type: "clear" }, { type: "fire" }] };
      return stay(phase);
    case "busy":
      if (event.type === "settled") return event.ok ? { next: "done", effects: [{ type: "arm", ms: DONE_MS }] } : stay("idle");
      return stay(phase);
    case "done":
      if (event.type === "elapsed") return { next: "idle", effects: [{ type: "ondone" }] };
      return stay(phase);
  }
}
