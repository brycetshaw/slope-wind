// Server data, through TanStack Query: polling, caching, retries and stale-response handling.
// Model data is keyed by the manifest's `updated` stamp, so it is fetched again only when the ingest
// writes something new; binary files are also cached by lib/data.

import { keepPreviousData, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { bin, cellPos, loadManifest, toNorm } from "../lib/data";
import { fromFile, loadPinFile, pinKey, pinQuery, readKept, terrainVersion, writeKept, type PinTerrain } from "../lib/pinterrain";
import { needKey, snowAt, windAt, type Need, type SnowFrame } from "../lib/frames";
import { choiceKey, type Choice, type Reading } from "../lib/pipeline";
import { loadWindNinja, type WnFile, type WnTable } from "../lib/windninja";
import { loadGap, type GapFile } from "../lib/gap";
import { pointSeries, weatherAt, type PointSeriesResult } from "../lib/point";
import { retryAfter, type Block } from "../lib/outlook";
import { loadStations } from "../lib/stations";
import type { ChartSeries, Manifest, Pin, PointWx, Station, Terrain, TerrainMeta } from "../lib/types";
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

// ---------------------------------------------------------------- re-reading a spot's series
// lib/point pointSeries leaves out what it couldn't read instead of failing. So what was read is kept, only the files
// that failed are asked for again, and an answer never takes away what an earlier one had.

/** A model's files at a point by kind, and whether its series has what they hold. */
const FILES = {
  wind: { prefix: "", keys: "keys", n: 4, has: (s: ChartSeries) => !!s.speed },
  gust: { prefix: "g", keys: "gustKeys", n: 1, has: (s: ChartSeries) => !!s.gust },
  weather: { prefix: "m", keys: "metKeys", n: 4, has: (s: ChartSeries) => !!s.wtimes },
  cloud: { prefix: "c", keys: "cloudKeys", n: 4, has: (s: ChartSeries) => !!s.ctimes },
} as const;
/** What is asked for again. M2: add "weather" and "cloud" once lib/point no longer remembers a failed read of theirs. */
const REREAD: readonly (keyof typeof FILES)[] = ["wind", "gust"];

/** The files behind each thing the manifest lists and the series lack: one group per model and kind. */
function missingFiles(manifest: Manifest, series: readonly ChartSeries[], nx: number, ny: number, choice: Choice,
  kinds: readonly (keyof typeof FILES)[] = REREAD): Block[][] {
  const B = manifest.series_block, { cx, cy } = cellPos(manifest.grid, nx, ny);
  return Object.entries(manifest.models).flatMap(([model, m]) => {
    const s = series.find((x) => x.key === model);
    if (!m.keys.length) return [];
    return kinds.flatMap((kind) => {
      const f = FILES[kind], T = m[f.keys]?.length;
      if (!T || (kind === "gust" && choice.base === "700") || (s && f.has(s))) return [];
      const file = (x: number, y: number) => `series/${model}/${f.prefix}${Math.floor(x / B)}_${Math.floor(y / B)}.bin`;
      const paths = new Set([file(cx, cy), file(cx + 1, cy), file(cx, cy + 1), file(cx + 1, cy + 1)]);
      return [[...paths].map((path) => ({ path, length: T * B * B * f.n * 2 }))];
    });
  });
}

/** The fields that come and go together. */
const GROUPS: readonly (readonly (keyof ChartSeries)[])[] = [
  ["times", "speed", "from", "up", "cross", "gust", "variants", "gf", "uv", "now", "nowWhy"],
  ["wtimes", "temp", "fzl", "ptimes", "precip", "prain", "psnow", "psum"],
  ["ctimes", "cloud", "clow", "cmid", "chigh"],
];

/**
 * A later read of the same manifest, keeping what the earlier one had and it doesn't. Both are the same files, so this
 * never mixes runs. In the manifest's model order, as pointSeries gives them, with the station's observations first.
 */
function keepRead(old: readonly ChartSeries[], next: readonly ChartSeries[]): ChartSeries[] {
  const keys = [...new Set([...old, ...next].map((s) => s.key))];
  return keys.map((key) => {
    const o = old.find((x) => x.key === key), n = next.find((x) => x.key === key);
    if (!o || !n) return (n ?? o)!;
    const lost = GROUPS.filter((g) => g.some((k) => o[k] !== undefined && n[k] === undefined));
    if (!lost.length) return n;
    const out: ChartSeries = { ...n };
    for (const g of lost) for (const k of g) Object.assign(out, { [k]: o[k] });
    return out;
  });
}

/** pointSeries' order: the station's observations, then the models as the manifest lists them. */
const inOrder = (series: ChartSeries[], manifest: Manifest): ChartSeries[] => {
  const keys = Object.keys(manifest.models);
  return [...series].sort((a, b) => keys.indexOf(a.key) - keys.indexOf(b.key));
};

/** How long a new manifest with files still missing is waited for before it is shown anyway: the first re-read. */
const SWITCH_AFTER = 25e3;

export interface Held {
  /** The spot and how it is read. */
  place: string;
  /** The query that read it. */
  query: string;
  /** The one manifest everything here comes from. */
  manifest: Manifest;
  series: ChartSeries[];
  /** What couldn't be read. */
  missing: Block[][];
  /** Those of its files read since. */
  back: Set<string>;
  /** A newer manifest that was tried and not yet shown, and when. */
  tried?: { updated: string; at: number };
}

/**
 * One read of a spot's series. `held` is what is shown for this spot, all from one manifest; `query` tells a re-read of
 * the same thing from a new question. On the same manifest what was read is kept and only the failed files are asked
 * for again. A newer manifest replaces it whole: once every file has arrived, or after a re-read with what there is,
 * and never when nothing of it can be read.
 */
export async function readSeries(held: Held | undefined, place: string, query: string, manifest: Manifest, nx: number, ny: number,
  choice: Choice, read: () => Promise<PointSeriesResult>, file: (path: string) => Promise<Uint8Array> = bin,
  now: number = Date.now()): Promise<Held> {
  if (held && held.manifest.updated === manifest.updated && held.query === query && held.missing.length) {
    await Promise.all(held.missing.flat().filter((b) => !held.back.has(b.path)).map((b) =>
      file(b.path).then((bytes) => { if (bytes.length === b.length) held.back.add(b.path); }, () => {})));
    if (!held.missing.some((g) => g.every((b) => held.back.has(b.path)))) return held;
  }
  let r: PointSeriesResult;
  try {
    r = await read();
  } catch (e) {
    if (held) return held;
    throw e;
  }
  const m = r.manifest ?? manifest;
  const same = held?.manifest.updated === m.updated;
  if (held && !same && missingFiles(m, r.series, nx, ny, choice, ["wind", "gust", "weather", "cloud"]).length) {
    const tried = held.tried?.updated === m.updated ? held.tried : { updated: m.updated, at: now };
    const nothing = !r.series.some((s) => m.models[s.key] && s.speed);
    if (nothing || now - tried.at < SWITCH_AFTER) return { ...held, tried };
  }
  return {
    place, query, manifest: m, back: new Set(),
    series: same ? inOrder(keepRead(held!.series, r.series), m) : r.series,
    // from the series themselves: what an earlier read of this manifest got isn't missing
    missing: missingFiles(m, same ? keepRead(held!.series, r.series) : r.series, nx, ny, choice),
  };
}

/** All models' series for the point chart (and the station's observations, if it's a station). */
export function usePointSeries(manifest: Manifest | null, spot: SpotQuery | null, choice: Choice, station: Station | null, wnTables: Record<string, WnTable> | null = null,
  fits: Record<string, FitUse> | null = null, reading: Reading | null = null) {
  const client = useQueryClient();
  const last = station?.times[station.times.length - 1];
  // only the open place is kept
  const held = useRef<Held | null>(null);
  // the same place read the same way: what an answer for it had is not dropped by a later one
  const place = JSON.stringify([spot?.id, choiceKey(choice), station?.id]);
  const open = useRef(place);
  open.current = place;
  if (held.current && held.current.place !== place) held.current = null;
  const queryKey = ["series", manifest?.updated, spot?.id, choiceKey(choice), station?.id, last, wnTables ? JSON.stringify(wnTables) : null, fits ? JSON.stringify(fits) : null, reading?.at, reading?.spd];
  const q = useQuery({
    queryKey,
    queryFn: async () => {
      const h = await readSeries(held.current?.place === place ? held.current : undefined, place, JSON.stringify(queryKey), manifest!, spot!.nx, spot!.ny, choice, async () => {
        const r = await pointSeries(manifest!, spot!.nx, spot!.ny, spot!.terrain, choice, station, wnTables, fits, reading);
        if (r.manifest) client.setQueryData(keys.manifest, r.manifest); // the data changed under us
        return r;
      });
      if (open.current === place) held.current = h;
      return h;
    },
    // what failed, or a newer manifest not yet shown, is asked for again while the view is open and the page visible
    refetchInterval: (x) => (x.state.data?.tried || x.state.data?.missing.length ? retryAfter(x.state.dataUpdateCount)
      : x.state.status === "error" ? retryAfter(x.state.errorUpdateCount) : false),
    structuralSharing: false,
    enabled: !!manifest && !!spot,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 5 * MIN,
  });
  // a cached answer shown again is what is held
  if (!held.current && q.data?.place === place) held.current = q.data;
  // the manifest of what is on screen, and whether it has been behind a newer one for over a minute
  const shown = q.data?.manifest ?? null;
  const behind = !!shown && !!manifest && shown.updated !== manifest.updated;
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!behind) return;
    const timer = setTimeout(() => setLate(true), MIN);
    return () => clearTimeout(timer);
  }, [behind, shown?.updated, place]);
  return {
    data: q.data?.series,
    manifest: shown,
    oldSince: behind && late ? Date.parse(shown.updated) : null,
    // a re-read behind a view that already shows this spot is not "loading"
    isFetching: q.isFetching && (!q.data || q.isPlaceholderData),
    isError: q.isError && !q.data,
  };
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
