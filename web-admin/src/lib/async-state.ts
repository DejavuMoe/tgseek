/**
 * One value the console loads from the service, as a single state instead of `loading` / `error` / `data` flags.
 * Every request carries a generation: an answer to an older request than the state already saw is ignored, and a
 * refresh or a failure keeps the last good value (`previous`) so the screen never drops to empty or to a claim it
 * cannot back. Rune-free: components keep one `$state` holding it and call these functions.
 */
export type AsyncState<T> =
  | { status: "idle" }
  | { status: "loading"; previous: T | null; gen: number }
  | { status: "ready"; data: T; at: number; gen: number }
  | { status: "error"; message: string; previous: T | null; gen: number };

export const idle: AsyncState<never> = { status: "idle" };

/** The generation the state last moved at; `idle` has none. */
export function genOf<T>(state: AsyncState<T>): number {
  return state.status === "idle" ? -Infinity : state.gen;
}

/** The value to show: the loaded one, or the last good one while a refresh runs or after it failed. */
export function dataOf<T>(state: AsyncState<T>): T | null {
  switch (state.status) {
    case "ready": return state.data;
    case "loading":
    case "error": return state.previous;
    default: return null;
  }
}

/** A request of generation `gen` started. An older one than the state already saw changes nothing. */
export function loading<T>(state: AsyncState<T>, gen: number): AsyncState<T> {
  if (gen < genOf(state)) return state;
  return { status: "loading", previous: dataOf(state), gen };
}

/** The answer of the request of generation `gen`; ignored when a newer request already moved the state. */
export function settle<T>(state: AsyncState<T>, gen: number, data: T, at: number): AsyncState<T> {
  if (gen < genOf(state)) return state;
  return { status: "ready", data, at, gen };
}

/** The request of generation `gen` failed; the last good value stays. Ignored when a newer request moved the state. */
export function fail<T>(state: AsyncState<T>, gen: number, message: string): AsyncState<T> {
  if (gen < genOf(state)) return state;
  return { status: "error", message, previous: dataOf(state), gen };
}

export const isLoading = <T>(state: AsyncState<T>): boolean => state.status === "loading";
export const errorOf = <T>(state: AsyncState<T>): string => (state.status === "error" ? state.message : "");
