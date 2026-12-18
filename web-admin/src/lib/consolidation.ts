/**
 * SM-58: tracking a memory consolidation run. A poll that fails does not forget the run (it keeps going on the
 * service): the tracker backs off and only after `MAX_FAILURES` failures in a row says it lost track, keeping
 * the run id so "check again" picks the same run up.
 */
import type { ConsolidationMode, ConsolidationRun } from "./types";

export const POLL_MS = 1500;
export const MAX_FAILURES = 3;

export type Consolidation =
  | { s: "idle" }
  | { s: "starting"; mode: ConsolidationMode }
  | { s: "tracking"; runId: string; run: ConsolidationRun | null; failures: number }
  | { s: "finished"; run: ConsolidationRun }
  | { s: "lost"; runId: string; message: string }
  /** Starting failed (another run is going, the service refused). */
  | { s: "failed"; message: string };

export type ConsolidationEvent =
  | { type: "start"; mode: ConsolidationMode }
  | { type: "started"; runId: string; run: ConsolidationRun }
  | { type: "startFailed"; message: string }
  /** Pick up a run that started before this card existed, or check a lost run again. */
  | { type: "resume"; runId: string }
  | { type: "polled"; runId: string; run: ConsolidationRun }
  | { type: "pollFailed"; runId: string; message: string }
  | { type: "dismiss" };

export const idleConsolidation: Consolidation = { s: "idle" };

export function running(state: Consolidation): boolean {
  return state.s === "starting" || (state.s === "tracking" && (state.run === null || state.run.status === "running"));
}

/** The run id being followed (also when lost): the one "check again" asks for. */
export function trackedId(state: Consolidation): string {
  return state.s === "tracking" || state.s === "lost" ? state.runId : "";
}

/** The wait before the next poll: longer after each failure in a row. */
export function nextPollIn(state: Consolidation): number {
  return state.s === "tracking" ? POLL_MS * 2 ** state.failures : POLL_MS;
}

export function consolidationReducer(state: Consolidation, event: ConsolidationEvent): Consolidation {
  switch (event.type) {
    case "start":
      if (running(state)) return state;
      return { s: "starting", mode: event.mode };
    case "started":
      if (state.s !== "starting") return state;
      return { s: "tracking", runId: event.runId, run: event.run, failures: 0 };
    case "startFailed":
      if (state.s !== "starting") return state;
      return { s: "failed", message: event.message };
    case "resume":
      if (running(state) && trackedId(state) !== event.runId) return state;
      if (state.s === "tracking" && state.runId === event.runId) return state;
      return { s: "tracking", runId: event.runId, run: null, failures: 0 };
    case "polled":
      if (state.s !== "tracking" || state.runId !== event.runId) return state;
      if (event.run.status === "running") return { s: "tracking", runId: state.runId, run: event.run, failures: 0 };
      return { s: "finished", run: event.run };
    case "pollFailed": {
      if (state.s !== "tracking" || state.runId !== event.runId) return state;
      const failures = state.failures + 1;
      if (failures >= MAX_FAILURES) return { s: "lost", runId: state.runId, message: event.message };
      return { ...state, failures };
    }
    case "dismiss":
      return running(state) ? state : idleConsolidation;
  }
}
