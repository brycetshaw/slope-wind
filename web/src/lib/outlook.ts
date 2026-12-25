// The 10-day outlook: what to read so each spot gets the series the point view would build (lib/point windLine), each
// model file read once and shared by the spots in its block, and the order of the rows.

import { dayStart, hoursOfDay } from "./chart";
import { cellPos, cloudChannels } from "./data";
import { dirsAt, judgeDay } from "./spotsummary";
import type { Spot } from "./spots";
import { nights } from "./sun";
import { modelColor, windLine } from "./point";
import type { Choice } from "./pipeline";
import type { FitUse } from "./calib";
import type { ChartSeries, Manifest, Terrain, WindSeries } from "./types";
import type { DayVerdict } from "./verdict";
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

/** Reads one data file; the caller shares and limits these. */
export type BlockGet = (path: string) => Promise<Uint8Array>;

/** lib/data's blockSeries with the reading passed in, so spots in one block share a file (outlook.spec holds them equal). */
async function blockValues(manifest: Manifest, get: BlockGet, model: string, nx: number, ny: number, prefix: string, T: number, n: number): Promise<number[][]> {
  const B = manifest.series_block;
  const { cx, cy, wx, wy } = cellPos(manifest.grid, nx, ny);
  const cell = async (x: number, y: number) => {
    const b = await get(`series/${model}/${prefix}${Math.floor(x / B)}_${Math.floor(y / B)}.bin`);
    if (b.length !== T * B * B * n * 2) throw new Error("stale");
    const a = new Int16Array(b.buffer, b.byteOffset, b.length / 2);
    return (t: number, k: number) => a[((t * B + (y % B)) * B + (x % B)) * n + k]!;
  };
  const [c00, c10, c01, c11] = await Promise.all([cell(cx, cy), cell(cx + 1, cy), cell(cx, cy + 1), cell(cx + 1, cy + 1)]);
  const out: number[][] = Array.from({ length: n }, () => []);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < n; k++) {
      if (prefix === "g" && Math.min(c00(t, k), c10(t, k), c01(t, k), c11(t, k)) < 0) { out[k]!.push(-1); continue; }
      out[k]!.push((c00(t, k) * (1 - wx) + c10(t, k) * wx) * (1 - wy) + (c01(t, k) * (1 - wx) + c11(t, k) * wx) * wy);
    }
  }
  return out;
}

export interface RawModel {
  wind: WindSeries;
  /** Gust (km/h) by time; null: the model has none (unknown, not calm). */
  gust: Map<number, number | null> | null;
  cloud: { times: number[]; total: (number | null)[] | null } | null;
}

export interface RawSpot {
  models: Record<string, RawModel>;
  /** A file the manifest promises couldn't be read: that part is missing, not calm or clear. */
  failed: boolean;
  /** Some file didn't match the manifest (the ingest is writing, or has written since): read the manifest again. */
  stale: boolean;
}

/**
 * Each model's wind, gust and (if asked) cloud at a point, as the point view reads them. A file that fails, or has
 * another length than the manifest says, leaves that part out; with no wind at all this throws.
 */
export async function loadSpot(manifest: Manifest, get: BlockGet, models: readonly string[], nx: number, ny: number, withCloud: boolean): Promise<RawSpot> {
  let failed = false, stale = false;
  const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch((e: Error) => {
    if (e.message === "stale") stale = true;
    failed = true;
    return null;
  });
  const sc = 1 / manifest.wind_scale;
  const got = await Promise.all(models.map(async (k) => {
    const mm = manifest.models[k]!;
    const [wind, gust, cloud] = await Promise.all([
      orNull(blockValues(manifest, get, k, nx, ny, "", mm.keys.length, 4)),
      mm.gustKeys?.length ? orNull(blockValues(manifest, get, k, nx, ny, "g", mm.gustKeys.length, 1)) : null,
      withCloud && mm.cloudKeys?.length ? orNull(blockValues(manifest, get, k, nx, ny, "c", mm.cloudKeys.length, 4)) : null,
    ]);
    if (!wind) return null;
    const [u10, v10, u700, v700] = wind.map((a) => a.map((v) => v * sc)) as [number[], number[], number[], number[]];
    const raw: RawModel = {
      wind: { times: mm.times, u10, v10, u700, v700 },
      gust: gust && new Map(mm.gustTimes.map((t, i) => [t, gust[0]![i]! < 0 ? null : gust[0]![i]! * (3.6 / manifest.wind_scale)])),
      cloud: cloud && { times: mm.cloudTimes, total: cloudChannels(cloud)[0] ?? null },
    };
    return [k, raw] as const;
  }));
  const ok = got.filter((x) => x !== null);
  if (models.length && !ok.length) throw new Error(stale ? "stale" : "no wind data");
  return { models: Object.fromEntries(ok), failed, stale };
}

/** The chart series of a spot, as lib/point pointSeries builds them at a pin (no station, no reading). */
export function spotSeries(manifest: Manifest, raw: RawSpot, t: Terrain, choice: Choice,
  wnTables: Record<string, WnTable> | null, fits: Record<string, FitUse>): ChartSeries[] {
  return Object.entries(raw.models).map(([k, r]) => ({
    key: k, label: manifest.models[k]?.label ?? k, color: modelColor(k), times: r.wind.times,
    ...windLine(r.wind, r.gust, { elev: t.elev, wn: wnTables?.[k] ?? null, fit: fits[k] ?? null }, t, choice),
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

/** A day that stands out: Good or Strong wind, not from a direction the spot doesn't work in. */
export const isGood = (d: DayVerdict): boolean => (d.word === "Good" || d.word === "Strong") && d.suits !== "not";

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
