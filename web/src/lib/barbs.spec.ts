import { describe, expect, it } from "vitest";
import { barbCounts } from "./barbs";

describe("barbCounts", () => {
  it("converts km/h to 5 kt halves, 10 kt fulls and 50 kt pennants", () => {
    const kt = (k: number) => k * 1.852;
    expect(barbCounts(0)).toEqual({ pennants: 0, full: 0, half: 0 });
    expect(barbCounts(kt(5))).toEqual({ pennants: 0, full: 0, half: 1 });
    expect(barbCounts(kt(15))).toEqual({ pennants: 0, full: 1, half: 1 });
    expect(barbCounts(kt(50))).toEqual({ pennants: 1, full: 0, half: 0 });
    expect(barbCounts(kt(65))).toEqual({ pennants: 1, full: 1, half: 1 });
    expect(barbCounts(kt(100))).toEqual({ pennants: 2, full: 0, half: 0 });
  });
});
