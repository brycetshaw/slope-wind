// Every model's series at many spots, as the point view would build them (lib/outlook), for the outlook and the spot
// list's gusts. The model files are read once per block and shared between spots, a few at a time, only while asked
// for (`on`); each spot is there as soon as its own files are.

import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { bin, toNorm } from "../lib/data";
import { limiter, loadSpot, spotSeries, type BlockGet, type RawSpot } from "../lib/outlook";
import type { Choice } from "../lib/pipeline";
import { fromFile, loadPinFile, pinQuery, terrainVersion } from "../lib/pinterrain";
import { spotFits } from "../lib/point";
import { modelValuesAt } from "../lib/spread";
import type { Spot } from "../lib/spots";
import type { ChartSeries, Manifest, Terrain } from "../lib/types";
import { wnTablesFor } from "../lib/windninja";
import { keys, useAxis, useCalib, useStations, useTune, useWindNinja } from "./queries";

const MIN = 60e3;
const limit = limiter(6);

export interface SpotLoad {
  /** Null: no terrain there (outside the area), so no series. */
  terrain: Terrain | null;
  series: ChartSeries[];
  /** Part of the forecast couldn't be read. */
  failed: boolean;
}

/** undefined: loading. */
export type SpotState = SpotLoad | "error" | undefined;

type TerrainOf = (id: string) => Terrain | null | undefined;

/** A spot's 30 m terrain: what the map already has, else the same file or tile it would read (lib/pinterrain). */
async function terrainFor(client: QueryClient, manifest: Manifest, p: Spot, terrainOf: TerrainOf): Promise<Terrain | null> {
  const known = terrainOf(p.id), meta = manifest.terrain;
  if (known !== undefined || !meta) return known ?? null;
  const v = terrainVersion(meta);
  const file = await client.ensureQueryData({ queryKey: ["pinFile", v], queryFn: () => loadPinFile(v) }).catch(() => null);
  const t = fromFile(file, p);
  return t !== undefined ? t : client.ensureQueryData({ ...pinQuery(v, meta, p), retry: 2 });
}

export function useSpotSeries(manifest: Manifest | null, spots: readonly Spot[], terrainOf: TerrainOf, choice: Choice, on: boolean,
  { cloud, gustsOnly = false }: { cloud: boolean; gustsOnly?: boolean }) {
  const client = useQueryClient();
  const results = useQueries({
    queries: spots.map((p) => ({
      queryKey: ["spotData", manifest?.updated, cloud, gustsOnly, p.id, p.lat, p.lng],
      queryFn: async (): Promise<{ terrain: Terrain | null; raw: RawSpot }> => {
        const m = manifest!;
        const get: BlockGet = (path) => client.fetchQuery({
          queryKey: ["block", m.updated, path], queryFn: () => limit(() => bin(path)), staleTime: Infinity, gcTime: 2 * MIN, retry: 1,
        });
        const models = Object.keys(m.models).filter((k) => m.models[k]!.keys.length && (!gustsOnly || m.models[k]!.gustKeys?.length));
        const [nx, ny] = toNorm(p.lng, p.lat);
        // the data changed under us: a new manifest brings new keys, and everything is read again
        const reload = () => void client.invalidateQueries({ queryKey: keys.manifest }, { cancelRefetch: false });
        const terrain = await terrainFor(client, m, p, terrainOf);
        if (!terrain) return { terrain, raw: { models: {}, failed: false, stale: false } };
        const raw = await loadSpot(m, get, models, nx, ny, cloud).catch((e: Error) => {
          if (e.message === "stale") reload();
          throw e;
        });
        if (raw.stale) reload();
        return { terrain, raw };
      },
      enabled: on && !!manifest,
      // a partial load is tried again when the spot is asked for some minutes later
      staleTime: (q: { state: { data?: { raw: RawSpot } } }) => (q.state.data?.raw.failed ? 5 * MIN : Infinity),
      gcTime: 5 * MIN,
      retry: 1,
    })),
  });

  const calib = useCalib(), tune = useTune(), axes = useAxis(), stations = useStations(), wnFile = useWindNinja();
  // the last data of each spot stays while a newer pass loads; series are only rebuilt when something they use changes
  const last = useRef(new Map<string, { terrain: Terrain | null; raw: RawSpot }>());
  const built = useRef(new Map<string, { deps: unknown[]; load: SpotLoad }>());
  const states = new Map<string, SpotState>();
  spots.forEach((p, i) => {
    const r = results[i]!;
    if (r.data) last.current.set(p.id, r.data);
    const data = r.data ?? last.current.get(p.id);
    if (!on || !manifest) return;
    if (!data) { states.set(p.id, r.isError ? "error" : undefined); return; }
    const deps = [data, manifest, choice, calib, tune, axes, stations, wnFile, p.pin];
    let hit = built.current.get(p.id);
    if (!hit || hit.deps.some((d, j) => d !== deps[j])) {
      const { terrain, raw } = data;
      let series: ChartSeries[] = [];
      if (terrain) {
        const pinId = p.pin?.id ?? null;
        const wn = wnTablesFor(wnFile, pinId, null, Object.keys(manifest.models));
        const fits = spotFits(manifest, { lat: p.lat, lng: p.lng, terrain, pinId, stationId: null }, p.pin, stations?.stations ?? [], calib, tune, axes, wn);
        series = spotSeries(manifest, raw, terrain, choice, wn, fits);
      }
      hit = { deps, load: { terrain, series, failed: raw.failed } };
      built.current.set(p.id, hit);
    }
    states.set(p.id, hit.load);
  });

  const retry = useCallback((id: string) => void client.refetchQueries({ queryKey: ["spotData"], predicate: (q) => q.queryKey[4] === id }), [client]);
  return { states, retry };
}

/**
 * The highest gust any model has at a spot and time (km/h; null: unknown), for the spot list. Gusts only move a spot
 * that is kiteable on its mean wind, so only those need asking for.
 */
export function useListGusts(manifest: Manifest | null, choice: Choice | undefined, spots: readonly Spot[], terrainOf: TerrainOf, on: boolean) {
  const { states } = useSpotSeries(manifest, spots, terrainOf, choice ?? NO_CHOICE, on && !!choice, { cloud: false, gustsOnly: true });
  return (id: string, t: number): number | null => {
    const s = states.get(id);
    if (!s || s === "error" || !Number.isFinite(t)) return null;
    const gusts = modelValuesAt(s.series, t).flatMap((v) => v.gust ?? []);
    return gusts.length ? Math.max(...gusts) : null;
  };
}

const NO_CHOICE: Choice = { base: "10m", on: new Set() };
