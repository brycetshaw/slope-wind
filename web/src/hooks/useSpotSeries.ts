// Every model's series at many spots, as the point view would build them (lib/outlook), for the outlook and the spot
// list's gusts. Each block file is one query (blockQuery), shared between the spots and tabs that need it, a few read
// at a time and only while asked for (`on`); each spot is there as soon as its own files are.

import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { bin, toNorm } from "../lib/data";
import { blockQuery, limiter, reader, spotFiles, spotSeries, type Block, type RawSpot } from "../lib/outlook";
import type { Choice } from "../lib/pipeline";
import { fromFile, loadPinFile, pinQuery, terrainVersion } from "../lib/pinterrain";
import { spotFits } from "../lib/point";
import { modelValuesAt, counting } from "../lib/spread";
import { dayCounts } from "../lib/spotsummary";
import type { Spot } from "../lib/spots";
import type { ChartSeries, Manifest, Terrain } from "../lib/types";
import { wnTablesFor } from "../lib/windninja";
import { keys, useAxis, useCalib, useStations, useTune, useWindNinja } from "./queries";

const limit = limiter(6);
/** How long the spot list waits for gusts before it goes on without them. */
const GUST_WAIT_MS = 8000;

// files that don't match the manifest mean the data changed: ask for a new one once per manifest and round of reading,
// however many files say so
const asked = new Set<string>();
function askManifest(client: QueryClient, round: string): void {
  if (asked.has(round)) return;
  asked.add(round);
  void client.invalidateQueries({ queryKey: keys.manifest }, { cancelRefetch: false });
}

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

/** The 30 m terrain of a spot the map has none for: the same file or tile it would read (lib/pinterrain). */
async function terrainFor(client: QueryClient, manifest: Manifest, p: Spot): Promise<Terrain | null> {
  const meta = manifest.terrain;
  if (!meta) return null;
  const v = terrainVersion(meta);
  const file = await client.ensureQueryData({ queryKey: ["pinFile", v], queryFn: () => loadPinFile(v) }).catch(() => null);
  const t = fromFile(file, p);
  return t !== undefined ? t : client.ensureQueryData({ ...pinQuery(v, meta, p), retry: 2 });
}

/** A spot's data as last read, and under which manifest. */
interface Held { updated: string; at: string; sig: string; raw: RawSpot }

export function useSpotSeries(manifest: Manifest | null, spots: readonly Spot[], terrainOf: TerrainOf, choice: Choice, on: boolean,
  { cloud, gustsOnly = false }: { cloud: boolean; gustsOnly?: boolean }) {
  const client = useQueryClient();
  const version = manifest?.terrain ? terrainVersion(manifest.terrain) : null;
  const found = useQueries({
    queries: spots.map((p) => ({
      queryKey: ["spotTerrain", version, p.id, p.lat, p.lng],
      queryFn: () => terrainFor(client, manifest!, p),
      enabled: on && !!manifest && terrainOf(p.id) === undefined,
      staleTime: Infinity,
      retry: 2,
    })),
  });

  // which files the spots not yet read in full need; a spot's data stays until a newer pass has replaced all of it
  const held = useRef(new Map<string, Held>());
  const wanted = useRef(new Map<string, Block[]>());
  const want = new Map<string, Block>();
  const noWind = new Set<string>();
  if (on && manifest) {
    const models = Object.keys(manifest.models).filter((k) => manifest.models[k]!.keys.length && (!gustsOnly || manifest.models[k]!.gustKeys?.length));
    const read = reader(client, manifest.updated);
    spots.forEach((p, i) => {
      const h = held.current.get(p.id), at = `${p.lat},${p.lng}`;
      if (h?.updated === manifest.updated && h.at === at && !h.raw.failed) return; // read in full
      if (terrainOf(p.id) === null || found[i]!.data === null) return;
      const [nx, ny] = toNorm(p.lng, p.lat);
      const f = spotFiles(manifest, models, nx, ny, cloud, read);
      wanted.current.set(p.id, f.want);
      for (const b of f.want) want.set(b.path, b);
      if (f.state === "none") noWind.add(p.id);
      if (f.state !== "ready") return;
      const sig = [manifest.updated, at, ...f.want.map((b) => client.getQueryState(["block", manifest.updated, b.path])?.dataUpdatedAt ?? 0)].join();
      if (h?.sig !== sig) held.current.set(p.id, { updated: manifest.updated, at, sig, raw: f.build() });
    });
  }
  // leaving a file out of this list, or the whole list when not `on`, drops it from the queue
  useQueries({
    queries: [...want.values()].map((b) => blockQuery(manifest!.updated, b, bin, limit, (n) => askManifest(client, `${manifest!.updated}|${n}`))),
  });

  const calib = useCalib(), tune = useTune(), axes = useAxis(), stations = useStations(), wnFile = useWindNinja();
  // series are only rebuilt when something they use changes
  const built = useRef(new Map<string, { deps: unknown[]; load: SpotLoad }>());
  const states = new Map<string, SpotState>();
  if (on && manifest) spots.forEach((p, i) => {
    const data = held.current.get(p.id), known = terrainOf(p.id);
    const terrain = known !== undefined ? known : found[i]!.data;
    if (terrain === null) { states.set(p.id, { terrain, series: [], failed: false }); return; }
    if (!data || terrain === undefined) { states.set(p.id, noWind.has(p.id) || found[i]!.isError ? "error" : undefined); return; }
    const failed = data.raw.failed || noWind.has(p.id);
    const deps = [data.raw, terrain, failed, manifest, choice, calib, tune, axes, stations, wnFile, p.pin];
    let hit = built.current.get(p.id);
    if (!hit || hit.deps.some((d, j) => d !== deps[j])) {
      const pinId = p.pin?.id ?? null;
      const wn = wnTablesFor(wnFile, pinId, null, Object.keys(manifest.models));
      const fits = spotFits(manifest, { lat: p.lat, lng: p.lng, terrain, pinId, stationId: null }, p.pin, stations?.stations ?? [], calib, tune, axes, wn);
      hit = { deps, load: { terrain, series: spotSeries(manifest, data.raw, terrain, choice, wn, fits), failed } };
      built.current.set(p.id, hit);
    }
    states.set(p.id, hit.load);
  });

  /** Read again, now, what failed for this spot. */
  const updated = manifest?.updated;
  const retry = useCallback((id: string) => {
    for (const b of wanted.current.get(id) ?? []) {
      const queryKey = ["block", updated, b.path];
      if (client.getQueryState(queryKey)?.data === undefined) void client.refetchQueries({ queryKey, exact: true });
    }
    void client.refetchQueries({ queryKey: ["spotTerrain"], predicate: (q) => q.queryKey[2] === id && q.state.status === "error" });
    void client.invalidateQueries({ queryKey: keys.manifest }, { cancelRefetch: false });
  }, [client, updated]);
  return { states, retry };
}

/**
 * The highest gust any model that counts that day has at a spot and time (km/h; null: unknown), for the spot list. Gusts only move a spot
 * that is kiteable on its mean wind, so only those need asking for. They are given out together, once every spot asked
 * for has its own or has failed (or after GUST_WAIT_MS), so that rows don't move one at a time as files arrive.
 */
export function useListGusts(manifest: Manifest | null, choice: Choice | undefined, spots: readonly Spot[], terrainOf: TerrainOf, on: boolean) {
  const asking = on && !!choice && !!manifest;
  const { states } = useSpotSeries(manifest, spots, terrainOf, choice ?? NO_CHOICE, asking, { cloud: false, gustsOnly: true });
  const settled = spots.filter((p) => states.get(p.id) !== undefined).map((p) => p.id);
  const waiting = asking && settled.length < spots.length;
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!waiting) { setLate(false); return; }
    const id = setTimeout(() => setLate(true), GUST_WAIT_MS);
    return () => clearTimeout(id);
  }, [waiting]);
  const given = useRef<{ ids: ReadonlySet<string>; late: boolean }>({ ids: new Set(), late: false });
  if (!waiting) given.current = { ids: new Set(settled), late: false };
  else if (late && !given.current.late) given.current = { ids: new Set(settled), late: true }; // once: the rest come together
  const { ids } = given.current;
  return {
    /** Gusts are being read at all. */
    asked: asking,
    /** Still within the wait: the list holds its order for this. */
    holding: waiting && !late,
    pending: (id: string) => waiting && !late && !ids.has(id),
    at: (id: string, t: number): number | null => {
      const s = states.get(id);
      if (!ids.has(id) || !s || s === "error" || !Number.isFinite(t)) return null;
      const place = spots.find((p) => p.id === id);
      const series = place ? counting(s.series, dayCounts(s.series, place)(t)) : s.series;
      const gusts = modelValuesAt(series, t).flatMap((v) => v.gust ?? []);
      return gusts.length ? Math.max(...gusts) : null;
    },
  };
}

const NO_CHOICE: Choice = { base: "10m", on: new Set() };
