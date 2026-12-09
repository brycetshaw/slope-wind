import { describe, expect, it } from "vitest";
import { normBounds } from "./data";
import {
  MAX_TILES, MISSING, assemble, blendPatch, cellAt, fieldCell, overviewGrid, pointTiles, rectOf, sampleField, tileRect, tilesInBox,
  toPatch, viewPlan, type Field, type TileSpec,
} from "./tiles";
import type { Grid } from "./types";

// today's grid: 143 × 142 cells of ~3.2 km mercator, 3 × 3 tiles of 64
const g: Grid = { xmin: -13219000, ymin: 6520000, xmax: -12757000, ymax: 6978000, nx: 143, ny: 142 };
const spec = (gr: Grid, size = 64, ov = 4): TileSpec => ({
  size, cols: Math.ceil(gr.nx / size), rows: Math.ceil(gr.ny / size), ov, ovnx: Math.ceil(gr.nx / ov), ovny: Math.ceil(gr.ny / ov),
});
const S = spec(g);
const [gx0, gy0, gx1, gy1] = normBounds(g);
const cw = (gx1 - gx0) / g.nx, ch = (gy1 - gy0) / g.ny;
/** normalized mercator of a fractional cell position */
const at = (x: number, y: number): [number, number] => [gx0 + x * cw, gy0 + y * ch];

describe("tile layout", () => {
  it("edge tiles hold only the real cells", () => {
    expect(tileRect(g, S, 0, 0)).toEqual({ x0: 0, y0: 0, w: 64, h: 64 });
    expect(tileRect(g, S, 2, 2)).toEqual({ x0: 128, y0: 128, w: 15, h: 14 });
    expect(rectOf(g, S, "1_2")).toEqual({ x0: 64, y0: 128, w: 64, h: 14 });
    expect(rectOf(g, S, "o")).toEqual({ x0: 0, y0: 0, w: 36, h: 36 });
    expect(rectOf(g, undefined, "full")).toEqual({ x0: 0, y0: 0, w: 143, h: 142 });
  });
});

describe("tiles in a view", () => {
  it("takes the tiles under the box plus a one-tile margin, clamped to the grid", () => {
    const box = [...at(70, 70), ...at(80, 75)] as [number, number, number, number];
    expect(tilesInBox(g, S, box, 0)).toEqual(["1_1"]);
    expect(tilesInBox(g, S, box, 1)).toHaveLength(9);
    const corner = [...at(1, 1), ...at(10, 10)] as [number, number, number, number];
    expect(tilesInBox(g, S, corner, 1)).toEqual(["0_0", "1_0", "0_1", "1_1"]);
  });
  it("is empty for a box off the grid", () => {
    expect(tilesInBox(g, S, [gx1 + 0.01, gy0, gx1 + 0.02, gy1], 1)).toEqual([]);
  });
  it("always uses full resolution for today's 3 × 3 area", () => {
    const whole = viewPlan(g, S, [gx0 - 0.1, gy0 - 0.1, gx1 + 0.1, gy1 + 0.1]);
    expect(whole).toMatchObject({ overview: false, ids: ["0_0", "1_0", "2_0", "0_1", "1_1", "2_1", "0_2", "1_2", "2_2"] });
    expect(viewPlan(g, S, null).ids).toHaveLength(9);
  });
  it("switches to the overview past MAX_TILES tiles in view (margin not counted)", () => {
    const big: Grid = { ...g, nx: 950, ny: 660 };
    const sb = spec(big);
    const [bx0, by0, bx1, by1] = normBounds(big);
    const tw = ((bx1 - bx0) / big.nx) * 64, th = ((by1 - by0) / big.ny) * 64;
    const box = (c0: number, r0: number, c1: number, r1: number): [number, number, number, number] =>
      [bx0 + (c0 + 0.2) * tw, by0 + (r0 + 0.2) * th, bx0 + (c1 + 0.8) * tw, by0 + (r1 + 0.8) * th];
    const small = viewPlan(big, sb, box(5, 3, 6, 4)); // 2 × 2 tiles, 4 × 4 with margin
    expect(small).toMatchObject({ overview: false });
    expect(small.ids).toHaveLength(16);
    expect(small.visible).toEqual(["5_3", "6_3", "5_4", "6_4"]); // prefetching later hours takes only these
    const phone = viewPlan(big, sb, box(5, 3, 7, 6)); // 3 × 4 in view: a phone around zoom 8; 5 × 6 with margin
    expect(phone.ids).toHaveLength(30);
    const wide = viewPlan(big, sb, box(2, 2, 7, 5)); // 6 × 4 = MAX_TILES in view: margin would be 8 × 6, so none
    expect(wide).toMatchObject({ overview: false });
    expect(wide.ids).toHaveLength(MAX_TILES);
    expect(viewPlan(big, sb, box(2, 2, 8, 5))).toEqual({ overview: true, ids: ["o"] }); // 7 × 4
  });
  it("loads the whole-grid file when the manifest has no tiles", () => {
    expect(viewPlan(g, undefined, null)).toEqual({ overview: false, ids: ["full"] });
    expect(pointTiles(g, undefined, [at(5, 5)])).toEqual([]);
  });
});

describe("tiles under a point", () => {
  it("covers the four cells the point samples, across tile edges", () => {
    expect(pointTiles(g, S, [at(10.5, 10.5)])).toEqual(["0_0"]);
    expect(pointTiles(g, S, [at(64, 64)])).toEqual(["0_0", "0_1", "1_0", "1_1"]); // cells 63 and 64
    expect(pointTiles(g, S, [at(142.9, 141.9), at(10.5, 10.5)])).toEqual(["0_0", "2_2"]);
  });
});

describe("overview grid", () => {
  it("puts every full box exactly over its cells when nx, ny are not multiples of 4", () => {
    const o = overviewGrid(g, S);
    const dx = (g.xmax - g.xmin) / g.nx, dy = (g.ymax - g.ymin) / g.ny;
    expect([o.nx, o.ny]).toEqual([36, 36]);
    expect(o.xmin).toBe(g.xmin);
    expect(o.ymax).toBe(g.ymax);
    expect(o.xmax).toBeCloseTo(g.xmin + 144 * dx, 6); // one cell past the grid
    expect(o.ymin).toBeCloseTo(g.ymax - 144 * dy, 6); // two cells past
    // overview cell 10's centre is the mean of full cells 40..43's centres
    const oc = o.xmin + 10.5 * ((o.xmax - o.xmin) / o.nx), fc = g.xmin + 42 * dx;
    expect(oc).toBeCloseTo(fc, 6);
  });
  it("is the grid itself when both are multiples of 4", () => {
    const g4 = { ...g, nx: 144, ny: 140 };
    const o = overviewGrid(g4, spec(g4));
    expect(o.xmax).toBeCloseTo(g4.xmax, 6);
    expect(o.ymin).toBeCloseTo(g4.ymin, 6);
  });
});

describe("assembly", () => {
  // a full int16 grid, cut into tiles as the ingest does
  const n = 4;
  const full = new Int16Array(g.nx * g.ny * n).map((_, i) => ((i * 7919) % 6000) - 3000);
  const cut = (id: string) => {
    const r = rectOf(g, S, id);
    const a = new Int16Array(r.w * r.h * n);
    for (let j = 0; j < r.h; j++) a.set(full.subarray(((r.y0 + j) * g.nx + r.x0) * n, ((r.y0 + j) * g.nx + r.x0 + r.w) * n), j * r.w * n);
    return toPatch(r, a, n, 100);
  };
  const ids = viewPlan(g, S, null).ids;
  const field: Field = { grid: g, n, patches: ids.map(cut) };

  it("reassembles the tiles to the full grid exactly", () => {
    const { data, ok } = assemble(field);
    expect(Array.from(data)).toEqual(Array.from(full, (v) => Math.fround(v / 100)));
    expect(ok.every((v) => v === 255)).toBe(true);
  });
  it("samples the same as the whole grid, and nothing where tiles are not loaded", () => {
    const whole: Field = { grid: g, n, patches: [toPatch(rectOf(g, undefined, "full"), full, n, 100)] };
    for (const [x, y] of [[3.3, 7.7], [63.5, 64.2], [142.9, 0], [100, 141.5]]) {
      const p = at(x, y);
      expect(sampleField(field, ...p)).toEqual(sampleField(whole, ...p));
    }
    const part: Field = { ...field, patches: [cut("0_0")] };
    expect(sampleField(part, ...at(10, 10))).not.toBeNull();
    expect(sampleField(part, ...at(64, 10))).toBeNull(); // needs cell 64, in tile 1_0
    expect(assemble(part).ok[70]).toBe(0);
  });
  it("treats MISSING as no data, in one frame or a blend", () => {
    const r = { x0: 0, y0: 0, w: 2, h: 1 };
    const p = toPatch(r, new Int16Array([1, 2, 3, 4, MISSING, 0, 0, 0]), 4, 1);
    expect(Array.from(p.ok)).toEqual([255, 0]);
    const b = blendPatch(r, new Int16Array([100, 0, 0, 0, 0, 0, 0, 0]), new Int16Array([200, 0, 0, 0, 0, MISSING, 0, 0]), 0.25, 100);
    expect(b.data[0]).toBeCloseTo(1.25, 6);
    expect(Array.from(b.ok)).toEqual([255, 0]);
    expect(fieldCell({ grid: g, n: 4, patches: [b] }, 1, 0)).toBeNull();
  });
  it("splits channels (snow: 8 per cell into two fields of 4)", () => {
    const p = toPatch({ x0: 0, y0: 0, w: 1, h: 1 }, new Int16Array([1, 2, 3, 4, 5, 6, 7, 8]), 8, 1, 4, 4);
    expect(Array.from(p.data)).toEqual([5, 6, 7, 8]);
  });
  it("clamps the sampled cells inside the grid like the old whole-frame sampler", () => {
    expect(cellAt(g, gx0 - 1, gy0 - 1)).toMatchObject({ cx: 0, cy: 0, wx: 0, wy: 0 });
    expect(cellAt(g, gx1 + 1, gy1 + 1)).toMatchObject({ cx: 141, cy: 140 });
  });
});
