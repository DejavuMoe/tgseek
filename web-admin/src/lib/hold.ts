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
  /** The operator agreed in the confirmation dialog of the click path (`clickFallback`): act at once. */
  | { type: "confirmed"; disabled?: boolean }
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
      if (event.type === "confirmed" && !event.disabled) return { next: "busy", effects: [{ type: "clear" }, { type: "fire" }] };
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

/**
 * v0.6.37: what a `click` on the button means. A screen reader's activate command, voice control ("click Delete")
 * and switch access send a bare click (`detail === 0`) with no press before it, so a hold can never happen for them:
 * such a click asks in the confirmation dialog instead. A click that follows a real pointer or key press (`pressed`)
 * belongs to that press and is left to the hold; a mouse tap (`detail >= 1`) keeps showing the hint. Nothing opens
 * while the button is disabled, already acting, already done, or while its dialog is open.
 */
export function clickFallback(input: { detail: number; pressed: boolean; phase: HoldPhase; confirming: boolean; disabled: boolean }): "confirm" | "ignore" {
  if (input.detail !== 0 || input.pressed || input.confirming || input.disabled) return "ignore";
  return input.phase === "idle" || input.phase === "hint" ? "confirm" : "ignore";
}
