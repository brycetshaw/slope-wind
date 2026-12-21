// The /skill page's numbers: model wind against the stations, hour by hour, from
// data/verify/pairs.json (one forecast per model, station and observed hour: our own runs at
// 0-24 h lead, else Open-Meteo's archive of short leads). Every score is recomputed here, so the
// tuning sliders show their effect at once.

import { arrowC, fitWeight, POW_S0, type Fit, type StationFit } from "./calib";
import { wnLookup, type WnTable } from "./windninja";

export interface PairsSeries { h: number[]; lead: number[]; u10: (number | null)[]; v10: (number | null)[]; u7: (number | null)[]; v7: (number | null)[]; g: (number | null)[] }
export interface PairsFile {
  generated: string;
  t0: number;
  days: number;
  stations: Record<string, { name: string; elev: number | null; lat: number; lng: number; network: string }>;
  obs: Record<string, { h: number[]; spd: number[]; gust: (number | null)[]; dir: (number | null)[] }>;
  models: Record<string, Record<string, PairsSeries>>;
}

export async function loadPairs(): Promise<PairsFile | null> {
  const r = await fetch("/data/verify/pairs.json", { cache: "no-cache" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`pairs ${r.status}`);
  return r.json();
}

/** One model's hourly pairs at one station, as plain arrays (u/v in m/s, obs km/h). */
export interface StationPairs {
  id: string;
  elev: number;
  t: number[];       // epoch ms
  own: boolean[];    // from our own runs (else the archive)
  uv: [number, number, number, number][];
  obs: number[];
  ogust: (number | null)[];
  odir: (number | null)[];
}

export type Source = "all" | "own" | "archive";

export interface Filter {
  /** Only hours at most this many days old. */
  days: number;
  source: Source;
  /** Only hours where the observed wind is at least this (km/h). */
  minObs: number;
}

/** Hourly pairs per station for a model, filtered. */
export function stationPairs(p: PairsFile, model: string, f: Filter, now = Date.now()): StationPairs[] {
  const out: StationPairs[] = [];
  const since = now - f.days * 86400e3;
  for (const [sid, s] of Object.entries(p.models[model] ?? {})) {
    const o = p.obs[sid], meta = p.stations[sid];
    if (!o || !meta) continue;
    const at = new Map(o.h.map((h, i) => [h, i]));
    const sp: StationPairs = { id: sid, elev: meta.elev ?? 1500, t: [], own: [], uv: [], obs: [], ogust: [], odir: [] };
    s.h.forEach((h, j) => {
      const i = at.get(h);
      const t = (p.t0 + h * 3600) * 1000;
      const own = s.lead[j] >= 0;
      if (i == null || t < since || (f.source === "own" && !own) || (f.source === "archive" && own)) return;
      const u10 = s.u10[j], v10 = s.v10[j], u7 = s.u7[j], v7 = s.v7[j];
      if (u10 == null || v10 == null || u7 == null || v7 == null || o.spd[i] == null || o.spd[i] < f.minObs) return;
      sp.t.push(t); sp.own.push(own); sp.uv.push([u10 / 10, v10 / 10, u7 / 10, v7 / 10]);
      sp.obs.push(o.spd[i]); sp.ogust.push(o.gust[i]); sp.odir.push(o.dir[i]);
    });
    if (sp.t.length) out.push(sp);
  }
  return out;
}

export type Variant = "10m" | "wn" | "700" | "blend" | "fitted" | "tuned";
export const VARIANTS: { key: Variant; label: string; color: string }[] = [
  // validated categorical order for lines on the dark surface (dataviz validator, all checks pass)
  { key: "10m", label: "10 m", color: "#338ced" },
  { key: "wn", label: "10 m × WindNinja", color: "#00c49a" },
  { key: "700", label: "700 hPa", color: "#e24d8b" },
  { key: "blend", label: "Blend (app default)", color: "#d28e05" },
  { key: "tuned", label: "Tuned (yours)", color: "#0aac23" },
  { key: "fitted", label: "Fitted", color: "#9887ef" },
];
export const OBS_COLOR = "#efefef";

/** How a variant turns [u10, v10, u700, v700] into a speed: blend weight and scale, optionally WindNinja's 10 m. */
export interface Mix { w: number; scale: number; wn?: WnTable | null; b?: number; z?: readonly number[] | null }

export function mixSpeed(uv: readonly number[], m: Mix): number {
  let [u10, v10] = uv;
  if (m.wn) {
    const from = ((Math.atan2(-u10, -v10) * 180) / Math.PI + 360) % 360;
    const [ratio, turn] = wnLookup(m.wn, from);
    const s = Math.hypot(u10, v10) * ratio, d = ((from + turn) * Math.PI) / 180;
    u10 = -s * Math.sin(d); v10 = -s * Math.cos(d);
  }
  const u = u10 + m.w * (uv[2] - u10), v = v10 + m.w * (uv[3] - v10), sp = Math.hypot(u, v);
  if (m.z) { const [cr, ci] = arrowC(m.z, u, v); return Math.hypot(cr, ci) * sp * 3.6; }  // 0.32 arrow
  if (m.b != null && m.b !== 1) return m.scale * POW_S0 * Math.pow((sp * 3.6) / POW_S0, m.b);  // 0.32 power law
  return m.scale * sp * 3.6;
}

/** The mix of a global fit at an elevation, or a station's own fit. */
export const globalMix = (f: Fit, elev: number): Mix => ({ w: fitWeight(f, elev), scale: f.scale });
export const stationMix = (f: StationFit, wn: WnTable | null): Mix => ({ w: f.w, scale: f.scale, wn: f.wn ? wn : null,
  b: (f as { speed?: string }).speed === "pow" ? f.b : undefined, z: f.arrow ? f.z ?? null : null });

export interface Stats { n: number; mae: number; bias: number; rmse: number }

export function stats(fc: readonly number[], ob: readonly number[]): Stats {
  const n = fc.length;
  if (!n) return { n: 0, mae: NaN, bias: NaN, rmse: NaN };
  let a = 0, b = 0, q = 0;
  for (let i = 0; i < n; i++) { const e = fc[i] - ob[i]; a += Math.abs(e); b += e; q += e * e; }
  return { n, mae: a / n, bias: b / n, rmse: Math.sqrt(q / n) };
}

/** Speeds of every hour at a station under a mix. */
export const speeds = (sp: StationPairs, m: Mix): number[] => sp.uv.map((uv) => mixSpeed(uv, m));

/** The scale b with the lowest mean absolute error |b·s − o|: the median of o/s weighted by s (as the ingest's calib.mae_scale). */
export function maeScale(s: readonly number[], o: readonly number[]): number {
  const r = s.map((v, i) => [o[i] / v, v] as const).filter(([, v]) => v > 0).sort((a, b) => a[0] - b[0]);
  if (!r.length) return 1;
  const half = r.reduce((a, [, v]) => a + v, 0) / 2;
  let c = 0;
  for (const [x, v] of r) if ((c += v) >= half) return Math.min(3, Math.max(0.15, x));
  return 1;
}

/** Best blend weight on a 0.02 grid and its MAE-minimising scale, for a station: what "fit here" does. */
export function fitStation(sp: StationPairs, wn: WnTable | null = null): StationFit & { mae: number } {
  let best = { w: 0, scale: 1, mae: Infinity };
  for (let k = 0; k <= 50; k++) {
    const w = k / 50;
    const s = speeds(sp, { w, scale: 1, wn });
    const scale = maeScale(s, sp.obs);
    const mae = stats(s.map((v) => v * scale), sp.obs).mae;
    if (mae < best.mae) best = { w, scale: Math.round(scale * 1000) / 1000, mae };
  }
  return { ...best, wn: !!wn };
}

/** Daily mean absolute error of a mix rule across stations: [day start ms, MAE, n][] */
export function dailyMae(all: StationPairs[], mixOf: (sp: StationPairs) => Mix): [number, number, number][] {
  const by = new Map<number, [number, number]>();
  for (const sp of all) {
    const m = mixOf(sp);
    sp.uv.forEach((uv, i) => {
      const d = Math.floor(sp.t[i] / 86400e3) * 86400e3;
      const e = Math.abs(mixSpeed(uv, m) - sp.obs[i]);
      const cur = by.get(d) ?? [0, 0];
      by.set(d, [cur[0] + e, cur[1] + 1]);
    });
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([d, [s, n]]) => [d, s / n, n]);
}
