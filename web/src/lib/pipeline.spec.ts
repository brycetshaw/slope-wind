import { describe, expect, it } from "vitest";
import { choiceOf, corrected, correctedGust, shownStep, toggle, trace, type Spot } from "./pipeline";
import type { FitUse } from "./calib";

// WindNinja: ×1.5 for a wind from the west (270°), ×0.5 from everywhere else
const wn = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [String(i * 22.5), [i === 12 ? 1.5 : 0.5, 0] as [number, number]]));
const fit: FitUse = { blend: [1000, 3000, 0.5, 1.2], wn: null, source: "fitted", station: false, n: 500, about: "fitted on 20 open weather stations", how: "global rule" };
// 10 m: 5 m/s from the west; 700 hPa: 20 m/s from the west
const uv = [5, 0, 20, 0];
const spd = (c: { u: number; v: number }) => Math.hypot(c.u, c.v) * 3.6;

describe("correction pipeline", () => {
  it("applies WindNinja to the 10 m wind, in place of the height blend", () => {
    const spot: Spot = { elev: 2600, wn, fit: null };
    const s = trace(uv, spot, choiceOf(2, true), "HRDPS");
    expect(s.map((x) => [x.key, !x.off])).toEqual([["model", true], ["height", false], ["wn", true]]);
    expect(s[1].speed).toBeCloseTo(72); // what the blend would give if switched on
    expect(shownStep(s).speed).toBeCloseTo(27); // 18 × 1.5, not 72 × 1.5
    expect(shownStep(trace(uv, spot, choiceOf(2, false), "HRDPS")).key).toBe("height");
  });

  it("shows what an off correction would give, and the wind before it", () => {
    const s = trace(uv, { elev: 1000, wn, fit }, choiceOf(0, false), "HRDPS");
    expect(s.map((x) => x.key)).toEqual(["model", "wn", "fit"]); // below the blend: no height step
    expect(s[1].off).toBeTruthy();
    expect(s[1].speed).toBeCloseTo(27);
    expect(shownStep(s).speed).toBeCloseTo(18);
  });

  it("on the fitted level, leaves WindNinja off when the fit was made without it, and says why", () => {
    const s = trace(uv, { elev: 2000, wn, fit }, choiceOf(3, true), "HRDPS");
    expect(s.map((x) => [x.key, !x.off])).toEqual([["model", true], ["height", false], ["wn", false], ["fit", true]]);
    expect(s.find((x) => x.key === "wn")!.off).toMatch(/twice/);
    expect(shownStep(s).speed).toBeCloseTo(1.2 * (5 + 0.25 * 15) * 3.6, 6);
  });

  it("uses WindNinja under a station fit that was made on it", () => {
    const sfit: FitUse = { ...fit, blend: [-1e6, -1e6 + 1, 0, 0.8], wn, station: true };
    const r = corrected(uv, { elev: 2000, wn, fit: sfit }, choiceOf(3, false));
    expect(spd(r)).toBeCloseTo(18 * 1.5 * 0.8, 6);
    expect(r.gk).toBeCloseTo(1.5 * 0.8, 6);
  });

  it("scales the gust with the surface corrections, never below the wind", () => {
    const r = corrected(uv, { elev: 1000, wn, fit: null }, choiceOf(0, true));
    expect(correctedGust(30, r)).toBeCloseTo(45);
    const b = corrected(uv, { elev: 2600, wn: null, fit: null }, choiceOf(2, false));
    expect(correctedGust(30, b)).toBeCloseTo(72); // blend at 72 km/h: the gust can't be lower
  });

  it("700 hPa is the free wind with no corrections", () => {
    const s = trace(uv, { elev: 2600, wn, fit }, choiceOf(1, true), "HRDPS");
    expect(s).toHaveLength(1);
    expect(s[0].speed).toBeCloseTo(72);
  });

  it("height and fit share the wind level when toggled", () => {
    expect(toggle("height", true, 3)).toEqual({ level: 2 });
    expect(toggle("fit", false, 3)).toEqual({ level: 0 });
    expect(toggle("fit", false, 2)).toEqual({ level: 2 });
    expect(toggle("wn", false, 2)).toEqual({ wn: false });
  });
});
