// Loading and decoding everything the ingest writes under /data.
// Binary files are served gzip-encoded by nginx (gzip_static); the browser
// inflates them transparently, so fetch() hands us the raw bytes.

import { modelLabel } from "./models";
import type {
  Bracket, CloudSeries, DecodedTile, Grid, Manifest, MetSeries, ModelMeta, NormBounds, SlopeWind, Terrain,
  TerrainEncoding, TerrainMeta, Tile, TileInfo, WindSeries,
} from "./types";

const BASE = ((import.meta.env?.VITE_DATA_BASE as string | undefined) || "data").replace(/\/$/, "");
const R = 6378137;
export const HOUR = 3600e3;
export const MAX_GAP_H = 6; // interpolate between frames at most this far apart

export const toNormX = (x: number): number => (x + Math.PI * R) / (2 * Math.PI * R);
export const toNormY = (y: number): number => (Math.PI * R - y) / (2 * Math.PI * R);

/** Longitude/latitude to normalized mercator [x, y]. */
export const toNorm = (lng: number, lat: number): [number, number] => [
  (lng + 180) / 360,
  (Math.PI * R - R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / (2 * Math.PI * R),
];

/** Web mercator metres for a longitude / latitude. */
export const mercX = (lng: number): number => (R * lng * Math.PI) / 180;
export const mercY = (lat: number): number => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
export const lngOf = (x: number): number => ((x / R) * 180) / Math.PI;
export const latOf = (y: number): number => (Math.atan(Math.sinh(y / R)) * 180) / Math.PI;

/** "2026120712" (UTC) to ms. */
export function keyToMs(k: string): number {
  return Date.UTC(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6, 8), +k.slice(8, 10));
}

export async function bin(path: string): Promise<Uint8Array> {
  const r = await fetch(`${BASE}/${path}`, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** Fill in the sorted keys and times of each model. */
export function indexModels(m: Manifest): Manifest {
  for (const [k, mm] of Object.entries(m.models) as [string, ModelMeta][]) {
    mm.label = modelLabel(k, mm.label);
    mm.keys = Object.keys(mm.hours).sort();
    mm.times = mm.keys.map(keyToMs);
    mm.metKeys = Object.keys(mm.met || {}).sort();
    mm.metTimes = mm.metKeys.map(keyToMs);
    mm.metPrecipOk = mm.metKeys.map((k) => { const r = mm.met![k]; return !(r[1] === 0 && r.length < 3); });
    mm.cloudKeys = Object.keys(mm.cloud || {}).sort();
    mm.cloudTimes = mm.cloudKeys.map(keyToMs);
    mm.gustKeys = Object.keys(mm.gust || {}).sort();
    mm.gustTimes = mm.gustKeys.map(keyToMs);
  }
  return m;
}

export async function loadManifest(): Promise<Manifest> {
  const r = await fetch(`${BASE}/manifest.json`, { cache: "no-cache" });
  if (!r.ok) throw new Error(`manifest: HTTP ${r.status}`);
  return indexModels(await r.json());
}

// ---------------------------------------------------------------- terrain

/** Grid bounds in MapLibre's normalized mercator units [0,1]. */
export function normBounds(g: Grid): NormBounds {
  return [toNormX(g.xmin), toNormY(g.ymax), toNormX(g.xmax), toNormY(g.ymin)];
}

/** No DEM at a pixel of a decoded tile: the ingest writes de = dn = byte 0 there (length 1.41, never a real slope). */
export const isNoData = (rgba: Uint8Array, p: number): boolean => rgba[p * 4] === 0 && rgba[p * 4 + 1] === 0;

/** Decode one terrain tile: five delta-coded planes -> RGBA (de,dn,slope,hill) + elev. */
export function decodeTile(bytes: Uint8Array, w: number, h: number): DecodedTile {
  const n = w * h;
  if (bytes.length !== 5 * n) throw new Error(`terrain tile: ${bytes.length} bytes, want ${5 * n}`);
  const rgba = new Uint8Array(n * 4);
  const elev = new Uint8Array(n);
  for (let p = 0; p < 5; p++) {
    const off = p * n;
    for (let y = 0; y < h; y++) {
      let acc = 0;
      const row = off + y * w;
      for (let x = 0; x < w; x++) {
        acc = (acc + bytes[row + x]) & 255;
        if (p < 4) rgba[(y * w + x) * 4 + p] = acc;
        else elev[y * w + x] = acc;
      }
    }
  }
  let nodata = false;
  for (let i = 0; i < n && !nodata; i++) nodata = isNoData(rgba, i);
  return { rgba, elev, w, h, nodata };
}

const haveCache = new WeakMap<object, Uint8Array>();
/** Whether a level's tile (c, r) was written (tiles with no DEM at all aren't). */
export function tileExists(meta: TerrainMeta, level: string, c: number, r: number): boolean {
  const L = meta.levels[level];
  if (!L.have) return true;
  let bits = haveCache.get(L);
  if (!bits) {
    bits = Uint8Array.from(atob(L.have), (ch) => ch.charCodeAt(0));
    haveCache.set(L, bits);
  }
  const i = r * L.cols + c;
  return ((bits[i >> 3] >> (i & 7)) & 1) === 1;
}

export function tileInfo(meta: TerrainMeta, level: string, c: number, r: number): TileInfo {
  const L = meta.levels[level];
  const g = meta.grid;
  const dx = (g.xmax - g.xmin) / L.nx;
  const dy = (g.ymax - g.ymin) / L.ny;
  const w = Math.min(L.tile, L.nx - c * L.tile);
  const h = Math.min(L.tile, L.ny - r * L.tile);
  const xmin = g.xmin + c * L.tile * dx;
  const ymax = g.ymax - r * L.tile * dy;
  return {
    key: `${level}/${c}_${r}`, level, c, r, w, h,
    bounds: [toNormX(xmin), toNormY(ymax), toNormX(xmin + w * dx), toNormY(ymax - h * dy)],
  };
}

/** The tiles of a level that overlap a lng/lat box. */
export function tilesInBox(meta: TerrainMeta, level: string, west: number, south: number, east: number, north: number): TileInfo[] {
  const L = meta.levels[level];
  const g = meta.grid;
  const px = (L.tile * (g.xmax - g.xmin)) / L.nx, py = (L.tile * (g.ymax - g.ymin)) / L.ny;
  const c0 = Math.max(0, Math.floor((mercX(west) - g.xmin) / px));
  const c1 = Math.min(L.cols - 1, Math.floor((mercX(east) - g.xmin) / px));
  const r0 = Math.max(0, Math.floor((g.ymax - mercY(north)) / py));
  const r1 = Math.min(L.rows - 1, Math.floor((g.ymax - mercY(south)) / py));
  const out: TileInfo[] = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (tileExists(meta, level, c, r)) out.push(tileInfo(meta, level, c, r));
  return out;
}

const tileCache = new Map<string, Promise<Tile>>(); // LRU-ish; the overview (always drawn, pins sample it) stays
export function loadTile(meta: TerrainMeta, info: TileInfo): Promise<Tile> {
  const ck = `${meta.built ?? ""}|${info.key}`; // a rebuilt terrain is not the tile cached before it
  let p = tileCache.get(ck);
  if (!p) {
    p = bin(`terrain/${info.key}.bin`).then((bytes) => ({ ...info, ...decodeTile(bytes, info.w, info.h) }));
    p.catch(() => tileCache.delete(ck));
  } else {
    tileCache.delete(ck);
  }
  tileCache.set(ck, p);
  for (const k of tileCache.keys()) {
    if (tileCache.size <= 48) break;
    if (!k.startsWith(`${meta.built ?? ""}|${meta.order[0]}/`)) tileCache.delete(k);
  }
  return p;
}

/** The tile of a level that contains a normalized mercator point, or null. */
export function tileAt(meta: TerrainMeta, level: string, nx: number, ny: number): TileInfo | null {
  const L = meta.levels[level];
  const [x0, y0, x1, y1] = normBounds(meta.grid);
  if (nx < x0 || nx >= x1 || ny < y0 || ny >= y1) return null;
  const c = Math.floor((((nx - x0) / (x1 - x0)) * L.nx) / L.tile);
  const r = Math.floor((((ny - y0) / (y1 - y0)) * L.ny) / L.tile);
  return tileInfo(meta, level, Math.min(c, L.cols - 1), Math.min(r, L.rows - 1));
}

/** Terrain at a point from a level, by default the finest (loads the tile if needed); null outside the DEM. */
export async function terrainPoint(meta: TerrainMeta, nx: number, ny: number, level = meta.order[meta.order.length - 1]): Promise<Terrain | null> {
  const info = tileAt(meta, level, nx, ny);
  if (!info || !tileExists(meta, level, info.c, info.r)) return null;
  const tile = await loadTile(meta, info);
  return isNoData(tile.rgba, pixelOf(tile, nx, ny)) ? null : terrainAt(tile, meta.encoding, nx, ny);
}

/** Index of the pixel of a decoded tile nearest a normalized mercator point. */
function pixelOf(tile: Tile, nx: number, ny: number): number {
  const [x0, y0, x1, y1] = tile.bounds;
  const i = Math.min(tile.w - 1, Math.max(0, Math.floor(((nx - x0) / (x1 - x0)) * tile.w)));
  const j = Math.min(tile.h - 1, Math.max(0, Math.floor(((ny - y0) / (y1 - y0)) * tile.h)));
  return j * tile.w + i;
}

/** Terrain values at a normalized mercator point from a decoded tile (nearest pixel). */
export function terrainAt(tile: Tile, enc: TerrainEncoding, nx: number, ny: number): Terrain {
  const p = pixelOf(tile, nx, ny);
  const de = tile.rgba[p * 4] / 127.5 - 1;
  const dn = tile.rgba[p * 4 + 1] / 127.5 - 1;
  const l = Math.hypot(de, dn) || 1;
  return {
    de: de / l, dn: dn / l,
    slope: (tile.rgba[p * 4 + 2] / 255) * 90,
    elev: enc.elev_offset + tile.elev[p] * enc.elev_step,
  };
}

// ---------------------------------------------------------------- wind frames (loaded by lib/frames)

/** Which stored frames bracket time t for a model, or null if no data near t. */
export function bracket(mm: Pick<ModelMeta, "times" | "keys" | "hours">, t: number): Bracket | null {
  const ts = mm.times;
  if (!ts.length || t < ts[0] || t > ts[ts.length - 1]) return null;
  let lo = 0, hi = ts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) lo = mid; else hi = mid;
  }
  if (ts[lo] === t) return { a: mm.keys[lo], b: mm.keys[lo], f: 0, run: mm.hours[mm.keys[lo]] };
  if (ts[hi] === t) return { a: mm.keys[hi], b: mm.keys[hi], f: 0, run: mm.hours[mm.keys[hi]] };
  if (ts[hi] - ts[lo] > MAX_GAP_H * HOUR) return null;
  return { a: mm.keys[lo], b: mm.keys[hi], f: (t - ts[lo]) / (ts[hi] - ts[lo]), run: mm.hours[mm.keys[lo]] };
}

/** The stored hour of a model at or before t (within MAX_GAP_H), or null. */
export function bracketNearestBefore(mm: Pick<ModelMeta, "times" | "keys">, t: number): string | null {
  let best: string | null = null;
  mm.times.forEach((tt, i) => { if (tt <= t && t - tt <= MAX_GAP_H * HOUR) best = mm.keys[i]; });
  return best;
}

// ---------------------------------------------------------------- point series

/** Bilinear cell position of a normalized mercator point on the wind grid. */
export function cellPos(g: Grid, nx: number, ny: number): { cx: number; cy: number; wx: number; wy: number } {
  const [x0, y0, x1, y1] = normBounds(g);
  const fx = ((nx - x0) / (x1 - x0)) * g.nx - 0.5;
  const fy = ((ny - y0) / (y1 - y0)) * g.ny - 0.5;
  const cx = Math.max(0, Math.min(g.nx - 2, Math.floor(fx)));
  const cy = Math.max(0, Math.min(g.ny - 2, Math.floor(fy)));
  return { cx, cy, wx: Math.min(1, Math.max(0, fx - cx)), wy: Math.min(1, Math.max(0, fy - cy)) };
}

// ---------------------------------------------------------------- the files behind a point
// Every reader of series/ and met/ goes through here: the point view, its weather, the pins and the outlook share what
// is loaded, and a failed file is one failure for all of them.

/** How long to wait before reading a file again after it has failed this many times. */
export const retryAfter = (failures: number): number => [30e3, 60e3][failures - 1] ?? 120e3;
/** The wait after a second failure. */
export const RETRY_AFTER_MS = retryAfter(2);
/**
 * Bytes of files kept, the least recently asked for going first: the hard limit on what this holds. What an open view
 * is showing (holdSpot) is never dropped, and is far smaller. Failed reads hold no bytes and don't count.
 */
const KEEP_BYTES = 64e6;
/** Records kept, failed reads included, so that a long visit offline doesn't pile them up. */
const KEEP_RECORDS = 5000;
interface Kept { p: Promise<Uint8Array>; failures: number; failedAt: number | null; bytes: number }
const files = new Map<string, Kept>();
let total = 0;
const holds = new Set<(key: string) => boolean>();
let stale: () => void = () => {};
/** The manifests and rounds of reading a new manifest has been asked for. */
const asked = new Set<string>();

/**
 * `f` is called when a file has another length than the manifest says (the data changed under us): once per manifest
 * and round of reading, however many files say so.
 */
export const onStaleFile = (f: () => void): void => { stale = f; };

function drop(key: string): void {
  total -= files.get(key)?.bytes ?? 0;
  files.delete(key);
}
/** Forget every file (tests: what a file holds changes only with its manifest). */
export const clearFiles = (): void => { files.clear(); asked.clear(); total = 0; };
/** Read this one again at the next asking, without waiting. */
export const forgetFile = (updated: string, path: string): void => drop(`${updated}|${path}`);

/**
 * Keep the files of one spot under this manifest, and the model heights, for as long as a view shows them; call the
 * result to let go.
 */
export function holdSpot(manifest: Manifest, nx: number, ny: number): () => void {
  const B = manifest.series_block, { cx, cy } = cellPos(manifest.grid, nx, ny);
  const blocks = new Set([cx, cx + 1].flatMap((x) => [cy, cy + 1].map((y) => `${Math.floor(x / B)}_${Math.floor(y / B)}`)));
  const held = (key: string): boolean => {
    const [updated, path] = key.split("|") as [string, string];
    if (updated === "") return true; // the ground height, the same file for every manifest
    const block = /^series\/[^/]+\/[gmc]?(\d+_\d+)\.bin$/.exec(path)?.[1];
    return updated === manifest.updated && !!block && blocks.has(block);
  };
  holds.add(held);
  return () => { holds.delete(held); };
}

function trim(): void {
  for (const [key, kept] of files) {
    if (total <= KEEP_BYTES) return;
    if (kept.bytes && ![...holds].some((held) => held(key))) drop(key);
  }
}

/**
 * A data file of `length` bytes under the manifest stamped `updated`: read once and kept. After a failure (a wrong
 * length is one) askings get that failure until retryAfter has passed, and only then is it read again.
 */
export function file(updated: string, path: string, length: number): Promise<Uint8Array> {
  const k = `${updated}|${path}`, old = files.get(k);
  if (old && (old.failedAt == null || Date.now() - old.failedAt < retryAfter(old.failures))) {
    files.delete(k);
    files.set(k, old);
    return old.p;
  }
  const kept: Kept = { p: undefined as unknown as Promise<Uint8Array>, failures: old?.failures ?? 0, failedAt: null, bytes: 0 };
  kept.p = bin(path).then((b) => {
    if (b.length === length) return b;
    const round = `${updated}|${kept.failures}`;
    if (!asked.has(round)) { asked.add(round); stale(); }
    throw new Error("stale");
  });
  kept.p.then((b) => {
    if (files.get(k) !== kept) return;
    total += (kept.bytes = b.length);
    trim();
  }, () => { kept.failures++; kept.failedAt = Date.now(); });
  drop(k);
  if (files.size >= KEEP_RECORDS) {
    for (const [key, x] of files) if (x.failedAt != null) { drop(key); break; }
  }
  files.set(k, kept);
  return kept.p;
}

/** What the ingest writes in every plane of a wind or weather hour whose file is missing or damaged. Never a value. */
const DAMAGED = -32768;
/** Whether hour t has no real wind ("") or weather ("m") in any of the cells around a point: it is left out. */
export const damagedHour = (cells: ((t: number, k: number) => number | undefined)[], prefix: string, t: number, n: number): boolean =>
  (prefix === "" || prefix === "m") && cells.some((c) => Array.from({ length: n }, (_, k) => c(t, k)).includes(DAMAGED));

/**
 * n-channel (default 4) int16 time series at a point from series/{model}/{prefix}{bx}_{by}.bin. `at` holds the
 * indices of the hours the channels have values for: all of them but the damaged ones.
 */
async function blockSeries(manifest: Manifest, model: string, nx: number, ny: number, prefix: string, T: number, n = 4): Promise<{ ch: number[][]; at: number[] }> {
  const g = manifest.grid;
  const B = manifest.series_block;
  const { cx, cy, wx, wy } = cellPos(g, nx, ny);
  const cell = async (x: number, y: number) => {
    const id = `${prefix}${Math.floor(x / B)}_${Math.floor(y / B)}`;
    const b = await file(manifest.updated, `series/${model}/${id}.bin`, T * B * B * n * 2);
    const a = new Int16Array(b.buffer, b.byteOffset, b.length / 2);
    const lx = x % B, ly = y % B;
    return (t: number, k: number) => a[((t * B + ly) * B + lx) * n + k];
  };
  const [c00, c10, c01, c11] = await Promise.all([
    cell(cx, cy), cell(cx + 1, cy), cell(cx, cy + 1), cell(cx + 1, cy + 1),
  ]);
  const out: number[][] = Array.from({ length: n }, () => []);
  const at: number[] = [];
  for (let t = 0; t < T; t++) {
    if (damagedHour([c00, c10, c01, c11], prefix, t, n)) continue;
    at.push(t);
    for (let k = 0; k < n; k++) {
      if (prefix === "g" && Math.min(c00(t, k), c10(t, k), c01(t, k), c11(t, k)) < 0) { out[k].push(-1); continue; }
      out[k].push((c00(t, k) * (1 - wx) + c10(t, k) * wx) * (1 - wy) + (c01(t, k) * (1 - wx) + c11(t, k) * wx) * wy);
    }
  }
  return { ch: out, at };
}

/** Bilinear wind series at a normalized mercator point (m/s). */
export async function seriesAt(manifest: Manifest, model: string, nx: number, ny: number): Promise<WindSeries> {
  const mm = manifest.models[model];
  const s = 1 / manifest.wind_scale;
  const { ch: [u10, v10, u700, v700], at } = await blockSeries(manifest, model, nx, ny, "", mm.keys.length);
  const sc = (a: number[]) => a.map((v) => v * s);
  return { times: at.map((i) => mm.times[i]), u10: sc(u10), v10: sc(v10), u700: sc(u700), v700: sc(v700) };
}

/** Model ground height (m) at a point, from met/{model}/hgt.bin. The ground doesn't change with a new run. */
export async function modelHeightAt(manifest: Manifest, model: string, nx: number, ny: number): Promise<number> {
  const g = manifest.grid;
  const b = await file("", `met/${model}/hgt.bin`, g.nx * g.ny * 2);
  const a = new Int16Array(b.buffer, b.byteOffset, b.length / 2);
  const { cx, cy, wx, wy } = cellPos(g, nx, ny);
  const z = (x: number, y: number) => a[y * g.nx + x];
  return (z(cx, cy) * (1 - wx) + z(cx + 1, cy) * wx) * (1 - wy) + (z(cx, cy + 1) * (1 - wx) + z(cx + 1, cy + 1) * wx) * wy;
}

/** Weather at a point: temperatures (°C), 700 hPa height, precipitation rate, model ground height. */
export async function metSeriesAt(manifest: Manifest, model: string, nx: number, ny: number): Promise<MetSeries | null> {
  const mm = manifest.models[model];
  if (!mm.metKeys?.length) return null;
  const [{ ch: [t2, t700, z700, pr], at }, hgt] = await Promise.all([
    blockSeries(manifest, model, nx, ny, "m", mm.metKeys.length),
    modelHeightAt(manifest, model, nx, ny),
  ]);
  return {
    times: at.map((i) => mm.metTimes[i]), hgt, z700, precipOk: mm.metPrecipOk && at.map((i) => mm.metPrecipOk[i]),
    t2: t2.map((v) => v / 100), t700: t700.map((v) => v / 100), prate: pr.map((v) => Math.max(0, v / 100)),
  };
}

/** Cloud channels: -1 marks a layer the model doesn't publish (or hours before it existed). */
export function cloudChannels(ch: number[][]): ((number | null)[] | null)[] {
  return ch.map((a) => (a.every((v) => v < 0) ? null : a.map((v) => (v < 0 ? null : Math.min(100, v)))));
}

/** Cloud cover at a point, %; a layer is null if the model doesn't publish it. */
export async function cloudSeriesAt(manifest: Manifest, model: string, nx: number, ny: number): Promise<CloudSeries | null> {
  const mm = manifest.models[model];
  if (!mm.cloudKeys?.length) return null;
  const { ch } = await blockSeries(manifest, model, nx, ny, "c", mm.cloudKeys.length);
  const [total, low, mid, high] = cloudChannels(ch);
  return { times: mm.cloudTimes, total, low, mid, high };
}

/** 10 m gust at a point, km/h, null where the model has no gust for an hour. */
export async function gustSeriesAt(manifest: Manifest, model: string, nx: number, ny: number): Promise<{ times: number[]; gust: (number | null)[] } | null> {
  const mm = manifest.models[model];
  if (!mm.gustKeys?.length) return null;
  const { ch: [g] } = await blockSeries(manifest, model, nx, ny, "g", mm.gustKeys.length, 1);
  const k = 3.6 / manifest.wind_scale;
  return { times: mm.gustTimes, gust: g.map((v) => (v < 0 ? null : v * k)) };
}

/** Wind level: 0 = 10 m, 1 = 700 hPa, 2 = blend by elevation, 3 = fitted to the stations (lib/calib). */
export type Level = 0 | 1 | 2 | 3;

/**
 * Blend weight of 700 hPa wind for an elevation (matches the shader's smoothstep). blend is
 * [lo, hi] or, for the fitted level, [lo, hi, max share, scale] (the scale is applied by the caller).
 */
export function blendWeight(level: Level, elev: number, blend: readonly number[]): number {
  if (level === 0) return 0;
  if (level === 1) return 1;
  const k = Math.min(1, Math.max(0, (elev - blend[0]) / (blend[1] - blend[0])));
  return (blend[2] ?? 1) * k * k * (3 - 2 * k);
}

/**
 * Wind relative to a slope, in km/h, from [u10, v10, u700, v700] (m/s) and the 700 hPa weight w.
 *  up:    + blowing uphill, - downhill
 *  cross: + crossing from your left as you face uphill, - from your right
 */
export function slopeWind(uv: readonly number[], w: number, t: Pick<Terrain, "de" | "dn"> | null): SlopeWind {
  const u = (uv[0] * (1 - w) + uv[2] * w) * 3.6;
  const v = (uv[1] * (1 - w) + uv[3] * w) * 3.6;
  return {
    u, v,
    speed: Math.hypot(u, v),
    from: ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360,
    up: t ? -(u * t.de + v * t.dn) : 0,
    cross: t ? -u * t.dn + v * t.de : 0,
  };
}

const POINTS16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
/** 16-point compass name for a direction in degrees. */
export const compass = (deg: number): string => POINTS16[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

/** Downhill direction (degrees) of a terrain sample. */
export const aspectOf = (t: Pick<Terrain, "de" | "dn">): number => (Math.atan2(t.de, t.dn) * 180) / Math.PI;

/** "NE-facing", or "flat" below 2°. */
export const facing = (t: Terrain): string => (t.slope < 2 ? "flat" : `${compass(aspectOf(t))}-facing`);

/** Every hour from the earliest to the latest time of any model. */
export function hourlyTimes(manifest: Manifest | null): number[] {
  if (!manifest) return [];
  const all = Object.values(manifest.models).flatMap((m) => m.times);
  if (!all.length) return [];
  const t0 = Math.min(...all), t1 = Math.max(...all);
  const out: number[] = [];
  for (let t = t0; t <= t1; t += HOUR) out.push(t);
  return out;
}

/** t clamped to the first and last of times (unchanged if times is empty). */
export const clampTime = (times: readonly number[], t: number): number =>
  times.length ? Math.min(times[times.length - 1], Math.max(times[0], t)) : t;
