import { describe, expect, it } from "vitest";
import { compass } from "./data";
import { lookingDownwind, windFromLooking } from "./heading";

describe("heading", () => {
  it("names 16 points (via compass), wraps at 0/360 and negative bearings, and flips to the wind's origin", () => {
    expect(compass(0)).toBe("N");
    expect(compass(360)).toBe("N");
    expect(compass(359)).toBe("N");
    expect(compass(-90)).toBe("W");
    expect(compass(180)).toBe("S");
    expect(compass(22.5)).toBe("NNE");
    expect(compass(windFromLooking(180))).toBe("N");
    expect(windFromLooking(350)).toBe(170);
    expect(lookingDownwind(10)).toBe(190);
  });
});
