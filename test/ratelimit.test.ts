import { expect, test } from "bun:test";
import { ChatRateLimiter } from "../src/util/ratelimit";

test("the chat limit is shared and resets on an exact rolling boundary", () => {
  let now = 100_000;
  const limiter = new ChatRateLimiter({ chatPerMin: 2, userPerMin: 0, ownerId: 99, now: () => now });
  expect(limiter.check(1, 11)).toEqual({ allowed: true, retryAfterMs: 0 });
  now += 500;
  expect(limiter.check(1, 12).allowed).toBe(true);
  expect(limiter.check(1, 13)).toEqual({ allowed: false, retryAfterMs: 59_500 });
  expect(limiter.check(2, 13).allowed).toBe(true);
  now = 159_999;
  expect(limiter.check(1, 13)).toEqual({ allowed: false, retryAfterMs: 1 });
  now++;
  expect(limiter.check(1, 13).allowed).toBe(true);
  expect(limiter.check(1, 13)).toEqual({ allowed: false, retryAfterMs: 500 });
});

test("user limits span chats and denied attempts charge neither bucket", () => {
  let now = 0;
  const limiter = new ChatRateLimiter({ chatPerMin: 1, userPerMin: 1, ownerId: 99, now: () => now });
  expect(limiter.check(1, 11).allowed).toBe(true);
  expect(limiter.check(2, 11).allowed).toBe(false);
  expect(limiter.check(2, 12).allowed).toBe(true);
  expect(limiter.check(2, 13).allowed).toBe(false);
  expect(limiter.check(3, 13).allowed).toBe(true);
  now += 60_000;
  expect(limiter.check(2, 11).allowed).toBe(true);
});

test("retry time covers both buckets, and owner calls never consume quota", () => {
  let now = 0;
  const limiter = new ChatRateLimiter({ chatPerMin: 1, userPerMin: 1, ownerId: 99, now: () => now });
  expect(limiter.check(1, 99).allowed).toBe(true);
  expect(limiter.check(1, 11).allowed).toBe(true);
  now += 10_000;
  expect(limiter.check(2, 12).allowed).toBe(true);
  expect(limiter.check(2, 11)).toEqual({ allowed: false, retryAfterMs: 60_000 });
  expect(limiter.check(1, 12)).toEqual({ allowed: false, retryAfterMs: 60_000 });
  expect(limiter.check(2, 99)).toEqual({ allowed: true, retryAfterMs: 0 });
});

test("disabled limits and anonymous senders do not build a user bucket", () => {
  const unlimited = new ChatRateLimiter({ chatPerMin: 0, userPerMin: 0, ownerId: 99 });
  const usersOnly = new ChatRateLimiter({ chatPerMin: 0, userPerMin: 1, ownerId: 99 });
  for (let i = 0; i < 30; i++) {
    expect(unlimited.check(1, 2).allowed).toBe(true);
    expect(usersOnly.check(1, null).allowed).toBe(true);
  }
  expect(usersOnly.check(1, 2).allowed).toBe(true);
  expect(usersOnly.check(1, 2).allowed).toBe(false);
});

test("traffic-driven cleanup evicts stale buckets and retains recent buckets", () => {
  let now = 0;
  const limiter = new ChatRateLimiter({ chatPerMin: 1, userPerMin: 1, ownerId: 99, now: () => now });
  for (let id = 100; id < 150; id++) limiter.check(id, id);
  now = 59_000;
  limiter.check(200, 200);
  now = 60_000;
  limiter.check(201, 201);
  expect(limiter["chats"].size).toBe(2);
  expect(limiter["users"].size).toBe(2);
  expect(limiter.check(200, 200)).toEqual({ allowed: false, retryAfterMs: 59_000 });
});
