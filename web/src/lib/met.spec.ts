import { describe, expect, it } from "vitest";
import { accumulate, atTime, freezingLevel, pointWeather, snowFraction, tempAt, totals, weatherText } from "./met";
import type { MetSeries, PointWx } from "./types";

const H = 3600e3;
const t0 = Date.UTC(2026, 11, 7);

describe("tempAt", () => {
  // model ground 1398 m (+2 m = 1400) at +4 °C; 700 hPa at 3000 m, -8 °C
  it("interpolates linearly between the ground and 700 hPa", () => {
    expect(tempAt(2200, 1398, 4, 3000, -8)).toBeCloseTo(-2, 9);
  });
  it("uses 6.5 °C/km below the model ground", () => {
    expect(tempAt(900, 1398, 4, 3000, -8)).toBeCloseTo(4 + 0.0065 * 500, 9);
  });
  it("uses 6.5 °C/km above 700 hPa", () => {
    expect(tempAt(3500, 1398, 4, 3000, -8)).toBeCloseTo(-8 - 0.0065 * 500, 9);
  });
});

describe("freezingLevel", () => {
  it("finds the crossing between the two levels", () => {
    expect(freezingLevel(1398, 4, 3000, -8).z).toBeCloseTo(1933.33, 1);
  });
  it("flags an inversion when it is warmer aloft", () => {
    const inv = freezingLevel(1398, -6, 3000, 2);
    expect(inv.inversion).toBe(true);
    expect(inv.z).toBeCloseTo(3000 + 2 / 0.0065, 1);
  });
  it("goes below the model ground when freezing at every level", () => {
    const f = freezingLevel(1398, -5, 3000, -15);
    expect(f.z).toBeLessThan(1400);
    expect(f.below).toBe(true);
  });
});

describe("snowFraction", () => {
  it("is all snow when cold, all rain when warm, mixed between", () => {
    expect(snowFraction(-2)).toBe(1);
    expect(snowFraction(3)).toBe(0);
    expect(snowFraction(0.5)).toBe(0.5);
  });
});

const met: MetSeries = {
  times: [0, 3, 6, 9].map((h) => t0 + h * H), hgt: 1398,
  t2: [-3, -3, -3, -3], t700: [-12, -12, -12, -12], z700: [3000, 3000, 3000, 3000], prate: [0, 1, 2, 0],
};

describe("totals", () => {
  it("treats each rate as covering the step that ends at its time", () => {
    const tot = totals(pointWeather(met, 2000), t0, 6);
    expect(tot.snow).toBeCloseTo(9, 9);
    expect(tot.rain).toBe(0);
    expect(tot.covered).toBe(true);
  });
  it("says when the forecast ends before the window", () => {
    expect(totals(pointWeather(met, 2000), t0, 24).covered).toBe(false);
  });
});

describe("accumulate", () => {
  it("starts at zero mid-step and adds the rest of each step", () => {
    const acc = accumulate(pointWeather(met, 2000), t0 + 4 * H);
    expect(acc.times[0]).toBe(t0 + 4 * H);
    expect(acc.total).toHaveLength(3);
    expect(acc.total[0]).toBe(0);
    expect(acc.total[1]).toBeCloseTo(4, 9);
    expect(acc.snow.at(-1)).toBeCloseTo(4, 9);
  });
  it("is empty after the forecast ends", () => {
    expect(accumulate(pointWeather(met, 2000), t0 + 24 * H).times).toEqual([]);
  });
});

describe("atTime", () => {
  const times = [t0, t0 + 3 * H];
  it("picks the nearest value", () => {
    expect(atTime(times, ["a", "b"], t0 + 2 * H)).toBe("b");
  });
  it("returns null beyond the maximum gap", () => {
    expect(atTime(times, ["a", "b"], t0 + 7 * H)).toBeNull();
  });
});

describe("weatherText", () => {
  const wx: PointWx = {
    temp: -4.4, fzl: 1234, inversion: false, below: false, prate: 0, snowFrac: 1,
    rain24: 0, snow24: 12.3, covered: true, cloud: 80, clow: 60, cmid: null, chigh: 20,
  };
  it("formats temperature, freezing level, cloud and 24 h precipitation", () => {
    expect(weatherText(wx)).toEqual(["-4 °C", "FZL 1250 m", "cloud 80% (low 60, high 20)", "next 24 h: 12 cm snow"]);
  });
  it("says dry and flags a short forecast", () => {
    expect(weatherText({ ...wx, snow24: 0, cloud: null, covered: false })?.at(-1)).toBe("next 24 h: dry (forecast ends sooner)");
  });
  it("is null without data", () => {
    expect(weatherText(null)).toBeNull();
  });
});
