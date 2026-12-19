import { describe, expect, it } from "vitest";
import how from "../../public/how/course.js?raw";
import { STRONG, WEAK, offUpslope, slopeAlpha, slopeColor, slopeColorGlsl, slopeStrength } from "./slopecolor";

const [green, red, blue] = [0, 90, 180].map((d) => slopeColor(d, 0.7));
const top = (c: number[]) => c.indexOf(Math.max(...c));

describe("wind against the slope: hue", () => {
  it("is green up the slope, red across it and blue down it", () => {
    expect([green, red, blue].map(top)).toEqual([1, 0, 2]);
  });
  it("is the same for a crosswind from the left and from the right, and changes smoothly between", () => {
    expect(slopeColor(-70, 0.7)).toEqual(slopeColor(70, 0.7));
    for (let d = 0; d < 180; d++) {
      const a = slopeColor(d, 0.7), b = slopeColor(d + 1, 0.7);
      expect(Math.max(...a.map((v, i) => Math.abs(v - b[i])))).toBeLessThan(0.03);
    }
  });
  it("comes from the angle, not the speed", () => {
    expect(offUpslope(10, 20, 8)).toBeCloseTo(60);
    expect(offUpslope(30, 60, 30)).toBeCloseTo(60);
    expect(offUpslope(-50, 50, 8)).toBeCloseTo(180);
    expect(offUpslope(0, 0, 8)).toBe(0);
  });
  it("is the flat green where there is no fall line", () => {
    expect(offUpslope(0, 30, 0)).toBe(0);
    expect(offUpslope(-21, 30, 0)).toBe(0);
  });
});

describe("wind against the slope: strength", () => {
  it("is nearly transparent below the minimum wind, and only grows with the wind", () => {
    expect(slopeAlpha(0, 15, 40)).toBe(0);
    expect(slopeAlpha(12, 15, 40)).toBeLessThan(0.1);
    expect(slopeAlpha(20, 15, 40)).toBeGreaterThan(0.5);
    expect(slopeAlpha(40, 15, 40)).toBeCloseTo(1);
    // also with "Full colour at" below the minimum, and with no minimum
    for (const [min, scale] of [[15, 40], [30, 10], [0, 40]]) {
      for (let v = 0; v < 80; v++) {
        expect(slopeAlpha(v + 1, min, scale)).toBeGreaterThanOrEqual(slopeAlpha(v, min, scale));
        expect(slopeStrength(v + 1, min, scale)).toBeGreaterThanOrEqual(slopeStrength(v, min, scale));
      }
      expect(slopeAlpha(80, min, scale)).toBeCloseTo(1);
    }
  });
  it("darkens every hue by a similar amount", () => {
    const lum = (c: number[]) => 0.2126 * c[0] ** 2.2 + 0.7152 * c[1] ** 2.2 + 0.0722 * c[2] ** 2.2;
    for (let d = 0; d <= 180; d += 15) expect(lum(slopeColor(d, 1)) / lum(slopeColor(d, 0))).toBeLessThan(0.6);
  });
});

it("the shader and the how page use the same colours", () => {
  const read = (name: string) => JSON.parse(how.match(new RegExp(`const ${name}=(\\[\\[.*\\]\\]);`))![1]);
  expect(read("WEAK")).toEqual(WEAK);
  expect(read("STRONG")).toEqual(STRONG);
  expect(slopeColorGlsl()).toContain(`vec3(${STRONG[6].map((v) => v.toFixed(3)).join(", ")})`);
});
