// Observed wind at Avalanche Canada's weather stations (Parks Canada, BC MoTI, Kananaskis Country)
// and Environment Canada's MSC stations (hourly).
// Data: data/stations.json, written by the ingest every 30 min (see ingest/slopewind/stations.py).
//
// Each station is a small square marker (square = measured, round = model) with an arrow
// showing where the wind blows to and the average speed. For times after the last report
// it shows the latest report, faded, with its age.

import { compass } from "./data";
import { TZ, fmtTime, thisHour } from "./format";
import { fmtSpeed, speedText } from "./units";
import type { ChartSeries, Station, StationsFile, Terrain } from "./types";

const HOUR = 3600e3;

export async function loadStations(): Promise<StationsFile> {
  const r = await fetch("data/stations.json", { cache: "no-cache" });
  if (!r.ok) throw new Error(`stations ${r.status}`);
  return mergeNoWind(await r.json());
}

/** One list for the map and the Stations tab: the ingest keeps stations without a wind sensor apart (no_wind). */
export function mergeNoWind(f: StationsFile): StationsFile {
  const have = new Set(f.stations.map((s) => s.id));
  const extra = (f.no_wind ?? []).filter((s) => !have.has(s.id));
  return extra.length ? { ...f, stations: [...f.stations, ...extra] } : f;
}

export type ObsField = "spd" | "gust" | "dir" | "temp" | "pcp" | "hs" | "swe";
export const OBS_FIELDS: ObsField[] = ["spd", "gust", "dir", "temp", "pcp", "hs", "swe"];

/**
 * Whether a station gave any value for a field in the days kept: "no" = its feed had none,
 * "unknown" = the file doesn't say (written before the ingest collected precipitation and SWE).
 */
export function reports(st: Station, f: ObsField): "yes" | "no" | "unknown" {
  const a = st[f];
  if (!a) return f === "pcp" || f === "swe" ? "unknown" : "no";
  return a.some((v) => v != null) ? "yes" : "no";
}

/** "wind, snow depth or SWE": what a station gave no value for (gust and direction only if it has wind). */
export function notReported(st: Station): string | null {
  const names: [ObsField, string][] = [["spd", "wind"], ...(reports(st, "spd") === "yes" ? [["gust", "gusts"], ["dir", "wind direction"]] as [ObsField, string][] : []),
    ["temp", "temperature"], ["pcp", "precipitation"], ["hs", "snow depth"], ["swe", "SWE"]];
  const list = names.filter(([f]) => reports(st, f) === "no").map(([, n]) => n);
  return list.length ? (list.length > 1 ? `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}` : list[0]) : null;
}

/** Index of the newest row (up to a time) with a value for one of the fields, or -1. */
export function lastWith(st: Station, fields: readonly ObsField[] = OBS_FIELDS, until = Infinity): number {
  for (let i = st.times.length - 1; i >= 0; i--) if (st.times[i] <= until && fields.some((f) => st[f]?.[i] != null)) return i;
  return -1;
}

/** The row for a selected time: the nearest one with any value, within 45 min (a missing hour is not filled by its neighbour), or -1. */
export function rowAt(st: Station, t: number): number {
  let best = -1, bd = 0.75 * HOUR;
  st.times.forEach((tt, i) => {
    const d = Math.abs(tt - t);
    if ((d < bd || (best < 0 && d === bd)) && OBS_FIELDS.some((f) => st[f]?.[i] != null)) { bd = d; best = i; }
  });
  return best;
}

/** A reading this old (ms) at the time it is shown for no longer passes for the wind then. */
export const OLD_AFTER = 3 * HOUR;

/**
 * The age to put beside a reading made at `at` and shown for the selected time t, or null while it is under 3 h old.
 * The current hour (and its floor) counts from now. Ahead of it, the age is from now too: nothing is measured there.
 */
export function oldReading(at: number, t: number, now = Date.now()): string | null {
  const hour = thisHour(now);
  const ref = t >= hour && t < hour + HOUR ? now : t;
  if (ref - at < OLD_AFTER) return null;
  return t >= hour + HOUR ? fmtSince(now - at) : `${fmtStale(ref - at)} old`;
}

/** A snow depth to show: a sensor reading below the ground means no snow. */
export const snowDepth = (cm: number): number => Math.max(0, cm);

/** The windows of the station view's summary, hours. */
export const OBS_WINDOWS = [24, 48, 72, 168] as const;

export interface PrecipWindow {
  hours: number;
  /** Hours with a reading, of `hours`. */
  n: number;
  /** mm over those hours: negatives (gauge noise) counted, the total never below 0. Null without readings. */
  mm: number | null;
  /** At most 1 hour in 10 is missing: only then is mm the total for the window. */
  complete: boolean;
}

const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };

/** A feed's usual spacing of snow-depth readings up to a time, h (at least 1). */
function depthStep(st: Station, now: number): number {
  const ts = st.times.filter((t, i) => t <= now && st.hs?.[i] != null);
  return Math.max(1, ts.length > 1 ? median(ts.slice(1).map((t, i) => (t - ts[i]) / HOUR)) : 1);
}

/** How old (h) a field's newest reading may be before its feed counts as stopped: 3 h, or two steps of a sparse snow-depth feed. */
const freshFor = (st: Station, f: ObsField, now: number) => (f === "hs" ? Math.max(3, Math.min(9, 2 * depthStep(st, now))) : 3) * HOUR;

/** Where a station's windows end: its newest value of the field while its feed is fresh (feeds lag), else now. A dead feed's windows stay empty. */
export function windowEnd(st: Station, f: ObsField, now: number): number {
  const i = lastWith(st, [f], now);
  return i >= 0 && now - st.times[i] < freshFor(st, f, now) ? st.times[i] : Math.floor(now / HOUR) * HOUR;
}

/** Measured precipitation over the last `hours`. */
export function precipWindow(st: Station, hours: number, now: number): PrecipWindow {
  const end = windowEnd(st, "pcp", now), start = end - hours * HOUR;
  let n = 0, sum = 0;
  st.times.forEach((t, i) => {
    const v = st.pcp?.[i];
    if (v == null || t <= start || t > end) return;
    n++; sum += v;
  });
  return { hours, n, mm: n ? Math.max(0, sum) : null, complete: hours - n <= hours * 0.1 };
}

/**
 * Snow-depth change (cm) over the last `hours`. Depth sensors throw single wild readings, so each end is the
 * median of the 3 readings nearest it, or of all within an hour's span where the feed is faster (3 readings
 * 15 min apart could all be one glitch). They may lie up to 9 h away, for feeds that
 * report every 3 h or skip hours; null with fewer than 3. "jump" if still too large to be snow, or if a shorter window has a jump:
 * a sensor stuck at its limit at both ends of a long window would read as no change.
 */
export function depthChange(st: Station, hours: number, now: number): number | "jump" | null {
  if (OBS_WINDOWS.some((h) => h < hours && depthChange(st, h, now) === "jump")) return "jump";
  const last = lastWith(st, ["hs"], now);
  if (last < 0 || now - st.times[last] >= freshFor(st, "hs", now)) return null;
  const end = st.times[last], step = depthStep(st, now), reach = 9 * HOUR;
  // the file keeps 7 days up to now, so a feed running late has no readings before a 7-day window: start at its first
  const start = Math.max(end - hours * HOUR, st.times[0]);
  if (start - (end - hours * HOUR) > (2 + step) * HOUR) return null;
  const near = (at: number, span: number) => {
    const v = st.times.flatMap((t, i) => (t <= end && Math.abs(t - at) <= reach && st.hs?.[i] != null ? [{ d: Math.abs(t - at), v: st.hs[i]! }] : []))
      .sort((a, b) => a.d - b.d).filter((x, k) => k < 3 || x.d <= span);
    return v.length < 3 ? null : median(v.map((x) => x.v));
  };
  const was = near(start, HOUR / 2), is = near(end, HOUR);
  if (was == null || is == null) return null;
  const d = is - was, k = Math.sqrt(hours / 24);
  return d > 80 * k || d < -40 * k ? "jump" : d;
}

/**
 * New snow (cm) over the last `hours`, from a settling snow depth. Net change reads low after a storm because snow
 * settles; this adds up the rises instead. Wild readings (more than 10 cm off the median of the 5 around them) are
 * replaced by the median of their neighbours, the rest smoothed with a 3-reading median, then a base follows the depth
 * down at once and up only once the depth is more than 1.5 cm above it, each such rise counting. The base is seeded
 * from the 3 h before the window. Null if the depth is stale, the window has a sensor jump, or under 80% of the
 * readings expected at the feed's usual spacing are in the window.
 */
export function newSnow(st: Station, hours: number, now: number): number | null {
  const last = lastWith(st, ["hs"], now);
  if (last < 0 || now - st.times[last] >= freshFor(st, "hs", now)) return null;
  if (depthChange(st, hours, now) === "jump" || OBS_WINDOWS.some((h) => h < hours && depthChange(st, h, now) === "jump")) return null;
  const end = st.times[last], start = end - hours * HOUR;
  const raw = st.times.map((t, i) => { const v = t <= end ? st.hs?.[i] : null; return v != null && v >= 0 && v <= 500 ? v : null; });
  const inWindow = raw.filter((v, i) => v != null && st.times[i] > start).length;
  if (inWindow < 0.8 * (hours / depthStep(st, now))) return null;
  const around = (a: (number | null)[], i: number, r: number) => a.slice(Math.max(0, i - r), i + r + 1).filter((v): v is number => v != null);
  const kept = raw.map((v, i) => (v != null && around(raw, i, 2).length >= 3 && Math.abs(v - median(around(raw, i, 2))) <= 10 ? v : null));
  let base: number | null = null, sum = 0;
  st.times.forEach((t, i) => {
    const w = around(kept, i, 1);
    if (raw[i] == null || t < start - 3 * HOUR || t > end || !w.length) return;
    const h = median(w);
    if (base == null || h < base) base = h;
    else if (h - base > 1.5 && t > start) { sum += h - base; base = h; }
    else if (h - base > 1.5) base = h;
  });
  return sum;
}

/**
 * The 24 h depth change for the Stations tab at a selected time. From the current hour on it is the change up to
 * now, the same number as in the station view; for a past hour, the change up to then. Null if there is none to trust.
 */
export function depthChange24(st: Station, t: number, now = Date.now()): number | null {
  const d = depthChange(st, 24, t >= Math.floor(now / HOUR) * HOUR ? now : t);
  return d === "jump" ? null : d;
}

/** "12 min ago", "5 h ago", "2 d ago". */
export function fmtSince(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60e3));
  return m < 90 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}

export interface ObsRef {
  /** Index of the report. */
  i: number;
  /** ms after the report, if t is past the last one; else 0. */
  stale: number;
}

/** The report for time t, or null. */
export function obsAt(st: Station, t: number): ObsRef | null {
  // a station with only a gauge or a pillow goes by those; elsewhere they don't outrank a row with wind or temperature
  const main = (i: number) => st.spd[i] != null || st.temp?.[i] != null || st.hs?.[i] != null;
  return nearestRow(st, t, main) ?? nearestRow(st, t, (i) => st.pcp?.[i] != null || st.swe?.[i] != null);
}

function nearestRow(st: Station, t: number, has: (i: number) => boolean): ObsRef | null {
  const n = st.times.length;
  if (!n) return null;
  let lo = 0, hi = n - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (st.times[m] < t) lo = m + 1; else hi = m; }
  let best = -1, bd = Infinity;
  for (const i of [lo - 1, lo]) {
    if (i < 0 || i >= n || !has(i)) continue;
    const d = Math.abs(st.times[i] - t);
    if (d < bd) { bd = d; best = i; }
  }
  if (best >= 0 && bd <= 1.5 * HOUR) return { i: best, stale: 0 };
  if (t > st.times[n - 1]) {
    for (let i = n - 1; i >= 0 && i >= n - 12; i--) if (has(i)) return { i, stale: t - st.times[i] };
  }
  return null;
}

/** "17 km/h SW, gust 37": average and gust as separate numbers, not a range. */
export function fmtObsWind(spd: number | null | undefined, dir: number | null | undefined, gust: number | null | undefined): string | null {
  if (spd == null) return null;
  return `${speedText(spd)}${dir != null ? ` ${compass(dir)}` : ""}${gust != null ? `, gust ${fmtSpeed(gust)}` : ""}`;
}

/** "5 h" or "3 d": how long before t the shown report is. */
export function fmtStale(ms: number): string {
  const h = Math.round(ms / HOUR);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/**
 * Chart series for a station: observed average wind, with gusts for the tooltip.
 * up / cross use the terrain at the station's spot (t: terrain sample or null).
 */
export function stationSeries(st: Station, t: Pick<Terrain, "de" | "dn"> | null, from = -Infinity): ChartSeries {
  const o = {
    key: "obs", label: "Observed", color: "#e8e8e8",
    times: [] as number[], up: [] as number[], cross: [] as number[], speed: [] as number[], from: [] as number[],
    gust: [] as (number | null)[], temp: [] as (number | null)[],
  };
  st.times.forEach((time, i) => {
    const spd = st.spd[i], dir = st.dir[i];
    if (spd == null || dir == null || time < from) return;
    const r = (dir * Math.PI) / 180;
    const u = -spd * Math.sin(r), v = -spd * Math.cos(r);
    o.times.push(time);
    o.speed.push(spd);
    o.from.push(dir);
    o.gust.push(st.gust[i]);
    o.temp.push(st.temp?.[i] ?? null);
    o.up.push(t ? -(u * t.de + v * t.dn) : 0);
    o.cross.push(t ? -u * t.dn + v * t.de : 0);
  });
  return { ...o, wtimes: o.times };
}

/** Below this zoom no station markers are drawn (BC + Alberta has ~400; the Stations tab lists them all). */
export const STATION_MIN_ZOOM = 6;
/** Markers closer than this on screen (px) are thinned to one. */
export const STATION_GAP_PX = 30;

/**
 * The stations to draw as markers for a view: those inside the box (plus a little), none below
 * STATION_MIN_ZOOM, and no two closer than gapPx on screen. Stations with an observation at the time come
 * first, then a fixed order (by id), so the same ones stay put as the map moves. `keep` (an open station) always stays.
 */
export function stationsInView<T extends Pick<Station, "id" | "lat" | "lng">>(stations: readonly T[], box: { west: number; south: number; east: number; north: number },
  zoom: number, hasObs: (st: T) => boolean = () => true, keep: string | null = null, gapPx = STATION_GAP_PX): T[] {
  if (zoom < STATION_MIN_ZOOM) return stations.filter((st) => st.id === keep);
  const inBox = stations.filter((st) => st.id === keep || nearView(box, st.lng, st.lat));
  const ranked = [...inBox].sort((a, b) => Number(b.id === keep) - Number(a.id === keep) || Number(hasObs(b)) - Number(hasObs(a)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return thinOnScreen(ranked, zoom, gapPx, keep);
}

/** Whether a point is in a view's box, or just outside it (10 % of its size). */
export function nearView(box: { west: number; south: number; east: number; north: number }, lng: number, lat: number): boolean {
  const padX = (box.east - box.west) * 0.1, padY = (box.north - box.south) * 0.1;
  return lng >= box.west - padX && lng <= box.east + padX && lat >= box.south - padY && lat <= box.north + padY;
}

/** Screen position (px, at a zoom, in the whole world's frame) of a point: MapLibre's 512 px tiles. */
export function toScreen(lng: number, lat: number, zoom: number): [number, number] {
  const px = 512 * 2 ** zoom;
  return [((lng + 180) / 360) * px, ((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * px];
}

/**
 * Thin markers that would pile up on screen: going down the list, each is dropped if it lies closer than
 * gapPx to one already kept (`keep` always stays).
 */
export function thinOnScreen<T extends { id: string; lat: number; lng: number }>(ranked: readonly T[], zoom: number, gapPx: number,
  keep: string | null = null): T[] {
  const cells = new Map<string, [number, number][]>();
  const out: T[] = [];
  for (const st of ranked) {
    const [x, y] = toScreen(st.lng, st.lat, zoom);
    const cx = Math.floor(x / gapPx), cy = Math.floor(y / gapPx);
    let near = false;
    for (let dy = -1; dy <= 1 && !near; dy++) for (let dx = -1; dx <= 1 && !near; dx++) {
      near = (cells.get(`${cx + dx},${cy + dy}`) ?? []).some(([ox, oy]) => Math.hypot(ox - x, oy - y) < gapPx);
    }
    if (near && st.id !== keep) continue;
    const k = `${cx},${cy}`;
    cells.set(k, [...(cells.get(k) ?? []), [x, y]]);
    out.push(st);
  }
  return out;
}

/**
 * The note for a station showing an older report than the selected time. Ahead of now no report
 * can exist, so it only says when the latest one is; at now or in the past it says how far before.
 */
export function latestReportLabel(st: Station, o: { i: number; stale: number }, t: number): string | null {
  if (o.stale <= 0) return null;
  return t > thisHour() ? `latest report: ${fmtTime(st.times[o.i])}` : `latest report, ${fmtStale(o.stale)} before this time`;
}

/** How long ago a report was: "now" within 5 min, else "12 min ago", "5 h ago", "2 d ago". */
export function agoLabel(at: number, now: number): string {
  return now - at < 5 * 60e3 ? "now" : fmtSince(now - at);
}

const hms = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric" });
/** Local midnight (America/Edmonton) at or before t. */
function dayStart(t: number): number {
  const p = Object.fromEntries(hms.formatToParts(t).map((x) => [x.type, +x.value]));
  return t - ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 - (t % 1000);
}

/**
 * New snow (cm) for each of the last `days` local days up to now, oldest first; today runs from midnight to now.
 * `start` is the day's midnight. Null where there is no trustworthy figure.
 */
export function dailyNewSnow(st: Station, now: number, days = 7): { start: number; end: number; cm: number | null }[] {
  const out: { start: number; end: number; cm: number | null }[] = [];
  let start = dayStart(now), end = now;
  for (let k = 0; k < days; k++) {
    const hours = Math.round((end - start) / HOUR);
    out.unshift({ start, end, cm: hours >= 1 ? newSnow(st, hours, end) : null });
    end = start; start = dayStart(start - HOUR);
  }
  return out;
}
