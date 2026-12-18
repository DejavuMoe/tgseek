/**
 * Polls the service for a screen that shows live state. One run at a time (a slow service never gets
 * overlapping requests), a `poke()` during a run makes exactly one more run right after it, the polling pauses
 * while the page is hidden and runs at once on return when its last run is older than the cadence, it may poll
 * faster while something is moving (`fast()`), and `stop()` aborts the run on the way and schedules nothing more.
 * Time and visibility are injected, so the logic is tested without a browser.
 */

export type Cancel = () => void;

export interface PollTicket {
  /** Counts every run of this poller; a newer run always has a higher one. */
  readonly gen: number;
  readonly signal: AbortSignal;
  /** False once the poller stopped (or restarted) after this run began: its answer is not applied. */
  current(): boolean;
}

export interface PollerOptions {
  run(ticket: PollTicket): Promise<void>;
  /** The cadence in ms. */
  every: number;
  /** The cadence while `fast()` is true (a task running, a sync in progress). */
  fastEvery?: number;
  fast?(): boolean;
  /** Whether the page is visible; default always. */
  visible?(): boolean;
  /** Subscribes to visibility changes; returns the unsubscribe. */
  onVisibility?(listener: () => void): Cancel;
  /** Default `setTimeout`. */
  schedule?(fn: () => void, ms: number): Cancel;
  now?(): number;
  /** A run that failed; the polling goes on. */
  onError?(err: unknown): void;
  /** Run at once on `start()` (default) or only after the first period. */
  immediate?: boolean;
}

export interface Poller {
  start(): void;
  stop(): void;
  /** Runs now, or once more right after the run on the way. Resolves when that run ended. */
  poke(): Promise<void>;
  /** A run is on the way. */
  readonly running: boolean;
  /** Started and not stopped. */
  readonly active: boolean;
  readonly gen: number;
}

const defaultSchedule = (fn: () => void, ms: number): Cancel => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

export function createPoller(options: PollerOptions): Poller {
  const schedule = options.schedule ?? defaultSchedule;
  const now = options.now ?? Date.now;
  const visible = options.visible ?? (() => true);

  let active = false;
  /** Bumped by every start and stop: a run of an earlier session no longer counts. */
  let session = 0;
  let gen = 0;
  let inFlight: { controller: AbortController; session: number } | null = null;
  let trailing: { promise: Promise<void>; resolve: () => void } | null = null;
  let timer: Cancel | null = null;
  let unsubscribe: Cancel | null = null;
  let lastRunAt = -Infinity;

  const cadence = () => (options.fastEvery !== undefined && options.fast?.() ? options.fastEvery : options.every);

  function clearTimer() {
    timer?.();
    timer = null;
  }

  function arm(ms: number) {
    clearTimer();
    if (!active || !visible()) return;
    timer = schedule(() => { timer = null; void launch(); }, Math.max(0, ms));
  }

  async function launch(): Promise<void> {
    if (!active) return;
    if (inFlight) return poke();
    clearTimer();
    const controller = new AbortController();
    const mine = { controller, session };
    inFlight = mine;
    const ticket: PollTicket = { gen: ++gen, signal: controller.signal, current: () => active && mine.session === session && !controller.signal.aborted };
    lastRunAt = now();
    try {
      await options.run(ticket);
    } catch (err) {
      if (ticket.current()) options.onError?.(err);
    } finally {
      if (inFlight === mine) inFlight = null;
    }
    // A run of a session that ended neither reschedules nor serves the trailing request of the new one.
    if (mine.session !== session) return;
    const queued = trailing;
    trailing = null;
    if (queued) {
      await launch();
      queued.resolve();
      return;
    }
    arm(cadence());
  }

  function poke(): Promise<void> {
    if (!active) return Promise.resolve();
    if (!inFlight) return launch();
    if (!trailing) {
      let resolve!: () => void;
      const promise = new Promise<void>((ok) => { resolve = ok; });
      trailing = { promise, resolve };
    }
    return trailing.promise;
  }

  function onVisibility() {
    if (!active) return;
    if (!visible()) { clearTimer(); return; }
    if (inFlight) return;
    const due = lastRunAt + cadence() - now();
    if (due <= 0) void launch();
    else arm(due);
  }

  return {
    start() {
      if (active) return;
      active = true;
      session++;
      unsubscribe = options.onVisibility?.(onVisibility) ?? null;
      if (!visible()) return;
      if (options.immediate === false) { lastRunAt = now(); arm(cadence()); }
      else void launch();
    },
    stop() {
      if (!active) return;
      active = false;
      session++;
      clearTimer();
      unsubscribe?.();
      unsubscribe = null;
      inFlight?.controller.abort();
      inFlight = null;
      const queued = trailing;
      trailing = null;
      queued?.resolve();
    },
    poke,
    get running() { return inFlight !== null; },
    get active() { return active; },
    get gen() { return gen; },
  };
}
