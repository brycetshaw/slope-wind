import { describe, expect, it } from "vitest";
import { levelAt, levelBoxes, rankAtZoom, type TerrainView } from "./levels";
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
const banff = [-115.57, 51.18] as const, revelstoke = [-118.2, 51.0] as const;
const at = (v: TerrainView, [lng, lat]: readonly [number, number], min = 0) => levelAt(meta, levelBoxes(meta, v), lng, lat, min);

describe("terrain level for a pin", () => {
  it("is the overview when zoomed far out, so pins fetch no tiles of their own", () => {
    expect(at(view(4.6, { box: { west: -140, south: 47, east: -108, north: 60 } }), banff)).toBe("2430");
  });
  it("is the finest level the map loads there once zoomed in, and the overview out of view", () => {
    expect(at(view(12), banff)).toBe("30");
    expect(at(view(10), banff)).toBe("90");
    expect(at(view(12), revelstoke)).toBe("2430");
  });
  it("is coarser away from the centre of a tilted view", () => {
    const tilted = view(12, { pitch: 60, box: { west: -120, south: 51.1, east: -111, north: 55 } });
    expect(at(tilted, banff)).toBe("30");
    expect(at(tilted, [-115.5, 54])).not.toBe("30");
  });
  it("can be held to a minimum level (the pin list)", () => {
    expect(at(view(4.6), revelstoke, rankAtZoom(meta, 8))).toBe("270");
    expect(at(view(12), banff, rankAtZoom(meta, 8))).toBe("30");
  });
});
