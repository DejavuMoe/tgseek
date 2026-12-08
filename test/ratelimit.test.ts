import { expect, test } from "bun:test";
import { ChatRateLimiter, type RateLimits } from "../src/util/ratelimit";
import { dmScope, groupScope } from "./helpers";

const chat = (n: number) => groupScope(`-100${n}`);
const user = (n: number) => `main:${n}`;

test("the chat limit is shared and resets on an exact rolling boundary", () => {
  let now = 100_000;
  const limiter = new ChatRateLimiter({ limits: { chatPerMin: 2, userPerMin: 0 }, now: () => now });
  expect(limiter.check(chat(1), user(11))).toEqual({ allowed: true, retryAfterMs: 0 });
  now += 500;
  expect(limiter.check(chat(1), user(12)).allowed).toBe(true);
  expect(limiter.check(chat(1), user(13))).toEqual({ allowed: false, retryAfterMs: 59_500 });
  expect(limiter.check(chat(2), user(13)).allowed).toBe(true);
  now = 159_999;
  expect(limiter.check(chat(1), user(13))).toEqual({ allowed: false, retryAfterMs: 1 });
  now++;
  expect(limiter.check(chat(1), user(13)).allowed).toBe(true);
  expect(limiter.check(chat(1), user(13))).toEqual({ allowed: false, retryAfterMs: 500 });
});

test("user limits span chats and denied attempts charge neither bucket", () => {
  let now = 0;
  const limiter = new ChatRateLimiter({ limits: { chatPerMin: 1, userPerMin: 1 }, now: () => now });
  expect(limiter.check(chat(1), user(11)).allowed).toBe(true);
  expect(limiter.check(chat(2), user(11)).allowed).toBe(false);
  expect(limiter.check(chat(2), user(12)).allowed).toBe(true);
  expect(limiter.check(chat(2), user(13)).allowed).toBe(false);
  expect(limiter.check(chat(3), user(13)).allowed).toBe(true);
  now += 60_000;
  expect(limiter.check(chat(2), user(11)).allowed).toBe(true);
});

test("retry time covers both buckets, and exempt callers never consume quota", () => {
  let now = 0;
  const limiter = new ChatRateLimiter({ limits: { chatPerMin: 1, userPerMin: 1 }, now: () => now });
  expect(limiter.check(chat(1), user(99), true).allowed).toBe(true);
  expect(limiter.check(chat(1), user(11)).allowed).toBe(true);
  now += 10_000;
  expect(limiter.check(chat(2), user(12)).allowed).toBe(true);
  expect(limiter.check(chat(2), user(11))).toEqual({ allowed: false, retryAfterMs: 60_000 });
  expect(limiter.check(chat(1), user(12))).toEqual({ allowed: false, retryAfterMs: 60_000 });
  expect(limiter.check(chat(2), user(99), true)).toEqual({ allowed: true, retryAfterMs: 0 });
});

test("the same user id on two channel instances is two users", () => {
  const limiter = new ChatRateLimiter({ limits: { chatPerMin: 0, userPerMin: 1 }, now: () => 0 });
  expect(limiter.check(dmScope("7", "main"), "main:7").allowed).toBe(true);
  expect(limiter.check(dmScope("7", "main"), "main:7").allowed).toBe(false);
  expect(limiter.check(dmScope("7", "second"), "second:7").allowed).toBe(true);
});

test("disabled limits and anonymous senders do not build a user bucket", () => {
  const unlimited = new ChatRateLimiter({ limits: { chatPerMin: 0, userPerMin: 0 } });
  const usersOnly = new ChatRateLimiter({ limits: { chatPerMin: 0, userPerMin: 1 } });
  for (let i = 0; i < 30; i++) {
    expect(unlimited.check(chat(1), user(2)).allowed).toBe(true);
    expect(usersOnly.check(chat(1), null).allowed).toBe(true);
  }
  expect(usersOnly.check(chat(1), user(2)).allowed).toBe(true);
  expect(usersOnly.check(chat(1), user(2)).allowed).toBe(false);
});

test("limits are read on every check, so a change in the console applies at once", () => {
  const limits: RateLimits = { chatPerMin: 1, userPerMin: 0 };
  const limiter = new ChatRateLimiter({ limits: () => limits, now: () => 0 });
  expect(limiter.check(chat(1), user(1)).allowed).toBe(true);
  expect(limiter.check(chat(1), user(2)).allowed).toBe(false);
  limits.chatPerMin = 3;
  expect(limiter.check(chat(1), user(2)).allowed).toBe(true);
  expect(limiter.check(chat(1), user(3)).allowed).toBe(true);
  expect(limiter.check(chat(1), user(4)).allowed).toBe(false);
  limits.chatPerMin = 0;
  expect(limiter.check(chat(1), user(4)).allowed).toBe(true);
});

test("traffic-driven cleanup evicts stale buckets and retains recent buckets", () => {
  let now = 0;
  const limiter = new ChatRateLimiter({ limits: { chatPerMin: 1, userPerMin: 1 }, now: () => now });
  for (let id = 100; id < 150; id++) limiter.check(chat(id), user(id));
  now = 59_000;
  limiter.check(chat(200), user(200));
  now = 60_000;
  limiter.check(chat(201), user(201));
  expect(limiter["chats"].size).toBe(2);
  expect(limiter["users"].size).toBe(2);
  expect(limiter.check(chat(200), user(200))).toEqual({ allowed: false, retryAfterMs: 59_000 });
});
