import { describe, expect, it } from "vitest";
import { shownStep, windSteps } from "./steps";

const wn = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [String(i * 22.5), [i === 12 ? 1.5 : 0.5, 0] as [number, number]]));

describe("wind steps", () => {
  it("applies WindNinja to the 10 m wind, in place of the height blend", () => {
    // 10 m: 5 m/s from the west; 700 hPa: 20 m/s from the west; at 2600 m the blend is all 700 hPa
    const s = windSteps([5, 0, 20, 0], 2600, 2, "HRDPS", wn, true);
    expect(s.map((x) => x.key)).toEqual(["model", "height", "wn"]);
    expect(s[1].on).toBe(false);
    expect(s[1].speed).toBeCloseTo(72);
    expect(s[2].speed).toBeCloseTo(27); // 18 × 1.5 for wind from 270, not 72 × 1.5
    expect(shownStep(s).key).toBe("wn");
    const off = windSteps([5, 0, 20, 0], 2600, 2, "HRDPS", wn, false);
    expect(shownStep(off).key).toBe("height");
  });

  it("shows what an off step would do, but the wind before it", () => {
    const s = windSteps([5, 0, 20, 0], 1000, 2, "HRDPS", wn, false);
    expect(s.map((x) => x.key)).toEqual(["model", "wn"]); // below the blend: no height step
    expect(s[1].on).toBe(false);
    expect(shownStep(s).speed).toBeCloseTo(18);
  });
});

describe("every correction is listed", () => {
  const fit = { blend: [1000, 3000, 0.5, 1.2] as const, wn: null, source: "fitted" as const, station: false, n: 500, about: "fitted on 20 open weather stations", how: "global rule" };
  it("shows the station fit as an off row (what it would give) on the 10 m level", () => {
    const s = windSteps([5, 0, 20, 0], 2000, 0, "HRDPS", null, true, fit);
    const f = s.find((x) => x.key === "fit")!;
    expect(f.on).toBe(false);
    expect(f.source).toContain("open weather stations");
    expect(f.speed).toBeCloseTo(1.2 * (5 + 0.25 * 15) * 3.6, 6);
    expect(shownStep(s).key).toBe("model");
  });
  it("on the fitted level, lists WindNinja as not used when the fit was made without it", () => {
    const s = windSteps([5, 0, 20, 0], 2000, 3, "HRDPS", wn, true, fit);
    expect(s.map((x) => [x.key, x.on])).toEqual([["model", undefined], ["wn", false], ["fit", undefined]]);
    expect(shownStep(s).key).toBe("fit");
    expect(s.every((x) => x.source)).toBe(true);
  });
});
