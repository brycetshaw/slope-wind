import { describe, expect, it } from "vitest";
import { shownStep, windSteps } from "./steps";

const wn = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [String(i * 22.5), [i === 12 ? 1.5 : 0.5, 0] as [number, number]]));

describe("wind steps", () => {
  it("blends toward 700 hPa by height, then applies WindNinja to the blended wind", () => {
    // 10 m: 5 m/s from the west; 700 hPa: 20 m/s from the west; at 2600 m the blend is all 700 hPa
    const s = windSteps([5, 0, 20, 0], 2600, 2, "HRDPS", wn, true);
    expect(s.map((x) => x.key)).toEqual(["model", "height", "wn"]);
    expect(s[0].speed).toBeCloseTo(18);
    expect(s[1].speed).toBeCloseTo(72);
    expect(s[2].speed).toBeCloseTo(108); // ×1.5 for wind from 270
    expect(shownStep(s).key).toBe("wn");
  });

  it("shows what an off step would do, but the wind before it", () => {
    const s = windSteps([5, 0, 20, 0], 1000, 2, "HRDPS", wn, false);
    expect(s.map((x) => x.key)).toEqual(["model", "wn"]); // below the blend: no height step
    expect(s[1].on).toBe(false);
    expect(shownStep(s).speed).toBeCloseTo(18);
  });
});
