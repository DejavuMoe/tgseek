import { describe, expect, test } from "bun:test";
import { attributedJobId, detachedFromJob, withJobAttribution } from "../src/util/attribution";
import { TaskTracker } from "../src/util/tasks";

describe("job attribution (DU-94)", () => {
  test("calls inside a run carry the job's id, however deep; outside it they carry none", async () => {
    expect(attributedJobId()).toBeUndefined();
    const seen = await withJobAttribution("j1", async () => {
      await Bun.sleep(1);
      return attributedJobId();
    });
    expect(seen).toBe("j1");
    expect(attributedJobId()).toBeUndefined();
  });

  test("a timer started in a run and firing after it records nothing in the job's name", async () => {
    let late: string | undefined = "unset";
    let fired!: () => void;
    const done = new Promise<void>((resolve) => (fired = resolve));
    await withJobAttribution("j1", async () => {
      setTimeout(() => {
        late = attributedJobId();
        fired();
      }, 5);
    });
    await done;
    expect(late).toBeUndefined();
  });

  test("background work spawned from a run, and detached work, is never the job's", async () => {
    const tasks = new TaskTracker();
    const seen: (string | undefined)[] = [];
    await withJobAttribution("j1", async () => {
      tasks.spawn(async () => {
        seen.push(attributedJobId());
      });
      seen.push(detachedFromJob(() => attributedJobId()));
      seen.push(attributedJobId());
    });
    await tasks.idle(1000);
    expect(seen.sort()).toEqual(["j1", undefined, undefined]);
  });
});
