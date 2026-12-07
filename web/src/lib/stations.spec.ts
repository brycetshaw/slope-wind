import { describe, expect, it } from "vitest";
import { fmtObsWind, fmtStale, hsChange, obsAt, stationSeries } from "./stations";
import type { Station } from "./types";

const H = 3600e3;
const t0 = Date.UTC(2026, 11, 7);

const station = (over: Partial<Station> = {}): Station => ({
  id: "s", name: "Ridge", lat: 51, lng: -116, elev: 2400, network: "Test",
  times: [0, 1, 2, 3].map((h) => t0 + h * H),
  spd: [10, null, 20, 30], gust: [15, null, 30, 40], dir: [180, null, 270, 0],
  temp: [-5, null, -6, -7], hs: [100, null, 104, 110],
  ...over,
});

describe("obsAt", () => {
  it("picks the nearest report with data", () => {
    expect(obsAt(station(), t0 + 1 * H)).toEqual({ i: 0, stale: 0 });
    expect(obsAt(station(), t0 + 2.4 * H)).toEqual({ i: 2, stale: 0 });
  });
  it("shows the latest report, marked stale, after the last one", () => {
    expect(obsAt(station(), t0 + 8 * H)).toEqual({ i: 3, stale: 5 * H });
  });
  it("is null well before the first report", () => {
    expect(obsAt(station(), t0 - 5 * H)).toBeNull();
    expect(obsAt(station({ times: [], spd: [], gust: [], dir: [] }), t0)).toBeNull();
  });
});

describe("fmtObsWind", () => {
  it("shows average and gust as separate numbers", () => {
    expect(fmtObsWind(17.4, 225, 36.6)).toBe("17 km/h SW, gust 37");
  });
  it("drops what is missing", () => {
    expect(fmtObsWind(5, null, null)).toBe("5 km/h");
    expect(fmtObsWind(null, 90, 10)).toBeNull();
  });
});

describe("fmtStale", () => {
  it("uses hours, then days", () => {
    expect(fmtStale(5 * H)).toBe("5 h");
    expect(fmtStale(72 * H)).toBe("3 d");
  });
});

describe("hsChange", () => {
  // reports every 6 h; snow grows 2 cm per report
  const times = Array.from({ length: 6 }, (_, k) => t0 + 6 * k * H);
  const hs = times.map((_, k) => 100 + 2 * k);
  it("compares with the report a day earlier", () => {
    expect(hsChange(station({ times, hs }), 5, 24)).toBe(8);
  });
  it("treats implausible jumps as sensor glitches", () => {
    expect(hsChange(station({ times, hs: hs.map((v, i) => (i === 5 ? v + 200 : v)) }), 5, 24)).toBeNull();
  });
  it("is null without a snow sensor, or without a report near a day earlier", () => {
    expect(hsChange(station({ times, hs: undefined }), 5, 24)).toBeNull();
    expect(hsChange(station({ times, hs: hs.map((v, i) => (i === 1 ? null : v)) }), 5, 24)).toBeNull();
  });
});

describe("stationSeries", () => {
  it("skips reports without wind and resolves up/cross against the slope", () => {
    // south-facing slope: a south wind (from 180) blows uphill
    const s = stationSeries(station(), { de: 0, dn: -1 });
    expect(s.times).toEqual([t0, t0 + 2 * H, t0 + 3 * H]);
    expect(s.up![0]).toBeCloseTo(10, 9);
    expect(s.cross![1]).toBeCloseTo(20, 9); // from the west: from the left facing uphill (north)
    expect(s.gust).toEqual([15, 30, 40]);
    expect(s.wtimes).toBe(s.times);
  });
  it("starts at `from`", () => {
    expect(stationSeries(station(), null, t0 + H).times).toEqual([t0 + 2 * H, t0 + 3 * H]);
  });
});
