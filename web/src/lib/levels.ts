// Which terrain level the map loads where: hooks/useTerrain loads each level's tiles inside that level's box.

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
