/**
 * The console's component and feature state machines: hold-to-act (SM-10), the log stream (SM-13), secret
 * binding (SM-16), multi-step saves (SM-22), job review (SM-28), plugin installs (SM-35/36), the note editor
 * (SM-52), consolidation tracking (SM-58), the authenticator wizard (SM-62) and the overlay helper.
 */
import { describe, expect, test } from "bun:test";
import {
  authenticatorFor, authenticatorReducer, beginForm, formError, formIdle, formSaving, submitting, type Authenticator, type AuthenticatorEvent,
} from "../web-admin/src/lib/authenticator";
import {
  consolidationReducer, idleConsolidation, MAX_FAILURES, nextPollIn, POLL_MS, running, trackedId, type Consolidation,
} from "../web-admin/src/lib/consolidation";
import { DONE_MS, HINT_MS, HOLD_MS, holdReducer, type HoldEvent, type HoldPhase } from "../web-admin/src/lib/hold";
import {
  installReducer, mayInstall, mayInstallPackage, packageBusy, packageInput, packageReducer, previewing, type InstallFlow, type PackageFlow,
} from "../web-admin/src/lib/install-flow";
import { allReviews, canApply, canRecheck, canUndo, initialReview, reviewOf, reviewReducer, type ReviewMachine } from "../web-admin/src/lib/job-review";
import {
  alignSeq, forgetHigh, initialLink, initialMark, linkStatus, logReducer, mergeBySeq, type LogEffect, type LogLink, type SeqMark,
} from "../web-admin/src/lib/log-stream";
import { closedNote, dirty, mayReindex, noteBusy, noteGen, noteReducer, type NoteEditor, type NoteEvent } from "../web-admin/src/lib/note-editor";
import { close, closeIf, is, isOpen, none, open, openUnless, type Overlay } from "../web-admin/src/lib/overlay";
import { canEdit, doneOf, editing, invalidate, isSaving, runSteps, stepDone, type SaveState } from "../web-admin/src/lib/save-pipeline";
import {
  back, boundName, commit, fromFields, pick, PreviousNames, previousOf, startDraft, unbound, type SecretBinding,
} from "../web-admin/src/lib/secret-binding";
import type { ConsolidationRun, JobReview, LogEntry, PluginPreview, Secret } from "../web-admin/src/lib/types";

// ---- SM-10 hold ---------------------------------------------------------------------

function holdRun(events: HoldEvent[], from: HoldPhase = "idle") {
  let phase = from;
  const effects: string[] = [];
  for (const event of events) {
    const step = holdReducer(phase, event);
    phase = step.next;
    effects.push(...step.effects.map((effect) => effect.type + ("ms" in effect ? ":" + effect.ms : "")));
  }
  return { phase, effects };
}

describe("SM-10 hold", () => {
  test("held to the end: fires, shows done, then tells the parent", () => {
    const { phase, effects } = holdRun([{ type: "press" }, { type: "elapsed" }, { type: "settled", ok: true }, { type: "elapsed" }]);
    expect(phase).toBe("idle");
    expect(effects).toEqual(["clear", "arm:" + HOLD_MS, "clear", "fire", "arm:" + DONE_MS, "ondone"]);
  });

  test("let go early: the hint, then back to idle; nothing fires", () => {
    const { phase, effects } = holdRun([{ type: "press" }, { type: "release" }]);
    expect(phase).toBe("hint");
    expect(effects).toEqual(["clear", "arm:" + HOLD_MS, "clear", "arm:" + HINT_MS]);
    expect(holdReducer("hint", { type: "elapsed" }).next).toBe("idle");
  });

  test("a disabled press does nothing; turning disabled while held stops", () => {
    expect(holdReducer("idle", { type: "press", disabled: true }).next).toBe("idle");
    const step = holdReducer("holding", { type: "disabled" });
    expect(step.next).toBe("idle");
    expect(step.effects).toEqual([{ type: "clear" }]);
    expect(holdReducer("hint", { type: "disabled" }).next).toBe("idle");
  });

  test("a failed action returns to idle without ondone", () => {
    expect(holdRun([{ type: "settled", ok: false }], "busy")).toEqual({ phase: "idle", effects: [] });
  });

  test("after unmount nothing happens, not even ondone", () => {
    const { phase, effects } = holdRun([{ type: "unmount" }, { type: "settled", ok: true }, { type: "elapsed" }], "busy");
    expect(phase).toBe("gone");
    expect(effects).toEqual(["clear"]);
    expect(holdRun([{ type: "unmount" }, { type: "elapsed" }], "done").effects).not.toContain("ondone");
  });

  test("events that do not apply keep the phase", () => {
    expect(holdReducer("busy", { type: "press" }).next).toBe("busy");
    expect(holdReducer("done", { type: "press" }).next).toBe("done");
    expect(holdReducer("idle", { type: "release" }).next).toBe("idle");
    expect(holdReducer("holding", { type: "press" }).next).toBe("holding");
  });
});

// ---- SM-13 log stream ---------------------------------------------------------------

const entry = (seq: number): LogEntry => ({ seq, ts: "2026-01-01T00:00:00.000Z", level: "info", msg: "m" + seq, fields: {} });

function logRun(events: Parameters<typeof logReducer>[1][], from: LogLink = initialLink) {
  let link = from;
  const effects: LogEffect[] = [];
  for (const event of events) {
    const step = logReducer(link, event);
    link = step.next;
    effects.push(...step.effects);
  }
  return { link, effects };
}

describe("SM-13 log stream", () => {
  test("opening back-fills, then connects; the stream opening makes it live", () => {
    const { link, effects } = logRun([{ type: "open", level: "info" }, { type: "backfilled", gen: 1 }, { type: "streamOpen", gen: 1 }]);
    expect(link).toEqual({ s: "live", gen: 1, level: "info" });
    expect(effects.map((e) => e.type)).toEqual(["clear", "backfill", "connect"]);
    expect(linkStatus(link)).toBe("live");
  });

  test("a refused stream waits and reconnects without clearing the lines", () => {
    const live: LogLink = { s: "live", gen: 1, level: "info" };
    const { link, effects } = logRun([
      { type: "streamError", gen: 1, closed: true },
      { type: "sessionChecked", gen: 1, signedIn: true, retryAt: 5000 },
      { type: "retry", gen: 1 },
      { type: "backfilled", gen: 2 },
      { type: "streamOpen", gen: 2 },
    ], live);
    expect(link).toEqual({ s: "live", gen: 2, level: "info" });
    expect(effects.map((e) => e.type)).toEqual(["disconnect", "checkSession", "scheduleRetry", "backfill", "connect"]);
    expect(effects.some((e) => e.type === "clear")).toBe(false);
  });

  test("a stream the browser re-opened back-fills the gap", () => {
    const live: LogLink = { s: "live", gen: 3, level: "warn" };
    const dropped = logRun([{ type: "streamError", gen: 3, closed: false }], live);
    expect(dropped.link).toEqual({ s: "retrying", gen: 3, level: "warn", by: "browser" });
    expect(linkStatus(dropped.link)).toBe("offline");
    const back = logReducer(dropped.link, { type: "streamOpen", gen: 3 });
    expect(back.next.s).toBe("live");
    expect(back.effects).toEqual([{ type: "backfill", gen: 3, level: "warn" }]);
  });

  test("only a level change clears the lines; reopening at the same level keeps them", () => {
    const changed = logReducer({ s: "live", gen: 1, level: "info" }, { type: "open", level: "error" });
    expect(changed.effects.map((e) => e.type)).toEqual(["disconnect", "clear", "backfill"]);
    const closed = logReducer({ s: "live", gen: 1, level: "info" }, { type: "close" }).next;
    expect(closed).toEqual({ s: "closed", gen: 2, level: "info" });
    expect(logReducer(closed, { type: "open", level: "info" }).effects.map((e) => e.type)).toEqual(["backfill"]);
    expect(logReducer({ s: "live", gen: 1, level: "info" }, { type: "open", level: "info" }).effects).toEqual([]);
  });

  test("a signed-out session is not retried", () => {
    const { link } = logRun([{ type: "streamError", gen: 1, closed: true }, { type: "sessionChecked", gen: 1, signedIn: false, retryAt: 0 }], { s: "live", gen: 1, level: "info" });
    expect(link.s).toBe("signedOut");
    expect(logReducer(link, { type: "retry", gen: 1 }).next).toBe(link);
  });

  test("events of an older connection are ignored", () => {
    const live: LogLink = { s: "live", gen: 4, level: "info" };
    expect(logReducer(live, { type: "streamError", gen: 3, closed: true }).next).toBe(live);
    expect(logReducer(live, { type: "backfilled", gen: 4 }).next).toBe(live);
    const filling: LogLink = { s: "backfilling", gen: 5, level: "info", streaming: true };
    expect(logReducer(filling, { type: "backfilled", gen: 5 }).effects).toEqual([]);
  });

  test("mergeBySeq appends, drops duplicates, fills gaps in order and keeps the newest", () => {
    const held = [entry(1), entry(2), entry(5)];
    expect(mergeBySeq(held, []).length).toBe(3);
    expect(mergeBySeq(held, [entry(2), entry(5)])).toBe(held);
    expect(mergeBySeq(held, [entry(6), entry(7)]).map((e) => e.seq)).toEqual([1, 2, 5, 6, 7]);
    expect(mergeBySeq(held, [entry(3), entry(4), entry(6)]).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(mergeBySeq(held, [entry(8), entry(9)], 3).map((e) => e.seq)).toEqual([5, 8, 9]);
  });

  // The service's ring numbers lines from 1 again after a restart (`src/logger.ts`).
  const at = (seq: number, minute: number, msg = "m" + seq): LogEntry =>
    ({ seq, ts: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`, level: "info", msg, fields: {} });

  /** What `LogTerminal.merge` does: align, drop the cleared range, merge. */
  function terminal(max = 1000) {
    let mark: SeqMark = initialMark;
    let entries: LogEntry[] = [];
    let clearedUpTo = 0;
    return {
      merge(raw: LogEntry[], backfill = false) {
        const aligned = alignSeq(mark, entries, raw, { backfill });
        mark = aligned.mark;
        const fresh = clearedUpTo ? aligned.entries.filter((e) => e.seq > clearedUpTo) : aligned.entries;
        entries = mergeBySeq(entries, fresh, max);
        return aligned.restarted;
      },
      clear() { clearedUpTo = Math.max(clearedUpTo, entries.at(-1)?.seq ?? 0); entries = []; },
      levelChange() { entries = []; clearedUpTo = 0; mark = forgetHigh(mark); },
      get entries() { return entries; },
      get msgs() { return entries.map((e) => e.msg); },
      get mark() { return mark; },
    };
  }

  test("a service restart with a full buffer: the new run's lines show after the old ones", () => {
    const term = terminal(3);
    expect(term.merge([at(1, 0), at(2, 0), at(3, 1), at(4, 1), at(5, 2)])).toBe(false);
    expect(term.msgs).toEqual(["m3", "m4", "m5"]);
    // Restarted: the stream after the reconnect starts at 1 again, with newer times.
    expect(term.merge([at(1, 5, "new1"), at(2, 5, "new2")])).toBe(true);
    expect(term.msgs).toEqual(["m5", "new1", "new2"]);
    expect(term.entries.map((e) => e.seq)).toEqual([5, 6, 7]);
    // The back-fill of the new run brings the same lines again: nothing doubles, nothing restarts again.
    expect(term.merge([at(1, 5, "new1"), at(2, 5, "new2"), at(3, 6, "new3")], true)).toBe(false);
    expect(term.msgs).toEqual(["new1", "new2", "new3"]);
  });

  test("a service restart after the operator cleared the panel: the new run is not hidden by the cleared range", () => {
    const term = terminal();
    term.merge([at(10, 0), at(11, 0), at(12, 1)]);
    term.clear();
    expect(term.msgs).toEqual([]);
    expect(term.merge([at(1, 4, "new1"), at(2, 4, "new2")])).toBe(true);
    expect(term.msgs).toEqual(["new1", "new2"]);
    // A back-fill of the cleared lines (before the restart) still stays cleared.
    const again = terminal();
    again.merge([at(10, 0), at(11, 0)]);
    again.clear();
    expect(again.merge([at(10, 0), at(11, 0)], true)).toBe(false);
    expect(again.msgs).toEqual([]);
  });

  test("a reconnect back-fill whose newest line is below the newest seen means a restart", () => {
    const term = terminal();
    term.merge([at(40, 0), at(41, 0)]);
    // Same clock minute, so only the numbers tell: the service's newest is 3, the console saw 41.
    expect(term.merge([at(2, 0, "new2"), at(3, 0, "new3")], true)).toBe(true);
    expect(term.msgs).toEqual(["m40", "m41", "new2", "new3"]);
  });

  test("no restart: duplicates, gaps and older lines keep their numbers", () => {
    const term = terminal();
    term.merge([at(5, 1), at(6, 2)]);
    expect(term.merge([at(5, 1), at(6, 2)], true)).toBe(false);
    expect(term.merge([at(3, 0), at(4, 1), at(7, 3)], true)).toBe(false);
    expect(term.entries.map((e) => e.seq)).toEqual([3, 4, 5, 6, 7]);
    expect(term.mark).toEqual({ base: 0, high: { seq: 7, ts: at(7, 3).ts } });
  });

  test("a level change forgets the newest line seen, so a lower newest line of the new level is no restart", () => {
    const term = terminal();
    term.merge([at(90, 1), at(91, 2)]);
    term.levelChange();
    expect(term.merge([at(12, 0, "err12")], true)).toBe(false);
    expect(term.msgs).toEqual(["err12"]);
  });
});

// ---- SM-16 secret binding ------------------------------------------------------------

const secret = (name: string, consumers: string[] = []): Secret => ({ name, kind: "api_key", allowedConsumers: consumers, updatedAt: 0 });

describe("SM-16 secret binding", () => {
  test("back from a draft returns to the previous name, never the typed one", () => {
    const drafted = startDraft(pick("old-key"), { name: "typed-new", kind: "api_key", value: "v" });
    expect(boundName(drafted)).toBe("typed-new");
    const returned = back(drafted);
    expect(returned).toEqual({ mode: "existing", name: "old-key" });
    expect(boundName(returned)).toBe("old-key");
    expect(back(startDraft(unbound, { name: "x", kind: "k", value: "" }))).toEqual(unbound);
    expect(boundName(unbound)).toBeNull();
  });

  test("helpers for the legacy bound values", () => {
    expect(pick("")).toEqual(unbound);
    expect(fromFields("a", null)).toEqual({ mode: "existing", name: "a" });
    const draft = { name: "b", kind: "k", value: "v" };
    expect(fromFields("b", draft, "a")).toEqual({ mode: "draft", draft, previous: "a" });
    expect(previousOf(fromFields("b", draft, "a"))).toBe("a");
    expect(boundName({ mode: "draft", draft: { name: "", kind: "k", value: "" }, previous: "a" })).toBeNull();
  });

  function writer() {
    const calls: string[] = [];
    return {
      calls,
      create: async (draft: { name: string }, consumer: string) => { calls.push("create:" + draft.name + ">" + consumer); },
      release: async (found: Secret, consumer: string) => { calls.push("release:" + found.name + ">" + consumer); },
    };
  }

  test("commit of a draft creates it and ends on existing; a retry does not create twice", async () => {
    const api = writer();
    const drafted: SecretBinding = { mode: "draft", draft: { name: "new-key", kind: "api_key", value: "v" }, previous: "" };
    const first = await commit(drafted, [], "mcp:x", api);
    expect(first).toEqual({ binding: { mode: "existing", name: "new-key" }, created: true, released: false });
    const again = await commit(first.binding, [secret("new-key", ["mcp:x"])], "mcp:x", api);
    expect(again.created).toBe(false);
    expect(again.released).toBe(false);
    expect(api.calls).toEqual(["create:new-key>mcp:x"]);
  });

  test("commit of a draft whose name exists releases instead of creating", async () => {
    const api = writer();
    const result = await commit({ mode: "draft", draft: { name: "shared", kind: "api_key", value: "v" }, previous: "" }, [secret("shared")], "channel:a", api);
    expect(result).toEqual({ binding: { mode: "existing", name: "shared" }, created: false, released: true });
    expect(api.calls).toEqual(["release:shared>channel:a"]);
  });

  test("commit of an existing secret releases it once; none writes nothing", async () => {
    const api = writer();
    expect((await commit(pick("k"), [secret("k")], "tool:web_search", api)).released).toBe(true);
    expect((await commit(pick("k"), [secret("k", ["tool:web_search"])], "tool:web_search", api)).released).toBe(false);
    expect(await commit(unbound, [], "x", api)).toEqual({ binding: unbound, created: false, released: false });
    expect(api.calls).toEqual(["release:k>tool:web_search"]);
  });

  test("a field drawn again while its form is open still goes back to the name bound before", () => {
    const names = new PreviousNames();
    const key = "channel:a\u0000token";
    const draft = { name: "", kind: "api_key", value: "" };
    expect(names.enter(key, pick("old-key"))).toBe("old-key");
    draft.name = "typed-new";
    // The field is drawn again: its own `previous` starts empty, the typed name is what it holds.
    names.adopt(key, "typed-new", draft);
    const restored = names.recall(key, "", "typed-new", draft);
    expect(restored).toBe("old-key");
    expect(back(fromFields("typed-new", draft, restored))).toEqual({ mode: "existing", name: "old-key" });
    // A `previous` the parent passes wins.
    expect(names.recall(key, "explicit", "typed-new", draft)).toBe("explicit");
    names.forget(key);
    expect(names.recall(key, "", "typed-new", draft)).toBe("");
    expect(names.recall(key, "", "x", null)).toBe("");
  });

  test("a form the parent opened itself remembers the name the field held, never the typed one", () => {
    const names = new PreviousNames();
    const draft = { name: "", kind: "api_key", value: "" };
    names.adopt("k", "bound", draft);
    draft.name = "bound-2";
    names.adopt("k", "bound-2", draft);
    expect(names.recall("k", "", "bound-2", draft)).toBe("bound");
    const typed = new PreviousNames();
    typed.adopt("k", "typed", { name: "typed", kind: "k", value: "" });
    expect(typed.recall("k", "", "typed", { name: "typed", kind: "k", value: "" })).toBe("");
  });

  test("a failed create leaves the draft to retry", async () => {
    const drafted: SecretBinding = { mode: "draft", draft: { name: "n", kind: "k", value: "v" }, previous: "" };
    await expect(commit(drafted, [], "c", { create: async () => { throw new Error("taken"); }, release: async () => {} })).rejects.toThrow("taken");
  });
});

// ---- SM-22 save pipeline ------------------------------------------------------------

describe("SM-22 save pipeline", () => {
  test("failure at step 2 is partial; the retry skips step 1", async () => {
    const ran: string[] = [];
    let failSecrets = true;
    const steps = [
      { id: "create" as const, run: async () => { ran.push("create"); } },
      { id: "secrets" as const, run: async () => { ran.push("secrets"); if (failSecrets) throw new Error("vault down"); } },
      { id: "start" as const, run: async () => { ran.push("start"); } },
    ];
    const states: SaveState<"create" | "secrets" | "start">[] = [];
    const partial = await runSteps(steps, editing, (s) => states.push(s));
    expect(partial).toEqual({ s: "partial", done: ["create"], failedAt: "secrets", message: "vault down" });
    expect(states.map((s) => s.s)).toEqual(["saving", "saving", "partial"]);
    expect(stepDone(partial, "create")).toBe(true);
    expect(canEdit(partial)).toBe(true);
    failSecrets = false;
    const saved = await runSteps(steps, partial);
    expect(saved).toEqual({ s: "saved", done: ["create", "secrets", "start"] });
    expect(ran).toEqual(["create", "secrets", "secrets", "start"]);
  });

  test("a run while saving is refused; a run after saved starts over", async () => {
    const saving: SaveState<"a"> = { s: "saving", step: "a", done: [] };
    expect(await runSteps([{ id: "a", run: async () => {} }], saving)).toBe(saving);
    expect(isSaving(saving)).toBe(true);
    expect(canEdit(saving)).toBe(false);
    let runs = 0;
    const steps = [{ id: "a" as const, run: async () => { runs++; } }];
    const saved = await runSteps(steps, editing);
    await runSteps(steps, saved);
    expect(runs).toBe(2);
    expect(doneOf(editing)).toEqual([]);
  });

  test("an edit to a finished step after a partial failure runs that step (and the ones after it) again", async () => {
    const ran: string[] = [];
    let failStart = true;
    let config = "v1";
    const steps = () => [
      { id: "create" as const, key: "name", run: async () => { ran.push("create"); } },
      { id: "secrets" as const, key: config, run: async () => { ran.push("secrets:" + config); } },
      { id: "start" as const, run: async () => { ran.push("start"); if (failStart) throw new Error("down"); } },
    ];
    const partial = await runSteps(steps(), editing);
    expect(partial).toEqual({ s: "partial", done: ["create", "secrets"], failedAt: "start", message: "down", keys: { create: "name", secrets: "v1" } });
    // The operator changes the field the secrets step writes, then retries.
    config = "v2";
    failStart = false;
    const saved = await runSteps(steps(), partial);
    expect(saved).toMatchObject({ s: "saved", done: ["create", "secrets", "start"], keys: { create: "name", secrets: "v2" } });
    expect(ran).toEqual(["create", "secrets:v1", "start", "secrets:v2", "start"]);
  });

  test("invalidate: the edited step and every step after it run again on Retry", async () => {
    const order = ["create", "secrets", "start"] as const;
    const partial: SaveState<(typeof order)[number]> = { s: "partial", done: ["create", "secrets"], failedAt: "start", message: "x" };
    expect(invalidate(partial, "secrets", order)).toEqual({ ...partial, done: ["create"] });
    expect(invalidate(partial, "create", order)).toEqual({ ...partial, done: [] });
    // A step that did not go through, or another state: unchanged.
    expect(invalidate(partial, "start", order)).toBe(partial);
    expect(invalidate(editing, "create", order)).toBe(editing);
    const ran: string[] = [];
    await runSteps(order.map((id) => ({ id, run: async () => { ran.push(id); } })), invalidate(partial, "secrets", order));
    expect(ran).toEqual(["secrets", "start"]);
  });

  test("the error text can be worded by the caller", async () => {
    const result = await runSteps([{ id: "x", run: async () => { throw new Error("raw"); } }], editing, undefined, () => "worded");
    expect(result).toMatchObject({ s: "partial", message: "worded" });
  });
});

// ---- SM-28 job review --------------------------------------------------------------

const review = (proposal: boolean): JobReview => ({
  jobId: "j1", title: "t", kind: "agent", executionScopeKey: "s", deliveryScopeKey: "s", creatorRole: "owner", findings: [], suggestedRequires: [],
  lastRun: null, proposal: proposal ? ({ fingerprint: "f" } as unknown as JobReview["proposal"]) : null,
});

test("Check all includes later proposals and never reports truncated pages as clean", async () => {
  const { signal } = new AbortController();
  const first = review(false), last = review(true);
  expect(await allReviews(async (after) => after === "1:id"
    ? { reviews: [last] }
    : { reviews: [first], hasMore: true, nextCursor: "1:id" }, signal)).toEqual([first, last]);
  expect(await allReviews(async () => ({ reviews: [], hasMore: true }), signal)).toBeNull();
  let pages = 0;
  expect(await allReviews(async () => ({ reviews: [], hasMore: true, nextCursor: String(++pages) }), signal)).toBeNull();
  expect(pages).toBe(20);
});

test("Check all stops requesting pages when the jobs view is refreshed", async () => {
  const controller = new AbortController();
  let pages = 0;
  const pending = allReviews(async () => {
    pages++;
    controller.abort();
    return { reviews: [], hasMore: true, nextCursor: "1:id" };
  }, controller.signal);
  await expect(pending).rejects.toThrow();
  expect(pages).toBe(1);
});

function ready(m: ReviewMachine, r: JobReview): ReviewMachine {
  return reviewReducer(m, { type: "loaded", gen: m.gen, review: r });
}

describe("SM-28 job review", () => {
  test("load, apply, reload: the job counts as changed", () => {
    let m = ready(initialReview(), review(true));
    expect(canApply(m)).toBe(true);
    m = reviewReducer(m, { type: "apply" });
    expect(m.review.s).toBe("applying");
    expect(canRecheck(m)).toBe(false);
    expect(reviewReducer(m, { type: "load" })).toBe(m);
    expect(reviewReducer(m, { type: "apply" })).toBe(m);
    m = reviewReducer(m, { type: "applied", at: 42 });
    expect(m.review.s).toBe("loading");
    expect(m.changed).toBe(true);
    expect(m.lastRepairAt).toBe(42);
    m = ready(m, review(false));
    expect(canApply(m)).toBe(false);
    expect(canUndo(m)).toBe(true);
  });

  test("a stale fix marks the job changed and shows stale", () => {
    let m = reviewReducer(ready(initialReview(), review(true)), { type: "apply" });
    m = reviewReducer(m, { type: "applyFailed", code: "REPAIR_STALE", message: "stale" });
    expect(m.review.s).toBe("stale");
    expect(m.changed).toBe(true);
    expect(reviewReducer(m, { type: "apply" })).toBe(m);
    expect(canRecheck(m)).toBe(true);
  });

  test("other failures show the error over the last review", () => {
    let m = reviewReducer(ready(initialReview(), review(true)), { type: "apply" });
    m = reviewReducer(m, { type: "applyFailed", code: "INTERNAL", message: "boom" });
    expect(m.review).toMatchObject({ s: "error", message: "boom" });
    expect(reviewOf(m.review)?.jobId).toBe("j1");
    expect(m.changed).toBe(false);
  });

  test("undo: refused while busy; a missing repair clears it and marks the job changed", () => {
    let m = ready(initialReview(10), review(false));
    m = reviewReducer(m, { type: "undo" });
    expect(m.review.s).toBe("undoing");
    expect(reviewReducer(m, { type: "load" })).toBe(m);
    expect(reviewReducer(m, { type: "undo" })).toBe(m);
    const gone = reviewReducer(m, { type: "undoFailed", code: "REPAIR_UNDO_NONE", message: "none" });
    expect(gone.lastRepairAt).toBeNull();
    expect(gone.changed).toBe(true);
    const undone = reviewReducer(m, { type: "undone" });
    expect(undone.lastRepairAt).toBeNull();
    expect(undone.review.s).toBe("loading");
    expect(canUndo(ready(initialReview(null), review(false)))).toBe(false);
  });

  test("a first check that failed offers no undo, even with a repair on record", () => {
    let m = initialReview(10);
    m = reviewReducer(m, { type: "loadFailed", gen: m.gen, message: "down" });
    expect(m.review).toEqual({ s: "error", message: "down", review: null });
    expect(canUndo(m)).toBe(false);
    expect(reviewReducer(m, { type: "undo" })).toBe(m);
    // Once a check succeeds, the repair on record can be undone.
    m = reviewReducer(m, { type: "load" });
    m = ready(m, review(false));
    expect(canUndo(m)).toBe(true);
    // An error shown over a review still offers it.
    m = reviewReducer(m, { type: "load" });
    m = reviewReducer(m, { type: "loadFailed", gen: m.gen, message: "again" });
    expect(canUndo(m)).toBe(true);
  });

  test("an older load answer is ignored; a failed load keeps the review", () => {
    let m = ready(initialReview(), review(true));
    m = reviewReducer(m, { type: "load" });
    const older = reviewReducer(m, { type: "loaded", gen: m.gen - 1, review: review(false) });
    expect(older).toBe(m);
    m = reviewReducer(m, { type: "loadFailed", gen: m.gen, message: "down" });
    expect(m.review).toMatchObject({ s: "error", message: "down" });
    expect(reviewOf(m.review)?.proposal).not.toBeNull();
  });
});

// ---- SM-35 / SM-36 installs ---------------------------------------------------------------

const preview = (requiresApproval: boolean, compatible = true): PluginPreview => ({ requiresApproval, compatible } as PluginPreview);

describe("SM-35 / SM-36 install flows", () => {
  test("marketplace: review, approve, install; no install before approval", () => {
    let flow: InstallFlow = installReducer(previewing, { type: "previewed", preview: preview(true) });
    expect(mayInstall(flow)).toBe(false);
    expect(installReducer(flow, { type: "install" })).toBe(flow);
    flow = installReducer(flow, { type: "approve", approved: true });
    flow = installReducer(flow, { type: "install" });
    expect(flow.s).toBe("installing");
    flow = installReducer(flow, { type: "failed", message: "nope" });
    expect(flow).toMatchObject({ s: "failed", message: "nope" });
    flow = installReducer(flow, { type: "retry" });
    expect(flow).toMatchObject({ s: "review", approved: false });
  });

  test("marketplace: no approval needed installs at once; an incompatible plugin never does", () => {
    expect(mayInstall(installReducer(previewing, { type: "previewed", preview: preview(false) }))).toBe(true);
    expect(mayInstall({ s: "review", preview: preview(false, false), approved: true })).toBe(false);
    const failed = installReducer(previewing, { type: "failed", message: "x" });
    expect(installReducer(failed, { type: "retry" })).toEqual(previewing);
  });

  test("package: install only while the inputs are the reviewed ones", () => {
    let flow: PackageFlow = packageReducer(packageInput, { type: "review", inputsKey: "file:a" });
    expect(packageBusy(flow)).toBe(true);
    expect(packageReducer(flow, { type: "inputsChanged" })).toBe(flow);
    flow = packageReducer(flow, { type: "reviewed", inputsKey: "file:a", preview: preview(true) });
    flow = packageReducer(flow, { type: "approve", approved: true });
    expect(mayInstallPackage(flow, "file:b")).toBe(false);
    expect(packageReducer(flow, { type: "install", inputsKey: "file:b" })).toBe(flow);
    expect(mayInstallPackage(flow, "file:a")).toBe(true);
    const installing = packageReducer(flow, { type: "install", inputsKey: "file:a" });
    expect(installing.s).toBe("installing");
    expect(packageReducer(installing, { type: "installFailed", message: "bad" })).toMatchObject({ s: "failed", message: "bad" });
    expect(packageReducer(flow, { type: "inputsChanged" })).toEqual(packageInput);
  });

  test("package: a review answer for other inputs is ignored", () => {
    const flow = packageReducer(packageInput, { type: "review", inputsKey: "url:x" });
    expect(packageReducer(flow, { type: "reviewed", inputsKey: "url:y", preview: preview(false) })).toBe(flow);
    expect(packageReducer(flow, { type: "reviewFailed", inputsKey: "url:x", message: "404" })).toMatchObject({ s: "failed" });
  });
});

// ---- SM-52 note editor ------------------------------------------------------------------

function notes(events: NoteEvent[], from: NoteEditor = closedNote): NoteEditor {
  return events.reduce(noteReducer, from);
}

describe("SM-52 note editor", () => {
  test("open, edit, save: dirty follows the saved text", () => {
    let editor = notes([{ type: "open", path: "a.md", gen: 1 }]);
    expect(noteBusy(editor)).toBe(true);
    expect(noteReducer(editor, { type: "save" })).toBe(editor);
    editor = notes([{ type: "opened", path: "a.md", gen: 1, content: "x" }, { type: "edit", content: "xy" }], editor);
    expect(dirty(editor)).toBe(true);
    editor = noteReducer(editor, { type: "save" });
    expect(editor.s).toBe("saving");
    expect(mayReindex(editor)).toBe(false);
    expect(noteReducer(editor, { type: "edit", content: "z" })).toBe(editor);
    editor = noteReducer(editor, { type: "saved", content: "xy" });
    expect(editor).toEqual({ s: "existing", path: "a.md", saved: "xy", content: "xy" });
    expect(dirty(editor)).toBe(false);
  });

  test("a failed save keeps the edits; a new note needs a path", () => {
    let editor = notes([{ type: "create" }, { type: "edit", content: "draft" }]);
    expect(dirty(editor)).toBe(true);
    expect(noteReducer(editor, { type: "save" })).toBe(editor);
    editor = notes([{ type: "rename", path: " b.md " }, { type: "save" }], editor);
    expect(editor).toMatchObject({ s: "saving", from: "new", path: "b.md" });
    expect(noteReducer(editor, { type: "saveFailed" })).toEqual({ s: "new", path: "b.md", content: "draft" });
  });

  test("an answer for another path is ignored; delete and its failure", () => {
    const opening = notes([{ type: "open", path: "a.md", gen: 1 }]);
    expect(noteReducer(opening, { type: "opened", path: "b.md", gen: 1, content: "" })).toBe(opening);
    expect(noteReducer(opening, { type: "openFailed", path: "a.md", gen: 1 })).toEqual(closedNote);
    let editor = notes([{ type: "opened", path: "a.md", gen: 1, content: "x" }, { type: "delete" }], opening);
    expect(editor.s).toBe("deleting");
    expect(noteReducer(editor, { type: "close" })).toBe(editor);
    expect(noteReducer(editor, { type: "deleteFailed" }).s).toBe("existing");
    editor = noteReducer(editor, { type: "deleted" });
    expect(editor).toEqual(closedNote);
  });

  test("closing and opening the same path again ignores the answer of the earlier open", () => {
    const gen = noteGen();
    const first = gen();
    let editor = notes([{ type: "open", path: "a.md", gen: first }, { type: "close" }]);
    expect(editor).toEqual(closedNote);
    const second = gen();
    expect(second).toBeGreaterThan(first);
    editor = noteReducer(editor, { type: "open", path: "a.md", gen: second });
    // The first open's answer (the text before a save elsewhere) arrives late: not this open's.
    expect(noteReducer(editor, { type: "opened", path: "a.md", gen: first, content: "old" })).toBe(editor);
    expect(noteReducer(editor, { type: "openFailed", path: "a.md", gen: first })).toBe(editor);
    editor = noteReducer(editor, { type: "opened", path: "a.md", gen: second, content: "new" });
    expect(editor).toEqual({ s: "existing", path: "a.md", saved: "new", content: "new" });
  });
});

// ---- SM-58 consolidation -------------------------------------------------------------

const run = (status: ConsolidationRun["status"]): ConsolidationRun => ({
  runId: "r1", source: "manual", mode: "deterministic", scopeKey: null, status, startedAt: 0, finishedAt: null, report: null,
});

describe("SM-58 consolidation tracking", () => {
  test("start, track, finish", () => {
    let state: Consolidation = consolidationReducer(idleConsolidation, { type: "start", mode: "deterministic" });
    expect(running(state)).toBe(true);
    expect(consolidationReducer(state, { type: "start", mode: "full" })).toBe(state);
    state = consolidationReducer(state, { type: "started", runId: "r1", run: run("running") });
    expect(trackedId(state)).toBe("r1");
    state = consolidationReducer(state, { type: "polled", runId: "r1", run: run("success") });
    expect(state.s).toBe("finished");
    expect(running(state)).toBe(false);
  });

  test("one failed poll does not lose the run; only repeated failures do, and Retry resumes it", () => {
    let state: Consolidation = { s: "tracking", runId: "r1", run: run("running"), failures: 0 };
    state = consolidationReducer(state, { type: "pollFailed", runId: "r1", message: "down" });
    expect(state).toMatchObject({ s: "tracking", failures: 1 });
    expect(nextPollIn(state)).toBe(POLL_MS * 2);
    for (let i = 1; i < MAX_FAILURES; i++) state = consolidationReducer(state, { type: "pollFailed", runId: "r1", message: "down" });
    expect(state).toEqual({ s: "lost", runId: "r1", message: "down" });
    expect(trackedId(state)).toBe("r1");
    state = consolidationReducer(state, { type: "resume", runId: "r1" });
    expect(state).toEqual({ s: "tracking", runId: "r1", run: null, failures: 0 });
    state = consolidationReducer(state, { type: "polled", runId: "r1", run: run("running") });
    expect(state).toMatchObject({ s: "tracking", failures: 0 });
  });

  test("answers about another run are ignored; a refused start says why", () => {
    const tracking: Consolidation = { s: "tracking", runId: "r1", run: null, failures: 0 };
    expect(consolidationReducer(tracking, { type: "polled", runId: "r2", run: run("success") })).toBe(tracking);
    expect(consolidationReducer(tracking, { type: "resume", runId: "r2" })).toBe(tracking);
    const failed = consolidationReducer({ s: "starting", mode: "full" }, { type: "startFailed", message: "busy" });
    expect(failed).toEqual({ s: "failed", message: "busy" });
    expect(consolidationReducer(failed, { type: "dismiss" })).toEqual(idleConsolidation);
    expect(consolidationReducer(tracking, { type: "dismiss" })).toBe(tracking);
  });
});

// ---- SM-62 authenticator ---------------------------------------------------------------

function auth(events: AuthenticatorEvent[], from: Authenticator): Authenticator {
  return events.reduce(authenticatorReducer, from);
}

describe("SM-62 authenticator", () => {
  test("enrol: code, submit, recovery codes kept, on", () => {
    let state = auth([{ type: "begin", secret: "S", uri: "otpauth://x" }, { type: "editCode", code: "123456" }, { type: "submit" }], authenticatorFor(false));
    expect(submitting(state)).toBe(true);
    expect(authenticatorReducer(state, { type: "editCode", code: "9" })).toBe(state);
    state = authenticatorReducer(state, { type: "enabled", codes: ["a", "b"] });
    expect(state).toEqual({ s: "recovery", codes: ["a", "b"], saved: false });
    expect(authenticatorReducer(state, { type: "finish" })).toBe(state);
    state = auth([{ type: "codesSaved", saved: true }, { type: "finish" }], state);
    expect(state).toEqual({ s: "on" });
  });

  test("a wrong code shows its error in the enrol form and keeps the wizard", () => {
    const state = auth([{ type: "begin", secret: "S", uri: "u" }, { type: "editCode", code: "000000" }, { type: "submit" }, { type: "failed", message: "wrong" }], authenticatorFor(false));
    expect(state).toMatchObject({ s: "enrolling", submitting: false, error: "wrong", code: "000000" });
    expect(authenticatorReducer(state, { type: "editCode", code: "1" })).toMatchObject({ error: "" });
  });

  test("disable needs a password and its own code; cancel goes back", () => {
    let state = authenticatorReducer(authenticatorFor(true), { type: "startDisable" });
    expect(state).toMatchObject({ s: "disabling", code: "" });
    expect(authenticatorReducer(state, { type: "submit" })).toBe(state);
    expect(authenticatorReducer(state, { type: "cancel" })).toEqual({ s: "on" });
    state = auth([{ type: "editPassword", password: "pw" }, { type: "editCode", code: "123456" }, { type: "submit" }, { type: "disabled" }], state);
    expect(state).toEqual({ s: "off" });
    expect(authenticatorReducer({ s: "off" }, { type: "startDisable" })).toEqual({ s: "off" });
    expect(authenticatorReducer({ s: "on" }, { type: "begin", secret: "S", uri: "u" })).toEqual({ s: "on" });
  });

  test("one status per form", () => {
    expect(beginForm(formIdle)).toEqual({ s: "saving" });
    expect(beginForm({ s: "saving" })).toBeNull();
    expect(formSaving({ s: "saving" })).toBe(true);
    expect(formError({ s: "error", message: "m" })).toBe("m");
    expect(formError(formIdle)).toBe("");
  });
});

// ---- overlay -------------------------------------------------------------------------------

describe("overlay", () => {
  type Page = Overlay<{ edit: { id: string }; palette: object }>;

  test("one overlay at a time, carrying what it was opened for", () => {
    let overlay: Page = none;
    expect(isOpen(overlay)).toBe(false);
    overlay = open<{ edit: { id: string }; palette: object }, "edit">("edit", { id: "p1" });
    expect(is(overlay, "edit") && overlay.id).toBe("p1");
    expect(isOpen(overlay)).toBe(true);
    expect(closeIf(overlay, "palette")).toBe(overlay);
    expect(closeIf(overlay, "edit")).toEqual(none);
    expect(close()).toEqual(none);
  });

  test("opening over a modal is refused", () => {
    const current: Page = none;
    const palette: Page = { kind: "palette" };
    expect(openUnless(current, palette, true)).toBe(current);
    expect(openUnless(current, palette, false)).toBe(palette);
  });
});
