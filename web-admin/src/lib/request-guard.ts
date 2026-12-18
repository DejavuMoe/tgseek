/**
 * Two guards for requests that may overlap (a poll tick, a refresh after an action, a Retry):
 * `latest()` lets only the newest request apply its answer (and cancels the older one), and `singleFlight()`
 * runs one request at a time while never dropping one that was asked for during a run.
 */

export interface RequestTicket {
  readonly gen: number;
  /** Aborted as soon as a newer request begins or the guard is cancelled. */
  readonly signal: AbortSignal;
  /** True while no newer request began and the guard was not cancelled: only then may the answer be applied. */
  current(): boolean;
}

export interface LatestGuard {
  begin(): RequestTicket;
  /** Cancels the request on the way (unmount, a filter that no longer applies). */
  cancel(): void;
  readonly gen: number;
}

/** Latest wins: every `begin()` supersedes (and by default aborts) the request before it. */
export function latest(options: { abortPrevious?: boolean } = {}): LatestGuard {
  const abortPrevious = options.abortPrevious ?? true;
  let gen = 0;
  let controller: AbortController | null = null;
  return {
    begin() {
      if (abortPrevious) controller?.abort();
      const mine = ++gen;
      const own = new AbortController();
      controller = own;
      return { gen: mine, signal: own.signal, current: () => mine === gen && !own.signal.aborted };
    },
    cancel() {
      gen++;
      controller?.abort();
      controller = null;
    },
    get gen() { return gen; },
  };
}

export interface SingleFlight {
  /**
   * Runs now, or once more right after the run on the way when one is running (a trailing run: what was asked for
   * during a run is never dropped, and any number of requests during one run make exactly one more). The promise
   * settles with the run that covers this request.
   */
  request(): Promise<void>;
  readonly running: boolean;
}

export function singleFlight(run: () => Promise<void>): SingleFlight {
  let running = false;
  let next: { promise: Promise<void>; resolve: () => void; reject: (err: unknown) => void } | null = null;

  function launch(): Promise<void> {
    running = true;
    let outcome: Promise<void>;
    try {
      outcome = Promise.resolve(run());
    } catch (err) {
      outcome = Promise.reject(err);
    }
    const settled = () => {
      running = false;
      const queued = next;
      next = null;
      // The trailing run starts in the same step, so no request can slip in beside it.
      if (queued) launch().then(queued.resolve, queued.reject);
    };
    outcome.then(settled, settled);
    return outcome;
  }

  return {
    request() {
      if (!running) return launch();
      if (!next) {
        let resolve!: () => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<void>((ok, no) => { resolve = ok; reject = no; });
        next = { promise, resolve, reject };
      }
      return next.promise;
    },
    get running() { return running; },
  };
}
