import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { throttle } from "./throttle";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("passes the first value at once, then at most one per interval, and always the last", () => {
  const got: number[] = [];
  const th = throttle((v: number) => got.push(v), 200);
  // a drag: a new time every 16 ms for one second
  for (let i = 0; i < 60; i++) { th.push(i); vi.advanceTimersByTime(16); }
  expect(got[0]).toBe(0);
  expect(got.length).toBeLessThanOrEqual(6);
  vi.advanceTimersByTime(200);
  expect(got[got.length - 1]).toBe(59);
  // idle again: the next value goes through at once
  vi.advanceTimersByTime(1000);
  th.push(100);
  expect(got[got.length - 1]).toBe(100);
});

it("flush delivers the pending value now; cancel drops it", () => {
  const got: number[] = [];
  const th = throttle((v: number) => got.push(v), 200);
  th.push(1); th.push(2);
  th.flush();
  expect(got).toEqual([1, 2]);
  th.push(3);
  th.cancel();
  vi.advanceTimersByTime(1000);
  expect(got).toEqual([1, 2]);
});
