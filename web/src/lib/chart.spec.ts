import { expect, it } from "vitest";
import { clampToDay, dayStart, noReadings, spacedTicks, stationReadings } from "./chart";
import type { Station } from "./types";

const H = 3600e3;

it("marks a station's gaps, and keeps the precipitation total to the hours read", () => {
  // hourly with 15-minute rows between, hours 3 and 4 missing: the null quarter-hour amounts are not gaps
  const times = [0, 0.25, 1, 1.25, 2, 5, 6].map((h) => h * H), nul = times.map(() => null);
  const st: Station = { id: "a", name: "A", lat: 0, lng: 0, elev: 0, network: "", times, spd: nul, gust: nul, dir: nul, pcp: [1, null, -0.2, null, 1, 2, 0] };
  const s = stationReadings(st);
  expect(s.pcpt!.map((v) => +v.toFixed(1))).toEqual([1, 0.8, 1.8, 3.8, 3.8]);
  expect(noReadings(s.ptimes!, 0, 6 * H, s.gapH, 1)).toEqual([[2 * H, 4 * H]]);
  expect(noReadings(s.ptimes!, 0, 54 * H, s.gapH)).toEqual([[2 * H, 5 * H], [6 * H, 54 * H]]);
});

it("spacedTicks keeps labels at least minPx apart, thinning by whole steps", () => {
    const days = Array.from({ length: 8 }, (_, i) => i * 86400e3);
    const x = (t: number) => (t / 86400e3) * 35; // 35 px per day, as on a phone
    const out = spacedTicks(days, x, 48);
    expect(out).toEqual([days[0], days[2], days[4], days[6]]);
    expect(spacedTicks(days, (t) => (t / 86400e3) * 60, 48)).toEqual(days);
});

it("clampToDay keeps a pick inside the day of the reference time", () => {
  const ref = dayStart(Date.UTC(2026, 11, 21, 18)) + 10 * H; // 10:00 local on the day of ref
  const lo = dayStart(ref);
  expect(clampToDay(ref + 3 * H, ref)).toBe(ref + 3 * H);
  expect(clampToDay(ref - 4 * 24 * H, ref)).toBe(lo);
  expect(clampToDay(ref + 3 * 24 * H, ref)).toBe(lo + 23 * H);
});
