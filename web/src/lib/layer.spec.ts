import { describe, expect, it } from "vitest";
import { holesOf } from "./layer";
import type { NormBounds } from "./types";

describe("holesOf", () => {
  const t = (rank: number, bounds: NormBounds) => ({ rank, bounds });
  it("lists finer tiles, leaving out those inside a coarser hole", () => {
    const root = t(0, [0, 0, 1, 1]);
    const mid = t(1, [0, 0, 0.5, 0.5]);
    const fineIn = t(2, [0.1, 0.1, 0.2, 0.2]);
    const fineOut = t(2, [0.6, 0.6, 0.7, 0.7]);
    const tiles = [root, mid, fineIn, fineOut];
    expect(holesOf(root, tiles)).toEqual([mid, fineOut]);
    expect(holesOf(mid, tiles)).toEqual([fineIn]);
    expect(holesOf(fineIn, tiles)).toEqual([]);
  });
  it("stays within the shader's 48 for a large pyramid", () => {
    const tiles = [t(0, [0, 0, 1, 1])];
    for (let i = 0; i < 10; i++) for (let j = 0; j < 10; j++) {
      tiles.push(t(1, [i / 10, j / 10, (i + 1) / 10, (j + 1) / 10]));
      for (let k = 0; k < 9; k++) tiles.push(t(2, [i / 10 + (k % 3) / 30, j / 10 + Math.floor(k / 3) / 30, i / 10 + (k % 3 + 1) / 30, j / 10 + (Math.floor(k / 3) + 1) / 30]));
    }
    const h = holesOf(tiles[0], tiles.filter((x) => x.rank !== 1 || x.bounds[0] < 0.3));
    expect(h.length).toBeLessThanOrEqual(48);
  });
});
