/**
 * SM-04: deletes with Undo, driven by a fake clock. Undo works only while a removal is pending and says so when it
 * is too late; every state change is published so the toast can drop its Undo button.
 */
import { describe, expect, test } from "bun:test";
import { UndoQueue, type Removal } from "../web-admin/src/lib/undo-queue";

function fakeClock() {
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
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    get pending() { return timers.size; },
  };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup() {
  const clock = fakeClock();
  const queue = new UndoQueue(clock, 6000);
  const events: Removal[] = [];
  queue.subscribe((removal) => events.push(removal));
  const sent: string[] = [];
  const commit = (key: string, fail = false) => async () => {
    sent.push(key);
    if (fail) throw new Error("gone wrong");
  };
  return { clock, queue, events, sent, commit };
}

describe("SM-04 UndoQueue", () => {
  test("undo inside the window: undone, nothing sent, visible again", async () => {
    const { clock, queue, sent, commit, events } = setup();
    expect(queue.add("memory:1", commit("memory:1"))).toBe(true);
    expect(queue.hidden("memory:1")).toBe(true);
    expect(queue.get("memory:1")).toEqual({ state: "pending", key: "memory:1", deadline: 6000 });
    clock.advance(3000);
    expect(queue.undo("memory:1")).toBe("undone");
    expect(queue.hidden("memory:1")).toBe(false);
    clock.advance(10_000);
    await settle();
    expect(sent).toEqual([]);
    expect(events.map((e) => e.state)).toEqual(["pending", "undone"]);
    expect(clock.pending).toBe(0);
  });

  test("the window ends: the delete is sent and the item stays hidden", async () => {
    const { clock, queue, sent, commit, events } = setup();
    let done = 0;
    queue.add("memory:2", commit("memory:2"), () => done++);
    clock.advance(6000);
    expect(queue.get("memory:2")?.state).toBe("committing");
    await settle();
    expect(sent).toEqual(["memory:2"]);
    expect(queue.get("memory:2")?.state).toBe("committed");
    expect(queue.hidden("memory:2")).toBe(true);
    expect(done).toBe(1);
    expect(events.map((e) => e.state)).toEqual(["pending", "committing", "committed"]);
  });

  test("undo after a flush is too late, and the change was published for the toast", async () => {
    const { queue, sent, commit, events } = setup();
    queue.add("memory:3", commit("memory:3"));
    await queue.flush();
    expect(sent).toEqual(["memory:3"]);
    expect(queue.undo("memory:3")).toBe("too-late");
    expect(queue.hidden("memory:3")).toBe(true);
    // The toast listens for the first state after pending to drop its Undo button.
    expect(events.find((e) => e.state !== "pending")?.state).toBe("committing");
  });

  test("undo of an unknown key", () => {
    const { queue } = setup();
    expect(queue.undo("nope")).toBe("unknown");
  });

  test("a selective flush sends only the given keys", async () => {
    const { clock, queue, sent, commit } = setup();
    queue.add("memory:10", commit("memory:10"));
    queue.add("memory:11", commit("memory:11"));
    queue.add("memory:12", commit("memory:12"));
    await queue.flush(["memory:11", "memory:12"]);
    expect(sent.sort()).toEqual(["memory:11", "memory:12"]);
    expect(queue.get("memory:10")?.state).toBe("pending");
    expect(queue.undo("memory:10")).toBe("undone");
    clock.advance(6000);
    await settle();
    expect(sent).not.toContain("memory:10");
  });

  test("a flush waits for a delete already on the way", async () => {
    const { clock, queue } = setup();
    let release!: () => void;
    queue.add("memory:20", () => new Promise<void>((resolve) => { release = resolve; }));
    clock.advance(6000);
    expect(queue.get("memory:20")?.state).toBe("committing");
    let flushed = false;
    const flushing = queue.flush().then(() => { flushed = true; });
    await settle();
    expect(flushed).toBe(false);
    release();
    await flushing;
    expect(queue.get("memory:20")?.state).toBe("committed");
  });

  test("a failed delete: failed with its message, visible again, and may be removed again", async () => {
    const { clock, queue, commit, events } = setup();
    queue.add("memory:30", commit("memory:30", true));
    clock.advance(6000);
    await settle();
    expect(queue.get("memory:30")).toEqual({ state: "failed", key: "memory:30", message: "gone wrong" });
    expect(queue.hidden("memory:30")).toBe(false);
    expect(events.at(-1)?.state).toBe("failed");
    expect(queue.add("memory:30", commit("memory:30"))).toBe(true);
  });

  test("adding the same key twice is refused while pending, sending or sent", async () => {
    const { clock, queue, commit } = setup();
    expect(queue.add("memory:40", commit("memory:40"))).toBe(true);
    expect(queue.add("memory:40", commit("memory:40"))).toBe(false);
    clock.advance(6000);
    expect(queue.add("memory:40", commit("memory:40"))).toBe(false);
    await settle();
    expect(queue.add("memory:40", commit("memory:40"))).toBe(false);
    queue.add("memory:41", commit("memory:41"));
    queue.undo("memory:41");
    expect(queue.add("memory:41", commit("memory:41"))).toBe(true);
  });

  test("dispose at session end forgets pending removals unsent and cancels their timers", async () => {
    const { clock, queue, sent, commit } = setup();
    queue.add("memory:50", commit("memory:50"));
    queue.add("memory:51", commit("memory:51"));
    const snapshot = queue.dispose();
    expect(snapshot.map((r) => r.state)).toEqual(["pending", "pending"]);
    expect(clock.pending).toBe(0);
    clock.advance(10_000);
    await settle();
    expect(sent).toEqual([]);
    expect(queue.undo("memory:50")).toBe("unknown");
    expect(queue.hidden("memory:50")).toBe(false);
  });

  test("dispose({ flush: true }) sends the pending removals first", async () => {
    const { queue, sent, commit } = setup();
    queue.add("memory:60", commit("memory:60"));
    queue.dispose({ flush: true });
    await settle();
    expect(sent).toEqual(["memory:60"]);
  });

  test("subscribers can leave", () => {
    const { queue, commit } = setup();
    const seen: string[] = [];
    const leave = queue.subscribe((removal) => seen.push(removal.state));
    queue.add("memory:70", commit("memory:70"));
    leave();
    queue.undo("memory:70");
    expect(seen).toEqual(["pending"]);
  });
});
