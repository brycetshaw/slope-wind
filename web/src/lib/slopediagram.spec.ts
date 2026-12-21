import { describe, expect, it } from "vitest";
import { bearingVec, slopeCaption, windToward } from "./slopediagram";

describe("slope diagram", () => {
  it("points north up and east right on screen", () => {
    const n = bearingVec(0, 10), e = bearingVec(90, 10);
    expect(n[0]).toBeCloseTo(0); expect(n[1]).toBeCloseTo(-10);
    expect(e[0]).toBeCloseTo(10); expect(e[1]).toBeCloseTo(0);
    expect(windToward(90)).toBe(270);
  });
  it("words the wind by its angle to the fall line", () => {
    expect(slopeCaption(20, 0, 20, 20)).toBe("Wind blowing up the slope");
    expect(slopeCaption(-20, 0, 20, 20)).toBe("Wind blowing down the slope");
    expect(slopeCaption(0, -20, 20, 20)).toBe("Wind blowing across the slope, from your right");
  });
});
