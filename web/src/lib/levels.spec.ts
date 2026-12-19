import { describe, expect, it } from "vitest";
import { levelBoxes, type TerrainView } from "./levels";
import type { TerrainMeta } from "./types";

// the live pyramid's shape: an overview, then finer levels from zoom 5, 7, 9 and 11
const meta = {
  order: ["2430", "810", "270", "90", "30"],
  levels: { 2430: { minzoom: 0 }, 810: { minzoom: 5 }, 270: { minzoom: 7 }, 90: { minzoom: 9 }, 30: { minzoom: 11 } },
} as unknown as TerrainMeta;

const view = (zoom: number, over: Partial<TerrainView> = {}): TerrainView => ({
  zoom, pitch: 0, lng: -115.5, lat: 51.15, size: 1400,
  box: { west: -115.6, south: 51.1, east: -115.4, north: 51.2 }, ...over,
});

describe("levelBoxes", () => {
  it("always loads the overview whole, and a finer level only from its zoom", () => {
    const b = levelBoxes(meta, view(8));
    expect(b[0]).toEqual({ west: -180, south: -90, east: 180, north: 90 });
    expect(b.map((x) => x !== null)).toEqual([true, true, true, false, false]);
  });
  it("limits the fine levels to the centre of a tilted view", () => {
    const wide = view(12, { pitch: 60, box: { west: -120, south: 51.1, east: -111, north: 55 } });
    const b = levelBoxes(meta, wide);
    expect(b[4]!.east - b[4]!.west).toBeLessThan(wide.box.east - wide.box.west);
    expect(levelBoxes(meta, view(12))[4]).toEqual(view(12).box);
  });
});
