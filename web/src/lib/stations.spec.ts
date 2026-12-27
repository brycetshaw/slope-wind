import { describe, expect, it } from "vitest";
import { STATION_MIN_ZOOM, depthChange, dailyNewSnow, depthChange24, fmtObsWind, latestReportLabel, mergeNoWind, newSnow, notReported, obsAt, precipWindow, reports, rowAt, stationSeries, stationsInView, agoLabel, oldReading } from "./stations";
import { hourOf } from "./format";
import type { Station } from "./types";

const H = 3600e3;
const t0 = Date.UTC(2026, 11, 7);
const station = (over: Partial<Station> = {}): Station => ({
  id: "s", name: "Ridge", lat: 51, lng: -116, elev: 2400, network: "Test",
  times: [0, 1, 2, 3].map((h) => t0 + h * H),
  spd: [10, null, 20, 30], gust: [15, null, 30, 40], dir: [180, null, 270, 0], temp: [-5, null, -6, -7],
  ...over,
});

it("gives a reading an age once it is 3 h old at the selected time", () => {
  const now = t0 + 10 * H + 40 * 60e3, hour = t0 + 10 * H;
  expect(oldReading(t0 + 8 * H, hour, now)).toBeNull();
  // under the floored current hour it is judged by the clock: 3 h 40 min old, not 2 h 20
  expect(oldReading(t0 + 7 * H + 40 * 60e3, hour, now)).toBe("3 h old");
  expect(oldReading(t0, t0 + 6 * H, now)).toBe("6 h old");
  // ahead of now nothing is measured: the age is from now, and a fresh reading still isn't the wind then
  expect(oldReading(t0 + 10 * H, t0 + 24 * H, now)).toBe("40 min ago");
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

it("gives the Stations tab the station view's 24 h depth change, and none for a sensor jump", () => {
  const times = Array.from({ length: 61 }, (_, k) => t0 + k * H), now = t0 + 60.5 * H;
  const snow = (f: (k: number) => number) => station({ times, spd: times.map(() => null), hs: times.map((_, k) => f(k)) });
  const st = snow((k) => (k > 40 ? 110 : 100));
  expect(depthChange24(st, t0 + 60 * H, now)).toBe(10);
  expect(depthChange24(st, t0 + 60 * H, now)).toBe(depthChange(st, 24, now));
  expect(depthChange24(st, t0 + 36 * H, now)).toBe(0); // a past hour looks back from then
  expect(depthChange24(snow((k) => (k === 60 ? 300 : 100)), t0 + 60 * H, now)).toBe(0); // one wild reading
  expect(depthChange24(snow((k) => (k > 50 ? 300 : 100)), t0 + 60 * H, now)).toBeNull(); // a jump that stays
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

describe("measured precipitation windows", () => {
  const now = t0 + 200 * H + 20 * 60e3;
  // hourly amounts ending 0..n-1 hours before now's hour
  const gauge = (pcp: (number | null)[], lag = 0) => {
    const times = pcp.map((_, k) => t0 + (200 - lag - (pcp.length - 1 - k)) * H), none = pcp.map(() => null);
    return station({ times, spd: none, gust: none, dir: none, temp: none, pcp });
  };
  it("counts gauge noise in the sum, and never totals below 0", () => {
    const v = Array(24).fill(0.5); v[3] = -0.4; v[9] = -0.1;
    expect(precipWindow(gauge(v), 24, now)).toMatchObject({ n: 24, complete: true, mm: expect.closeTo(10.5, 6) });
    expect(precipWindow(gauge(Array(24).fill(-0.1)), 24, now).mm).toBe(0);
  });
  it("is incomplete when many hours are missing, and has no amount without readings", () => {
    const v: (number | null)[] = Array(24).fill(0); v.fill(null, 4, 12);
    expect(precipWindow(gauge(v), 24, now)).toMatchObject({ n: 16, complete: false });
    expect(precipWindow(gauge(Array(24).fill(null)), 24, now)).toMatchObject({ n: 0, mm: null, complete: false });
  });
  it("allows for a late feed, but a feed that stopped two days ago has nothing for the last 24 h", () => {
    expect(precipWindow(gauge(Array(72).fill(1), 2), 24, now)).toMatchObject({ n: 24, mm: 24, complete: true });
    expect(precipWindow(gauge(Array(100).fill(1), 48), 24, now)).toMatchObject({ n: 0, mm: null });
    expect(precipWindow(gauge(Array(100).fill(1), 48), 72, now)).toMatchObject({ n: 24, complete: false });
  });
  it("takes snow-depth change from several readings at each end, so one wild reading doesn't count", () => {
    const st = { ...gauge(Array(100).fill(null)), hs: Array.from({ length: 100 }, (_, k) => (k === 75 ? null : 100 + k)) };
    const flat = (glitch: Record<number, number>) => ({ ...st, hs: st.hs.map((_, k) => glitch[k] ?? (k < 80 ? 50 : 53)) });
    expect(depthChange(flat({ 99: 62 }), 24, now)).toBe(3); // the newest reading is wild
    expect(depthChange(flat({ 27: 350, 99: 350 }), 72, now)).toBe(3); // one at each end
    expect(depthChange(st, 168, now)).toBeNull(); // the readings start days later
    expect(depthChange(st, 101, now)).not.toBeNull(); // they start 2 h into the window: a late feed's 7 days
    expect(depthChange({ ...st, hs: st.hs.map((v, k) => (k > 88 && k < 98 ? null : v)) }, 24, now)).toBeNull(); // too few to judge
    expect(depthChange({ ...st, hs: st.hs.map((v, k) => (k > 93 ? 400 : v)) }, 24, now)).toBe("jump");
    // stuck at its limit now and 72 h ago: not "no change"
    expect(depthChange({ ...st, hs: st.hs.map((v, k) => (k > 93 || k < 35 ? 350 : v)) }, 72, now)).toBe("jump");
  });
});

describe("snow-depth change in a storm, by how often the feed reports", () => {
  const now = t0 + 100 * H;
  /** depth(h): cm, h hours before now; a reading every `step` h up to `stop` h before now. */
  const feed = (step: number, depth: (h: number) => number, stop = 0) => {
    const times = Array.from({ length: Math.floor((100 - stop) / step) + 1 }, (_, k) => t0 + k * step * H);
    return station({ times, spd: times.map(() => null), hs: times.map((t) => depth((now - t) / H)) });
  };
  const storm = (h: number) => 100 + Math.max(0, 45 - 7.5 * h), steady = (h: number) => 200 - 2.5 * h;
  it("keeps up with the snow", () => {
    expect(depthChange(feed(1, storm), 24, now)).toBe(37.5); // one hour behind
    expect(depthChange(feed(0.25, storm), 24, now)).toBeGreaterThan(40);
    expect(depthChange(feed(1, steady), 24, now)).toBe(57.5);
  });
  it("works for a 3-hourly feed between its reports, but not once it has stopped", () => {
    expect(depthChange(feed(3, steady, 4), 24, now)).toBe(52.5);
    expect(depthChange(feed(3, steady, 10), 24, now)).toBeNull();
    expect(depthChange(feed(0.25, steady, 3.25), 24, now)).toBeNull();
  });
  it("outvotes a short glitch on a 15-minute feed", () => {
    expect(depthChange(feed(0.25, (h) => (h < 0.5 ? 70 : 50)), 24, now)).toBe(0);
  });
});

it("names what a station never reports, and keeps 'not in the file' apart from 'no readings'", () => {
  const nulls = [null, null, null, null];
  expect(notReported(station({ spd: nulls, gust: nulls, dir: nulls, pcp: nulls, hs: nulls, swe: nulls }))).toBe("wind, precipitation, snow depth or SWE");
  expect(notReported(station({ pcp: [0, 0, 0, 0], hs: [1, 1, 1, 1], swe: [1, 1, 1, 1] }))).toBeNull();
  expect(reports(station(), "pcp")).toBe("unknown");
});

it("does not pass a neighbour's reading off as a missing hour's", () => {
  expect(rowAt(station(), t0 + H)).toBe(-1);
  expect(rowAt(station(), t0 + 2 * H)).toBe(2);
});

it("lists stations without a wind sensor with the others, once, and finds their readings", () => {
  const nulls = [null, null, null, null];
  const gauge = station({ id: "g", spd: nulls, gust: nulls, dir: nulls, temp: nulls, pcp: [0, 1, 2, 3] });
  const f = mergeNoWind({ updated: "", stations: [station()], no_wind: [gauge, station()] });
  expect(f.stations.map((s) => s.id)).toEqual(["s", "g"]);
  expect(obsAt(gauge, t0 + 2 * H)).toEqual({ i: 2, stale: 0 });
  expect(stationSeries(gauge, null).times).toEqual([]);
});

describe("latestReportLabel", () => {
  const st = station();
  it("says how far before in the past, and when the report was for a future time", () => {
    expect(latestReportLabel(st, { i: 3, stale: 5 * H }, Date.now() - 24 * H)).toBe("latest report, 5 h before this time");
    expect(latestReportLabel(st, { i: 3, stale: 5 * H }, Date.now() + 48 * H)).toMatch(/^latest report: .+/);
    expect(latestReportLabel(st, { i: 3, stale: 0 }, Date.now() + 48 * H)).toBeNull();
  });
});

it("counts new snow that has since settled, and ignores sensor glitches", () => {
  const times = Array.from({ length: 100 }, (_, k) => t0 + k * H), now = times[99];
  // 97.3 peak, settles to 88.2, then rises to 94.2: net about +4, new snow about 6
  const depth = (k: number) => (k < 78 ? 90.3 : k < 88 ? 90.3 - ((k - 77) * 2.1) / 10 : k < 90 ? 88.2 : k < 95 ? 88.2 + (k - 89) * 1.2 : 94.2);
  const st = station({ times, spd: times.map(() => null), hs: times.map((_, k) => (k === 80 ? -253.5 : k === 92 ? 220.9 : depth(k))) });
  expect(newSnow(st, 24, now)).toBeGreaterThan(5); // the ratchet leaves under 1 cm of the last rise uncounted
  expect(newSnow(st, 24, now)).toBeLessThan(6.5);
  expect(depthChange(st, 24, now)).toBeCloseTo(4, 0);
  expect(newSnow({ ...st, hs: times.map((_, k) => 50 + (k % 2) * 0.6) }, 24, now)).toBe(0); // jitter is not snow
  expect(newSnow({ ...st, hs: times.map(() => null) }, 24, now)).toBeNull();
  expect(newSnow({ ...st, hs: times.map((_, k) => 50 + (k % 2)) }, 24, now)).toBe(0); // whole-cm 50/51 flicker
  expect(newSnow({ ...st, hs: times.map((_, k) => (k < 90 ? 50 : 400)) }, 24, now)).toBeNull(); // a sensor reset is not snow
  expect(newSnow({ ...st, hs: times.map((_, k) => (k > 79 && k < 93 ? null : depth(k))) }, 24, now)).toBeNull(); // over a third of the window missing
});

it("ages the report whose row is shown, not the selected time", () => {
  const now = Date.UTC(2026, 11, 21, 18, 30), st = station({ times: [now - 50 * H, now - 49 * H, now - 3 * H], spd: [1, 2, 3], gust: [1, 2, 3], dir: [1, 2, 3], temp: [1, 2, 3] });
  const i = rowAt(st, now - 49.2 * H);
  expect(st.times[i]).toBe(now - 49 * H);
  expect(agoLabel(st.times[i], now)).toBe("2 d ago");
  expect(agoLabel(now - 60e3, now)).toBe("now");
  expect(rowAt(st, now - 20 * H)).toBe(-1); // no row near: the header must not claim values
});

it("gives one new-snow figure per local day, today partial", () => {
  const now = Date.UTC(2026, 11, 21, 19, 0);
  const times = Array.from({ length: 9 * 24 }, (_, k) => now - (9 * 24 - 1 - k) * H);
  const flat = station({ times, spd: times.map(() => null), hs: times.map(() => 50) });
  const days = dailyNewSnow(flat, now);
  expect(days).toHaveLength(7);
  expect(days[6].end).toBe(now);
  expect(days.every((x) => hourOf(x.start) === 0)).toBe(true); // local midnights
  expect(days.every((x) => x.cm === 0)).toBe(true);
  // +10 cm over two hours around local noon, three days back
  const rise = days[3].start + 12 * H;
  const hs = times.map((t) => 50 + (t < rise ? 0 : t < rise + 2 * H ? 5 * ((t - rise) / H + 1) : 10));
  const d = dailyNewSnow({ ...flat, hs }, now);
  expect(d[3].cm!).toBeGreaterThan(7);
  expect(d.filter((x) => (x.cm ?? 0) > 1)).toHaveLength(1);
  expect(dailyNewSnow({ ...flat, hs: times.map(() => null) }, now).every((x) => x.cm === null)).toBe(true);
});
