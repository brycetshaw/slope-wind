import { describe, expect, it } from "vitest";
import { toExtras, toggleDir } from "./addpin";

describe("add-pin direction rows", () => {
  it("keeps a direction in one row, and saves best as also acceptable, in compass order", () => {
    let d = toggleDir({ works: [], best: [] }, "works", "W");
    d = toggleDir(d, "works", "N");
    d = toggleDir(d, "best", "W"); // moves W from works to best
    expect(d).toEqual({ works: ["N"], best: ["W"] });
    expect(toExtras(d)).toEqual({ acceptable: ["N", "W"], preferred: ["W"] });
    expect(toggleDir(d, "best", "W").best).toEqual([]); // tapping again clears
    expect(toExtras({ works: [], best: [] })).toEqual({}); // nothing chosen: directions stay unset
  });
});
