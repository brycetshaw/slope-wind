// The terrain pyramid: the coarse overview always, finer tiles for what's in view.

import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useRef, useState } from "react";
import { loadTile, tileInfo, tilesInBox } from "../lib/data";
import { levelBoxes, type TerrainView } from "../lib/levels";
import type { SlopeWindLayer, TileHandle } from "../lib/layer";
import type { TerrainMeta, Tile } from "../lib/types";

const MAX_TILES = 40;

/** The view's terrain inputs (lib/levels). */
export function terrainView(map: MapLibreMap): TerrainView {
  const b = map.getBounds(), c = map.getCenter(), cv = map.getCanvas();
  return {
    zoom: map.getZoom(), pitch: map.getPitch(), lng: c.lng, lat: c.lat, size: Math.max(cv.clientWidth, cv.clientHeight),
    box: { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() },
  };
}

interface Entry {
  handle?: TileHandle;
  used: number;
  rank: number;
}

/** Keeps the layer's terrain tiles in step with the view; returns the coarse overview tile once loaded. */
export function useTerrainPyramid(map: MapLibreMap | null, layer: SlopeWindLayer | null, ready: boolean,
  meta: TerrainMeta | null | undefined, view: number, onError: (msg: string) => void): Tile | null {
  const loaded = useRef(new Map<string, Entry>());
  const loadedFor = useRef<SlopeWindLayer | null>(null);
  const [coarse, setCoarse] = useState<Tile | null>(null);
  const err = useRef(onError);
  err.current = onError;

  useEffect(() => {
    if (!map || !layer?.gl || !ready || !meta) return;
    // a new layer (the map was made anew after a lost GL context): the old textures are gone
    if (loadedFor.current !== layer) { loaded.current = new Map(); loadedFor.current = layer; }
    const tiles = loaded.current;
    const push = () => layer.setTiles([...tiles.values()].filter((v) => v.handle).sort((a, b) => a.rank - b.rank).map((v) => v.handle!));
    const now = performance.now();
    const boxes = levelBoxes(meta, terrainView(map));
    meta.order.forEach((level, rank) => {
      const box = boxes[rank];
      if (!box) return;
      const infos = rank === 0 ? [tileInfo(meta, level, 0, 0)] : tilesInBox(meta, level, box.west, box.south, box.east, box.north);
      for (const info of infos) {
        const have = tiles.get(info.key);
        if (have) { have.used = now; continue; }
        const entry: Entry = { used: now, rank };
        tiles.set(info.key, entry);
        loadTile(meta, info).then((t) => {
          if (tiles.get(info.key) !== entry) return;
          entry.handle = layer.addTile(t, rank);
          if (rank === 0) setCoarse(t);
          push();
        }).catch((e: Error) => {
          tiles.delete(info.key);
          if (rank === 0) err.current(`Terrain failed to load: ${e.message}`);
        });
      }
    });
    // evict least recently used (never the overview, never what's in view now)
    const evictable = [...tiles.entries()].filter(([, v]) => v.handle && v.rank > 0 && v.used < now)
      .sort((x, y) => x[1].used - y[1].used);
    let count = [...tiles.values()].filter((v) => v.handle && v.rank > 0).length;
    while (count > MAX_TILES && evictable.length) {
      const [k, v] = evictable.shift()!;
      layer.dropTile(v.handle!);
      tiles.delete(k);
      count--;
    }
    push();
  }, [map, layer, ready, meta, view]);

  return coarse;
}
