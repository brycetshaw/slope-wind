import { describe, expect, it } from "vitest";
import {
  aspectOf, blendFrames, blendWeight, bracket, cloudChannels, compass, decodeTile, facing, indexModels, keyToMs,
  normBounds, sampleFrame, slopeWind, terrainAt, tileAt, tileInfo, toNorm,
} from "./data";
import type { Grid, Manifest, TerrainMeta, Tile } from "./types";

const H = 3600e3;

describe("keyToMs", () => {
  it("parses YYYYMMDDHH as UTC", () => {
    expect(keyToMs("2026120718")).toBe(Date.UTC(2026, 11, 7, 18));
  });
});

describe("toNorm", () => {
  it("maps lng/lat to normalized mercator", () => {
    expect(toNorm(0, 0)).toEqual([0.5, 0.5]);
    const [x, y] = toNorm(-116, 51);
    expect(x).toBeCloseTo((180 - 116) / 360, 12);
    expect(y).toBeLessThan(0.5); // north of the equator is up
  });
});

describe("decodeTile", () => {
  it("undoes per-row delta coding into RGBA and elevation planes", () => {
    const w = 2, h = 1;
    // five planes, each one row of two deltas
    const bytes = new Uint8Array([10, 5, 20, 1, 30, 255, 40, 0, 50, 6]);
    const t = decodeTile(bytes, w, h);
    expect([...t.rgba]).toEqual([10, 20, 30, 40, 15, 21, 29, 40]);
    expect([...t.elev]).toEqual([50, 56]);
  });
  it("rejects a tile of the wrong size", () => {
    expect(() => decodeTile(new Uint8Array(9), 2, 1)).toThrow(/want 10/);
  });
});

describe("bracket", () => {
  const keys = ["2026120700", "2026120703", "2026120712"];
  const mm = indexModels({ models: { m: { label: "M", hours: Object.fromEntries(keys.map((k, i) => [k, [k, i]])) } } } as unknown as Manifest).models.m;
  const t0 = keyToMs(keys[0]);
  it("returns one frame on an exact hour", () => {
    expect(bracket(mm, t0 + 3 * H)).toMatchObject({ a: keys[1], b: keys[1], f: 0 });
  });
  it("interpolates between frames", () => {
    expect(bracket(mm, t0 + H)).toMatchObject({ a: keys[0], b: keys[1], f: 1 / 3 });
  });
  it("refuses gaps longer than six hours", () => {
    expect(bracket(mm, t0 + 6 * H)).toBeNull();
  });
  it("is null outside the data", () => {
    expect(bracket(mm, t0 - H)).toBeNull();
  });
});

describe("blendFrames", () => {
  it("mixes int16 frames and scales them to m/s", () => {
    const out = blendFrames(new Int16Array([100, -200]), new Int16Array([300, 200]), 0.25, 100);
    expect([...out]).toEqual([1.5, -1]);
  });
});

describe("blendWeight", () => {
  const B = [1600, 2600] as const;
  it("uses 10 m or 700 hPa only when asked", () => {
    expect(blendWeight(0, 3000, B)).toBe(0);
    expect(blendWeight(1, 500, B)).toBe(1);
  });
  it("smoothsteps between the blend heights", () => {
    expect(blendWeight(2, 1000, B)).toBe(0);
    expect(blendWeight(2, 2100, B)).toBe(0.5);
    expect(blendWeight(2, 3000, B)).toBe(1);
  });
});

describe("slopeWind", () => {
  // a slope facing south: downhill points south (de 0, dn -1)
  const south = { de: 0, dn: -1 };
  it("counts a south wind on a south-facing slope as uphill", () => {
    const w = slopeWind([0, 10, 0, 0], 0, south); // v = +10 m/s: blowing north, from the south
    expect(w.speed).toBeCloseTo(36, 9);
    expect(w.from).toBeCloseTo(180, 9);
    expect(w.up).toBeCloseTo(36, 9);
    expect(w.cross).toBeCloseTo(0, 9);
  });
  it("counts a west wind as crossing from the left when facing uphill (north)", () => {
    const w = slopeWind([10, 0, 0, 0], 0, south); // blowing east, from the west
    expect(w.from).toBeCloseTo(270, 9);
    expect(w.up).toBeCloseTo(0, 9);
    expect(w.cross).toBeCloseTo(36, 9);
  });
  it("mixes the 700 hPa wind by weight", () => {
    expect(slopeWind([0, 0, 10, 0], 0.5, null).speed).toBeCloseTo(18, 9);
  });
});

describe("compass, aspect and facing", () => {
  it("names 16 points and wraps", () => {
    expect(compass(0)).toBe("N");
    expect(compass(22.5)).toBe("NNE");
    expect(compass(225)).toBe("SW");
    expect(compass(-90)).toBe("W");
    expect(compass(359)).toBe("N");
  });
  it("turns the downslope vector into a facing", () => {
    expect(aspectOf({ de: 1, dn: 0 })).toBeCloseTo(90, 9);
    expect(facing({ de: 0, dn: -1, slope: 30, elev: 0 })).toBe("S-facing");
    expect(facing({ de: 0, dn: -1, slope: 1, elev: 0 })).toBe("flat");
  });
});

const grid: Grid = { xmin: -13e6, ymin: 6.5e6, xmax: -12.6e6, ymax: 6.9e6, nx: 4, ny: 4 };

describe("sampleFrame", () => {
  it("bilinearly samples the frame at a cell centre", () => {
    const data = new Float32Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) data[i * 4] = i; // u10 = cell index
    const [x0, y0, x1, y1] = normBounds(grid);
    // centre of cell (1, 2)
    const nx = x0 + ((1 + 0.5) / 4) * (x1 - x0), ny = y0 + ((2 + 0.5) / 4) * (y1 - y0);
    expect(sampleFrame(grid, data, nx, ny)[0]).toBeCloseTo(2 * 4 + 1, 4);
  });
});

describe("cloudChannels", () => {
  it("drops unpublished layers and marks missing hours", () => {
    expect(cloudChannels([[50, 120], [-1, -1], [-1, 30]])).toEqual([[50, 100], null, [null, 30]]);
  });
});

describe("terrain tiles", () => {
  const meta: TerrainMeta = {
    grid, encoding: { elev_offset: 0, elev_step: 20 }, order: ["90"],
    levels: { "90": { nx: 6, ny: 6, tile: 4, cols: 2, rows: 2, minzoom: 0 } },
  };
  it("clips edge tiles to the grid", () => {
    expect(tileInfo(meta, "90", 1, 1)).toMatchObject({ key: "90/1_1", w: 2, h: 2 });
  });
  it("finds the tile under a point and nothing outside", () => {
    const [x0, y0, x1, y1] = normBounds(grid);
    expect(tileAt(meta, "90", x1 - 1e-9, y0)?.key).toBe("90/1_0");
    expect(tileAt(meta, "90", x0 - 1e-6, y0)).toBeNull();
    expect(tileAt(meta, "90", x0, y1 + 1e-6)).toBeNull();
  });
  it("reads slope, unit downslope vector and elevation from a pixel", () => {
    const tile: Tile = {
      ...tileInfo(meta, "90", 0, 0), w: 1, h: 1,
      rgba: new Uint8Array([255, 127.5, 85, 0]), elev: new Uint8Array([100]),
    };
    const t = terrainAt(tile, meta.encoding, tile.bounds[0], tile.bounds[1]);
    expect(t.de).toBeCloseTo(1, 4); // 127 is the nearest byte to 127.5
    expect(t.dn).toBeCloseTo(0, 2);
    expect(t.slope).toBeCloseTo(30, 9);
    expect(t.elev).toBe(2000);
  });
});
