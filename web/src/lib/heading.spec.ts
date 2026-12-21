import { describe, expect, it } from "vitest";
import { compassName, windFromLooking } from "./heading";

describe("heading", () => {
  it("names 16 points, wraps at 0/360 and negative bearings, and flips to the wind's origin", () => {
    expect(compassName(0)).toBe("N");
    expect(compassName(360)).toBe("N");
    expect(compassName(359)).toBe("N");
    expect(compassName(-90)).toBe("W");
    expect(compassName(180)).toBe("S");
    expect(compassName(22.5)).toBe("NNE");
    expect(compassName(windFromLooking(180))).toBe("N");
    expect(windFromLooking(350)).toBe(170);
  });
});
