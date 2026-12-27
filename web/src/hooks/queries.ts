// Server data, through TanStack Query: polling, caching, retries and stale-response handling.
// Model data is keyed by the manifest's `updated` stamp, so it is fetched again only when the ingest
// writes something new; binary files are also cached by lib/data.

import { keepPreviousData, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { holdSpot, loadManifest, onStaleFile, retryAfter, toNorm } from "../lib/data";
import { fromFile, loadPinFile, pinKey, pinQuery, readKept, terrainVersion, writeKept, type PinTerrain } from "../lib/pinterrain";
import { needKey, snowAt, windAt, type Need, type SnowFrame } from "../lib/frames";
import { choiceKey, type Choice, type Reading } from "../lib/pipeline";
import { loadWindNinja, type WnFile, type WnTable } from "../lib/windninja";
import { loadGap, type GapFile } from "../lib/gap";
import { pointSeries, weatherAt } from "../lib/point";
import { loadStations } from "../lib/stations";
import { refreshAll, refreshText } from "../lib/refresh";
import type { ChartSeries, Manifest, Pin, PointWx, Station, Terrain, TerrainMeta } from "../lib/types";
import { loadAxis, loadCalib, loadDecouple, loadQc, loadTune, type FitUse, type Tune } from "../lib/calib";

const MIN = 60e3;

export const keys = {
  manifest: ["manifest"] as const,
  stations: ["stations"] as const,
  pins: ["pins"] as const,
};

/** The manifest, polled every 10 minutes and looked for again when the page comes back into view; the same object is kept until the ingest updates it. */
export function useManifest(onFirstError: (msg: string) => void): Manifest | null {
  const q = useQuery({
    queryKey: keys.manifest,
    queryFn: loadManifest,
    refetchInterval: 10 * MIN,
    refetchOnWindowFocus: true, // (if over staleTime old) a phone's page sleeps in the background, and its polls with it
    staleTime: 5 * MIN,
    structuralSharing: (old, next) => ((old as Manifest | undefined)?.updated === (next as Manifest).updated ? old : next) as Manifest,
  });
  // a file of another length than the manifest says means the data changed: look for the new manifest
  const client = useQueryClient();
  useEffect(() => onStaleFile(() => void client.invalidateQueries({ queryKey: keys.manifest }, { cancelRefetch: false })), [client]);
  const report = useRef(onFirstError);
  report.current = onFirstError;
  const failed = q.isError && !q.data;
  const message = q.error?.message;
  useEffect(() => {
    if (failed) report.current(`Could not load forecast data (${message}). The ingest may still be starting.`);
  }, [failed, message]);
  return q.data ?? null;
}

/** Station observations, polled every 10 minutes while the page is visible, and when it comes back into view. */
export function useStations() {
  return useQuery({ queryKey: keys.stations, queryFn: loadStations, refetchInterval: 10 * MIN, refetchOnWindowFocus: true, staleTime: 5 * MIN }).data ?? null;
}

export interface Wind {
  A: Awaited<ReturnType<typeof windAt>>;
  B: Awaited<ReturnType<typeof windAt>>;
  /** The models A and B are of: while another loads, the ones still on screen, not the ones asked for. */
  a: string;
  b: string;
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
      return { a, b, A, B, needB };
    },
    enabled: !!manifest && !!need && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 15_000, // frames are big (MBs each; a drag across the week made ~200 of them); lib/frames keeps the raw tiles
  }).data ?? null;
}

export interface SpotQuery {
  /** Identifies the spot (e.g. the opened point's id). */
  id: number;
  nx: number;
  ny: number;
  terrain: Terrain;
}

// ---------------------------------------------------------------- the open spot's series
// Nothing is merged: a view is always pointSeries run afresh over one manifest's files (lib/data keeps them), so a
// re-read asks only for what failed and can only add.

/** What a manifest lists and the series lack, by model: wind (with its direction), gusts, weather or cloud. */
export interface Missing { wind: string[]; gust: string[]; other: string[] }

export function missingFrom(manifest: Manifest, series: readonly ChartSeries[], choice: Choice): Missing {
  const out: Missing = { wind: [], gust: [], other: [] };
  for (const [key, m] of Object.entries(manifest.models)) {
    if (!m.keys.length) continue;
    const s = series.find((x) => x.key === key);
    if (!s?.speed) out.wind.push(key);
    else if (m.gustKeys?.length && choice.base !== "700" && !s.gust) out.gust.push(key);
    if ((m.metKeys?.length && !s?.wtimes) || (m.cloudKeys?.length && !s?.ctimes)) out.other.push(key);
  }
  return out;
}
const whole = (m: Missing): boolean => !m.wind.length && !m.gust.length && !m.other.length;

/** How long a new manifest with files still missing is waited for before it is shown anyway: the first re-read. */
const SWITCH_AFTER = 25e3;

export interface Shown {
  /** The one manifest everything on screen comes from. */
  manifest: Manifest;
  /** A newer manifest that was tried and not yet shown, and when. */
  tried?: { updated: string; at: number };
}
export interface SeriesView extends Shown {
  series: ChartSeries[];
  missing: Missing;
}

/**
 * The view of a spot: of the newest manifest if all of it is there, or if it has some wind and was already waited for;
 * else of the manifest shown before. `read` is pointSeries over a manifest.
 */
export async function viewSeries(shown: Shown | null, manifest: Manifest, choice: Choice,
  read: (m: Manifest) => Promise<ChartSeries[]>, now: number = Date.now()): Promise<SeriesView> {
  const series = await read(manifest), missing = missingFrom(manifest, series, choice);
  if (shown && shown.manifest.updated !== manifest.updated && !whole(missing)) {
    const tried = shown.tried?.updated === manifest.updated ? shown.tried : { updated: manifest.updated, at: now };
    const wind = series.some((s) => s.speed && manifest.models[s.key]);
    if (!wind || now - tried.at < SWITCH_AFTER) {
      const old = await read(shown.manifest);
      return { manifest: shown.manifest, tried, series: old, missing: missingFrom(shown.manifest, old, choice) };
    }
  }
  return { manifest, series, missing };
}

/** The refresh button (lib/refresh): `busy` while it looks for newer data. */
export function useRefresh(say: (msg: string) => void) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    try { say(refreshText(await refreshAll(client))); } finally { setBusy(false); }
  };
  return { busy, refresh };
}

/** All models' series for the point chart (and the station's observations, if it's a station). */
export function usePointSeries(manifest: Manifest | null, spot: SpotQuery | null, choice: Choice, station: Station | null, wnTables: Record<string, WnTable> | null = null,
  fits: Record<string, FitUse> | null = null, reading: Reading | null = null) {
  const last = station?.times[station.times.length - 1];
  // the manifest on screen, for the open spot only
  const shown = useRef<(Shown & { spot: number }) | null>(null);
  const open = useRef(spot?.id);
  open.current = spot?.id;
  if (shown.current && shown.current.spot !== spot?.id) shown.current = null;
  const q = useQuery({
    queryKey: ["series", manifest?.updated, spot?.id, choiceKey(choice), station?.id, last, wnTables ? JSON.stringify(wnTables) : null, fits ? JSON.stringify(fits) : null, reading?.at, reading?.spd],
    queryFn: async () => {
      const id = spot!.id;
      const view = await viewSeries(shown.current?.spot === id ? shown.current : null, manifest!, choice,
        async (m) => (await pointSeries(m, spot!.nx, spot!.ny, spot!.terrain, choice, station, wnTables, fits, reading)).series);
      if (open.current === id) shown.current = { spot: id, manifest: view.manifest, tried: view.tried };
      return view;
    },
    // what failed, or a newer manifest not yet shown, is asked for again while the view is open and the page visible
    refetchInterval: (x) => {
      const d = x.state.data;
      return d && (d.tried || !whole(d.missing)) ? retryAfter(x.state.dataUpdateCount) : false;
    },
    networkMode: "always", // what is loaded can be worked with offline
    structuralSharing: false,
    enabled: !!manifest && !!spot,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 5 * MIN,
  });
  const on = q.data?.manifest ?? null;
  // the files behind what is on screen stay, whatever else is read: a correction can be changed, and offline
  useEffect(() => (on && spot ? holdSpot(on, spot.nx, spot.ny) : undefined), [on?.updated, spot?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // whether what is on screen has been behind a newer manifest for over a minute
  const behind = !!on && !!manifest && on.updated !== manifest.updated;
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!behind) return;
    const timer = setTimeout(() => setLate(true), MIN);
    return () => clearTimeout(timer);
  }, [behind, on?.updated, spot?.id]);
  return {
    data: q.data?.series,
    manifest: on,
    missing: q.data?.missing ?? null,
    oldSince: behind && late ? Date.parse(on.updated) : null,
    /** Changes with every read, for what is worked out from the same files. */
    readAt: q.dataUpdatedAt,
    // a re-read behind a view that already shows this spot is not "loading"
    isFetching: q.isFetching && (!q.data || q.isPlaceholderData),
    isError: q.isError && !q.data,
  };
}

/** Weather for one model at a spot and time; the previous value stays while the next one loads. */
export function useWeather(manifest: Manifest | null, model: string, spot: { nx: number; ny: number; elev: number } | null, t: number, readAt = 0): PointWx | null {
  return useQuery({
    queryKey: ["wx", manifest?.updated, model, spot?.nx, spot?.ny, spot?.elev, t, readAt],
    networkMode: "always",
    queryFn: () => weatherAt(manifest!, model, spot!.nx, spot!.ny, spot!.elev, t),
    enabled: !!manifest && !!spot && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  }).data ?? null;
}

/** Weather for every model at a spot and time (the point view shows their range). */
export function useWeatherAll(manifest: Manifest | null, spot: { nx: number; ny: number; elev: number } | null, t: number, readAt = 0): Record<string, PointWx | null> | null {
  return useQuery({
    queryKey: ["wxAll", manifest?.updated, spot?.nx, spot?.ny, spot?.elev, t, readAt],
    networkMode: "always",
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

const NONE: ReadonlyMap<string, PinTerrain> = new Map();

/**
 * Each pin's 30 m terrain (lib/pinterrain): what was kept in localStorage, else the ingest's file, else, for the
 * `active` pins only (the list open: all; else those drawn), that pin's own 30 m tile. Keyed by lib/pinterrain's
 * pinKey; a pin not in the map isn't known yet. What is found is kept for the next visit.
 */
export function usePinTerrain(meta: TerrainMeta | null, pins: Pin[], active: ReadonlySet<string>): ReadonlyMap<string, PinTerrain> {
  const version = useMemo(() => (meta ? terrainVersion(meta) : null), [meta]);
  const [store, setStore] = useState<{ v: string | null; map: ReadonlyMap<string, PinTerrain> }>({ v: null, map: NONE });
  useEffect(() => { if (version) setStore({ v: version, map: readKept(version) }); }, [version]);
  const ready = !!meta && store.v === version;
  const kept = ready ? store.map : NONE;
  const missing = pins.filter((p) => !kept.has(pinKey(p)));
  const file = useQuery({
    queryKey: ["pinFile", version],
    queryFn: () => loadPinFile(version!),
    enabled: ready && missing.length > 0,
    refetchInterval: 10 * MIN,
    staleTime: 5 * MIN,
  });
  const fromFiles = useMemo(() => {
    const out = new Map<string, PinTerrain>();
    for (const p of missing) {
      const t = fromFile(file.data ?? null, p);
      if (t !== undefined) out.set(pinKey(p), t);
    }
    return out;
  }, [missing.map(pinKey).join("|"), file.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const own = missing.filter((p) => active.has(p.id) && !fromFiles.has(pinKey(p)));
  const fetched = useQueries({
    queries: own.map((p) => ({ ...pinQuery(version, meta!, p), enabled: ready && file.isFetched })),
    combine: (rs) => rs.map((r, i) => [i, r.status === "success" ? r.data : undefined] as const),
  });
  const fetchedKey = own.map((p, i) => (fetched[i][1] === undefined ? "" : pinKey(p))).join("|");
  const found = useMemo(() => {
    const out = new Map(fromFiles);
    own.forEach((p, i) => { if (fetched[i][1] !== undefined) out.set(pinKey(p), fetched[i][1]!); });
    return out;
  }, [fromFiles, fetchedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const pinKeys = pins.map(pinKey).join("|");
  useEffect(() => {
    if (!ready || version === null) return;
    const isNew = [...found].some(([k, t]) => kept.get(k) !== t);
    const gone = pins.length > 0 && [...kept.keys()].some((k) => !pins.some((p) => pinKey(p) === k));
    if (!isNew && !gone) return;
    const next = new Map(kept);
    for (const [k, t] of found) next.set(k, t);
    if (pins.length > 0) for (const k of [...next.keys()]) if (!pins.some((p) => pinKey(p) === k)) next.delete(k);
    writeKept(version, next, pins);
    setStore({ v: version, map: next });
  }, [ready, version, found, pinKeys]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => (found.size ? new Map([...kept, ...found]) : kept), [kept, found]);
}

/**
 * Terrain and weather for the pins. Terrain is always the 30 m values the point view shows (usePinTerrain); a pin
 * whose terrain isn't known yet has no entry. Weather (per model and time) only for the `active` pins.
 */
export function usePinData(manifest: Manifest | null, pins: Pin[], model: string, t: number, active: ReadonlySet<string>): Map<string, PinData> {
  const found = usePinTerrain(manifest?.terrain ?? null, pins, active);
  const terrain = useMemo(() => new Map(pins.filter((p) => found.has(pinKey(p))).map((p) => [p.id, found.get(pinKey(p))!] as const)), [pins, found]);
  const spots = pins.filter((p) => active.has(p.id) && terrain.get(p.id));
  const wx = useQuery({
    queryKey: ["pinWx", manifest?.updated, model, t, spots.map((p) => `${p.id}@${p.lng},${p.lat}:${terrain.get(p.id)!.elev}`).join("|")],
    queryFn: () => Promise.all(spots.map(async (p) => {
      const [nx, ny] = toNorm(p.lng, p.lat);
      return [p.id, await weatherAt(manifest!, model, nx, ny, terrain.get(p.id)!.elev, t).catch(() => null)] as const;
    })).then((list) => new Map(list)),
    enabled: !!manifest && spots.length > 0 && Number.isFinite(t),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  }).data;
  const out = new Map<string, PinData>();
  for (const p of pins) {
    if (!terrain.has(p.id)) continue;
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
    gcTime: 15_000,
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
