import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useMemo, useState } from "react";
import { toNorm } from "../lib/data";
import type { Need } from "../lib/frames";
import { pointTiles, viewPlan } from "../lib/tiles";
import type { Manifest, NormBounds } from "../lib/types";

/** Wait this long after the map stops before loading other tiles. */
const DEBOUNCE_MS = 250;

/**
 * Which wind/snow tiles to load: those under the map view (re-evaluated after each move, debounced)
 * or the overview, plus the full-resolution tiles under the given points (lng, lat).
 * The returned object changes only when the tiles do.
 */
export function useNeed(map: MapLibreMap | null, ready: boolean, view: number, manifest: Manifest | null,
  points: readonly (readonly [number, number])[]): Need | null {
  const [box, setBox] = useState<NormBounds | null>(null);
  useEffect(() => {
    if (!map || !ready) return;
    const id = setTimeout(() => {
      const b = map.getBounds();
      const [x0, y0] = toNorm(b.getWest(), b.getNorth()), [x1, y1] = toNorm(b.getEast(), b.getSouth());
      setBox((old) => (old && old.every((v, i) => v === [x0, y0, x1, y1][i]) ? old : [x0, y0, x1, y1]));
    }, box ? DEBOUNCE_MS : 0);
    return () => clearTimeout(id);
  }, [map, ready, view]); // box only picks the first delay

  const g = manifest?.grid, spec = manifest?.tiles;
  const viewIds = useMemo(() => (g && box ? JSON.stringify(viewPlan(g, spec, box)) : null), [g, spec, box]);
  const pointIds = useMemo(() => (g ? pointTiles(g, spec, points.map(([lng, lat]) => toNorm(lng, lat))).join(",") : ""), [g, spec, points]);
  return useMemo(() => (viewIds == null ? null : { view: JSON.parse(viewIds), points: pointIds ? pointIds.split(",") : [] }), [viewIds, pointIds]);
}
