/**
 * The console's poller: one run at a time, a trailing run on `poke()`, pause while hidden, an immediate run on
 * return when stale, two cadences, abort on stop and run generations. Time and visibility are fakes.
 */
import { describe, expect, test } from "bun:test";
import { createPoller, type PollTicket } from "../web-admin/src/lib/poller";

function fakeTime() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    schedule(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return () => { timers.delete(id); };
    },
    /** Moves the clock, firing due timers in order. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    get timers() { return timers.size; },
    nextAt: () => Math.min(...[...timers.values()].map((timer) => timer.at)),
  };
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0)); };

function gatedRun() {
  const tickets: PollTicket[] = [];
  const gates: Array<() => void> = [];
  let active = 0;
  let peak = 0;
  return {
    tickets, gates,
    get peak() { return peak; },
    run: (ticket: PollTicket) => {
      tickets.push(ticket);
      active++;
      peak = Math.max(peak, active);
      return new Promise<void>((resolve) => {
        gates.push(() => { active--; resolve(); });
        ticket.signal.addEventListener("abort", () => { active--; resolve(); }, { once: true });
      });
    },
  };
}

function visibility(initial = true) {
  let visible = initial;
  const listeners = new Set<() => void>();
  return {
    visible: () => visible,
    onVisibility: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    set(next: boolean) { visible = next; for (const listener of listeners) listener(); },
    get listeners() { return listeners.size; },
  };
}

describe("createPoller", () => {
  test("runs at once on start, then every period after the previous run ended", async () => {
    const time = fakeTime();
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 1000, schedule: time.schedule, now: time.now });
    poller.start();
    await settle();
    expect(runs).toBe(1);
    time.advance(999);
    await settle();
    expect(runs).toBe(1);
    time.advance(1);
    await settle();
    expect(runs).toBe(2);
    poller.stop();
  });

  test("single-flight: a slow run is never overlapped by the next tick or a poke", async () => {
    const time = fakeTime();
    const run = gatedRun();
    const poller = createPoller({ run: run.run, every: 100, schedule: time.schedule, now: time.now });
    poller.start();
    expect(poller.running).toBe(true);
    time.advance(1000);
    void poller.poke();
    void poller.poke();
    expect(run.tickets.length).toBe(1);
    expect(run.peak).toBe(1);
    poller.stop();
  });

  test("a poke during a run makes exactly one trailing run, which resolves the pokes", async () => {
    const time = fakeTime();
    const run = gatedRun();
    const poller = createPoller({ run: run.run, every: 10_000, schedule: time.schedule, now: time.now });
    poller.start();
    let resolved = 0;
    void poller.poke().then(() => resolved++);
    void poller.poke().then(() => resolved++);
    run.gates[0]!();
    await settle();
    expect(run.tickets.length).toBe(2);
    expect(resolved).toBe(0);
    run.gates[1]!();
    await settle();
    expect(resolved).toBe(2);
    expect(run.tickets.length).toBe(2);
    expect(run.peak).toBe(1);
    // After the trailing run the cadence resumes from its end.
    expect(time.timers).toBe(1);
    poller.stop();
  });

  test("a poke while idle runs at once and resets the period", async () => {
    const time = fakeTime();
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 1000, schedule: time.schedule, now: time.now });
    poller.start();
    await settle();
    time.advance(600);
    await poller.poke();
    expect(runs).toBe(2);
    expect(time.nextAt()).toBe(1600);
    poller.stop();
  });

  test("pauses while hidden and runs at once on return when the last run is stale", async () => {
    const time = fakeTime();
    const page = visibility(true);
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 1000, schedule: time.schedule, now: time.now, ...page });
    poller.start();
    await settle();
    page.set(false);
    expect(time.timers).toBe(0);
    time.advance(5000);
    await settle();
    expect(runs).toBe(1);
    page.set(true);
    await settle();
    expect(runs).toBe(2);
    poller.stop();
    expect(page.listeners).toBe(0);
  });

  test("returning before the period ends waits only for the rest of it", async () => {
    const time = fakeTime();
    const page = visibility(true);
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 1000, schedule: time.schedule, now: time.now, ...page });
    poller.start();
    await settle();
    time.advance(300);
    page.set(false);
    time.advance(200);
    page.set(true);
    expect(runs).toBe(1);
    expect(time.nextAt()).toBe(1000);
    time.advance(500);
    await settle();
    expect(runs).toBe(2);
    poller.stop();
  });

  test("started while hidden: nothing runs until the page is visible", async () => {
    const time = fakeTime();
    const page = visibility(false);
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 1000, schedule: time.schedule, now: time.now, ...page });
    poller.start();
    time.advance(5000);
    await settle();
    expect(runs).toBe(0);
    page.set(true);
    await settle();
    expect(runs).toBe(1);
    poller.stop();
  });

  test("dual cadence: fast while something moves, slow otherwise", async () => {
    const time = fakeTime();
    let moving = true;
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 30_000, fastEvery: 2000, fast: () => moving, schedule: time.schedule, now: time.now });
    poller.start();
    await settle();
    expect(time.nextAt()).toBe(2000);
    time.advance(2000);
    await settle();
    expect(runs).toBe(2);
    moving = false;
    time.advance(2000);
    await settle();
    expect(runs).toBe(3);
    expect(time.nextAt()).toBe(4000 + 30_000);
    poller.stop();
  });

  test("stop aborts the run on the way and schedules nothing more", async () => {
    const time = fakeTime();
    const run = gatedRun();
    const poller = createPoller({ run: run.run, every: 100, schedule: time.schedule, now: time.now });
    poller.start();
    const ticket = run.tickets[0]!;
    poller.stop();
    expect(ticket.signal.aborted).toBe(true);
    expect(ticket.current()).toBe(false);
    await settle();
    expect(time.timers).toBe(0);
    time.advance(10_000);
    await settle();
    expect(run.tickets.length).toBe(1);
    expect(poller.active).toBe(false);
    await poller.poke();
    expect(run.tickets.length).toBe(1);
  });

  test("generations: a run of a stopped session no longer counts after a restart", async () => {
    const time = fakeTime();
    const run = gatedRun();
    const applied: number[] = [];
    const poller = createPoller({
      run: async (ticket) => { await run.run(ticket); if (ticket.current()) applied.push(ticket.gen); },
      every: 1000, schedule: time.schedule, now: time.now,
    });
    poller.start();
    const first = run.tickets[0]!;
    poller.stop();
    poller.start();
    const second = run.tickets[1]!;
    expect(second.gen).toBeGreaterThan(first.gen);
    expect(first.current()).toBe(false);
    expect(second.current()).toBe(true);
    run.gates[1]!();
    await settle();
    expect(applied).toEqual([second.gen]);
    expect(poller.gen).toBe(second.gen);
    poller.stop();
  });

  test("a failed run is reported and the polling goes on", async () => {
    const time = fakeTime();
    const errors: unknown[] = [];
    let runs = 0;
    const poller = createPoller({
      run: async () => { runs++; if (runs === 1) throw new Error("down"); }, every: 500, schedule: time.schedule, now: time.now,
      onError: (err) => errors.push(err),
    });
    poller.start();
    await settle();
    expect(errors.length).toBe(1);
    time.advance(500);
    await settle();
    expect(runs).toBe(2);
    poller.stop();
  });

  test("immediate: false waits a period before the first run", async () => {
    const time = fakeTime();
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 1000, immediate: false, schedule: time.schedule, now: time.now });
    poller.start();
    await settle();
    expect(runs).toBe(0);
    time.advance(1000);
    await settle();
    expect(runs).toBe(1);
    poller.stop();
  });
  test("a poke while the page is hidden waits for the page to be visible again", async () => {
    const time = fakeTime();
    const page = visibility(true);
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 60_000, schedule: time.schedule, now: time.now, ...page });
    poller.start();
    await settle();
    expect(runs).toBe(1);
    page.set(false);
    let resolved = false;
    const poked = poller.poke().then(() => { resolved = true; });
    void poller.poke();
    await settle();
    expect(runs).toBe(1);
    expect(resolved).toBe(false);
    // Back on the page: the run that waited goes at once, although the cadence is far from due, and only once.
    time.advance(10);
    page.set(true);
    await poked;
    expect(runs).toBe(2);
    await settle();
    expect(runs).toBe(2);
    poller.stop();
  });

  test("a forced poke runs while hidden; a hidden poke resolves when the poller stops", async () => {
    const time = fakeTime();
    const page = visibility(false);
    let runs = 0;
    const poller = createPoller({ run: async () => { runs++; }, every: 1000, schedule: time.schedule, now: time.now, ...page });
    poller.start();
    expect(runs).toBe(0);
    await poller.poke({ force: true });
    expect(runs).toBe(1);
    const waiting = poller.poke();
    await settle();
    expect(runs).toBe(1);
    poller.stop();
    await waiting;
    expect(runs).toBe(1);
  });

  test("a poke during a run whose page then went hidden waits too", async () => {
    const time = fakeTime();
    const page = visibility(true);
    const run = gatedRun();
    const poller = createPoller({ run: run.run, every: 60_000, schedule: time.schedule, now: time.now, ...page });
    poller.start();
    let resolved = false;
    const poked = poller.poke().then(() => { resolved = true; });
    page.set(false);
    run.gates[0]!();
    await settle();
    expect(run.tickets.length).toBe(1);
    expect(resolved).toBe(false);
    page.set(true);
    expect(run.tickets.length).toBe(2);
    run.gates[1]!();
    await poked;
    poller.stop();
  });
});
