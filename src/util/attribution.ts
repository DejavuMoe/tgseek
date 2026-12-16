import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Which scheduled job the work in progress belongs to (DU-94). A job run is entered with
 * `withJobAttribution`; every model call made inside it, however deep, is recorded with the job's
 * id, so a run's and a job's tokens and cost can be read back without passing the id through
 * every caller. It carries a label for accounting only: it never grants or checks anything.
 */
const current = new AsyncLocalStorage<{ jobId: string; open: boolean }>();

/**
 * Runs a job's work with its id attached. The label closes when the run ends, so a timer or a
 * loop that was started inside the run and outlives it records nothing in the job's name.
 */
export async function withJobAttribution<T>(jobId: string, work: () => Promise<T>): Promise<T> {
  const label = { jobId, open: true };
  try {
    return await current.run(label, work);
  } finally {
    label.open = false;
  }
}

/**
 * Runs work that is not part of whatever started it (a background task, a shared queue's
 * drain loop) without the job label, so the calls it makes for other conversations are never
 * counted as the job's.
 */
export function detachedFromJob<T>(work: () => T): T {
  return current.exit(work);
}

/** The job whose run the caller is part of, if any. */
export function attributedJobId(): string | undefined {
  const label = current.getStore();
  return label?.open ? label.jobId : undefined;
}
