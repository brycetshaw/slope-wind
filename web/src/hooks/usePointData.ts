// Weather and slope-cursor info for spots on the map: the selected point and every pin.

import { useEffect, useState } from "react";
import { terrainPoint, toNorm } from "../lib/data";
import { glyphInfo, weatherAt, type WindCtx } from "../lib/point";
import type { GlyphInfo, Manifest, Pin, PointWx, Terrain } from "../lib/types";

/** Weather for model at a spot and time; keeps the last value while the next one loads. */
export function useWeather(manifest: Manifest | null, model: string, nx: number | null, ny: number | null,
  elev: number | null, t: number): PointWx | null {
  const [wx, setWx] = useState<PointWx | null>(null);
  useEffect(() => {
    if (!manifest || nx == null || ny == null || elev == null || !Number.isFinite(t)) { setWx(null); return; }
    let live = true;
    weatherAt(manifest, model, nx, ny, elev, t).then((w) => { if (live) setWx(w); }, () => { if (live) setWx(null); });
    return () => { live = false; };
  }, [manifest, model, nx, ny, elev, t]);
  return wx;
}

const pinTerrain = new Map<string, Promise<Terrain | null>>();
function terrainFor(manifest: Manifest, p: Pin): Promise<Terrain | null> {
  const k = `${p.id}|${p.lng},${p.lat}`;
  let v = pinTerrain.get(k);
  if (!v) {
    if (!manifest.terrain) return Promise.resolve(null);
    const [nx, ny] = toNorm(p.lng, p.lat);
    // a failed fetch isn't cached, so the next update tries again
    v = terrainPoint(manifest.terrain, nx, ny).catch(() => { pinTerrain.delete(k); return null; });
    pinTerrain.set(k, v);
  }
  return v;
}

export interface PinView {
  terrain: Terrain | null;
  info: GlyphInfo;
}

/** Terrain, current wind and weather for every pin. */
export function usePinViews(pins: Pin[], ctx: WindCtx, model: string, t: number): Map<string, PinView> {
  const [views, setViews] = useState(() => new Map<string, PinView>());
  useEffect(() => {
    const m = ctx.manifest;
    if (!m) return;
    let live = true;
    Promise.all(pins.map(async (p): Promise<[string, PinView]> => {
      const terrain = await terrainFor(m, p);
      const [nx, ny] = toNorm(p.lng, p.lat);
      const info = glyphInfo(ctx, terrain, nx, ny);
      info.wx = terrain && Number.isFinite(t) ? await weatherAt(m, model, nx, ny, terrain.elev, t).catch(() => null) : null;
      return [p.id, { terrain, info }];
    })).then((list) => { if (live) setViews(new Map(list)); });
    return () => { live = false; };
  }, [pins, ctx, model, t]);
  return views;
}
