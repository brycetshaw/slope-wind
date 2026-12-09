// Which terrain level the map loads where: hooks/useTerrain loads each level's tiles inside that level's box,
// and pins sample the finest level whose box holds them, so they share the map's tiles (lib/data's loadTile
// cache) and never fetch terrain the view itself doesn't draw.

import { capBox, metresPerPixel, type Box } from "./relief";
import type { TerrainMeta } from "./types";

/** What the terrain loading depends on in a map view. */
export interface TerrainView {
  zoom: number;
  pitch: number;
  /** The view's bounds. */
  box: Box;
  /** Map centre. */
  lng: number;
  lat: number;
  /** The canvas's larger side, CSS px. */
  size: number;
}

/**
 * The box each level is loaded in (index = rank, coarsest first), or null where the level isn't loaded
 * at this zoom. The overview (rank 0) is always loaded, whole. Tilted, the bounds run off toward the
 * horizon: fine levels only near the centre (3x the view's half-width for the finest, 3x more per
 * coarser level); the far distance is small on screen.
 */
export function levelBoxes(meta: TerrainMeta, v: TerrainView): (Box | null)[] {
  const half = (metresPerPixel(v.lat, v.zoom) * v.size) / 2;
  return meta.order.map((level, rank) => {
    if (rank === 0) return { west: -180, south: -90, east: 180, north: 90 };
    if (v.zoom < meta.levels[level].minzoom) return null;
    return v.pitch >= 5 ? capBox(v.box, v.lng, v.lat, half * 3 ** (meta.order.length - rank)) : v.box;
  });
}

const inside = (b: Box, lng: number, lat: number) => lng >= b.west && lng <= b.east && lat >= b.south && lat <= b.north;

/** The finest level loaded at a point (at least the level of rank `min`, loaded or not). */
export function levelAt(meta: TerrainMeta, boxes: readonly (Box | null)[], lng: number, lat: number, min = 0): string {
  for (let r = meta.order.length - 1; r > min; r--) {
    const b = boxes[r];
    if (b && inside(b, lng, lat)) return meta.order[r];
  }
  return meta.order[min];
}

/** Rank of the finest level the map loads at a zoom. */
export function rankAtZoom(meta: TerrainMeta, zoom: number): number {
  let rank = 0;
  meta.order.forEach((level, r) => { if (meta.levels[level].minzoom <= zoom) rank = r; });
  return rank;
}
