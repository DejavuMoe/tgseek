/**
 * Hardening of the service process for the sandbox (SB-3).
 *
 * Sandbox commands run as the service's own user. Landlock already keeps them from tracing the service
 * or reading its memory, environment and open files through /proc; making the process non-dumpable
 * (`PR_SET_DUMPABLE` 0) closes the same files a second time, in the kernel's ownership checks: /proc
 * entries of a non-dumpable process belong to root. The launcher opens /proc to an owner's command only
 * when it finds the service and PID 1 protected this way.
 *
 * Safe everywhere: off Linux, or when the C library cannot be reached, nothing happens and the
 * launcher keeps /proc closed.
 */
import { dlopen, FFIType } from "bun:ffi";

const PR_GET_DUMPABLE = 3;
const PR_SET_DUMPABLE = 4;
const LIBC_NAMES = ["libc.so.6", "libc.so"];

export interface HardenResult {
  /** The process is non-dumpable now. */
  dumpable: boolean;
  /** Why the change did not happen, when it did not. */
  reason?: string;
}

let result: HardenResult | undefined;

/** Makes this process non-dumpable (once; later calls return the first result). */
export function hardenProcess(): HardenResult {
  if (result) return result;
  if (process.platform !== "linux") return (result = { dumpable: true, reason: "not Linux" });
  let reason = "the C library could not be loaded";
  for (const name of LIBC_NAMES) {
    try {
      const libc = dlopen(name, { prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 } });
      try {
        if (libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0) {
          reason = "prctl(PR_SET_DUMPABLE) failed";
        } else if (libc.symbols.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) !== 0) {
          reason = "the process is still dumpable";
        } else {
          return (result = { dumpable: false });
        }
      } finally {
        libc.close();
      }
      break;
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    }
  }
  return (result = { dumpable: true, reason });
}
