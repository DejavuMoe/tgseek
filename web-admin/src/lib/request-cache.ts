/**
 * SM-02: the page-level GET answers kept in memory for one session, and the requests on the way that callers
 * share. Two counters keep it honest: the mutation generation (a change was sent) and the session epoch (signed
 * in or out). A GET joins a request on the way only when both are unchanged since that request began, and its
 * answer is kept only when neither moved while it ran: an answer fetched before a change, or for the previous
 * session, never comes back as the current one. Pure; `api.ts` delegates to it.
 */

export interface CacheEntry<T = unknown> { data: T; at: number; epoch: number; generation: number }
export interface CacheTicket { readonly generation: number; readonly epoch: number }

export class RequestCache {
  #entries = new Map<string, CacheEntry>();
  #inflight = new Map<string, { ticket: CacheTicket; promise: Promise<unknown> }>();
  #generation = 0;
  #epoch = 0;

  constructor(private readonly now: () => number = Date.now) {}

  get generation(): number { return this.#generation; }
  get epoch(): number { return this.#epoch; }

  /** The counters as a request begins. */
  begin(): CacheTicket {
    return { generation: this.#generation, epoch: this.#epoch };
  }

  /** Whether `ticket` was taken under the current counters (no change sent, same session). */
  valid(ticket: CacheTicket): boolean {
    return ticket.generation === this.#generation && ticket.epoch === this.#epoch;
  }

  /** The last answer to `path` (a copy the caller may change) and when it came. */
  peek<T>(path: string): { data: T; at: number } | undefined {
    const hit = this.#entries.get(path);
    return hit ? { data: structuredClone(hit.data) as T, at: hit.at } : undefined;
  }

  /** An answer to `path` younger than `maxAge`, or a request for it on the way. */
  fresh(path: string, maxAge: number): boolean {
    const hit = this.#entries.get(path);
    return (hit !== undefined && this.now() - hit.at < maxAge) || this.mayJoin(path, this.begin());
  }

  /** A request for `path` on the way that a caller holding `ticket` may share. */
  mayJoin(path: string, ticket: CacheTicket): boolean {
    const flight = this.#inflight.get(path);
    return flight !== undefined && flight.ticket.generation === ticket.generation && flight.ticket.epoch === ticket.epoch;
  }

  /** The shared request for `path`, when `ticket` may join it. */
  join<T>(path: string, ticket: CacheTicket): Promise<T> | undefined {
    return this.mayJoin(path, ticket) ? (this.#inflight.get(path)!.promise as Promise<T>) : undefined;
  }

  /** Registers a request for `path` that later callers under the same counters share. */
  track(path: string, ticket: CacheTicket, promise: Promise<unknown>): void {
    if (!this.valid(ticket)) return;
    const flight = { ticket, promise };
    this.#inflight.set(path, flight);
    const done = () => { if (this.#inflight.get(path) === flight) this.#inflight.delete(path); };
    promise.then(done, done);
  }

  /** Keeps the answer, unless a change was sent or the session changed since `ticket`; says whether it was kept. */
  commit(path: string, ticket: CacheTicket, data: unknown): boolean {
    if (!this.valid(ticket)) return false;
    this.#entries.set(path, { data: structuredClone(data), at: this.now(), epoch: ticket.epoch, generation: ticket.generation });
    return true;
  }

  /**
   * One shared GET: joins the request on the way when allowed, otherwise starts one; the answer is kept when
   * the counters held. Every caller gets its own copy.
   */
  async share<T>(path: string, start: () => Promise<T>): Promise<T> {
    const ticket = this.begin();
    const shared = this.join<T>(path, ticket);
    if (shared) return structuredClone(await shared) as T;
    const pending = start();
    this.track(path, ticket, pending);
    const data = await pending;
    this.commit(path, ticket, data);
    return data;
  }

  /** A change was sent (call when it starts and when it ends): answers from before it are neither kept nor shared. */
  mutated(): void {
    this.#generation++;
    this.#entries.clear();
    this.#inflight.clear();
  }

  /** Signed in or out: nothing of the previous session is kept or shared. */
  newEpoch(): void {
    this.#epoch++;
    this.#entries.clear();
    this.#inflight.clear();
  }

  get size(): number { return this.#entries.size; }
}
