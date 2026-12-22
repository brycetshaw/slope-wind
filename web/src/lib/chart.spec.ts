import { expect, it } from "vitest";
import { slideTime, dayStart, hoursOfDay, noReadings, spacedTicks, stationReadings, readoutWidths, SPOT_PANELS, fmtReadoutCell, valueAt } from "./chart";
import type { ChartSeries, Station } from "./types";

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

it("slideTime moves by the drag distance across days, to the hour, and stays in range", () => {
  const t0 = Date.UTC(2026, 11, 21), t1 = t0 + 96 * H;
  expect(slideTime(t0 + 10 * H, 0, 400, t0, t1)).toBe(t0 + 10 * H);
  expect(slideTime(t0 + 10 * H, 100, 400, t0, t1)).toBe(t0 + 34 * H);
  expect(slideTime(t0 + 10 * H, -100, 400, t0, t1)).toBe(t0);
  expect(slideTime(t0 + 10 * H, 9999, 400, t0, t1)).toBe(t1);
});

it("day boundaries follow the real local day length (found by search, not hard-coded)", () => {
  let d = dayStart(Date.UTC(2025, 0, 10, 12)), short: number | null = null;
  for (let i = 0; i < 400 && short == null; i++) { const hs = hoursOfDay(d); if (hs.length !== 24) short = d; d = hs.at(-1)! + H; }
  if (short == null) return; // this machine's tzdata has no clock change in range
  const hs = hoursOfDay(short);
  expect([23, 25]).toContain(hs.length);
  expect(dayStart(hs.at(-1)!)).toBe(short);
  expect(dayStart(hs.at(-1)! + H)).toBe(hs.at(-1)! + H);
});

it("sizes readout columns to the longest cell any time can show", () => {
  const mk = (precip: number[]): ChartSeries => ({ key: "m", label: "M", color: "#000", times: [0, H, 2 * H], speed: [5, 5, 5], ptimes: [0, H, 2 * H], precip, psnow: precip.map((p) => p / 2), prain: precip.map((p) => p / 2) });
  const P = SPOT_PANELS.find((p) => p.field === "precip")!;
  const s = mk([0, 0.5, 12]);
  const ch = readoutWidths([s], [P], [0, H], () => "");
  const longest = Math.max(...[0, H, 2 * H].map((t) => valueAt(s, P, t, fmtReadoutCell)!.length));
  expect(ch.precip).toBe(longest + 1);
  expect(ch.precip).toBeGreaterThan(4);
});
