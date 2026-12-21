import { describe, expect, it } from "vitest";
import { bearingVec, relToSlope, slopeCaption, windToward } from "./slopediagram";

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
  it("works out up and cross from the direction alone", () => {
    const a = relToSlope(180, 10, 180), b = relToSlope(90, 10, 180); // slope faces south: a south wind climbs it
    expect(a.up).toBeCloseTo(10); expect(a.cross).toBeCloseTo(0);
    expect(b.up).toBeCloseTo(0); expect(b.cross).toBeCloseTo(-10); // facing uphill (north), east is on the right
    expect(slopeCaption(0, 0, 0.5, 20)).toBe("Calm");
  });
});
