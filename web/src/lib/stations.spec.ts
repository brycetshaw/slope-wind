import { describe, expect, it } from "vitest";
import { STATION_MIN_ZOOM, fmtObsWind, hsChange, obsAt, stationSeries, stationsInView } from "./stations";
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

describe("stationsInView", () => {
  const box = { west: -117, south: 50, east: -115, north: 52 };
  const st = (id: string, lat: number, lng: number) => ({ id, lat, lng });
  it("hides markers when zoomed far out, except the open station", () => {
    const all = [st("a", 51, -116), st("b", 51.5, -116)];
    expect(stationsInView(all, box, STATION_MIN_ZOOM - 0.5)).toEqual([]);
    expect(stationsInView(all, box, STATION_MIN_ZOOM - 0.5, () => true, "b").map((s) => s.id)).toEqual(["b"]);
  });
  it("keeps only stations in view and thins close ones, preferring those with an observation", () => {
    const all = [st("a", 51, -116), st("b", 51.0005, -116.0005), st("far", 40, -100), st("c", 51.5, -115.5)];
    const ids = (z: number, obs = (s: { id: string }) => s.id !== "a") => stationsInView(all, box, z, obs).map((s) => s.id).sort();
    expect(ids(8)).toEqual(["b", "c"]); // a and b are ~70 m apart: one marker, the one reporting
    expect(ids(17)).toEqual(["a", "b", "c"]); // far apart on screen when zoomed in
  });
});

it("snow change is the difference of the endpoints, not of the report 1.5 h after the target", () => {
  // hourly for 48 h: 93.5 at -48 h, 88.5 at -24 h (a dip), 90.2 an hour later, 94.2 now
  const times = Array.from({ length: 49 }, (_, k) => t0 + k * H);
  const hs: (number | null)[] = times.map(() => 92);
  hs[0] = 93.5; hs[24] = 88.5; hs[25] = 90.2; hs[48] = 94.2;
  expect(hsChange(station({ times, hs: hs as number[] }), 48, 24)).toBeCloseTo(5.7, 9); // was +4.0
  hs[48] = 94;
  expect(hsChange(station({ times, hs: hs as number[] }), 48, 48)).toBeCloseTo(0.5, 9);
  hs[0] = null; // no report with data at the target: the nearest one within 1.5 h
  expect(hsChange(station({ times, hs: hs as number[] }), 48, 48)).toBeCloseTo(2, 9);
});
