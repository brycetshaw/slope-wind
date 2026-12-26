// Wind at each spot at the pinned times (Settings.pt), for the spot list's columns. One wind frame per pinned
// time holding only the full-resolution tiles under the spots (lib/frames windAt; its raw parts are cached), read
// at each spot the same way the list reads the selected time (lib/point windHere). No request per spot.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { fitUse, pinFitUse } from "../lib/calib";
import { toNorm } from "../lib/data";
import { windAt, type Need } from "../lib/frames";
import { pinReference } from "../lib/pins";
import { windHere, type WindCtx } from "../lib/point";
import type { WindNow } from "../lib/spots";
import { pointTiles } from "../lib/tiles";
import type { Pin, Terrain } from "../lib/types";
import { wnTableFor } from "../lib/windninja";
import { useCalib, useStations, useTune, useWindNinja } from "./queries";

interface SpotAt { id: string; lng: number; lat: number; pin: Pin | null }

export interface PinnedWinds {
  /** Spot id → (pinned time → wind there, or null: no data for the model then). A time not in it is still loading. */
  winds: Map<string, Map<number, WindNow | null>>;
  /** The times asked for aren't all in yet (what's shown is the previous result). */
  loading: boolean;
}

/** Wind at each spot at the pinned times; while new times load, the previous result stays. */
export function usePinnedWinds(ctx: WindCtx | null, modelOf: (t: number) => string, times: readonly number[], spots: readonly SpotAt[],
  terrainOf: (id: string) => Terrain | null | undefined, on: boolean): PinnedWinds {
  const manifest = ctx?.manifest ?? null;
  const model = times.map(modelOf).join(","); // one per time
  const g = manifest?.grid, spec = manifest?.tiles;
  const tileKey = useMemo(() => (g ? pointTiles(g, spec, spots.map((p) => toNorm(p.lng, p.lat))).join(",") : ""), [g, spec, spots]);
  const need = useMemo<Need | null>(() => (!g ? null : spec
    ? { view: { overview: false, ids: [] }, points: tileKey ? tileKey.split(",") : [] }
    : { view: { overview: false, ids: ["full"] }, points: [] }), [g, spec, tileKey]);
  const got = useQuery({
    queryKey: ["pinnedWind", manifest?.updated, model, times.join(","), tileKey],
    queryFn: async () => ({ model, times: [...times], models: times.map(modelOf), frames: await Promise.all(times.map((t) => windAt(manifest!, modelOf(t), t, need!).catch(() => null))) }),
    enabled: on && !!manifest && !!need && times.length > 0 && (need.points.length > 0 || need.view.ids.length > 0),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 60e3, // frames are big; lib/frames keeps the raw tiles
  }).data;
  const loading = on && times.length > 0 && (!got || got.model !== model || got.times.join(",") !== times.join(","));
  const wnFile = useWindNinja(), stations = useStations(), calib = useCalib(), tune = useTune();
  const winds = useMemo(() => {
    const out = new Map<string, Map<number, WindNow | null>>();
    if (!ctx || !got) return out;
    for (const p of spots) {
      const terrain = terrainOf(p.id);
      if (terrain === undefined) continue; // terrain not known yet
      const [nx, ny] = toNorm(p.lng, p.lat);
      const ref = pinReference(p.pin, stations?.stations ?? []); // the reference station's fit, as the list's wind now
      const row = new Map<number, WindNow | null>();
      got.times.forEach((t, i) => {
        if (!times.includes(t)) return; // unpinned since
        const f = got.frames[i], m = got.models[i]!;
        if (m !== modelOf(t)) return; // another model's winds would mislead
        const wn = wnTableFor(wnFile, p.id, null, m);
        const fit = fitUse(calib, tune, m, null, null);
        const w = f ? windHere({ ...ctx, frame: f, fit }, nx, ny, terrain, wn, ref && pinFitUse(calib, tune, m, ref, wn)) : null;
        row.set(t, w && { from: w.from, speed: w.speed });
      });
      out.set(p.id, row);
    }
    return out;
  }, [on, ctx, got, times, spots, terrainOf, wnFile, modelOf, stations, calib, tune]);
  return { winds, loading };
}
