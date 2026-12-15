import { describe, expect, test } from "bun:test";
import { MAX_RETRY_HINT_MS, retryAfterHeaderMs, retryAfterHeadersMs, retryAfterTextMs } from "../src/llm/retry-hint";

describe("how long a provider asks to wait", () => {
  test("reads the spans providers write in an error text", () => {
    expect(retryAfterTextMs("OpenCode Go usage limit reached (5-hour, resets in 2h 18m). To keep going now…")).toBe((2 * 60 + 18) * 60_000);
    expect(retryAfterTextMs("usage limit reached (5-hour, resets in 43m)")).toBe(43 * 60_000);
    expect(retryAfterTextMs("Rate limit reached. Please try again in 20s.")).toBe(20_000);
    expect(retryAfterTextMs("Please try again in 1.5 seconds")).toBe(1_500);
    expect(retryAfterTextMs("please retry after 2 minutes and 5 seconds")).toBe(125_000);
    expect(retryAfterTextMs("Try again in 350ms")).toBe(350);
    expect(retryAfterTextMs("resets in 2h18m")).toBe((2 * 60 + 18) * 60_000);
    expect(retryAfterTextMs("retry after 1m20.5s")).toBe(80_500);
    expect(retryAfterTextMs("Please wait 2 hours")).toBe(7_200_000);
  });

  test("ignores a text that names no wait, and caps one that names too much", () => {
    expect(retryAfterTextMs("mock failure for primary")).toBeUndefined();
    expect(retryAfterTextMs("the model answered in 3s")).toBeUndefined();
    expect(retryAfterTextMs("resets in 2 months")).toBeUndefined();
    expect(retryAfterTextMs("retry 3 times")).toBeUndefined();
    expect(retryAfterTextMs(undefined)).toBeUndefined();
    expect(retryAfterTextMs("resets in 90d")).toBe(MAX_RETRY_HINT_MS);
  });

  test("reads Retry-After as seconds or as a date", () => {
    expect(retryAfterHeaderMs("120", 0)).toBe(120_000);
    expect(retryAfterHeaderMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("2015-10-21T07:27:00Z"))).toBe(60_000);
    expect(retryAfterHeaderMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("2015-10-21T08:00:00Z"))).toBeUndefined();
    expect(retryAfterHeaderMs("soon", 0)).toBeUndefined();
    expect(retryAfterHeaderMs(null, 0)).toBeUndefined();
  });

  test("prefers Retry-After-Ms, the more exact header, and falls back to Retry-After", () => {
    expect(retryAfterHeadersMs(new Headers({ "retry-after-ms": "1500", "retry-after": "2" }), 0)).toBe(1_500);
    expect(retryAfterHeadersMs(new Headers({ "retry-after-ms": "soon", "retry-after": "2" }), 0)).toBe(2_000);
    expect(retryAfterHeadersMs(new Headers({ "retry-after-ms": "0", "retry-after": "3" }), 0)).toBe(3_000);
    expect(retryAfterHeadersMs(new Headers({ "retry-after-ms": String(90 * 86_400_000) }), 0)).toBe(MAX_RETRY_HINT_MS);
    expect(retryAfterHeadersMs(new Headers(), 0)).toBeUndefined();
  });
});
