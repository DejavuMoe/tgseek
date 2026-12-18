/** A test measures the saved settings. A save invalidates even an unfinished test. */
export type TestState<T> =
  | { s: "idle" }
  | { s: "blocked" }
  | { s: "running"; gen: number }
  | { s: "done"; gen: number; result: T }
  | { s: "failed"; gen: number; message: string };
