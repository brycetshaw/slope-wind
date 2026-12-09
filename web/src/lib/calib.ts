// Ground-truth calibration (v0.17): how much 700 hPa wind to mix into the 10 m wind, and a speed
// scale, fitted against the weather stations by the ingest (ingest/slopewind/calib.py) and
// optionally hand-tuned on the /skill page (kept in this browser's localStorage).
//
//   wind = scale * | V10 + w * (V700 - V10) |
//   global:      w = wmax * smoothstep((elev - lo) / (hi - lo)), one scale per model
//   per station: its own w and scale (pulled toward the global fit while data is short)

import { blendWeight } from "./data";
import { wnAdjust, type WnTable } from "./windninja";

export interface Fit { lo: number; hi: number; wmax: number; scale: number }
export interface StationFit { w: number; scale: number; wn?: boolean }

export interface CalibStation extends StationFit {
  n: number;
  elev: number;
  first: number;
  last: number;
  w_fit: number;
  scale_fit: number;
  /** Share of the station's own fit (n / (n + N0)); the rest is the global fit. */
  weight: number;
  ready: boolean;
  obs_mean: number;
  /** Observed mean ≥ open_kmh: an open site (the global fit is fitted on these). */
  open?: boolean;
  exposure?: number;
  mae: Record<string, number>;
  bias: Record<string, number>;
}

export interface CalibModel {
  n: number;
  global: Fit & { n?: number; stations_open?: number; ready: boolean; mae?: Record<string, number>; bias?: Record<string, number> };
  stations: Record<string, CalibStation>;
}

export interface CalibFile {
  generated: string;
  days: number;
  n0: number;
  open_kmh?: number;
  default: Fit;
  min_station_h: number;
  min_global_h: number;
  sources: Record<string, { own: number; archive: number }>;
  models: Record<string, CalibModel>;
}

/** The app's blend before calibration: 1600-2600 m, full 700 hPa above, no scale. */
export const DEFAULT_FIT: Fit = { lo: 1600, hi: 2600, wmax: 1, scale: 1 }; // = point.ts BLEND
/** A model without a fit: the plain 10 m wind (the blend runs high on ridges, so it's no safe fallback). */
export const NO_FIT: Fit = { lo: 1600, hi: 2600, wmax: 0, scale: 1 };

/** Hand tuning from the /skill page. Per model; `on` = use it on the map instead of the fitted values. */
export interface Tune {
  on: boolean;
  global: Record<string, Fit>;
  stations: Record<string, Record<string, StationFit>>;
}

const KEY = "sw-tune";
export const emptyTune = (): Tune => ({ on: false, global: {}, stations: {} });

export function loadTune(): Tune {
  try {
    const t = JSON.parse(localStorage.getItem(KEY) || "null");
    return t && typeof t === "object" ? { ...emptyTune(), ...t } : emptyTune();
  } catch {
    return emptyTune();
  }
}

export function saveTune(t: Tune): void {
  localStorage.setItem(KEY, JSON.stringify(t));
  window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
}

export async function loadCalib(): Promise<CalibFile | null> {
  const r = await fetch("/data/verify/calib.json", { cache: "no-cache" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`calib ${r.status}`);
  return r.json();
}

/** 700 hPa share for an elevation under a global fit. */
export function fitWeight(f: Fit, elev: number): number {
  const k = Math.min(1, Math.max(0, (elev - f.lo) / Math.max(1, f.hi - f.lo)));
  return f.wmax * k * k * (3 - 2 * k);
}

export type FitSource = "tuned" | "fitted" | "default";

/** The global fit the map uses for a model: your tuning if on, else the ingest's fit once it is ready. */
export function activeFit(calib: CalibFile | null, tune: Tune | null, model: string): { fit: Fit; source: FitSource; n: number } {
  const t = tune?.on ? tune.global[model] : undefined;
  const c = calib?.models[model];
  if (t) return { fit: t, source: "tuned", n: c?.n ?? 0 };
  if (c?.global.ready) return { fit: c.global, source: "fitted", n: c.global.n ?? c.n };
  return { fit: NO_FIT, source: "default", n: c?.n ?? 0 };
}

/** A station's own fit for a model, if tuned or fitted and ready; else null (use the global fit). */
export function activeStationFit(calib: CalibFile | null, tune: Tune | null, model: string, station: string | null):
  { fit: StationFit; source: FitSource; n: number } | null {
  if (!station) return null;
  const t = tune?.on ? tune.stations[station]?.[model] : undefined;
  const c = calib?.models[model]?.stations[station];
  if (t) return { fit: t, source: "tuned", n: c?.n ?? 0 };
  if (c?.ready) return { fit: c, source: "fitted", n: c.n };
  return null;
}

/**
 * The fitted wind's recipe at one spot: blend rule [lo, hi, wmax, scale] (a station's own fit is a
 * constant share: lo/hi far below any terrain), WindNinja's table if the station fit uses it, and
 * where it came from (for the point view's explanation).
 */
export interface FitUse {
  blend: readonly [number, number, number, number];
  wn: WnTable | null;
  source: FitSource;
  station: boolean;
  n: number;
  /** Where the numbers come from, in words (for the point view). */
  about: string;
  /** How the correction is arrived at, in words. */
  how: string;
}

const day = (iso: string | undefined) => (iso ? iso.slice(0, 10) : "?");
const km = (v: number | undefined | null) => (v == null ? "?" : v.toFixed(1));
const pc = (x: number) => `${Math.round(x * 100)}%`;
const rule = (f: Fit) => f.wmax <= 0 ? `no 700 hPa wind, ×${f.scale.toFixed(2)}`
  : `share of 700 hPa wind rising 0 → ${pc(f.wmax)} from ${Math.round(f.lo)} to ${Math.round(f.hi)} m, then ×${f.scale.toFixed(2)}`;

/** Why a model has no global fit yet, in words. */
export function noFitReason(calib: CalibFile | null, model: string): string {
  const g = calib?.models[model]?.global, min = calib?.min_global_h ?? 240;
  if (!calib) return "the calibration file hasn't loaded";
  if (!g || (g.n ?? 0) < min) return `only ${(g?.n ?? 0).toLocaleString()} station-hours of this model against observations (needs ${min})`;
  if (g.mae?.cv_cal == null) return "not enough separate days yet to check a fit out of sample";
  return `a fit didn't beat the plain blend out of sample (${km(g.mae.cv_raw)} vs ${km(g.mae.cv_cal)} km/h)`;
}

export function fitUse(calib: CalibFile | null, tune: Tune | null, model: string, stationId: string | null, wnTable: WnTable | null): FitUse {
  const sf = activeStationFit(calib, tune, model, stationId);
  const cm = calib?.models[model];
  const g = activeFit(calib, tune, model);
  const gm = cm?.global;
  const globalHow = g.source === "default" ? `no fit for this model yet: ${noFitReason(calib, model)}, so the plain 10 m wind` : `global rule: ${rule(g.fit)}`;
  if (sf) {
    const st = cm?.stations[stationId!];
    const f = sf.fit, own = `${pc(f.w)} of the way to the 700 hPa wind, ×${f.scale.toFixed(2)}${f.wn ? ", on WindNinja's 10 m wind" : ""}`;
    const about = sf.source === "tuned" ? "your tuning for this station on /skill (this browser only)"
      : `this station's own fit on ${sf.n} h of observations; out of sample ${km(st?.mae.cv_global)} → ${km(st?.mae.cv_station)} km/h mean error against the global fit (calibration of ${day(calib?.generated)})`;
    const how = sf.source === "tuned" || !st ? `set to ${own}`
      : `best fit on this station's own data alone: ${pc(st.w_fit)}, ×${st.scale_fit.toFixed(2)}; weighted ${pc(st.weight)} toward it, the rest toward ${g.source === "default" ? "the plain 10 m wind (no global fit for this model yet)" : `the global rule (${rule(g.fit)})`}, because it has ${st.n} h (weight = n ÷ (n + ${calib?.n0 ?? 72} h))${f.wn ? "; applied to WindNinja's 10 m wind" : ""}`;
    return { blend: [-1e6, -1e6 + 1, f.w, f.scale], wn: f.wn ? wnTable : null, source: sf.source, station: true, n: sf.n, about, how };
  }
  const about = g.source === "tuned" ? "your tuning on /skill (this browser only)"
    : g.source === "fitted" ? `fitted on ${gm?.stations_open ?? "the"} open weather stations (${(gm?.n ?? g.n).toLocaleString()} station-hours, observed mean ≥ ${calib?.open_kmh ?? 7} km/h, each station counted once); out of sample ${km(gm?.mae?.cv_raw)} → ${km(gm?.mae?.cv_cal)} km/h mean error against the plain blend (calibration of ${day(calib?.generated)})`
    : `calibration of ${day(calib?.generated)}; a model gets a fit once it has ${calib?.min_global_h ?? 240} station-hours and the fit beats the plain blend on days it wasn't fitted on`;
  return { blend: [g.fit.lo, g.fit.hi, g.fit.wmax, g.fit.scale], wn: null, source: g.source, station: false, n: g.n, about, how: globalHow };
}

/** [u10, v10, u700, v700] made ready for slopeWind with fitW: WindNinja's 10 m wind if used, times the scale. */
export function fitUv(uv: readonly number[], fu: FitUse): [number, number, number, number] {
  let u = uv[0], v = uv[1];
  if (fu.wn) { const a = wnAdjust(u, v, fu.wn); u = a.u; v = a.v; }
  const k = fu.blend[3];
  return [u * k, v * k, uv[2] * k, uv[3] * k];
}

/** 700 hPa share of the fitted wind at an elevation. */
export const fitW = (fu: FitUse, elev: number): number => blendWeight(3, elev, fu.blend);

/** Speed (km/h) of the calibrated wind from [u10, v10, u700, v700] in m/s. */
export function fittedSpeed(uv: readonly number[], w: number, scale: number): number {
  return scale * Math.hypot(uv[0] + w * (uv[2] - uv[0]), uv[1] + w * (uv[3] - uv[1])) * 3.6;
}
