import { describe, expect, it } from "vitest";
import { accumulate, freezingLevel, pointWeather, precipSummary, snowFraction, tempAt, totals, weatherRange, weatherText, windowText } from "./met";
import type { MetSeries } from "./types";

const H = 3600e3;
const t0 = Date.UTC(2026, 11, 7);

// model ground 1398 m (+2 m = 1400) at +4 °C; 700 hPa at 3000 m, -8 °C
describe("temperature profile", () => {
  it("interpolates between the ground and 700 hPa, 6.5 °C/km beyond", () => {
    expect(tempAt(2200, 1398, 4, 3000, -8)).toBeCloseTo(-2, 9);
    expect(tempAt(900, 1398, 4, 3000, -8)).toBeCloseTo(4 + 0.0065 * 500, 9);
    expect(tempAt(3500, 1398, 4, 3000, -8)).toBeCloseTo(-8 - 0.0065 * 500, 9);
  });
  it("finds the freezing level, including inversions and freezing to the valley floor", () => {
    expect(freezingLevel(1398, 4, 3000, -8).z).toBeCloseTo(1933.33, 1);
    const inv = freezingLevel(1398, -6, 3000, 2);
    expect(inv.inversion).toBe(true);
    expect(inv.z).toBeCloseTo(3000 + 2 / 0.0065, 1);
    expect(freezingLevel(1398, -5, 3000, -15).below).toBe(true);
  });
  it("splits rain and snow by temperature", () => {
    expect([snowFraction(-2), snowFraction(0.5), snowFraction(3)]).toEqual([1, 0.5, 0]);
  });
});

describe("precipitation totals", () => {
  const met: MetSeries = {
    times: [0, 3, 6, 9].map((h) => t0 + h * H), hgt: 1398,
    t2: [-3, -3, -3, -3], t700: [-12, -12, -12, -12], z700: [3000, 3000, 3000, 3000], prate: [0, 1, 2, 0],
  };
  const w = pointWeather(met, 2000);
  it("treats each rate as covering the step that ends at its time", () => {
    expect(totals(w, t0, 6)).toEqual({ rain: 0, snow: 9, covered: true });
    expect(totals(w, t0, 24).covered).toBe(false);
  });
  it("accumulates from a time in the middle of a step", () => {
    const acc = accumulate(w, t0 + 4 * H);
    expect(acc.times[0]).toBe(t0 + 4 * H);
    expect(acc.total[0]).toBe(0);
    expect(acc.snow.at(-1)).toBeCloseTo(4, 9);
  });
});

describe("past precipitation windows", () => {
  const now = t0 + 72 * H;
  const hourly = (from: number, to: number, f: (h: number) => number): MetSeries => {
    const times: number[] = [];
    for (let h = from; h <= to; h++) times.push(t0 + h * H);
    return { times, hgt: 1398, t2: times.map(() => -3), t700: times.map(() => -12), z700: times.map(() => 3000), prate: times.map((_, i) => f(from + i)) };
  };
  // 1 mm/h in hours (60, 72], 2 mm/h in (48, 60], 0.5 mm/h before: all snow
  const rate = (h: number) => (h > 60 ? 1 : h > 48 ? 2 : 0.5);
  it("sums the past windows by hand", () => {
    const s = precipSummary(pointWeather(hourly(0, 96, rate), 2000), now);
    expect(s.past24.snow).toBeCloseTo(12 * 2 + 12 * 1, 9);
    expect(s.past48.snow).toBeCloseTo(36 + 24 * 0.5, 9);
    expect(s.past72.snow).toBeCloseTo(48 + 24 * 0.5, 9);
    expect(s.next24.snow).toBeCloseTo(24, 9);
    expect(s.past72.covered && s.next24.covered).toBe(true);
  });
  it("reports a late start or a missing hour as not covered, but accepts 3-hourly steps", () => {
    expect(precipSummary(pointWeather(hourly(24, 96, rate), 2000), now).past48.covered).toBe(true);
    expect(precipSummary(pointWeather(hourly(24, 96, rate), 2000), now).past72.covered).toBe(false);
    const holey = hourly(0, 96, rate);
    const k = holey.times.indexOf(t0 + 60 * H);
    for (const a of ["times", "t2", "t700", "z700", "prate"] as const) holey[a].splice(k, 1);
    expect(precipSummary(pointWeather(holey, 2000), now).past24.covered).toBe(false);
    expect(windowText([totals(pointWeather(holey, 2000), now - 24 * H, 24)])).toBe("not enough data");
    const three = hourly(0, 96, rate);
    const keep = three.times.map((t) => (t - t0) % (3 * H) === 0);
    for (const a of ["times", "t2", "t700", "z700", "prate"] as const) three[a] = three[a].filter((_, i) => keep[i]) as never;
    expect(precipSummary(pointWeather(three, 2000), now).past72.covered).toBe(true);
  });
  it("does not take two missing hours for a 3-hourly step", () => {
    const m = hourly(0, 96, rate);
    for (const h of [67, 68]) { const k = m.times.indexOf(t0 + h * H); for (const a of ["times", "t2", "t700", "z700", "prate"] as const) m[a].splice(k, 1); }
    expect(precipSummary(pointWeather(m, 2000), now).past24.covered).toBe(false);
  });
  it("treats a step with missing precipitation as a gap, never as dry; forecast windows are unaffected", () => {
    const m = hourly(0, 96, rate);
    m.precipOk = m.times.map((t) => t !== t0 + 60 * H); // lead-0 step at hour 60: temperature kept, precipitation missing
    const w = pointWeather(m, 2000);
    expect(w.temp).toHaveLength(m.times.length);
    const s = precipSummary(w, now);
    expect(s.past24.covered).toBe(false);
    expect(s.next24).toMatchObject({ covered: true, snow: 24 });
    // the running total stops at the gap and keeps the part before it
    const acc = accumulate(w, t0 + 24 * H);
    expect(acc.times.at(-1)).toBe(t0 + 59 * H);
    expect(acc.snow.at(-1)).toBeCloseTo(24 * 0.5 + 11 * 2, 9);
    expect(accumulate(pointWeather(hourly(30, 96, rate), 2000), t0 + 24 * H).times).toEqual([]);
  });
  it("does not take paired holes for a schedule, but accepts 1 -> 3 -> 6 h", () => {
    const drop = (m: MetSeries, hs: number[]) => { for (const h of hs) { const k = m.times.indexOf(t0 + h * H); for (const a of ["times", "t2", "t700", "z700", "prate"] as const) m[a].splice(k, 1); } return m; };
    const paired = drop(hourly(0, 96, rate), [64, 65, 67, 68]);
    expect(precipSummary(pointWeather(paired, 2000), now).past24.covered).toBe(false);
    const sched = hourly(0, 120, rate);
    const keep = sched.times.map((t) => { const h = (t - t0) / H; return h <= 60 || (h <= 96 && h % 3 === 0) || h % 6 === 0; });
    for (const a of ["times", "t2", "t700", "z700", "prate"] as const) sched[a] = sched[a].filter((_, i) => keep[i]) as never;
    expect(precipSummary(pointWeather(sched, 2000), now).past72.covered).toBe(true);
    expect(precipSummary(pointWeather(sched, 2000), now).next24.covered).toBe(true);
  });
});

describe("weather line with partly covered models", () => {
  const wx = (covered: boolean, snow24: number) => ({ temp: -3, fzl: 1000, inversion: false, below: false, prate: 0, snowFrac: 1, rain24: 0, snow24, covered, cloud: null, clow: null, cmid: null, chigh: null });
  it("uses only fully covered models, says how many, and never shows a partial sum", () => {
    expect(weatherRange([wx(true, 10), wx(false, 3)])!.at(-1)).toBe("24 h after selected time: 10 cm snow (1 of 2 models)");
    expect(weatherRange([wx(false, 3), wx(false, 4)])!.at(-1)).toBe("24 h after selected time: not enough data");
  });
  it("never reads a window it has only part of as dry: at least what fell, else not enough data", () => {
    expect(weatherText(wx(true, 0))!.at(-1)).toBe("next 24 h: dry");
    expect(weatherText(wx(false, 0))!.at(-1)).toBe("next 24 h: not enough data");
    expect(weatherText(wx(false, 3))!.at(-1)).toBe("next 24 h: at least 3.0 cm snow");
  });
  it("counts nothing for an hour that is a hole", () => {
    const times = [0, 1, 2, 3, 5, 6, 7].map((h) => t0 + h * H); // hour 4 left out
    const w = { times, rain: times.map(() => 0), snow: times.map(() => 1) };
    expect(totals(w, t0, 7)).toEqual({ rain: 0, snow: 6, covered: false });
  });
});
