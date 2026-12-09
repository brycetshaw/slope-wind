// Loading the hourly grids the map draws (wind, snow transport) tile by tile. What to load is a Need:
// the view's plan (tiles in view plus a margin, or the overview) and the full-resolution tiles under
// the points whose values are shown (the opened point, pins), so a point anywhere still reads the
// 2 km grid, not the overview. Raw int16 parts are kept in an LRU cache keyed by model, hour and tile.

import { HOUR, bin, bracket, bracketNearestBefore, keyToMs } from "./data";
import { blendPatch, overviewGrid, rectOf, toPatch, type Field, type Patch, type Plan, type TileSpec } from "./tiles";
import type { Bracket, Grid, Manifest } from "./types";

/** What a frame should hold: the view's plan, plus full-resolution tiles under points. */
export interface Need {
  view: Plan;
  /** Tile ids under the points (none without tiles in the manifest: "full" covers them). */
  points: string[];
}

/** A stable string for a Need (query keys). */
export const needKey = (n: Need): string => `${n.view.ids.join(",")}|${n.points.join(",")}`;

/** A grid at one time: `view` is what the map draws, `fine` the full-resolution tiles (the view's, unless it's the overview, and the points'). */
export interface Frame {
  view: Field;
  fine: Field;
}

export type WindFrame = Bracket & Frame;

export interface SnowFrame {
  key: string;
  /** [q10x, q10y, q700x, q700y], transport over the last 24 h. */
  win: Frame;
  /** The same for the week before. */
  prior: Frame;
}

const CAP = 600; // raw parts: ≤ 64 × 64 × 8 × 2 bytes each
const parts = new Map<string, Promise<Int16Array>>();

/** One raw part, "full" (the whole-grid file), "o" (overview) or "tx_ty"; ver changes when the file's content does. */
export function loadPart(kind: string, model: string, key: string, ver: string, id: string): Promise<Int16Array> {
  const cid = `${kind}/${model}/${key}/${id}@${ver}`;
  let p = parts.get(cid);
  if (p) {
    parts.delete(cid); // most recently used goes last
  } else {
    const path = id === "full" ? `${kind}/${model}/${key}.bin` : `${kind}/${model}/${key}/${id}.bin`;
    p = bin(path).then((b) => new Int16Array(b.buffer, b.byteOffset, b.byteLength / 2));
    p.catch(() => parts.delete(cid));
  }
  parts.set(cid, p);
  while (parts.size > CAP) parts.delete(parts.keys().next().value!);
  return p;
}

/** Every part a need asks for: the view's, then the points' not already in it. */
const allIds = (n: Need): string[] => [...new Set([...n.view.ids, ...n.points])];

/** Split loaded patches into the view and the full-resolution field. */
function frameOf(grid: Grid, spec: TileSpec | undefined, n: number, need: Need, got: Map<string, Patch>): Frame {
  const fine: Field = { grid, n, patches: [...got].filter(([id]) => id !== "o").map(([, p]) => p) };
  if (!need.view.overview) return { view: fine, fine };
  const o = got.get("o");
  return { view: { grid: overviewGrid(grid, spec!), n, patches: o ? [o] : [] }, fine };
}

/** Load ids, each through make; a part that fails to load is left out (its cells draw transparent). */
async function gather(ids: string[], make: (id: string) => Promise<Patch>): Promise<Map<string, Patch>> {
  const got = await Promise.all(ids.map((id) => make(id).catch(() => null)));
  return new Map(ids.flatMap((id, i) => (got[i] ? [[id, got[i]!] as const] : [])));
}

/** The run an hour came from: its files change when a newer run replaces it. */
const runOf = (m: Manifest, model: string, key: string) => m.models[model]?.hours[key]?.[0] ?? "";

/** Wind (m/s, [u10, v10, u700, v700]) of a model at time t, interpolated between stored hours, or null. */
export async function windAt(manifest: Manifest, model: string, t: number, need: Need): Promise<WindFrame | null> {
  const mm = manifest.models[model];
  const br = mm && bracket(mm, t);
  if (!br) return null;
  const g = manifest.grid, spec = manifest.tiles;
  const got = await gather(allIds(need), async (id) => {
    const r = rectOf(g, spec, id);
    const [A, B] = await Promise.all([
      loadPart("wind", model, br.a, runOf(manifest, model, br.a), id),
      loadPart("wind", model, br.b, runOf(manifest, model, br.b), id),
    ]);
    return blendPatch(r, A, B, br.f, manifest.wind_scale);
  });
  return { ...br, ...frameOf(g, spec, 4, need, got) };
}

/** Snow transport of a model at the stored hour at or before t, or null. */
export async function snowAt(manifest: Manifest, model: string, t: number, need: Need): Promise<SnowFrame | null> {
  const mm = manifest.models[model];
  if (!mm?.snow) return null;
  const key = bracketNearestBefore(mm, t);
  if (!key) return null;
  const g = manifest.grid, spec = manifest.tiles, scale = manifest.snow_scale || 100;
  const raw = new Map<string, Int16Array>();
  const ids = allIds(need);
  await Promise.all(ids.map((id) => loadPart("snow", model, key, manifest.updated, id).then((a) => raw.set(id, a), () => {})));
  const half = (ch0: number) => {
    const got = new Map<string, Patch>();
    for (const id of ids) {
      const a = raw.get(id);
      if (a) got.set(id, toPatch(rectOf(g, spec, id), a, 8, scale, ch0, 4));
    }
    return frameOf(g, spec, 4, need, got);
  };
  return { key, win: half(0), prior: half(4) };
}

/** Warm the cache for the hours around t (nearest first), only the parts in view (no margin), a few at a time. */
export async function prefetch(manifest: Manifest, model: string, t: number, view: Plan, signal?: AbortSignal, windowH = 24): Promise<void> {
  const mm = manifest.models[model];
  if (!mm) return;
  const queue = mm.keys
    .filter((k) => Math.abs(keyToMs(k) - t) <= windowH * HOUR)
    .sort((a, b) => Math.abs(keyToMs(a) - t) - Math.abs(keyToMs(b) - t))
    .flatMap((k) => (view.visible ?? view.ids).map((id) => [k, id] as const));
  const worker = async () => {
    while (queue.length && !signal?.aborted) {
      const [k, id] = queue.shift()!;
      try { await loadPart("wind", model, k, runOf(manifest, model, k), id); } catch { /* skip */ }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}
