// Loading and decoding everything the ingest writes under /data.
// Binary files are served gzip-encoded by nginx (gzip_static); the browser
// inflates them transparently, so fetch() hands us the raw bytes.

const BASE = (import.meta.env.VITE_DATA_BASE || "data").replace(/\/$/, "");
const R = 6378137;
export const HOUR = 3600e3;
export const MAX_GAP_H = 6; // interpolate between frames at most this far apart

export const toNormX = (x) => (x + Math.PI * R) / (2 * Math.PI * R);
export const toNormY = (y) => (Math.PI * R - y) / (2 * Math.PI * R);

export function keyToMs(k) {
  return Date.UTC(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6, 8), +k.slice(8, 10));
}

async function bin(path) {
  const r = await fetch(`${BASE}/${path}`, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

export async function loadManifest() {
  const r = await fetch(`${BASE}/manifest.json`, { cache: "no-cache" });
  if (!r.ok) throw new Error(`manifest: HTTP ${r.status}`);
  const m = await r.json();
  for (const mm of Object.values(m.models)) {
    mm.keys = Object.keys(mm.hours).sort();
    mm.times = mm.keys.map(keyToMs);
  }
  return m;
}

// ---------------------------------------------------------------- terrain

/** Grid bounds in MapLibre's normalized mercator units [0,1]. */
export function normBounds(g) {
  return [toNormX(g.xmin), toNormY(g.ymax), toNormX(g.xmax), toNormY(g.ymin)];
}

/** Decode one terrain tile: five delta-coded planes -> RGBA (de,dn,slope,hill) + elev. */
export function decodeTile(bytes, w, h) {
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
  return { rgba, elev, w, h };
}

export function tileInfo(meta, level, c, r) {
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

export async function loadTile(meta, info) {
  const bytes = await bin(`terrain/${info.key}.bin`);
  return { ...info, ...decodeTile(bytes, info.w, info.h) };
}

/** Terrain values at a normalized mercator point from a decoded tile (nearest pixel). */
export function terrainAt(tile, enc, nx, ny) {
  const [x0, y0, x1, y1] = tile.bounds;
  const i = Math.min(tile.w - 1, Math.max(0, Math.floor(((nx - x0) / (x1 - x0)) * tile.w)));
  const j = Math.min(tile.h - 1, Math.max(0, Math.floor(((ny - y0) / (y1 - y0)) * tile.h)));
  const p = j * tile.w + i;
  let de = tile.rgba[p * 4] / 127.5 - 1;
  let dn = tile.rgba[p * 4 + 1] / 127.5 - 1;
  const l = Math.hypot(de, dn) || 1;
  return {
    de: de / l, dn: dn / l,
    slope: (tile.rgba[p * 4 + 2] / 255) * 90,
    elev: enc.elev_offset + tile.elev[p] * enc.elev_step,
  };
}

// ---------------------------------------------------------------- wind frames

const frameCache = new Map(); // "model/key" -> Promise<Int16Array>

export function loadFrame(model, key) {
  const id = `${model}/${key}`;
  if (!frameCache.has(id)) {
    const p = bin(`wind/${model}/${key}.bin`).then((b) => new Int16Array(b.buffer, b.byteOffset, b.byteLength / 2));
    p.catch(() => frameCache.delete(id));
    frameCache.set(id, p);
    if (frameCache.size > 600) frameCache.delete(frameCache.keys().next().value);
  }
  return frameCache.get(id);
}

/** Which stored frames bracket time t for a model: {a, b, f} or null if no data near t. */
export function bracket(mm, t) {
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

/** Float32 [ny][nx][u10,v10,u700,v700] in m/s for model at time t, or null. */
export async function windAt(manifest, model, t) {
  const mm = manifest.models[model];
  const br = mm && bracket(mm, t);
  if (!br) return null;
  const [A, B] = await Promise.all([loadFrame(model, br.a), loadFrame(model, br.b)]);
  const s = 1 / manifest.wind_scale;
  const out = new Float32Array(A.length);
  const f = br.f;
  for (let i = 0; i < A.length; i++) out[i] = (A[i] * (1 - f) + B[i] * f) * s;
  return { data: out, ...br };
}

/** Warm the cache for every hour of a model, nearest-to-t first, a few at a time. */
export async function prefetch(manifest, model, t, signal) {
  const mm = manifest.models[model];
  if (!mm) return;
  const keys = [...mm.keys].sort((a, b) => Math.abs(keyToMs(a) - t) - Math.abs(keyToMs(b) - t));
  const queue = keys.slice();
  const worker = async () => {
    while (queue.length && !signal?.aborted) {
      try { await loadFrame(model, queue.shift()); } catch { /* skip */ }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

// ---------------------------------------------------------------- point series

/** Bilinear wind series at a normalized mercator point: {times, u10,v10,u700,v700} (m/s). */
export async function seriesAt(manifest, model, nx, ny) {
  const g = manifest.grid;
  const mm = manifest.models[model];
  const B = manifest.series_block;
  const [x0, y0, x1, y1] = normBounds(g);
  const fx = ((nx - x0) / (x1 - x0)) * g.nx - 0.5;
  const fy = ((ny - y0) / (y1 - y0)) * g.ny - 0.5;
  const cx = Math.max(0, Math.min(g.nx - 2, Math.floor(fx)));
  const cy = Math.max(0, Math.min(g.ny - 2, Math.floor(fy)));
  const wx = Math.min(1, Math.max(0, fx - cx));
  const wy = Math.min(1, Math.max(0, fy - cy));
  const T = mm.keys.length;
  const blocks = new Map();
  const cell = async (x, y) => {
    const id = `${Math.floor(x / B)}_${Math.floor(y / B)}`;
    if (!blocks.has(id)) blocks.set(id, bin(`series/${model}/${id}.bin`));
    const b = await blocks.get(id);
    if (b.length !== T * B * B * 8) throw new Error("stale");
    const a = new Int16Array(b.buffer, b.byteOffset, b.length / 2);
    const lx = x % B, ly = y % B;
    return (t, k) => a[((t * B + ly) * B + lx) * 4 + k];
  };
  const [c00, c10, c01, c11] = await Promise.all([
    cell(cx, cy), cell(cx + 1, cy), cell(cx, cy + 1), cell(cx + 1, cy + 1),
  ]);
  const s = 1 / manifest.wind_scale;
  const out = { times: mm.times, u10: [], v10: [], u700: [], v700: [] };
  const comps = ["u10", "v10", "u700", "v700"];
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 4; k++) {
      const v = (c00(t, k) * (1 - wx) + c10(t, k) * wx) * (1 - wy) + (c01(t, k) * (1 - wx) + c11(t, k) * wx) * wy;
      out[comps[k]].push(v * s);
    }
  }
  return out;
}
