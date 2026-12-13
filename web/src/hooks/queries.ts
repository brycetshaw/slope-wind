// Server data, through TanStack Query: polling, caching, retries and stale-response handling.
// Model data is keyed by the manifest's `updated` stamp, so it is fetched again only when the ingest
// writes something new; binary files are also cached by lib/data.

import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { loadManifest, terrainPoint, toNorm } from "../lib/data";
import { needKey, snowAt, windAt, type Need, type SnowFrame } from "../lib/frames";
import { choiceKey, type Choice, type Reading } from "../lib/pipeline";
import { loadWindNinja, type WnFile, type WnTable } from "../lib/windninja";
import { loadGap, type GapFile } from "../lib/gap";
import { pointSeries, weatherAt } from "../lib/point";
import { loadStations } from "../lib/stations";
import type { Manifest, Pin, PointWx, Station, Terrain } from "../lib/types";
import { loadAxis, loadCalib, loadDecouple, loadQc, loadTune, type FitUse, type Tune } from "../lib/calib";

const MIN = 60e3;

export const keys = {
  manifest: ["manifest"] as const,
  stations: ["stations"] as const,
  pins: ["pins"] as const,
};

/** The manifest, polled every 10 minutes; the same object is kept until the ingest updates it. */
export function useManifest(onFirstError: (msg: string) => void): Manifest | null {
  const q = useQuery({
    queryKey: keys.manifest,
    queryFn: loadManifest,
    refetchInterval: 10 * MIN,
    staleTime: 5 * MIN,
    structuralSharing: (old, next) => ((old as Manifest | undefined)?.updated === (next as Manifest).updated ? old : next) as Manifest,
  });
  const report = useRef(onFirstError);
  report.current = onFirstError;
  const failed = q.isError && !q.data;
  const message = q.error?.message;
  useEffect(() => {
    if (failed) report.current(`Could not load forecast data (${message}). The ingest may still be starting.`);
  }, [failed, message]);
  return q.data ?? null;
}

/** Station observations, polled every 10 minutes while the page is visible. */
export function useStations() {
  return useQuery({ queryKey: keys.stations, queryFn: loadStations, refetchInterval: 10 * MIN, staleTime: 5 * MIN }).data ?? null;
}

export interface Wind {
  A: Awaited<ReturnType<typeof windAt>>;
  B: Awaited<ReturnType<typeof windAt>>;
  needB: boolean;
}

/**
 * Wind frames of model a (and b when comparing) at time t, the tiles a need asks for (lib/frames);
 * the previous frames stay until the new ones arrive.
 */
export function useWind(manifest: Manifest | null, a: string, b: string, compare: boolean, t: number, need: Need | null): Wind | null {
  const needB = compare && b !== a;
  return useQuery({
    queryKey: ["wind", manifest?.updated, a, needB ? b : null, t, need && needKey(need)],
    queryFn: async (): Promise<Wind> => {
      const [A, B] = await Promise.all([
        windAt(manifest!, a, t, need!).catch(() => null),
        needB ? windAt(manifest!, b, t, need!).catch(() => null) : null,
      ]);
      return { A, B, needB };
    },
    enabled: !!manifest && !!need && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: MIN, // frames are big; lib/frames keeps the raw tiles
  }).data ?? null;
}

export interface SpotQuery {
  /** Identifies the spot (e.g. the opened point's id). */
  id: number;
  nx: number;
  ny: number;
  terrain: Terrain;
}

/** All models' series for the point chart (and the station's observations, if it's a station). */
export function usePointSeries(manifest: Manifest | null, spot: SpotQuery | null, choice: Choice, station: Station | null, wnTables: Record<string, WnTable> | null = null,
  fits: Record<string, FitUse> | null = null, reading: Reading | null = null) {
  const client = useQueryClient();
  const last = station?.times[station.times.length - 1];
  return useQuery({
    queryKey: ["series", manifest?.updated, spot?.id, choiceKey(choice), station?.id, last, wnTables ? JSON.stringify(wnTables) : null, fits ? JSON.stringify(fits) : null, reading?.at, reading?.spd],
    queryFn: async () => {
      const r = await pointSeries(manifest!, spot!.nx, spot!.ny, spot!.terrain, choice, station, wnTables, fits, reading);
      if (r.manifest) client.setQueryData(keys.manifest, r.manifest); // the data changed under us
      return r.series;
    },
    enabled: !!manifest && !!spot,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 5 * MIN,
  });
}

/** Weather for one model at a spot and time; the previous value stays while the next one loads. */
export function useWeather(manifest: Manifest | null, model: string, spot: { nx: number; ny: number; elev: number } | null, t: number): PointWx | null {
  return useQuery({
    queryKey: ["wx", manifest?.updated, model, spot?.nx, spot?.ny, spot?.elev, t],
    queryFn: () => weatherAt(manifest!, model, spot!.nx, spot!.ny, spot!.elev, t),
    enabled: !!manifest && !!spot && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  }).data ?? null;
}

/** Weather for every model at a spot and time (the point view shows their range). */
export function useWeatherAll(manifest: Manifest | null, spot: { nx: number; ny: number; elev: number } | null, t: number): Record<string, PointWx | null> | null {
  return useQuery({
    queryKey: ["wxAll", manifest?.updated, spot?.nx, spot?.ny, spot?.elev, t],
    queryFn: async () => {
      const ms = Object.keys(manifest!.models);
      const wx = await Promise.all(ms.map((m) => weatherAt(manifest!, m, spot!.nx, spot!.ny, spot!.elev, t).catch(() => null)));
      return Object.fromEntries(ms.map((m, i) => [m, wx[i]]));
    },
    enabled: !!manifest && !!spot && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  }).data ?? null;
}

export interface PinData {
  terrain: Terrain | null;
  wx: PointWx | null;
}

/**
 * Terrain and weather for the pins. A pin's terrain comes from the level `levels` names for it: the one the map
 * already loads there (lib/levels), so pins share the map's tiles and fetch none it doesn't draw, and sharpen as
 * the map zooms in. Weather (per model and time) only for the `active` pins (those in view).
 */
export function usePinData(manifest: Manifest | null, pins: Pin[], model: string, t: number,
  levels: ReadonlyMap<string, string> | null, active: ReadonlySet<string>): Map<string, PinData> {
  const terrain = useQuery({
    queryKey: ["pinTerrain", pins.map((p) => `${p.id}@${p.lng},${p.lat}@${levels?.get(p.id)}`).join("|")],
    queryFn: () => Promise.all(pins.map(async (p) => {
      const [nx, ny] = toNorm(p.lng, p.lat);
      return [p.id, await terrainPoint(manifest!.terrain!, nx, ny, levels!.get(p.id))] as const; // a failed fetch fails the query: retried
    })).then((list) => new Map(list)),
    enabled: !!manifest?.terrain && !!levels && pins.length > 0,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  }).data;
  const spots = pins.filter((p) => active.has(p.id) && terrain?.get(p.id));
  const wx = useQuery({
    queryKey: ["pinWx", manifest?.updated, model, t, spots.map((p) => `${p.id}@${p.lng},${p.lat}:${terrain!.get(p.id)!.elev}`).join("|")],
    queryFn: () => Promise.all(spots.map(async (p) => {
      const [nx, ny] = toNorm(p.lng, p.lat);
      return [p.id, await weatherAt(manifest!, model, nx, ny, terrain!.get(p.id)!.elev, t).catch(() => null)] as const;
    })).then((list) => new Map(list)),
    enabled: !!manifest && !!terrain && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  }).data;
  const out = new Map<string, PinData>();
  for (const p of pins) {
    if (!terrain?.has(p.id)) continue;
    out.set(p.id, { terrain: terrain.get(p.id) ?? null, wx: (active.has(p.id) && wx?.get(p.id)) || null });
  }
  return out;
}

/** Snow-transport frames of a model at time t (only fetched while the snow view is on). */
export function useSnow(manifest: Manifest | null, model: string, t: number, on: boolean, need: Need | null): SnowFrame | null {
  return useQuery({
    queryKey: ["snow", manifest?.updated, model, t, need && needKey(need)],
    queryFn: () => snowAt(manifest!, model, t, need!),
    enabled: on && !!manifest && !!need && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: MIN,
  }).data ?? null;
}

/** Gap-flow file for a pin ("pin:<id>") or station ("st:<id>"), or null. */
export function useGap(key: string | null): GapFile | null {
  return useQuery({ queryKey: ["gap", key], queryFn: () => loadGap(key!), enabled: !!key, refetchInterval: 15 * MIN, staleTime: 10 * MIN }).data ?? null;
}

/** WindNinja terrain tables for pins and stations (null until the worker has written any). */
export function useWindNinja(): WnFile | null {
  return useQuery({ queryKey: ["windninja"], queryFn: loadWindNinja, refetchInterval: 10 * MIN, staleTime: 5 * MIN }).data ?? null;
}

/** The station calibration (data/verify/calib.json), polled hourly; null if there is none yet. */
export function useQc() {
  return useQuery({ queryKey: ["qc"], queryFn: loadQc, refetchInterval: 60 * MIN, staleTime: 30 * MIN }).data ?? null;
}

/** Decoupled station hours (data/verify/decouple.json, 0.35), polled hourly; null if there is none yet. */
export function useDecouple() {
  return useQuery({ queryKey: ["decouple"], queryFn: loadDecouple, refetchInterval: 60 * MIN, staleTime: 30 * MIN }).data ?? null;
}

/** DEM valley axes at the pins (data/verify/axis.json, 0.36); null if there are none yet. */
export function useAxis() {
  return useQuery({ queryKey: ["axis"], queryFn: loadAxis, refetchInterval: 60 * MIN, staleTime: 30 * MIN }).data ?? null;
}

export function useCalib() {
  return useQuery({ queryKey: ["calib"], queryFn: loadCalib, refetchInterval: 60 * MIN, staleTime: 30 * MIN }).data ?? null;
}

/** Hand tuning from the /skill page (localStorage), kept in step when that page changes it in another tab. */
export function useTune(): Tune {
  const [t, setT] = useState(loadTune);
  useEffect(() => {
    const on = () => setT(loadTune());
    addEventListener("storage", on);
    return () => removeEventListener("storage", on);
  }, []);
  return t;
}
