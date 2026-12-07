import { describe, expect, it } from "vitest";
import { fmtObsWind, hsChange, obsAt, stationSeries } from "./stations";
import type { Station } from "./types";

const H = 3600e3;
const t0 = Date.UTC(2026, 11, 7);
const station = (over: Partial<Station> = {}): Station => ({
  id: "s", name: "Ridge", lat: 51, lng: -116, elev: 2400, network: "Test",
  times: [0, 1, 2, 3].map((h) => t0 + h * H),
  spd: [10, null, 20, 30], gust: [15, null, 30, 40], dir: [180, null, 270, 0], temp: [-5, null, -6, -7],
  ...over,
});

describe("obsAt", () => {
  it("picks the nearest report that has data", () => {
    expect(obsAt(station(), t0 + H)).toEqual({ i: 0, stale: 0 });
  });
  it("falls back to the latest report, marked stale, after the last one", () => {
    expect(obsAt(station(), t0 + 8 * H)).toEqual({ i: 3, stale: 5 * H });
  });
});

it("shows average and gust as separate numbers, never a range", () => {
  expect(fmtObsWind(17.4, 225, 36.6)).toBe("17 km/h SW, gust 37");
  expect(fmtObsWind(null, 90, 10)).toBeNull();
});

it("ignores snow-height jumps that are sensor glitches", () => {
  const times = Array.from({ length: 6 }, (_, k) => t0 + 6 * k * H);
  const hs = times.map((_, k) => 100 + 2 * k);
  expect(hsChange(station({ times, hs }), 5, 24)).toBe(8);
  expect(hsChange(station({ times, hs: hs.map((v, i) => (i === 5 ? v + 200 : v)) }), 5, 24)).toBeNull();
});

it("resolves observed wind against the slope and skips reports without wind", () => {
  const s = stationSeries(station(), { de: 0, dn: -1 }); // south-facing
  expect(s.times).toEqual([t0, t0 + 2 * H, t0 + 3 * H]);
  expect(s.up![0]).toBeCloseTo(10, 9); // south wind blows uphill
});
