// Wind-transported snow at a slope (an indicator, not an avalanche forecast). The ingest stores, per
// hour, where snow was blown over the last 24 h and over the week before (vectors, see
// ingest/slopewind/snow.py); here and in the map shader each slope is classed by how that transport
// meets its downslope direction. Keep the thresholds in step with layer.ts.

import { bracketNearestBefore } from "./data";
import type { FitUse } from "./calib";
import { mapWind, type Choice } from "./pipeline";
import type { Manifest, Terrain } from "./types";

/** cos 45°: transport within 45° of downslope = lee (loading); within 45° of upslope = windward. */
export const LEE_COS = Math.SQRT1_2;
/** Steeper than this counts (avalanche terrain starts around 25-30°, wind slabs form on lesser slopes too). */
export const SNOW_MIN_SLOPE = 15;
/** Transport at full colour on the map, in units (1 = one hour of 50 km/h wind over loose snow). */
export const SNOW_FULL = 8;
/** Prior-week transport needed before a reversal counts. */
export const PRIOR_MIN = 1;

export type SnowKind = "loading" | "cross-loading" | "scouring" | "flat" | "none";

export interface SnowHere {
  kind: SnowKind;
  amount: number;
  strength: "none" | "little" | "light" | "moderate" | "strong";
  /** Loaded now from a direction that scoured it over the week before. */
  reverse: boolean;
  /** Where the snow is going (degrees, the direction it blows to). */
  toward: number | null;
}

const strength = (m: number): SnowHere["strength"] =>
  m < 0.1 ? "none" : m < 0.5 ? "little" : m < 2 ? "light" : m < 6 ? "moderate" : "strong";

/**
 * Class a slope from transport vectors (east, north) over the last 24 h and the week before.
 * Terrain's (de, dn) is the downslope unit vector.
 */
export function classify(q: [number, number], prior: [number, number], t: Pick<Terrain, "de" | "dn" | "slope">): SnowHere {
  const m = Math.hypot(q[0], q[1]);
  const toward = m > 0 ? ((Math.atan2(q[0], q[1]) * 180) / Math.PI + 360) % 360 : null;
  const base = { amount: m, strength: strength(m), reverse: false, toward };
  if (t.slope < SNOW_MIN_SLOPE) return { ...base, kind: "flat" };
  if (m < 0.1) return { ...base, kind: "none" };
  const c = (q[0] * t.de + q[1] * t.dn) / m;
  const kind: SnowKind = c > LEE_COS ? "loading" : c < -LEE_COS ? "scouring" : "cross-loading";
  const mp = Math.hypot(prior[0], prior[1]);
  const reverse = kind === "loading" && m >= 0.5 && mp >= PRIOR_MIN && (prior[0] * t.de + prior[1] * t.dn) / mp < -0.3;
  return { ...base, kind, reverse };
}

/** One line for the point panel. */
export function snowText(h: SnowHere | null): string | null {
  if (!h) return null;
  if (h.kind === "flat") return `Snow transport, last 24 h: ${h.strength}; slope under ${SNOW_MIN_SLOPE}°`;
  if (h.kind === "none") return "Snow transport, last 24 h: none to speak of";
  const what = { loading: "loading (lee side)", "cross-loading": "cross-loading (wind along the slope)", scouring: "scouring (windward)" }[h.kind];
  return `Snow transport, last 24 h: ${h.strength} ${what}${h.reverse ? " · reverse loading: scoured the week before" : ""}`;
}

export interface SnowFrame {
  key: string;
  /** Float32 [ny][nx][q10x, q10y, q700x, q700y], last 24 h. */
  win: Float32Array;
  /** The same for the week before. */
  prior: Float32Array;
}

const cache = new Map<string, Promise<SnowFrame>>();

/** Snow transport frames of a model at the stored hour at or before t, or null. */
export async function snowAt(manifest: Manifest, model: string, t: number, load: (path: string) => Promise<Uint8Array>): Promise<SnowFrame | null> {
  const mm = manifest.models[model];
  if (!mm?.snow) return null;
  const key = bracketNearestBefore(mm, t);
  if (!key) return null;
  const id = `${manifest.updated}|${model}/${key}`;
  let p = cache.get(id);
  if (!p) {
    p = load(`snow/${model}/${key}.bin`).then((b) => {
      const a = new Int16Array(b.buffer, b.byteOffset, b.byteLength / 2);
      const n = a.length / 8, s = 1 / (manifest.snow_scale || 100);
      const win = new Float32Array(n * 4), prior = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) for (let k = 0; k < 4; k++) {
        win[i * 4 + k] = a[i * 8 + k] * s;
        prior[i * 4 + k] = a[i * 8 + 4 + k] * s;
      }
      return { key, win, prior };
    });
    p.catch(() => cache.delete(id));
    cache.set(id, p);
    if (cache.size > 48) cache.delete(cache.keys().next().value!);
  }
  return p;
}

/** The (east, north) transport vector at an elevation from a 4-channel sample, mixed between heights
 * like the map's wind (no speed scale: these are transport units). */
export const atLevel = (v: readonly number[], elev: number, choice: Choice, fit: FitUse | null): [number, number] =>
  mapWind(v, elev, choice, fit, false);
