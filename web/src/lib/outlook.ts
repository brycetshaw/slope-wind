// The 10-day outlook: what to read so each spot gets the series the point view would build (lib/point windLine), each
// model file read once and shared by the spots in its block, and the order of the rows.

import { dayStart, hoursOfDay } from "./chart";
import { cellPos, cloudChannels, damagedHour, retryAfter } from "./data";
import { dirsAt, judgeDay } from "./spotsummary";
import type { Spot } from "./spots";
import { nights } from "./sun";
import { modelColor, unfitted, windLine } from "./point";
import type { Choice } from "./pipeline";
import type { FitUse } from "./calib";
import type { ChartSeries, Manifest, Terrain, WindSeries } from "./types";
import { gustsBlownOut, isGoodWind, type DayVerdict } from "./verdict";
import type { WnTable } from "./windninja";

const HOUR = 3600e3;
export const OUTLOOK_DAYS = 10;

/** The local days (ms, [t0, t1)) from the one holding `now`. */
export function outlookDays(now: number, n = OUTLOOK_DAYS): { t0: number; t1: number }[] {
  const out: { t0: number; t1: number }[] = [];
  for (let d = dayStart(now); out.length < n; d = out[out.length - 1]!.t1) out.push({ t0: d, t1: hoursOfDay(d).at(-1)! + HOUR });
  return out;
}

/** Runs at most n of these at a time, first come first served. */
export function limiter(n: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (running < n) running++;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      return await f();
    } finally {
      const next = waiting.shift();
      if (next) next(); // the slot passes on
      else running--;
    }
  };
}

/** A data file and the length it must have under this manifest. */
export interface Block { path: string; length: number }

/** What is known of a file: its bytes, null (it couldn't be read, or has another length), undefined (not yet). */
export type Read = (path: string) => Uint8Array | null | undefined;

/** A block file's query as it stands, for spotFiles. */
export const reader = (client: { getQueryState: (k: string[]) => { data: unknown; errorUpdateCount: number } | undefined }, updated: string): Read =>
  (path) => {
    const q = client.getQueryState(["block", updated, path]);
    return (q?.data as Uint8Array | undefined) ?? (q?.errorUpdateCount ? null : undefined);
  };

export { retryAfter };

/**
 * The query for one block file, shared by every spot and tab that needs it. A read still queued is dropped when the
 * last of them stops asking. A file of another length than the manifest says is an error, never kept (`onStale` is
 * told how often this file had failed before). A failed file is read again, after ever longer waits, for as long as
 * it is asked for and the page is visible (react-query's refetchInterval).
 */
export function blockQuery(updated: string, b: Block, read: (path: string) => Promise<Uint8Array>,
  limit: ReturnType<typeof limiter>, onStale: (failures: number) => void) {
  const queryKey = ["block", updated, b.path];
  return {
    queryKey,
    queryFn: ({ signal, client }: { signal: AbortSignal; client: { getQueryState: (k: string[]) => { errorUpdateCount: number } | undefined } }) =>
      limit(async () => {
        if (signal.aborted) throw new Error("no longer wanted");
        const bytes = await read(b.path);
        if (bytes.length !== b.length) {
          onStale(client.getQueryState(queryKey)?.errorUpdateCount ?? 0);
          throw new Error("stale");
        }
        return bytes;
      }),
    staleTime: Infinity,
    gcTime: 10 * 60e3,
    retry: false as const,
    retryOnMount: false,
    notifyOnChangeProps: ["data", "errorUpdatedAt"] as ("data" | "errorUpdatedAt")[],
    refetchInterval: (q: { state: { data: unknown; errorUpdateCount: number } }) =>
      (q.state.data === undefined && q.state.errorUpdateCount > 0 ? retryAfter(q.state.errorUpdateCount) : false),
  };
}

/** lib/data's blockSeries over files already read (outlook.spec holds them equal). */
function blockValues(manifest: Manifest, read: Read, model: string, nx: number, ny: number, prefix: string, T: number, n: number): { ch: number[][]; at: number[] } {
  const B = manifest.series_block;
  const { cx, cy, wx, wy } = cellPos(manifest.grid, nx, ny);
  const cell = (x: number, y: number) => {
    const b = read(`series/${model}/${prefix}${Math.floor(x / B)}_${Math.floor(y / B)}.bin`)!;
    const a = new Int16Array(b.buffer, b.byteOffset, b.length / 2);
    return (t: number, k: number) => a[((t * B + (y % B)) * B + (x % B)) * n + k]!;
  };
  const c00 = cell(cx, cy), c10 = cell(cx + 1, cy), c01 = cell(cx, cy + 1), c11 = cell(cx + 1, cy + 1);
  const out: number[][] = Array.from({ length: n }, () => []);
  const at: number[] = [];
  for (let t = 0; t < T; t++) {
    if (damagedHour([c00, c10, c01, c11], prefix, t, n)) continue;
    at.push(t);
    for (let k = 0; k < n; k++) {
      if (prefix === "g" && Math.min(c00(t, k), c10(t, k), c01(t, k), c11(t, k)) < 0) { out[k]!.push(-1); continue; }
      out[k]!.push((c00(t, k) * (1 - wx) + c10(t, k) * wx) * (1 - wy) + (c01(t, k) * (1 - wx) + c11(t, k) * wx) * wy);
    }
  }
  return { ch: out, at };
}

export interface RawModel {
  /** Null: the wind couldn't be read; the model still counts for the sky, as in the point view. */
  wind: WindSeries | null;
  /** Gust (km/h) by time; null: the model has none (unknown, not calm). */
  gust: Map<number, number | null> | null;
  cloud: { times: number[]; total: (number | null)[] | null } | null;
}

export interface RawSpot {
  models: Record<string, RawModel>;
  /** A file the manifest promises couldn't be read: that part is missing, not calm or clear. */
  failed: boolean;
}

export interface SpotFiles {
  /** Every file the spot needs, as far as is known: a failed wind adds that model's weather file. */
  want: Block[];
  /** waiting: some file not read yet. none: no model's wind could be read. */
  state: "waiting" | "none" | "ready";
  /** The spot's data; only when ready. */
  build: () => RawSpot;
}

/**
 * The files holding each model's wind, gust and (if asked) cloud at a point, and what they say, as the point view
 * reads them. A file that failed leaves that part out.
 */
export function spotFiles(manifest: Manifest, models: readonly string[], nx: number, ny: number, withCloud: boolean, read: Read): SpotFiles {
  const B = manifest.series_block, { cx, cy } = cellPos(manifest.grid, nx, ny);
  const want: Block[] = [];
  let waiting = false, failed = false;
  /** One kind of one model's data here: the files with its four cells. */
  const part = (model: string, prefix: string, T: number, n: number) => {
    const file = (x: number, y: number) => `series/${model}/${prefix}${Math.floor(x / B)}_${Math.floor(y / B)}.bin`;
    const paths = [...new Set([file(cx, cy), file(cx + 1, cy), file(cx, cy + 1), file(cx + 1, cy + 1)])];
    const got = paths.map((path) => { want.push({ path, length: T * B * B * n * 2 }); return read(path); });
    if (got.includes(null)) { failed = true; return "failed" as const; }
    if (got.includes(undefined)) { waiting = true; return null; }
    return () => blockValues(manifest, read, model, nx, ny, prefix, T, n);
  };
  const parts = models.map((k) => {
    const mm = manifest.models[k]!;
    const wind = part(k, "", mm.keys.length, 4);
    const gust = mm.gustKeys?.length ? part(k, "g", mm.gustKeys.length, 1) : null;
    const cloud = withCloud && mm.cloudKeys?.length ? part(k, "c", mm.cloudKeys.length, 4) : null;
    // pointSeries keeps a model's cloud without its wind as long as its weather loaded
    const met = wind === "failed" && cloud && mm.metKeys?.length ? part(k, "m", mm.metKeys.length, 4) : null;
    return { k, mm, wind, gust, cloud, met };
  });
  const build = (): RawSpot => {
    const sc = 1 / manifest.wind_scale;
    const out = parts.flatMap(({ k, mm, wind, gust, cloud, met }) => {
      const raw: RawModel = { wind: null, gust: null, cloud: null };
      if (typeof cloud === "function") raw.cloud = { times: mm.cloudTimes, total: cloudChannels(cloud().ch)[0] ?? null };
      if (typeof wind === "function") {
        const { ch, at } = wind();
        const [u10, v10, u700, v700] = ch.map((a) => a.map((v) => v * sc)) as [number[], number[], number[], number[]];
        raw.wind = { times: at.map((i) => mm.times[i]!), u10, v10, u700, v700 };
        if (typeof gust === "function") {
          const g = gust().ch[0]!;
          raw.gust = new Map(mm.gustTimes.map((t, i) => [t, g[i]! < 0 ? null : g[i]! * (3.6 / manifest.wind_scale)]));
        }
      } else if (!raw.cloud || typeof met !== "function") return [];
      return [[k, raw] as const];
    });
    return { models: Object.fromEntries(out), failed };
  };
  return { want, state: waiting ? "waiting" : parts.some((p) => typeof p.wind === "function") ? "ready" : "none", build };
}

/** The chart series of a spot, as lib/point pointSeries builds them at a pin (no station, no reading). */
export function spotSeries(manifest: Manifest, raw: RawSpot, t: Terrain, choice: Choice,
  wnTables: Record<string, WnTable> | null, fits: Record<string, FitUse>): ChartSeries[] {
  return Object.entries(raw.models).map(([k, r]) => ({
    key: k, label: manifest.models[k]?.label ?? k, color: modelColor(k), times: r.wind?.times ?? [], unfitted: unfitted(fits[k]),
    ...(r.wind ? windLine(r.wind, r.gust, { elev: t.elev, wn: wnTables?.[k] ?? null, fit: fits[k] ?? null }, t, choice) : {}),
    ...(r.cloud ? { ctimes: r.cloud.times, cloud: r.cloud.total ?? undefined } : {}),
  }));
}

/** A spot's cells: each day judged as the spot view's day strip judges it (lib/spotsummary), today from `now` on. */
export function outlookCells(series: ChartSeries[], spot: Spot, days: readonly { t0: number; t1: number }[], now: number): (DayVerdict | null)[] {
  const at = { lat: spot.lat, lng: spot.lng, ...dirsAt(spot.pin, spot.lat, spot.lng) };
  return days.map((d) => judgeDay(series, at, d.t0, d.t1, now));
}

/** Whether a whole hour from `from` to `to` has the sun up, as lib/verdict counts daylight. */
export function daylightLeft(from: number, to: number, lat: number, lng: number): boolean {
  const dark = nights(from, to, lat, lng);
  for (let t = from; t < to; t += HOUR) if (!dark.some(([a, b]) => t >= a && t < b)) return true;
  return false;
}

/** A day that stands out: Good light to Very strong wind, without gusts of 75 (90 in Very strong wind), not from a direction the spot doesn't work in. */
export const isGood = (d: DayVerdict): boolean => isGoodWind(d.word) && !gustsBlownOut(d.gust, d.word) && d.suits !== "not";

/** The rule, as the outlook states it. */
export const RANK_RULE = "Most great days first, then most good days, then most good-wind days with no directions saved, then the soonest.";

/** Rows in display order (RANK_RULE), otherwise the order they came in. */
export function rankOutlook<T extends { days: readonly (DayVerdict | null)[] }>(rows: readonly T[]): T[] {
  return rows.map((row, i) => {
    const first = row.days.findIndex((d) => d && (d.great || isGood(d)));
    const count = (f: (d: DayVerdict) => boolean) => row.days.filter((d) => d && f(d)).length;
    return {
      row, i, first: first < 0 ? Infinity : first,
      great: count((d) => d.great),
      good: count((d) => d.great || (isGood(d) && d.suits !== "unknown")),
      open: count((d) => isGood(d) && d.suits === "unknown"),
    };
  }).sort((a, b) => b.great - a.great || b.good - a.good || b.open - a.open || (a.first === b.first ? 0 : a.first - b.first) || a.i - b.i)
    .map((r) => r.row);
}
