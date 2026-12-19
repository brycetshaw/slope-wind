// Each pin's terrain at 30 m, the values the point view shows (terrainPoint at the finest level), at any zoom
// and without loading 30 m tiles for every pin (~22 MB). Terrain hardly changes, so what is found is kept in
// localStorage, keyed by the pin's coordinates and the terrain's version. Where to look, in order:
//   1. localStorage;
//   2. the ingest's file (data/pinterrain.json, one small file for all pins, written with the same pixel and
//      decoding; absent on an older server: a 404 is fine);
//   3. terrainPoint at 30 m for that pin alone (a pin just added, or no file yet).
// null is a pin with no DEM (outside the area); a pin not in a map is not known yet.

import { bin, terrainPoint, toNorm } from "./data";
import type { Pin, Terrain, TerrainMeta } from "./types";

export const STORE_KEY = "sw.pinterrain";
/** Never keep more than this many pins, whatever the list says. */
const MAX_KEPT = 500;

export type PinTerrain = Terrain | null;

/** The terrain's version: when it was built (meta.json's "built", in the manifest), else a short hash of its description. */
export function terrainVersion(meta: TerrainMeta): string {
  if (meta.built) return meta.built;
  const s = JSON.stringify([meta.grid, meta.encoding, meta.order.map((l) => [l, meta.levels[l].nx, meta.levels[l].ny])]);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
  return `h${h.toString(36)}`;
}

/** What identifies a pin's terrain: its coordinates (a moved pin is a new key). */
export const pinKey = (p: Pick<Pin, "lng" | "lat">): string => `${p.lng},${p.lat}`;

const isTerrain = (t: unknown): t is Terrain => {
  const o = t as Terrain | null;
  return !!o && [o.de, o.dn, o.slope, o.elev].every((x) => typeof x === "number" && Number.isFinite(x));
};

/** The kept terrain for this version (empty if there is none, it is of another version, corrupt, or storage is blocked). */
export function readKept(version: string, storage: Pick<Storage, "getItem"> | null = safeStorage()): Map<string, PinTerrain> {
  const out = new Map<string, PinTerrain>();
  try {
    const raw = storage?.getItem(STORE_KEY);
    const o = raw ? JSON.parse(raw) : null;
    if (o?.v !== version || !o.pins || typeof o.pins !== "object") return out;
    for (const [k, t] of Object.entries(o.pins)) if (t === null || isTerrain(t)) out.set(k, t as PinTerrain);
  } catch { /* corrupt or blocked: nothing is kept */ }
  return out;
}

/** Keep the terrain of these pins (and only these: pins that are gone are dropped). A full or blocked store is ignored. */
export function writeKept(version: string, found: ReadonlyMap<string, PinTerrain>, pins: readonly Pin[], storage: Pick<Storage, "setItem"> | null = safeStorage()): void {
  const keep: Record<string, PinTerrain> = {};
  for (const p of pins) {
    const t = found.get(pinKey(p));
    if (t !== undefined && Object.keys(keep).length < MAX_KEPT) keep[pinKey(p)] = t;
  }
  try { storage?.setItem(STORE_KEY, JSON.stringify({ v: version, pins: keep })); } catch { /* full or blocked */ }
}

function safeStorage(): Storage | null {
  try { return localStorage; } catch { return null; }
}

export interface PinFile {
  version: string;
  pins: Record<string, (Terrain & { lng: number; lat: number }) | null>;
}

/** The ingest's file, or null if it is missing, unreadable or of another terrain version. Never throws. */
export async function loadPinFile(version: string): Promise<PinFile | null> {
  try {
    const f = JSON.parse(new TextDecoder().decode(await bin("pinterrain.json"))) as PinFile;
    return f?.version === version && f.pins && typeof f.pins === "object" ? f : null;
  } catch {
    return null; // a 404 (older server), offline, or not JSON: the 30 m fallback
  }
}

/** What the file says about a pin: its terrain, null (no DEM), or undefined (not in the file, or the pin moved). */
export function fromFile(file: PinFile | null, p: Pick<Pin, "id" | "lng" | "lat">): PinTerrain | undefined {
  const e = file?.pins[p.id];
  if (e === null) return null;
  if (!e || e.lng !== p.lng || e.lat !== p.lat || !isTerrain(e)) return undefined;
  return { de: e.de, dn: e.dn, slope: e.slope, elev: e.elev };
}

/** The 30 m terrain of each pin by its own tile read; one that fails is left out (not blanked, not kept: tried again later). */
export async function fetchPins(meta: TerrainMeta, pins: readonly Pin[]): Promise<Map<string, PinTerrain>> {
  const got = await Promise.all(pins.map(async (p) => {
    try {
      const [nx, ny] = toNorm(p.lng, p.lat);
      return [pinKey(p), await terrainPoint(meta, nx, ny)] as const;
    } catch {
      return null;
    }
  }));
  return new Map(got.filter((g) => g !== null));
}
