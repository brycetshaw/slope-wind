// Ground-truth calibration (v0.17): how much 700 hPa wind to mix into the 10 m wind, and a speed
// scale, fitted against the weather stations by the ingest (ingest/slopewind/calib.py) and
// optionally hand-tuned on the /skill page (kept in this browser's localStorage).
//
//   wind = scale * | V10 + w * (V700 - V10) |
//   global:      w = wmax * smoothstep((elev - lo) / (hi - lo)), one scale per model
//   per station: its own w and scale (pulled toward the global fit while data is short)

import { blendWeight } from "./data";
import type { WnTable } from "./windninja";
import { TOK_UNIT, tokDec, tokNum } from "./units";

export interface Fit { lo: number; hi: number; wmax: number; scale: number }
export interface StationFit {
  w: number;
  scale: number;
  wn?: boolean;
  /** 0.32 power law: speed = scale · 25 · (s / 25)^b km/h (s = the blended speed). */
  b?: number;
  /** 0.32 arrow: the speed is |c(θ)| · |V| (c from z) instead of scale · |V|. */
  arrow?: boolean;
  /** 0.32 arrow coefficients, [re, im] × 5: c(θ) = z0 + z1 cos θ + z2 sin θ + z3 cos 2θ + z4 sin 2θ, θ = the
   * model wind vector's math angle. Its angle is the station's turn. */
  z?: number[];
  /** Whether the turn passed its test (the direction is rotated by arg c(θ)). */
  turn?: boolean;
}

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
  /** Open site (the global fit is fitted on these): since 0.31, at least open_share of its QC-clean hours reach windy_kmh. */
  open?: boolean;
  /** Share of its hours with at least windy_kmh observed (0.31). */
  share_windy?: number;
  exposure?: number;
  mae: Record<string, number>;
  bias: Record<string, number>;
  /** 0.32: which speed correction passed ("scale" = the plain station fit), null if none. */
  speed?: "scale" | "pow" | "arrow" | null;
  /** 0.32: median direction error on hidden weeks (hours ≥ 15 km/h), the model's vs turned. */
  dir?: { n: number; model: number; turned: number };
}

/** Out-of-sample scores of one candidate (0.31): MAE on all hours and on windy hours (km/h), and the
 * share of hours where "kiteable or not" (kite_kmh) came out right. */
export interface Score { all: number | null; windy: number | null; kite: number | null }
export type Candidate = "fit" | "10m" | "blend" | "phys";
export interface Scores {
  hidden_weeks: Record<Candidate, Score>;
  hidden_stations: Record<Candidate, Score>;
  rows: { scored: number; windy: number };
  /** What the fit must beat (the better of 10m and blend on windy hours); also the map's fallback. */
  opponent: "10m" | "blend";
  fallback: "10m" | "blend";
  phys_beats_fit?: boolean;
}
/** Typical error of the global fit where there is no station, from hidden stations (0.31). Cells are
 * "elevBand:distBand", "elevBand:*" or "*:*". */
export interface ErrTable {
  elev_bands: number[];
  dist_bands_km: number[];
  windy_kmh: number;
  cells: Record<string, { p50: number; p80: number; n: number; stations: number }>;
}

/** 0.38 (ingest nowcast.py): how much of a station reading's error to carry forward, per lead. */
export interface NowcastFit {
  ready: boolean;
  /** Shares at 1, 2 .. 6 h ahead of the moment you look. */
  a: number[];
  /** The share falls to nothing at this many hours. */
  taper_h: number;
  /** The newest reading is taken to be this old (h) when you look. */
  age_h: number;
  /** Not used from a reading older than this (h). */
  max_age_h: number;
  /** The last lead (h) the correction runs to; the share fades to nothing by taper_h if that is 6, else it stops. */
  end_h: number;
  /** Shares kept of a downward / upward correction where the model itself forecasts a rise of rise_kmh or more, per lead like `a`. */
  rise_down: number[];
  rise_up: number[];
  rise_kmh: number;
  /** Near-zero readings that are not readings: zero_kmh; while a fit says fit_now_kmh; or for run_h hours while it said fit_run_kmh. */
  ice: { zero_kmh: number; fit_now_kmh: number; run_h: number; fit_run_kmh: number; part_kmh: number; part_fit_kmh: number };
  gate?: Record<string, { windy: number; ci: [number, number]; all: number | null; stations: number; pass: boolean }>;
}

export interface CalibModel {
  n: number;
  nowcast?: NowcastFit;
  global: Fit & { n?: number; stations_open?: number; ready: boolean; mae?: Record<string, number>; bias?: Record<string, number>;
    score?: Scores; err?: ErrTable };
  stations: Record<string, CalibStation>;
  /** 0.33: whether a place without a station may borrow a nearby station's turn, and under what rule. */
  pin_turn?: PinTurn;
  valley_turn?: ValleyTurn | null;
}

/** 0.36: turn toward the DEM valley axis at pins. null rule: it didn't pass on hidden stations. */
export interface ValleyRule { k: number; s0: number | null; hmin: number | null; gain: number; n: number; worse: number }
export interface ValleyTurn { rule: ValleyRule | null; targets: number; covered: number; gain: number | null; r_km: number }
export interface PinAxis { axis: number; amp: number; hmean: number }
export interface AxisFile { generated: string; r_km: number; pins: Record<string, PinAxis> }

export async function loadAxis(): Promise<AxisFile | null> {
  const r = await fetch("/data/verify/axis.json", { cache: "no-cache" });
  return r.ok ? r.json() : null;
}

/** m: from here up the valley turn has not beaten the model's own direction at hidden stations (axis.MAX_ELEV in the ingest). */
const VALLEY_MAX_ELEV = 1900;

/** The valley turn for a pin under a model's tested rule, or null (no rule, no axis, on a ridge, or on high ground). */
export function valleyTurn(calib: CalibFile | null, model: string, axes: AxisFile | null, pinId: string | null, elev: number):
  { axis: number; frac: number; about: string } | null {
  const r = calib?.models[model]?.valley_turn?.rule, a = pinId ? axes?.pins[pinId] : undefined;
  if (!r || !a || elev >= VALLEY_MAX_ELEV) return null;
  if (r.hmin != null && a.hmean < r.hmin) return null;
  const frac = r.s0 == null ? r.k : r.k * Math.min(1, a.amp / r.s0);
  if (frac <= 0) return null;
  const ax = Math.round(a.axis), ends = `${compassOf(ax)}–${compassOf((ax + 180) % 360)}`;
  return {
    axis: a.axis, frac,
    about: `${Math.round(frac * 100)}% of the way toward the valley axis (${ends}, from the terrain within ${axes!.r_km} km), less for winds more than 45° off it and not at all for winds straight across. Tested by treating each station as a pin, with the rule fitted on other stations: the median direction error fell by ${r.gain.toFixed(1)}° on average over ${r.n} stations (${r.worse} got worse)`,
  };
}

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const compassOf = (deg: number) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];

export interface PinTurn {
  /** null: no rule passed (pins keep the model's direction). */
  rule: { max_km: number; max_dz: number | null; frac: number; n: number; gain: number; worse: number } | null;
  targets: number;
  donors: number;
  bands: { km: [number, number]; n: number; model: number; borrowed: number }[];
}

export interface CalibFile {
  generated: string;
  days: number;
  n0: number;
  open_kmh?: number;
  /** 0.31 open-station rule: share of hours at windy_kmh or more, over at least open_min_h hours. */
  open_share?: number;
  open_min_h?: number;
  windy_kmh?: number;
  kite_kmh?: [number, number];
  qc?: { stations: number; hours: Record<string, number>; zero_kmh: number; run_h: number };
  /** km/h a fit must win by out of sample before it is used. */
  margin?: number;
  /** How the cross-validation folds were made. */
  cv?: string;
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

/** Station QC (0.31): per station, [start, end, reason] (unix s) of hours dropped as suspect. */
export interface QcFile { generated: string; zero_kmh: number; run_h: number; flags: Record<string, [number, number, string][]> }

export async function loadQc(): Promise<QcFile | null> {
  const r = await fetch("/data/verify/qc.json", { cache: "no-cache" });
  return r.ok ? r.json() : null;
}

/** The QC reason if a station's reading at time t (ms) falls in a flagged stretch, else null. */
export function suspectAt(qc: QcFile | null, station: string, t: number): string | null {
  const s = t / 1000;
  for (const [a, b, why] of qc?.flags[station] ?? []) if (s >= a - 1800 && s <= b + 1800) return why;
  return null;
}

/** Decoupled hours (0.35): per station, [start, end] (unix s) of hours most models call decoupled: the station
 * far off its usual correction while a layer between the surface and 700 hPa is isothermal or inverted. */
export interface DecoupleFile { generated: string; rule: { text: string }; flags: Record<string, [number, number][]> }

export async function loadDecouple(): Promise<DecoupleFile | null> {
  const r = await fetch("/data/verify/decouple.json", { cache: "no-cache" });
  return r.ok ? r.json() : null;
}

/** Whether a station's hour at time t (ms) was decoupled. */
export function decoupledAt(dc: DecoupleFile | null, station: string, t: number): boolean {
  const s = t / 1000;
  return (dc?.flags[station] ?? []).some(([a, b]) => s >= a - 1800 && s <= b + 1800);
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
  return { fit: c?.global.score?.fallback === "blend" ? DEFAULT_FIT : NO_FIT, source: "default", n: c?.n ?? 0 };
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
  /** At a pin: the station standing for it, whose own fit this is (`station` is then true). */
  ref?: RefStation;
  n: number;
  /** Where the numbers come from, in words (for the point view). */
  about: string;
  /** How the correction is arrived at, in words. */
  how: string;
  /** Typical miss on windy hours here, where known (0.31). */
  err?: ErrRange | null;
  /** 0.32 station extras: power-law exponent, arrow speed, and the turn's coefficients (when it passed). */
  b?: number;
  arrowZ?: number[] | null;
  turnZ?: number[] | null;
  /** In words, the turn's evidence. */
  turnAbout?: string;
  /** At a pin without a turn: why it has none, in words. */
  noTurn?: string;
  /** Share of the turn's angle used (a borrowed turn at a pin may use half). Default 1. */
  turnFrac?: number;
  /** 0.36: at a pin, turn toward the valley axis (deg, either end) by this share of the angle. */
  axisTurn?: { axis: number; frac: number } | null;
  /** 0.38: at a station on a fitted model, the latest-reading correction's shares (ready only). */
  nowcast?: NowcastFit | null;
}

/** The station a pin names as standing for it, and how far away it is. */
export interface RefStation { id: string; name: string; km: number }

/** The typical miss of the fitted wind on windy hours at a spot (0.31). */
export interface ErrRange {
  /** Half the windy hours miss by less than this (km/h). */
  p50: number;
  /** Eight in ten miss by less than this (km/h); null for a station's own fit. */
  p80: number | null;
  label: "good" | "fair" | "rough";
  /** What it rests on, in words. */
  basis: string;
}

export const confidenceOf = (p50: number): ErrRange["label"] => (p50 <= 8 ? "good" : p50 <= 12 ? "fair" : "rough");

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const r = Math.PI / 180, x = (lng2 - lng1) * r * Math.cos(((lat1 + lat2) / 2) * r), y = (lat2 - lat1) * r;
  return 6371 * Math.hypot(x, y);
}

/** Distance (km) to the nearest open station of a model's calibration. */
export function nearestOpenKm(calib: CalibFile | null, model: string, stations: readonly { id: string; lat: number; lng: number }[], lat: number, lng: number): number | null {
  const st = calib?.models[model]?.stations;
  if (!st) return null;
  let best: number | null = null;
  for (const s of stations) if (st[s.id]?.open) { const d = haversineKm(lat, lng, s.lat, s.lng); if (best == null || d < best) best = d; }
  return best;
}

/** 0.33: the turn a place without a station borrows: the nearest station whose turn passed, within the
 * model's rule (distance and elevation difference), or null. */
export function borrowedTurn(calib: CalibFile | null, model: string, stations: readonly { id: string; name: string; lat: number; lng: number }[],
  lat: number, lng: number, elev: number): { z: number[]; frac: number; about: string } | null {
  const cm = calib?.models[model], r = cm?.pin_turn?.rule;
  if (!cm || !r) return null;
  let best: { s: (typeof stations)[number]; km: number; z: number[]; dz: number; up: number } | null = null;
  for (const s of stations) {
    const st = cm.stations[s.id];
    if (!st?.turn || !st.z) continue;
    const km = haversineKm(lat, lng, s.lat, s.lng), up = st.elev - elev, dz = Math.abs(up);
    if (km > r.max_km || (r.max_dz != null && dz > r.max_dz)) continue;
    if (!best || km < best.km) best = { s, km, z: st.z, dz, up };
  }
  if (!best) return null;
  return {
    z: best.z, frac: r.frac,
    about: `${r.frac < 1 ? `${Math.round(r.frac * 100)}% of ` : ""}the turn fitted at ${best.s.name}, ${best.km.toFixed(best.km < 10 ? 1 : 0)} km away and ${Math.round(best.dz)} m ${best.up >= 0 ? "higher" : "lower"}. Tested by treating each station as a pin with its nearest neighbour's turn (within ${r.max_km} km${r.max_dz != null ? ` and ${r.max_dz} m` : ""}): the median direction error fell by ${r.gain.toFixed(0)}° on average over ${r.n} stations (${r.worse} got worse)`,
  };
}

const band = (v: number, edges: readonly number[]) => edges.filter((e) => v >= e).length;

/** The global fit's typical windy-hour miss at an elevation and distance to the nearest open station,
 * from the hidden-station table; falls back to the elevation band, then to all stations, where a
 * cell rests on fewer than 3 stations. */
export function errorRange(calib: CalibFile | null, model: string, elev: number, distKm: number | null): ErrRange | null {
  const e = calib?.models[model]?.global.err;
  if (!e) return null;
  const eb = band(elev, e.elev_bands), db = distKm == null ? null : band(distKm, e.dist_bands_km);
  const tries: [string, string][] = [];
  if (db != null) tries.push([`${eb}:${db}`, "stations at a similar elevation and distance from an open station"]);
  tries.push([`${eb}:*`, "stations at a similar elevation"], ["*:*", "all open stations"]);
  for (const [k, basis] of tries) {
    const c = e.cells[k];
    if (c && c.stations >= 3) return { p50: c.p50, p80: c.p80, label: confidenceOf(c.p50), basis: `${basis} (${c.stations}), each predicted by a fit made without it` };
  }
  return null;
}

const day = (iso: string | undefined) => (iso ? iso.slice(0, 10) : "?");
const km = (v: number | undefined | null) => (v == null ? "?" : tokDec(v));  // markers: see renderUnits()
const U = () => TOK_UNIT;
const fmtSpeed = tokNum;
const pc = (x: number) => `${Math.round(x * 100)}%`;
const rule = (f: Fit) => f.wmax <= 0 ? `no 700 hPa wind, ×${f.scale.toFixed(2)}`
  : `share of 700 hPa wind rising 0 → ${pc(f.wmax)} from ${Math.round(f.lo)} to ${Math.round(f.hi)} m, then ×${f.scale.toFixed(2)}`;

/** Why a model has no global fit yet, in words. */
export function noFitReason(calib: CalibFile | null, model: string): string {
  const g = calib?.models[model]?.global, min = calib?.min_global_h ?? 240;
  if (!calib) return "the calibration file hasn't loaded";
  if (!g || (g.n ?? 0) < min) return `only ${(g?.n ?? 0).toLocaleString()} station-hours of this model against observations (needs ${min})`;
  if (g.mae?.cv_cal == null) return "not enough separate weeks yet to check a fit out of sample";
  const sc = g.score, w = calib?.windy_kmh ?? 20;
  if (sc) {
    const f = sc.hidden_weeks.fit, o = sc.hidden_weeks[sc.opponent], name = sc.opponent === "10m" ? "the plain 10 m wind" : "the fixed blend";
    return `a fit didn't beat ${name} out of sample by ${km(calib?.margin ?? 0.3)} ${U()} on hours with ${fmtSpeed(w)} ${U()} or more (${km(o.windy)} vs ${km(f.windy)} ${U()}), or did but made all hours more than that worse (${km(o.all)} vs ${km(f.all)})`;
  }
  return `a fit didn't beat the plain blend out of sample by ${km(calib?.margin ?? 0.3)} ${U()} (${km(g.mae.cv_raw)} vs ${km(g.mae.cv_cal)} ${U()})`;
}

function fitUseBase(calib: CalibFile | null, tune: Tune | null, model: string, stationId: string | null, wnTable: WnTable | null, at: string): FitUse {
  const sf = activeStationFit(calib, tune, model, stationId);
  const cm = calib?.models[model];
  const g = activeFit(calib, tune, model);
  const gm = cm?.global;
  const fallback = gm?.score?.fallback === "blend" ? "the fixed blend (it scored better than the plain 10 m wind)" : "the plain 10 m wind";
  const globalHow = g.source === "default" ? `no fit for this model yet: ${noFitReason(calib, model)}, so ${fallback}` : `global rule: ${rule(g.fit)}`;
  if (sf) {
    const st = cm?.stations[stationId!];
    const f = sf.fit, own = `${pc(f.w)} of the way to the 700 hPa wind, ×${f.scale.toFixed(2)}${f.wn ? ", on WindNinja's 10 m wind" : ""}`;
    const about = sf.source === "tuned" ? `your tuning for ${at} on /skill (this browser only)`
      : st?.mae.cv_station_windy != null && (st.mae.cv_n_windy ?? 0) >= 24
        ? `${at}'s own fit on ${sf.n} h of observations; out of sample on its ${st.mae.cv_n_windy} windy hours ${km(st.mae.cv_global_windy)} → ${km(st.mae.cv_station_windy)} ${U()} mean error against the global fit (all hours ${km(st.mae.cv_global)} → ${km(st.mae.cv_station)}; calibration of ${day(calib?.generated)})`
        : `${at}'s own fit on ${sf.n} h of observations; out of sample ${km(st?.mae.cv_global)} → ${km(st?.mae.cv_station)} ${U()} mean error against the global fit (calibration of ${day(calib?.generated)})`;
    const how = sf.source === "tuned" || !st ? `set to ${own}`
      : `best fit on ${at}'s own data alone: ${pc(st.w_fit)}, ×${st.scale_fit.toFixed(2)}; weighted ${pc(st.weight)} toward it, the rest toward ${g.source === "default" ? "the plain 10 m wind (no global fit for this model yet)" : `the global rule (${rule(g.fit)})`}, because it has ${st.n} h (weight = n ÷ (n + ${calib?.n0 ?? 72} h))${f.wn ? "; applied to WindNinja's 10 m wind" : ""}`;
    return { blend: [-1e6, -1e6 + 1, f.w, f.scale], wn: f.wn ? wnTable : null, source: sf.source, station: true, n: sf.n, about, how };
  }
  const about = g.source === "tuned" ? "your tuning on /skill (this browser only)"
    : g.source === "fitted" && gm?.score ? `fitted on ${gm.stations_open ?? "the"} open weather stations (${(gm.n ?? g.n).toLocaleString()} station-hours; open = at least ${pc(calib?.open_share ?? 0.02)} of hours with ${fmtSpeed(calib?.windy_kmh ?? 20)} ${U()} or more; each station counted once); out of sample on windy hours ${km(gm.score.hidden_weeks[gm.score.opponent].windy)} → ${km(gm.score.hidden_weeks.fit.windy)} ${U()} mean error against ${gm.score.opponent === "10m" ? "the plain 10 m wind" : "the fixed blend"} (calibration of ${day(calib?.generated)})`
    : g.source === "fitted" ? `fitted on ${gm?.stations_open ?? "the"} open weather stations (${(gm?.n ?? g.n).toLocaleString()} station-hours, observed mean ≥ ${fmtSpeed(calib?.open_kmh ?? 7)} ${U()}, each station counted once); out of sample ${km(gm?.mae?.cv_raw)} → ${km(gm?.mae?.cv_cal)} ${U()} mean error against the plain blend (calibration of ${day(calib?.generated)})`
    : `calibration of ${day(calib?.generated)}; a model gets a fit once it has ${calib?.min_global_h ?? 240} station-hours and the fit beats the plain blend by ${km(calib?.margin ?? 0.3)} ${U()} on weeks it wasn't fitted on`;
  return { blend: [g.fit.lo, g.fit.hi, g.fit.wmax, g.fit.scale], wn: null, source: g.source, station: false, n: g.n, about, how: globalHow };
}

/** km/h: the power law's scale is its factor at this speed (= calib.py S0). */
export const POW_S0 = 25;

/** 0.32 arrow: c(θ) as [re, im], θ = the math angle of (u, v). */
export function arrowC(z: readonly number[], u: number, v: number): [number, number] {
  const th = Math.atan2(v, u), f = [1, Math.cos(th), Math.sin(th), Math.cos(2 * th), Math.sin(2 * th)];
  let re = 0, im = 0;
  for (let k = 0; k < 5; k++) { re += z[2 * k] * f[k]; im += z[2 * k + 1] * f[k]; }
  return [re, im];
}

/** The fit at a station (null: anywhere else, the global fit). `at` names the station in the explanations. */
export function fitUse(calib: CalibFile | null, tune: Tune | null, model: string, stationId: string | null, wnTable: WnTable | null, at = "this station"): FitUse {
  const fu = fitUseBase(calib, tune, model, stationId, wnTable, at);
  const nc = calib?.models[model]?.nowcast;
  if (stationId && nc?.ready && fu.source === "fitted") fu.nowcast = nc;
  const st = stationId ? calib?.models[model]?.stations[stationId] : undefined;
  if (!st) return fu;
  // the turn applies at the station whichever speed fit is used there (it was tested against the model's direction)
  if (st.turn && st.z && !(fu.source === "tuned")) {
    fu.turnZ = st.z;
    fu.turnAbout = st.dir ? `${at}'s windy hours turn the wind by direction: on weeks the fit never saw, the median direction error fell from ${st.dir.model.toFixed(0)}° to ${st.dir.turned.toFixed(0)}° (${st.dir.n} hours of ${fmtSpeed(15)} ${U()} or more)` : `fitted on ${at}'s windy hours`;
  }
  if (fu.station && fu.source === "fitted") {
    const kw = st.speed === "pow" ? st.mae.cv_pow_windy : st.speed === "arrow" ? st.mae.cv_arrow_windy : undefined;
    if (st.speed === "pow" && st.b != null) fu.b = st.b;
    if (st.speed === "arrow" && st.z) fu.arrowZ = st.z;
    if (kw != null && (fu.arrowZ || fu.b != null))
      fu.about += `; its ${st.speed === "pow" ? "power law" : "arrow fit"} takes that to ${km(kw)} ${U()} on windy hours`;
  }
  return fu;
}

/**
 * The fit at a pin: that of the station standing for it, where the station's own fit is in use for this model
 * (the same rule as at the station), else the global fit. A fit made on WindNinja's wind needs the pin's own table.
 * The latest-reading correction stays at stations: it was only tested there.
 */
export function pinFitUse(calib: CalibFile | null, tune: Tune | null, model: string, ref: RefStation | null, wnTable: WnTable | null): FitUse {
  const sf = ref && activeStationFit(calib, tune, model, ref.id);
  if (!ref || !sf || (sf.fit.wn && !wnTable)) return fitUse(calib, tune, model, null, wnTable);
  return { ...fitUse(calib, tune, model, ref.id, wnTable, ref.name), ref: { id: ref.id, name: ref.name, km: ref.km }, nowcast: null };
}

/**
 * The fit away from a station with the turn the model's tested rules allow there: 0.33 the nearest station's, else
 * (0.36) at a pin toward the valley axis. Neither under a reference station's fit (it was picked by hand, and turns the
 * wind only by its own fit) nor under your tuning.
 */
export function withPinTurn(fu: FitUse, calib: CalibFile | null, model: string, stations: Parameters<typeof borrowedTurn>[2], axes: AxisFile | null,
  at: { lat: number; lng: number; elev: number; pinId: string | null }): FitUse {
  if (fu.ref || fu.source === "tuned") return fu;
  const bt = borrowedTurn(calib, model, stations, at.lat, at.lng, at.elev);
  if (bt) return { ...fu, turnZ: bt.z, turnFrac: bt.frac, turnAbout: bt.about };
  const vt = valleyTurn(calib, model, axes, at.pinId, at.elev);
  return vt ? { ...fu, axisTurn: { axis: vt.axis, frac: vt.frac }, turnAbout: vt.about }
    : at.pinId ? { ...fu, noTurn: whyNoTurn(calib, model, axes, at.pinId, at.elev) } : fu;
}

/** Why valleyTurn gives a pin nothing. */
function whyNoTurn(calib: CalibFile | null, model: string, axes: AxisFile | null, pinId: string, elev: number): string {
  if (elev >= VALLEY_MAX_ELEV) return `this pin is at ${Math.round(elev)} m, and from ${VALLEY_MAX_ELEV} m up the turn hasn't beaten the models' own direction`;
  const vt = calib?.models[model]?.valley_turn, a = axes?.pins[pinId];
  if (!vt?.rule) return vt?.gain != null ? `for this model it gained only ${vt.gain.toFixed(1)}° at the stations it was tested on, and it needs 3°` : "it hasn't been tested for this model yet";
  if (!a) return "this pin's valley hasn't been worked out from the terrain yet";
  return "this pin stands above its surroundings, not in a valley";
}

/** 700 hPa share of the fitted wind at an elevation. */
export const fitW = (fu: FitUse, elev: number): number => blendWeight(3, elev, fu.blend);
