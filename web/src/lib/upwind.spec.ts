import { describe, expect, it } from "vitest";
import how from "../../public/how/course.js?raw";
import { UPWIND_DEG, UPWIND_KMH, upwindLimits, upwindSin } from "./upwind";

const defaults = upwindLimits(UPWIND_DEG, UPWIND_KMH, 70, 25);
const deg = (v: number, lim = defaults) => (Math.asin(upwindSin(v, lim)) * 180) / Math.PI;

describe("steepest slope against the wind", () => {
  it("follows the agreed table", () => {
    for (const [v, want] of [[0, 25], [14, 21.8], [15, 21.3], [25, 15], [35, 12.9], [40, 11.5], [45, 10], [55, 6.5], [65, 2.3], [70, 0], [90, 0]]) {
      expect(Math.abs(deg(v) - want), `${v} km/h`).toBeLessThan(0.1);
    }
  });
  it("only gets shallower with more wind, without a jump", () => {
    for (let v = 0; v < 70; v += 0.1) {
      expect(deg(v + 0.1)).toBeLessThanOrEqual(deg(v));
      expect(deg(v) - deg(v + 0.1)).toBeLessThan(0.2);
    }
  });
  it("lets nothing through at 0 degrees", () => {
    for (const v of [0, 10, 25, 70]) expect(upwindSin(v, upwindLimits(0, 25, 70, 25))).toBeLessThan(0);
  });
  it("stays between flat and the maximum slope, and never rises with the wind, whatever the settings", () => {
    for (const d of [5, 15, 40, 90]) for (const v0 of [0, 25, 70, 100]) for (const vmax of [0, 25, 70]) for (const slmax of [0, 10, 25, 90]) {
      const lim = upwindLimits(d, v0, vmax, slmax);
      if (slmax === 0) { expect(upwindSin(5, lim)).toBe(-1); continue; }
      let last = slmax + 1e-6;
      for (let v = 0; v <= 100; v += 2.5) {
        const x = deg(v, lim);
        expect(x, `${d} ${v0} ${vmax} ${slmax} at ${v}`).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(last + 1e-6);
        last = x;
      }
    }
  });
});

it("the how page's demo uses the same relation", () => {
  const upSin = new Function(`${how.match(/^const upSin=.*$/m)![0]};return upSin`)() as (v: number) => number;
  for (let v = 0; v <= 80; v += 2.5) expect(upSin(v)).toBeCloseTo(upwindSin(v, defaults), 9);
});
