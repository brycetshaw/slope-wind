// Tile maths for the hourly 2 km grids (wind and snow). The ingest cuts each hour into SIZE × SIZE
// cell tiles, {kind}/{model}/{key}/{tx}_{ty}.bin (edge tiles hold only the real cells), plus an
// overview o.bin, the OV × OV box mean, for views that would need too many tiles (see
// ingest/slopewind/tiles.py). The browser loads the tiles under the map view plus a one-tile margin;
// the layer gets a full-size texture filled where tiles are loaded, and a mask so cells not loaded
// draw transparent, never as calm wind.

import { normBounds } from "./data";
import type { Grid, NormBounds } from "./types";

/** The manifest's "tiles": tile size in cells, tile columns and rows, overview factor and size. */
export interface TileSpec {
  size: number;
  cols: number;
  rows: number;
  ov: number;
  ovnx: number;
  ovny: number;
}

/** More full-resolution tiles than this in view (margin not counted) and the overview is used instead. */
export const MAX_TILES = 24;
/** The one-tile margin is loaded too while the total stays within this; otherwise only the tiles in view. */
export const MAX_WITH_MARGIN = 36;
/** Int16 value the ingest leaves in cells with no data (never produced by its clip). */
export const MISSING = -32768;

/** A loaded rectangle of a grid: cells [y0, y0 + h) × [x0, x0 + w), n channels each. */
export interface Patch {
  x0: number;
  y0: number;
  w: number;
  h: number;
  /** [h][w][n] */
  data: Float32Array;
  /** [h][w]: 255 where the cell has data, 0 where it is missing. */
  ok: Uint8Array;
}

/** A grid partly loaded: what the layer draws and the point view samples. */
export interface Field {
  grid: Grid;
  n: number;
  patches: Patch[];
}

export interface Rect { x0: number; y0: number; w: number; h: number }

/** Which tiles (or the overview) to load: tile ids "tx_ty", ["o"] for the overview, ["full"] for the whole-grid file. */
export interface Plan {
  overview: boolean;
  ids: string[];
  /** The tiles in view, without the margin (what prefetching the next hours loads); absent: ids. */
  visible?: string[];
}

/** The cells of tile (tx, ty). */
export function tileRect(g: Grid, s: TileSpec, tx: number, ty: number): Rect {
  const x0 = tx * s.size, y0 = ty * s.size;
  return { x0, y0, w: Math.min(s.size, g.nx - x0), h: Math.min(s.size, g.ny - y0) };
}

/**
 * The overview's grid: ovnx × ovny boxes of ov × ov cells from the grid's north-west corner. When nx
 * or ny is not a multiple of ov, the last column or row of boxes is partial, so the overview reaches
 * past the grid's east (south) edge by the missing cells; every full box then sits exactly over its cells.
 */
export function overviewGrid(g: Grid, s: TileSpec): Grid {
  const dx = (g.xmax - g.xmin) / g.nx, dy = (g.ymax - g.ymin) / g.ny;
  return { xmin: g.xmin, xmax: g.xmin + s.ovnx * s.ov * dx, ymin: g.ymax - s.ovny * s.ov * dy, ymax: g.ymax, nx: s.ovnx, ny: s.ovny };
}

/** The rectangle a plan id covers on its grid (the overview's own grid for "o"). */
export function rectOf(g: Grid, s: TileSpec | undefined, id: string): Rect {
  if (id === "full") return { x0: 0, y0: 0, w: g.nx, h: g.ny };
  if (id === "o") return { x0: 0, y0: 0, w: s!.ovnx, h: s!.ovny };
  const [tx, ty] = id.split("_").map(Number);
  return tileRect(g, s!, tx, ty);
}

/** Tiles overlapping a normalized mercator box [x0, y0 (north), x1, y1], grown by margin tiles; [] if it misses the grid. */
export function tilesInBox(g: Grid, s: TileSpec, box: NormBounds, margin = 1): string[] {
  const [gx0, gy0, gx1, gy1] = normBounds(g);
  if (box[2] <= gx0 || box[0] >= gx1 || box[3] <= gy0 || box[1] >= gy1) return [];
  const tw = ((gx1 - gx0) / g.nx) * s.size, th = ((gy1 - gy0) / g.ny) * s.size;
  const clamp = (v: number, n: number) => Math.max(0, Math.min(n - 1, v));
  const c0 = clamp(Math.floor((box[0] - gx0) / tw) - margin, s.cols), c1 = clamp(Math.floor((box[2] - gx0) / tw) + margin, s.cols);
  const r0 = clamp(Math.floor((box[1] - gy0) / th) - margin, s.rows), r1 = clamp(Math.floor((box[3] - gy0) / th) + margin, s.rows);
  const out: string[] = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(`${c}_${r}`);
  return out;
}

/**
 * What to load for a view box (null = the whole grid): the overview when more than MAX_TILES tiles are in
 * view, else the tiles in view plus a one-tile margin (only those in view if the margin would make it more than MAX_WITH_MARGIN).
 */
export function viewPlan(g: Grid, s: TileSpec | undefined, box: NormBounds | null): Plan {
  if (!s) return { overview: false, ids: ["full"] }; // data from before 0.28
  const b = box ?? normBounds(g);
  const visible = tilesInBox(g, s, b, 0);
  if (visible.length > MAX_TILES) return { overview: true, ids: ["o"] };
  const ids = tilesInBox(g, s, b, 1);
  return { overview: false, ids: ids.length <= MAX_WITH_MARGIN ? ids : visible, visible };
}

/** Bilinear cell position of a normalized mercator point (clamped inside the grid): cells cx..cx+1, cy..cy+1. */
export function cellAt(g: Grid, nx: number, ny: number): { cx: number; cy: number; wx: number; wy: number } {
  const [x0, y0, x1, y1] = normBounds(g);
  const fx = Math.min(g.nx - 1.001, Math.max(0, ((nx - x0) / (x1 - x0)) * g.nx - 0.5));
  const fy = Math.min(g.ny - 1.001, Math.max(0, ((ny - y0) / (y1 - y0)) * g.ny - 0.5));
  const cx = Math.floor(fx), cy = Math.floor(fy);
  return { cx, cy, wx: fx - cx, wy: fy - cy };
}

/** The tiles holding the four cells a point samples, for every point (sorted, no repeats). */
export function pointTiles(g: Grid, s: TileSpec | undefined, points: readonly (readonly [number, number])[]): string[] {
  if (!s) return [];
  const ids = new Set<string>();
  for (const [nx, ny] of points) {
    const { cx, cy } = cellAt(g, nx, ny);
    for (const y of [cy, Math.min(g.ny - 1, cy + 1)]) for (const x of [cx, Math.min(g.nx - 1, cx + 1)]) {
      ids.add(`${Math.floor(x / s.size)}_${Math.floor(y / s.size)}`);
    }
  }
  return [...ids].sort();
}

/** Decode an int16 part (n channels per cell) to a patch, scaled by 1 / scale; cells holding MISSING are not ok. */
export function toPatch(r: Rect, a: Int16Array, n: number, scale: number, ch0 = 0, nch = n): Patch {
  const cells = r.w * r.h;
  if (a.length !== cells * n) throw new Error(`tile: ${a.length} values, want ${cells * n}`);
  const s = 1 / scale;
  const data = new Float32Array(cells * nch), ok = new Uint8Array(cells);
  for (let i = 0; i < cells; i++) {
    let good = 255;
    for (let k = 0; k < nch; k++) {
      const v = a[i * n + ch0 + k];
      if (v === MISSING) good = 0;
      data[i * nch + k] = v * s;
    }
    ok[i] = good;
  }
  return { ...r, data, ok };
}

/** Blend two int16 parts of 4 channels (weight f on B) to m/s, as the whole-grid frames were blended. */
export function blendPatch(r: Rect, A: Int16Array, B: Int16Array, f: number, scale: number): Patch {
  const cells = r.w * r.h;
  if (A.length !== cells * 4 || B.length !== cells * 4) throw new Error("tile: wrong size");
  const s = 1 / scale;
  const data = new Float32Array(cells * 4), ok = new Uint8Array(cells);
  for (let i = 0; i < cells; i++) {
    let good = 255;
    for (let k = 0; k < 4; k++) {
      const j = i * 4 + k;
      if (A[j] === MISSING || B[j] === MISSING) good = 0;
      data[j] = (A[j] * (1 - f) + B[j] * f) * s;
    }
    ok[i] = good;
  }
  return { ...r, data, ok };
}

/** The values of cell (x, y) of a field, or null if not loaded (or missing). */
export function fieldCell(f: Field, x: number, y: number): Float32Array | null {
  for (const p of f.patches) {
    const i = x - p.x0, j = y - p.y0;
    if (i < 0 || j < 0 || i >= p.w || j >= p.h) continue;
    const c = j * p.w + i;
    return p.ok[c] ? p.data.subarray(c * f.n, (c + 1) * f.n) : null;
  }
  return null;
}

/** Bilinear sample of a field at a normalized mercator point, or null if a cell it needs is not loaded. */
export function sampleField(f: Field, nx: number, ny: number): number[] | null {
  const { cx, cy, wx, wy } = cellAt(f.grid, nx, ny);
  const c00 = fieldCell(f, cx, cy), c10 = fieldCell(f, cx + 1, cy), c01 = fieldCell(f, cx, cy + 1), c11 = fieldCell(f, cx + 1, cy + 1);
  if (!c00 || !c10 || !c01 || !c11) return null;
  const out: number[] = [];
  for (let k = 0; k < f.n; k++) out.push((c00[k] * (1 - wx) + c10[k] * wx) * (1 - wy) + (c01[k] * (1 - wx) + c11[k] * wx) * wy);
  return out;
}

/** Put a field's patches into one dense [ny][nx][n] buffer and a [ny][nx] mask (cells not loaded: 0, mask 0). */
export function assemble(f: Field): { data: Float32Array; ok: Uint8Array } {
  const { nx, ny } = f.grid;
  const data = new Float32Array(nx * ny * f.n), ok = new Uint8Array(nx * ny);
  for (const p of f.patches) {
    for (let j = 0; j < p.h; j++) {
      const row = (p.y0 + j) * nx + p.x0;
      data.set(p.data.subarray(j * p.w * f.n, (j + 1) * p.w * f.n), row * f.n);
      ok.set(p.ok.subarray(j * p.w, (j + 1) * p.w), row);
    }
  }
  return { data, ok };
}
