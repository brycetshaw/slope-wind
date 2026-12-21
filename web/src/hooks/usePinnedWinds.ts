// Wind at each spot at the pinned times (Settings.pt), for the spot list's columns. One wind frame per pinned
// time holding only the full-resolution tiles under the spots (lib/frames windAt; its raw parts are cached), read
// at each spot the same way the list reads the selected time (lib/point windHere). No request per spot.

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { toNorm } from "../lib/data";
import { windAt, type Need } from "../lib/frames";
import { windHere, type WindCtx } from "../lib/point";
import type { WindNow } from "../lib/spots";
import { pointTiles } from "../lib/tiles";
import type { Terrain } from "../lib/types";
import { wnTableFor } from "../lib/windninja";
import { useWindNinja } from "./queries";

interface SpotAt { id: string; lng: number; lat: number }

/** Map of spot id → (pinned time → wind there, or null); empty while off or loading. */
export function usePinnedWinds(ctx: WindCtx | null, model: string, times: readonly number[], spots: readonly SpotAt[],
  terrainOf: (id: string) => Terrain | null | undefined, on: boolean): Map<string, Map<number, WindNow | null>> {
  const manifest = ctx?.manifest ?? null;
  const g = manifest?.grid, spec = manifest?.tiles;
  const tileKey = useMemo(() => (g ? pointTiles(g, spec, spots.map((p) => toNorm(p.lng, p.lat))).join(",") : ""), [g, spec, spots]);
  const need = useMemo<Need | null>(() => (!g ? null : spec
    ? { view: { overview: false, ids: [] }, points: tileKey ? tileKey.split(",") : [] }
    : { view: { overview: false, ids: ["full"] }, points: [] }), [g, spec, tileKey]);
  const got = useQuery({
    queryKey: ["pinnedWind", manifest?.updated, model, times.join(","), tileKey],
    queryFn: async () => ({ key: times.join(","), frames: await Promise.all(times.map((t) => windAt(manifest!, model, t, need!).catch(() => null))) }),
    enabled: on && !!manifest && !!need && times.length > 0 && (need.points.length > 0 || need.view.ids.length > 0),
    staleTime: Infinity,
    gcTime: 60e3, // frames are big; lib/frames keeps the raw tiles
  }).data;
  // the frames of the times asked for (not the previous ones while new ones load)
  const frames = got && got.key === times.join(",") ? got.frames : null;
  const wnFile = useWindNinja();
  return useMemo(() => {
    const out = new Map<string, Map<number, WindNow | null>>();
    if (!on || !ctx || !frames) return out;
    for (const p of spots) {
      const terrain = terrainOf(p.id);
      if (terrain === undefined) continue; // terrain not known yet
      const [nx, ny] = toNorm(p.lng, p.lat);
      const wn = wnTableFor(wnFile, p.id, null, model);
      const row = new Map<number, WindNow | null>();
      times.forEach((t, i) => {
        const w = frames[i] ? windHere({ ...ctx, frame: frames[i] }, nx, ny, terrain, wn) : null;
        row.set(t, w && { from: w.from, speed: w.speed });
      });
      out.set(p.id, row);
    }
    return out;
  }, [on, ctx, frames, times, spots, terrainOf, wnFile, model]);
}
