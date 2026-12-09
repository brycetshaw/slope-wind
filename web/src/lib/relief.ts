// 3D terrain ("relief"): pure helpers for the pitched view.
//
// MapLibre draws its terrain as a regular 128 x 128 grid per terrain tile, displaced in the vertex shader
// by the raster-dem tile it covers. The slope-wind layer follows the same surface by drawing the same grid
// with the same DEM texture and matrices, so its triangles land exactly on MapLibre's (see layer.ts).

import type { NormBounds } from "./types";

/** MapLibre's tile extent (tile-local units per tile). */
export const EXTENT = 8192;
/** MapLibre's terrain mesh size (quads per tile side; Terrain.meshSize). */
export const MESH = 128;

/** 3D terrain setting: on when the map is pitched (auto), always, or never. */
export type Relief = "auto" | "on" | "off";
export const RELIEFS: readonly Relief[] = ["auto", "on", "off"];

/** Pitch (degrees) at which auto turns the terrain on, and below which it turns it off again. */
export const PITCH_ON = 5;
export const PITCH_OFF = 2;

/** Whether the terrain should be on, with a little hysteresis so it doesn't flicker around the threshold. */
export function reliefWanted(mode: Relief, pitch: number, current: boolean): boolean {
  if (mode !== "auto") return mode === "on";
  return current ? pitch >= PITCH_OFF : pitch >= PITCH_ON;
}

/**
 * The terrain grid in tile units: (n + 1)^2 vertices, row by row, and two triangles per quad in the same
 * order and winding as MapLibre's Terrain.getTerrainMesh (without its skirt), so back-face culling matches.
 * Row r's triangles are indices [r * n * 6, (r + 1) * n * 6).
 */
export function gridMesh(n = MESH, extent = EXTENT): { pos: Float32Array; index: Uint16Array } {
  if ((n + 1) * (n + 1) > 65536) throw new Error("mesh too large for 16-bit indices");
  const pos = new Float32Array((n + 1) * (n + 1) * 2);
  const d = extent / n;
  let k = 0;
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) { pos[k++] = x * d; pos[k++] = y * d; }
  const index = new Uint16Array(n * n * 6);
  k = 0;
  for (let y = 0; y < n; y++) {
    const r = y * (n + 1);
    for (let x = 0; x < n; x++) {
      const a = r + x;
      index[k++] = a; index[k++] = a + n + 1; index[k++] = a + n + 2;
      index[k++] = a; index[k++] = a + n + 2; index[k++] = a + 1;
    }
  }
  return { pos, index };
}

/**
 * The mesh rows [r0, r1) of a terrain tile (top y0, side `span`, both normalized mercator) that overlap
 * the band y in [top, bottom); null if none.
 */
export function meshRows(y0: number, span: number, top: number, bottom: number, n = MESH): [number, number] | null {
  const r0 = Math.max(0, Math.floor(((top - y0) / span) * n));
  const r1 = Math.min(n, Math.ceil(((bottom - y0) / span) * n));
  return r1 > r0 ? [r0, r1] : null;
}

/** Whether two normalized mercator boxes [x0, y0, x1, y1] overlap. */
export const overlaps = (a: NormBounds, b: NormBounds): boolean => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

/** Whether the part of `b` inside `t` is wholly inside one of `covers` (then drawing b over t would be all discards). */
export function hidden(t: NormBounds, b: NormBounds, covers: readonly NormBounds[]): boolean {
  const x0 = Math.max(t[0], b[0]), y0 = Math.max(t[1], b[1]), x1 = Math.min(t[2], b[2]), y1 = Math.min(t[3], b[3]);
  return covers.some((c) => c[0] <= x0 && c[1] <= y0 && c[2] >= x1 && c[3] >= y1);
}

export interface Box { west: number; south: number; east: number; north: number }

/** Ground metres per CSS pixel at a latitude and zoom (MapLibre's 512 px tiles). */
export const metresPerPixel = (lat: number, zoom: number): number =>
  (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);

/**
 * A pitched view's bounds reach toward the horizon; limit a box to `radius` metres around a centre so the
 * fine terrain tiles are only fetched near the camera (farther away the coarser levels show, and are small).
 */
export function capBox(box: Box, lng: number, lat: number, radius: number): Box {
  const dLat = radius / 111320, dLng = radius / (111320 * Math.cos((lat * Math.PI) / 180));
  return {
    west: Math.max(box.west, lng - dLng), east: Math.min(box.east, lng + dLng),
    south: Math.max(box.south, lat - dLat), north: Math.min(box.north, lat + dLat),
  };
}
