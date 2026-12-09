import { describe, expect, it } from "vitest";
import { blendWeight, bracket, compass, decodeTile, indexModels, keyToMs, slopeWind, tileExists, tilesInBox } from "./data";
import type { Manifest, TerrainMeta } from "./types";

const H = 3600e3;

describe("decodeTile", () => {
  it("undoes per-row delta coding (mod 256) into RGBA and elevation", () => {
    const t = decodeTile(new Uint8Array([10, 5, 20, 1, 30, 255, 40, 0, 50, 6]), 2, 1);
    expect([...t.rgba]).toEqual([10, 20, 30, 40, 15, 21, 29, 40]);
    expect([...t.elev]).toEqual([50, 56]);
  });
  it("rejects a tile of the wrong size", () => {
    expect(() => decodeTile(new Uint8Array(9), 2, 1)).toThrow();
  });
});

describe("bracket", () => {
  const keys = ["2026120700", "2026120703", "2026120712"];
  const mm = indexModels({ models: { m: { label: "M", hours: Object.fromEntries(keys.map((k, i) => [k, [k, i]])) } } } as unknown as Manifest).models.m;
  const t0 = keyToMs(keys[0]);
  it("uses one frame on the hour and interpolates between frames", () => {
    expect(bracket(mm, t0 + 3 * H)).toMatchObject({ a: keys[1], b: keys[1], f: 0 });
    expect(bracket(mm, t0 + H)).toMatchObject({ a: keys[0], b: keys[1], f: 1 / 3 });
  });
  it("refuses gaps over six hours and times outside the data", () => {
    expect(bracket(mm, t0 + 6 * H)).toBeNull();
    expect(bracket(mm, t0 - H)).toBeNull();
  });
});

describe("slopeWind", () => {
  const southFacing = { de: 0, dn: -1 }; // downhill points south
  it("counts a south wind on a south-facing slope as uphill", () => {
    const w = slopeWind([0, 10, 0, 0], 0, southFacing); // 10 m/s blowing north
    expect(w.speed).toBeCloseTo(36, 9);
    expect(w.from).toBeCloseTo(180, 9);
    expect(w.up).toBeCloseTo(36, 9);
  });
  it("counts a west wind as from the left when facing uphill", () => {
    const w = slopeWind([10, 0, 0, 0], 0, southFacing);
    expect(w.from).toBeCloseTo(270, 9);
    expect(w.cross).toBeCloseTo(36, 9);
  });
  it("blends in the 700 hPa wind with elevation", () => {
    expect(blendWeight(2, 1000, [1600, 2600])).toBe(0);
    expect(blendWeight(2, 2100, [1600, 2600])).toBe(0.5);
    expect(blendWeight(2, 3000, [1600, 2600])).toBe(1);
  });
});

it("names compass points and wraps", () => {
  expect([0, 22.5, 225, -90, 359].map(compass)).toEqual(["N", "NNE", "SW", "W", "N"]);
});

describe("terrain tiles with no data", () => {
  // 3 × 2 tiles; bitmap bits 0..5 row-major: only (1,0) and (2,1) exist -> 0b100010 = 34
  const grid = { xmin: 0, ymin: 0, xmax: 3000, ymax: 2000, nx: 30, ny: 20 };
  const meta = {
    grid, encoding: { elev_offset: 300, elev_step: 15 }, order: ["a", "b"],
    levels: {
      a: { nx: 30, ny: 20, tile: 10, cols: 3, rows: 2, minzoom: 0, have: btoa(String.fromCharCode(34)) },
      b: { nx: 30, ny: 20, tile: 10, cols: 3, rows: 2, minzoom: 0 },
    },
  } as TerrainMeta;
  it("reads the have bitmap; no bitmap means every tile exists", () => {
    expect([0, 1, 2, 3, 4, 5].map((i) => tileExists(meta, "a", i % 3, Math.floor(i / 3)))).toEqual([false, true, false, false, false, true]);
    expect(tileExists(meta, "b", 0, 0)).toBe(true);
  });
  it("leaves missing tiles out of a box (no requests for them)", () => {
    expect(tilesInBox(meta, "a", -1, -1, 1, 1).map((t) => t.key)).toEqual(["a/1_0", "a/2_1"]);
    expect(tilesInBox(meta, "b", -1, -1, 1, 1)).toHaveLength(6);
  });
  it("flags tiles holding no-data pixels (de = dn = 0)", () => {
    expect(decodeTile(new Uint8Array([10, 246, 20, 236, 30, 0, 40, 0, 50, 0]), 2, 1).nodata).toBe(true);
    expect(decodeTile(new Uint8Array([10, 5, 20, 1, 30, 255, 40, 0, 50, 6]), 2, 1).nodata).toBe(false);
  });
});
