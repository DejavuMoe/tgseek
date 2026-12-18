/**
 * SM-28: the review of one scheduled job, its proposed fix and the undo of that fix. One state instead of
 * `loading` / `busy` / `stale` / `error` flags: a check cannot start while a fix is applied or undone, a fix
 * applies only from a fresh review that proposes one, and every outcome that changed the job (including a fix
 * refused because the job changed, or an undo that found nothing to undo) marks the list for a reload.
 */
import type { JobReview, JobReviewPage } from "./types";

/** A truncated check must never look like a clean report. */
export async function allReviews(page: (after?: string) => Promise<JobReviewPage>, signal: AbortSignal): Promise<JobReview[] | null> {
  const reviews: JobReview[] = [];
  let after: string | undefined;
  for (let i = 0; i < 20; i++) {
    signal.throwIfAborted();
    const result = await page(after);
    reviews.push(...result.reviews);
    if (!result.hasMore) return reviews;
    if (!result.nextCursor || result.nextCursor === after) return null;
    after = result.nextCursor;
  }
  return null;
}

export type Review =
  | { s: "loading"; previous: JobReview | null; gen: number }
  | { s: "ready"; review: JobReview }
  /** The fix was refused: the job changed after this check. */
  | { s: "stale"; review: JobReview }
  | { s: "applying"; review: JobReview }
  | { s: "undoing"; review: JobReview }
  | { s: "error"; message: string; review: JobReview | null };

export interface ReviewMachine {
  review: Review;
  /** A fix or an undo changed the job in this session: the list reloads when the drawer closes. */
  changed: boolean;
  lastRepairAt: number | null;
  gen: number;
}

export type ReviewEvent =
  | { type: "load" }
  | { type: "loaded"; gen: number; review: JobReview }
  | { type: "loadFailed"; gen: number; message: string }
  | { type: "apply" }
  | { type: "applied"; at: number }
  | { type: "applyFailed"; code: string; message: string }
  | { type: "undo" }
  | { type: "undone" }
  | { type: "undoFailed"; code: string; message: string };

export function initialReview(lastRepairAt: number | null = null): ReviewMachine {
  return { review: { s: "loading", previous: null, gen: 1 }, changed: false, lastRepairAt, gen: 1 };
}

/** The review on screen, whatever is happening to it. */
export function reviewOf(review: Review): JobReview | null {
  return review.s === "loading" ? review.previous : review.review;
}

export const busy = (review: Review): boolean => review.s === "applying" || review.s === "undoing";
export const canApply = (m: ReviewMachine): boolean => m.review.s === "ready" && m.review.review.proposal !== null;
export const canRecheck = (m: ReviewMachine): boolean => !busy(m.review) && m.review.s !== "loading";
/**
 * Undo is offered only over a review on screen: a ready or stale one, or an error shown over a review. A first
 * check that failed (`error` with no review) knows nothing about the job, so it offers no undo.
 */
export const canUndo = (m: ReviewMachine): boolean =>
  m.lastRepairAt !== null && (m.review.s === "ready" || m.review.s === "stale" || (m.review.s === "error" && m.review.review !== null));

/** Codes after which the job is not what the list shows any more. */
const CHANGED_CODES = new Set(["REPAIR_STALE", "REPAIR_NONE", "REPAIR_UNDO_NONE", "REPAIR_UNDO_CHANGED"]);

export function reviewReducer(m: ReviewMachine, event: ReviewEvent): ReviewMachine {
  const shown = reviewOf(m.review);
  switch (event.type) {
    case "load": {
      if (busy(m.review)) return m;
      const gen = m.gen + 1;
      return { ...m, gen, review: { s: "loading", previous: shown, gen } };
    }
    case "loaded":
      if (event.gen !== m.gen || m.review.s !== "loading") return m;
      return { ...m, review: { s: "ready", review: event.review } };
    case "loadFailed":
      if (event.gen !== m.gen || m.review.s !== "loading") return m;
      return { ...m, review: { s: "error", message: event.message, review: shown } };
    case "apply":
      if (!canApply(m) || m.review.s !== "ready") return m;
      return { ...m, review: { s: "applying", review: m.review.review } };
    case "applied": {
      if (m.review.s !== "applying") return m;
      // The fix went through: check again at once (the caller loads with the new generation).
      const gen = m.gen + 1;
      return { ...m, changed: true, lastRepairAt: event.at, gen, review: { s: "loading", previous: m.review.review, gen } };
    }
    case "applyFailed": {
      if (m.review.s !== "applying") return m;
      const changed = m.changed || CHANGED_CODES.has(event.code);
      if (event.code === "REPAIR_STALE") return { ...m, changed, review: { s: "stale", review: m.review.review } };
      return { ...m, changed, review: { s: "error", message: event.message, review: m.review.review } };
    }
    case "undo":
      if (!canUndo(m) || !shown) return m;
      return { ...m, review: { s: "undoing", review: shown } };
    case "undone": {
      if (m.review.s !== "undoing") return m;
      const gen = m.gen + 1;
      return { ...m, changed: true, lastRepairAt: null, gen, review: { s: "loading", previous: m.review.review, gen } };
    }
    case "undoFailed": {
      if (m.review.s !== "undoing") return m;
      const gone = event.code === "REPAIR_UNDO_NONE" || event.code === "REPAIR_UNDO_CHANGED";
      return {
        ...m, changed: m.changed || CHANGED_CODES.has(event.code), lastRepairAt: gone ? null : m.lastRepairAt,
        review: { s: "error", message: event.message, review: m.review.review },
      };
    }
  }
}
