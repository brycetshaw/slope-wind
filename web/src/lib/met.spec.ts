import { describe, expect, it } from "vitest";
import { accumulate, freezingLevel, pointWeather, snowFraction, tempAt, totals } from "./met";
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
