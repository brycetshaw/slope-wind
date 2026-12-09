import { describe, expect, it } from "vitest";
import { capBox, EXTENT, gridMesh, hidden, MESH, meshRows, metresPerPixel, overlaps, reliefWanted } from "./relief";

describe("gridMesh", () => {
  it("matches MapLibre's terrain grid: (n+1)^2 vertices over the tile, two triangles a quad", () => {
    const { pos, index } = gridMesh();
    expect(pos.length).toBe((MESH + 1) ** 2 * 2);
    expect(index.length).toBe(MESH * MESH * 6);
    expect([pos[0], pos[1]]).toEqual([0, 0]);
    expect([pos[pos.length - 2], pos[pos.length - 1]]).toEqual([EXTENT, EXTENT]);
    expect(Math.max(...index)).toBe((MESH + 1) ** 2 - 1);
  });

  it("uses MapLibre's index order and winding", () => {
    const n = 4, { index } = gridMesh(n);
    // Terrain.getTerrainMesh: (x+y, n+x+y+1, n+x+y+2), (x+y, n+x+y+2, x+y+1) with y = row * (n + 1)
    const want: number[] = [];
    for (let y = 0; y < n * n; y += n + 1) for (let x = 0; x < n; x++) {
      want.push(x + y, n + x + y + 1, n + x + y + 2, x + y, n + x + y + 2, x + y + 1);
    }
    expect(Array.from(index)).toEqual(want);
  });

  it("puts row r's triangles at [r*n*6, (r+1)*n*6)", () => {
    const n = 8, { pos, index } = gridMesh(n, 80);
    const r = 5;
    for (const i of index.subarray(r * n * 6, (r + 1) * n * 6)) {
      expect(pos[i * 2 + 1]).toBeGreaterThanOrEqual(r * 10);
      expect(pos[i * 2 + 1]).toBeLessThanOrEqual((r + 1) * 10);
    }
  });

  it("refuses meshes that overflow 16-bit indices", () => {
    expect(() => gridMesh(256)).toThrow();
  });
});

describe("meshRows", () => {
  // dyadic numbers, so the arithmetic is exact
  it("covers a band inside the tile with whole rows", () => {
    expect(meshRows(0.25, 0.25, 0.25, 0.5)).toEqual([0, MESH]);
    expect(meshRows(0.5, 0.5, 0.5625, 0.625, 8)).toEqual([1, 2]);
    expect(meshRows(0.5, 0.5, 0.55, 0.65, 8)).toEqual([0, 3]);
  });

  it("clamps to the tile and returns null when the band misses it", () => {
    expect(meshRows(0.5, 0.5, 0.25, 0.625, 8)).toEqual([0, 2]);
    expect(meshRows(0.5, 0.5, 0.875, 1.5, 8)).toEqual([6, 8]);
    expect(meshRows(0.5, 0.5, 1, 1.5, 8)).toBeNull();
    expect(meshRows(0.5, 0.5, 0.25, 0.5, 8)).toBeNull();
  });
});

it("overlaps", () => {
  expect(overlaps([0, 0, 1, 1], [0.5, 0.5, 2, 2])).toBe(true);
  expect(overlaps([0, 0, 1, 1], [1, 0, 2, 1])).toBe(false);
  expect(overlaps([0, 0, 1, 1], [0.2, 1.5, 0.4, 2])).toBe(false);
});

it("hidden: a coarse tile is skipped where finer tiles cover its part of a terrain tile", () => {
  const terrain: [number, number, number, number] = [0.5, 0.5, 0.6, 0.6];
  const coarse: [number, number, number, number] = [0, 0, 1, 1];
  expect(hidden(terrain, coarse, [[0.45, 0.45, 0.65, 0.65]])).toBe(true);
  expect(hidden(terrain, coarse, [[0.45, 0.45, 0.55, 0.65]])).toBe(false);
  expect(hidden(terrain, coarse, [])).toBe(false);
  // only the part of the coarse tile inside the terrain tile matters
  expect(hidden(terrain, [0.55, 0.5, 1, 1], [[0.55, 0.4, 0.7, 0.7]])).toBe(true);
});

describe("reliefWanted", () => {
  it("auto: on once tilted, off again only when nearly flat", () => {
    expect(reliefWanted("auto", 0, false)).toBe(false);
    expect(reliefWanted("auto", 4, false)).toBe(false);
    expect(reliefWanted("auto", 5, false)).toBe(true);
    expect(reliefWanted("auto", 3, true)).toBe(true);
    expect(reliefWanted("auto", 1, true)).toBe(false);
  });

  it("on and off ignore the pitch", () => {
    expect(reliefWanted("on", 0, false)).toBe(true);
    expect(reliefWanted("off", 60, true)).toBe(false);
  });
});

it("metresPerPixel: ~12 m a pixel at map zoom 12 near Golden", () => {
  expect(metresPerPixel(0, 0)).toBeCloseTo(78271.5, 0);
  expect(metresPerPixel(51.3, 12)).toBeCloseTo(11.95, 1);
});

it("capBox limits a tilted view's bounds around the centre", () => {
  const view = { west: -118, south: 50, east: -116, north: 53 };
  const b = capBox(view, -117, 51, 11132);
  expect(b.south).toBeCloseTo(50.9, 3);
  expect(b.north).toBeCloseTo(51.1, 3);
  expect(b.east - b.west).toBeCloseTo(0.2 / Math.cos((51 * Math.PI) / 180), 3);
  expect(capBox(view, -117, 51, 1e7)).toEqual(view);
});
