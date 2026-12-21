// Observed wind at Avalanche Canada's weather stations (Parks Canada, BC MoTI, Kananaskis Country)
// and Environment Canada's MSC stations (hourly).
// Data: data/stations.json, written by the ingest every 30 min (see ingest/slopewind/stations.py).
//
// Each station is a small square marker (square = measured, round = model) with an arrow
// showing where the wind blows to and the average speed. For times after the last report
// it shows the latest report, faded, with its age.

import { compass } from "./data";
import type { ChartSeries, Station, StationsFile, Terrain } from "./types";

const HOUR = 3600e3;

export async function loadStations(): Promise<StationsFile> {
  const r = await fetch("data/stations.json", { cache: "no-cache" });
  if (!r.ok) throw new Error(`stations ${r.status}`);
  return r.json();
}

export interface ObsRef {
  /** Index of the report. */
  i: number;
  /** ms after the report, if t is past the last one; else 0. */
  stale: number;
}

/** The report for time t, or null. */
export function obsAt(st: Station, t: number): ObsRef | null {
  const n = st.times.length;
  if (!n) return null;
  let lo = 0, hi = n - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (st.times[m] < t) lo = m + 1; else hi = m; }
  const has = (i: number) => st.spd[i] != null || st.temp?.[i] != null || st.hs?.[i] != null;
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
  return `${Math.round(spd)} km/h${dir != null ? ` ${compass(dir)}` : ""}${gust != null ? `, gust ${Math.round(gust)}` : ""}`;
}

/** "5 h" or "3 d": how long before t the shown report is. */
export function fmtStale(ms: number): string {
  const h = Math.round(ms / HOUR);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/**
 * Snow-height change (cm) over the `hours` before report i: report i minus the report nearest to
 * `hours` earlier (either side, within 1.5 h, with a snow height). The nearest one, not the first
 * at or after the target, so an older or newer neighbour does not stand in for the endpoint.
 */
export function hsChange(st: Station, i: number, hours: number): number | null {
  const hs = st.hs;
  if (hs?.[i] == null) return null;
  const target = st.times[i] - hours * HOUR;
  let best = -1, bd = Infinity;
  for (let j = i - 1; j >= 0; j--) {
    const d = Math.abs(st.times[j] - target);
    if (st.times[j] < target - 1.5 * HOUR) break;
    if (hs[j] != null && d <= 1.5 * HOUR && d < bd) { bd = d; best = j; }
  }
  if (best < 0) return null;
  const d = hs[i]! - hs[best]!;
  return d > 80 || d < -40 ? null : d; // larger changes are sensor glitches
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
