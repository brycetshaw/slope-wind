// The wind correction pipeline: from a model's wind at a spot ([u10, v10, u700, v700] m/s) to the
// wind the app shows, as an ordered chain of corrections. Every consumer (the point view's steps, the
// per-model list, the chart lines, pins, the cursor) goes through here, so a correction is defined
// once: add an entry to CORRECTIONS. A map-wide correction also carries its GPU twin (`gpu`: GLSL on
// the same state, plus its uniforms); the layer shader is generated from those (mapShaderChain), and
// the CPU consumers of the map's wind (arrows, snow) call mapWind, which runs the same chain.
//
// State carried down the chain:   wind = k · ( (1 − w) · S + w · F )
//   S = the surface wind (the model's 10 m wind, reshaped by terrain corrections)
//   F = the free wind (700 hPa), w = its share, k = a speed scale; gk scales the model's gust.
//
// Which corrections run comes from the user's choice (`Choice`) and what exists at the spot (`Spot`).
// Some are alternatives (WindNinja and the height blend both carry the model's smooth surface to the
// real terrain), so a correction lists what it conflicts with and PRIORITY settles who wins. An off
// correction's "would give" value is what you'd see if you switched it on: the chain re-run with it
// forced on and whatever it conflicts with off.

import { blendWeight, compass, type Level } from "./data";
import { arrowC, fitW, POW_S0, suspectAt, type FitUse, type NowcastFit, type QcFile } from "./calib";
import type { Station } from "./types";
import { wnAdjust, wnLookup, type WnTable } from "./windninja";
import { fmtClock } from "./format";
import { convert, fmtSpeed, speedText, tokNum, tokSpeed, unitLabel } from "./units";

/** Elevations (m) where the fixed height blend goes from 10 m to 700 hPa. */
export const BLEND = [1600, 2600] as const;

export type CorrId = "height" | "wn" | "fit" | "now";
export type Base = "10m" | "700";

/** What the user has switched on (from the settings: wind level and the WindNinja toggle). */
export interface Choice {
  base: Base;
  on: ReadonlySet<CorrId>;
}

/** What exists at a spot, for one model. */
export interface Spot {
  elev: number;
  /** WindNinja table, at pins and stations that have one. */
  wn: WnTable | null;
  /** This model's fit here (a station's own fit, or the global rule). */
  fit: FitUse | null;
  /** 0.38, stations only: the latest reading's error against this model's fit, and the time (ms) this wind is for. */
  now?: Nowcast | null;
  at?: number;
}

const HOUR_MS = 3600e3;

/** The newest reading of a station, as the latest-reading correction uses it (km/h at 10 m, as in training). */
export interface Reading {
  station: string; name: string; at: number; spd: number;
  /** The two readings before it (km/h at 10 m; null when missing or more than 3 h earlier). */
  prev: (number | null)[];
}

/** A model's fit at a station, corrected with that station's latest reading (0.38; ingest nowcast.py). */
export interface Nowcast {
  fit: NowcastFit;
  reading: Reading;
  /** What the model's fitted wind said at the reading's time (km/h). */
  fitted: number;
}

/** The factor that takes a station's reading to 10 m by the neutral log profile (as ingest verify.py does for training). */
export const to10 = (st: { sensor_m?: number }): number => {
  const z = st.sensor_m, Z0 = 0.03;
  return z && z >= 1 && z <= 50 && Math.abs(z - 10) > 0.5 ? Math.log(10 / Z0) / Math.log(z / Z0) : 1;
};

/** The station's newest reading and, if there is none to use, why not (for the corrections list). */
export function readingStatus(st: Station, qc: QcFile | null, maxAgeH: number, now = Date.now()): { reading: Reading | null; why: string | null } {
  const f = to10(st);
  for (let i = st.times.length - 1; i >= 0 && i >= st.times.length - 6; i--) {
    const spd = st.spd[i], at = st.times[i];
    if (spd == null || at > now) continue;
    if (now - at > maxAgeH * HOUR_MS) return { reading: null, why: `its newest reading is ${Math.round((now - at) / HOUR_MS * 10) / 10} h old (the limit is ${maxAgeH} h)` };
    const bad = suspectAt(qc, st.id, at);
    if (bad) return { reading: null, why: `the station's newest reading is flagged by quality control (${bad})` };
    const prev = [1, 2].map((k) => {
      const v = i - k >= 0 ? st.spd[i - k] : null;
      return v != null && at - st.times[i - k] <= 3 * HOUR_MS ? v * f : null;
    });
    return { reading: { station: st.id, name: st.name, at, spd: spd * f, prev }, why: null };
  }
  return { reading: null, why: "it has no recent reading" };
}

/** The station's newest reading, unless it is older than the tested limit, missing, or flagged by QC. */
export const latestReading = (st: Station, qc: QcFile | null, maxAgeH: number, now = Date.now()): Reading | null => readingStatus(st, qc, maxAgeH, now).reading;

/** Why a model's plain fit refuses an iced-looking reading, in words. */
export const iceWhy = (r: Reading, fitted: number, model: string): string =>
  `${r.name} reads ${tokSpeed(r.spd)} while ${model} shows ${tokNum(fitted)}: the sensor may be iced`;

/**
 * An iced or dead sensor reads like a calm in a storm (QC's stuck-at-zero rule misses long rime-like runs):
 * the reading is near zero while a model's plain fit is windy, or the station has read near zero for
 * `run_h` hours while a fit was fairly windy. `fitted` = a model's plain fit at the reading's time and the two
 * hours before (km/h, NaN where unknown). Same rule as ingest nowcast.iced(); the caller asks every model.
 */
export function iceSuspect(r: Reading, fitted: readonly number[], f: NowcastFit): boolean {
  const z = f.ice.zero_kmh;
  if (r.spd < f.ice.part_kmh && fitted[0] >= f.ice.part_fit_kmh) return true;  // partly iced: slow while a model says a gale
  if (!(r.spd < z)) return false;
  if (fitted[0] >= f.ice.fit_now_kmh) return true;
  const run = r.prev.length >= f.ice.run_h - 1 && r.prev.every((v) => v != null && v < z);
  return run && Math.max(...fitted.filter((x) => !Number.isNaN(x)), -Infinity) >= f.ice.fit_run_kmh;
}

/** A per-lead table (index 0 = 1 h ahead) at h hours ahead, linear between leads, up to the last lead tested (end_h). */
function leadAt(arr: readonly number[], h: number, end: number): number {
  const x = Math.min(Math.max(h, 1), end);  // beyond the last tested lead the last value holds (never reads past the table)
  const i = Math.min(Math.floor(x) - 1, end - 1), w = x - Math.floor(x);
  return arr[i] * (1 - w) + arr[Math.min(i + 1, end - 1)] * w;
}

/**
 * The share of the reading's error carried to a target time: the fitted a(h) at h hours ahead of the moment
 * you look. The newest reading is taken to be `age_h` old when you look (so h = hours since the reading − age_h).
 * a(h) holds its 1 h value before h = 1 and follows the tested leads up to `end_h`; if that is 6 h it then
 * fades to nothing by `taper_h`, otherwise it stops there.
 */
export function nowWeight(f: NowcastFit, hoursSinceReading: number): number {
  const h = hoursSinceReading - f.age_h;
  if (hoursSinceReading <= 0 || !f.ready || !f.end_h) return 0;
  if (h <= f.end_h) return leadAt(f.a, h, f.end_h);
  return h >= f.taper_h || f.taper_h <= f.end_h ? 0 : f.a[f.end_h - 1] * (f.taper_h - h) / (f.taper_h - f.end_h);
}

/** The adjustment at a spot's target time, in km/h to add, with its parts; null if none applies. `s0` = the fitted
 * speed there (km/h): where the model itself forecasts a rise from the reading's hour, a downward correction is damped. */
function nowAdj(spot: Spot, s0?: number): { a: number; k: number; e: number; delta: number; damp: number } | null {
  const n = spot.now;
  if (!n || spot.at == null) return null;
  const k = (spot.at - n.reading.at) / HOUR_MS, a = nowWeight(n.fit, k);
  if (!(a > 0)) return null;
  const e = n.reading.spd - n.fitted;
  const rising = s0 != null && s0 - n.fitted >= n.fit.rise_kmh;
  const damp = rising ? leadAt(e < 0 ? n.fit.rise_down : n.fit.rise_up, k - n.fit.age_h, n.fit.end_h) : 1;
  return { a, k, e, damp, delta: a * damp * e };
}

const ageTxt = (ms: number) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`; };
const sgn = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(convert(x)).toFixed(1)}`;

interface State {
  su: number; sv: number;
  fu: number; fv: number;
  w: number; k: number; gk: number;
  /** 0.32 station extras (spot only, no GPU twin): power-law exponent (1 = plain scale), the arrow's
   * coefficients when it sets the speed, and the turn's when it sets the direction. */
  b?: number; az?: readonly number[] | null; tz?: readonly number[] | null; tf?: number;
  /** 0.36 valley turn at a pin: the axis (deg, either end) and the share of the angle turned toward it. */
  ax?: number | null; af?: number;
  /** 0.38 latest reading: km/h added to the final speed. */
  nc?: number;
}

/** The popover text for a correction: what it does, where its numbers come from, its limits. */
export interface CorrInfo {
  title: string;
  what: string;
  source: string;
  limits: string;
  /** "map": also applied on the map; "spot": only at pins and stations; "estimate": a separate line. */
  scope: "map" | "spot" | "estimate";
}

/** A correction's GPU twin: GLSL statements on `St st` (vec2 s, f; float w, k, gk) with `float elev`
 * in scope. Its uniforms are declared as u_<id>_<name>. */
interface GpuPart {
  uniforms: Record<string, "float" | "vec2" | "vec3" | "vec4">;
  glsl: string;
  /** Uniform values on the map (the map uses the selected model's global fit). */
  values: (fit: FitUse | null) => Record<string, number[]>;
}

interface Correction {
  id: CorrId;
  /** For map-wide corrections: the same thing for the layer shader. */
  gpu?: GpuPart;
  label: (spot: Spot) => string;
  info: CorrInfo;
  /** A popover text that depends on the spot (0.38: which reading, how old). */
  infoFor?: (spot: Spot) => CorrInfo;
  /** Whether it exists here at all (listed in the steps). */
  has: (spot: Spot) => boolean;
  /** `turn`: in words, the direction turn that is part of it (its own step in `trace`). */
  apply: (st: State, spot: Spot) => { st: State; what: string; turn?: string };
}

const kmh = (u: number, v: number) => Math.hypot(u, v) * 3.6;
/** 0.36: the wind (u, v) with its from-direction turned by frac of the angle to the nearer end of the axis
 * (as axis.toward in the ingest); speed unchanged. The turn fades from FADE_FROM off the axis to nothing square to it:
 * there neither end is nearer, and a degree either way would swing the wind to opposite ends. */
const FADE_FROM = 45;
export function towardAxis(u: number, v: number, axis: number, frac: number): [number, number] {
  const sp = Math.hypot(u, v);
  if (!(sp > 0)) return [u, v];
  const th = dirFrom(u, v), w = (x: number) => ((x + 180) % 360 + 360) % 360 - 180;
  const d1 = w(axis - th), d2 = w(axis + 180 - th), d = Math.abs(d1) <= Math.abs(d2) ? d1 : d2;
  const fade = Math.min(1, (90 - Math.abs(d)) / (90 - FADE_FROM));
  const phi = ((th + frac * fade * d) * Math.PI) / 180;
  return [-sp * Math.sin(phi), -sp * Math.cos(phi)];
}

const dirFrom = (u: number, v: number) => ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
const pc = (x: number) => `${Math.round(x * 100)}%`;
const freeTxt = (st: State) => `${fmtSpeed(kmh(st.fu, st.fv))} from ${compass(dirFrom(st.fu, st.fv))}`;

export const INFO: Record<CorrId | "gap" | "model" | "free" | "turn", CorrInfo> = {
  now: {
    title: "Latest reading", scope: "spot",
    what: "At a weather station, the fitted wind of the first hours is nudged by how far the station's newest reading is from what the fit said at that time. The share carried forward is largest for the next hour and falls to nothing by about 9 hours.",
    source: "The app's calibration (ingest nowcast.py): the share is fitted per model on weeks it wasn't fitted on, and used only where it beat the plain station fit out of sample by 0.3 km/h or more on windy hours at 1, 3 and 6 hours ahead.",
    limits: "Only at the station itself (neighbours' readings didn't help when tested). Not used when the reading is over 2 hours old or flagged as suspect, nor when it looks like an iced or dead sensor (near zero while a model's plain fit says 20 km/h or more, near zero for 3 hours while one said 15, or under 5 km/h while one says 30). Where the model itself has the wind rising 10 km/h or more, the correction is cut by a share fitted on weeks it wasn't fitted on (the upward one is usually cut hardest, since it overshoots when the wind is rising anyway). It carries the model's miss forward; it cannot see a front that hasn't arrived.",
  },
  model: {
    title: "Model 10 m wind", scope: "map",
    what: "The wind 10 m above the model's own ground. Each model smooths the terrain to its grid (2.5 km for HRDPS up to ~28 km for ECMWF), so ridges are lower and valleys shallower than real.",
    source: "The model's publisher: ECCC MSC Datamart (HRDPS, RDPS, GDPS), NOAA NCEP (RRFS), ECMWF open data (CC BY 4.0).",
    limits: "Usually too low on exposed ridgetops and close at sheltered stations.",
  },
  free: {
    title: "700 hPa wind", scope: "map",
    what: "The free wind about 3,000 m up, above most ridges and above the terrain's friction.",
    source: "The same model run, 700 hPa level.",
    limits: "An upper bound: at the stations it ran ~30 km/h high even above 2,200 m.",
  },
  height: {
    title: "Height blend", scope: "map",
    what: `Mixes the 700 hPa wind into the 10 m wind by elevation: none below ${BLEND[0]} m, rising smoothly to all of it at ${BLEND[1]} m. The idea: high ground pokes into the free wind the model's smoothed terrain can't see.`,
    source: "The app's fixed rule (a guess, not fitted).",
    limits: "Ran 15–35 km/h high at high stations: read it as an upper bound on exposed ridgetops. Replaced by WindNinja where a pin or station has a table.",
  },
  wn: {
    title: "WindNinja terrain", scope: "spot",
    what: "Reshapes the 10 m wind with the real terrain around the spot: speed-up over crests, shelter in hollows, turning along valleys. One table per pin or station, from 16 wind directions. Each model gets its own ratio: the spot's speed over the mean across a box the size of that model's grid cell (HRDPS (2.5km), RRFS (3km), RDPS (10km); GDPS and ECMWF the whole 12 km), because a model's wind already stands for the average over its cell.",
    source: "WindNinja 4.0 (US Forest Service fire lab), mass-consistent solver on a 100 m mesh over 12 × 12 km of NRCan MRDEM.",
    limits: "Neutral air only: no thermal, drainage (katabatic) or gap flow, and no lee-side flow separation (the solution is the same if the wind is reversed). Only at pins and stations.",
  },
  fit: {
    title: "Fitted to stations", scope: "map",
    what: "How much 700 hPa wind to mix in, and an overall speed scale, fitted against weather-station observations: globally on the open stations, or a station's own fit at that station. Fitted for the lowest typical miss (mean absolute error), so one gusty hour doesn't drag it.",
    source: "The app's calibration (ingest calib.py), refitted every 3 h; checked on whole weeks it wasn't fitted on and used only if it wins there by 0.3 km/h or more. Scores and tuning on /skill.",
    limits: "Still a model, not the wind at your spot. Open stations are few, and a station's fit says nothing about the next ridge over.",
  },
  turn: {
    title: "Direction turn", scope: "spot",
    what: "Turns the fitted wind; the speed stays the same. At a pin it goes part of the way toward the line of its valley, taken from the terrain within 15 km: less for wind more than 45° off that line, and nothing straight across it. At a station it is that station's own turn, where it has one.",
    source: "The app's calibration, re-tested every 3 h. A model turns pins only if that cuts the direction error by 3° or more on average at stations left out of the fit.",
    limits: "Not at pins from 1,900 m up, where it hasn't beaten the model's own direction. Not on the map: only at pins and stations. At about a third of the stations it made the direction slightly worse.",
  },
  gap: {
    title: "Gap flow", scope: "estimate",
    what: "Valleys, basins and passes narrower than the model grid channel wind down the pressure difference along them: k·√(2Δp/ρ), times a smooth-surface factor over frozen lakes. A separate estimate, drawn dashed; not added to the wind.",
    source: "Each model's pressure ±20 km along the valley axis: its surface pressure reduced to the valley floor with its own 2 m temperature (or sea-level pressure, if that verified better). k fitted on the channelled valley, pass and basin stations (per station where it has its own, per model for pins), refitted every 3 h.",
    limits: "Shown only where it beat the station-fitted 10 m wind on weeks it wasn't fitted on, by 0.3 km/h or more: at a station, its own test; at a pin, the model's test over all channelled stations. The ends are a straight line while valleys bend, and a frozen lake or forest floor can't be told apart.",
  },
};

/** "Banff CS" at a pin that station stands for, else "this station". */
const fitAt = (f: FitUse) => f.ref?.name ?? "this station";
const kmAway = (km: number) => (km < 1 ? "under 1 km away" : `${Math.round(km)} km away`);

const wnTable = (spot: Spot) => spot.fit?.wn ?? spot.wn;

const CORRECTIONS: Correction[] = [
  {
    id: "height", label: () => "Height blend", info: INFO.height,
    gpu: {
      uniforms: { band: "vec2" },
      glsl: "st.w = smoothstep(u_height_band.x, u_height_band.y, elev);",
      values: () => ({ band: [BLEND[0], BLEND[1]] }),
    },
    has: (spot) => blendWeight(2, spot.elev, BLEND) > 0,
    apply: (st, spot) => {
      const w = blendWeight(2, spot.elev, BLEND);
      return { st: { ...st, w }, what: w >= 1 ? `above ${BLEND[1]} m: the 700 hPa wind (${freeTxt(st)})` : `${Math.round(spot.elev)} m: ${pc(w)} of the way to the 700 hPa wind (${freeTxt(st)})` };
    },
  },
  {
    id: "wn", label: () => "WindNinja terrain", info: INFO.wn,
    has: (spot) => !!wnTable(spot),
    apply: (st, spot) => {
      const t = wnTable(spot)!, f0 = dirFrom(st.su, st.sv), [ratio, turn] = wnLookup(t, f0), a = wnAdjust(st.su, st.sv, t);
      const kind = ratio >= 1.03 ? "speed-up" : ratio <= 0.97 ? "sheltered" : "about the same";
      const what = `×${ratio.toFixed(2)}${Math.abs(turn) >= 3 ? `, turned ${Math.round(Math.abs(turn))}° ${turn > 0 ? "clockwise" : "anticlockwise"}` : ""} on the 10 m wind from ${compass(f0)} (${kind} on the 100 m terrain)`;
      // the terrain factor is for the surface wind: it replaces any height blend
      return { st: { ...st, su: a.u, sv: a.v, w: 0, gk: st.gk * a.ratio }, what };
    },
  },
  {
    id: "fit", label: (spot) => spot.fit?.source === "default" ? "No fit yet: 10 m wind" : spot.fit?.ref ? `Fitted at ${spot.fit.ref.name}, ${kmAway(spot.fit.ref.km)}` : spot.fit?.station ? "Fitted to this station" : "Fitted to stations",
    info: INFO.fit,
    gpu: {
      uniforms: { rule: "vec4" }, // lo, hi, wmax, scale
      glsl: "st.w = u_fit_rule.z * smoothstep(u_fit_rule.x, u_fit_rule.y, elev); st.k = u_fit_rule.w; st.gk *= u_fit_rule.w;",
      values: (fit) => ({ rule: fit ? [fit.blend[0], Math.max(fit.blend[1], fit.blend[0] + 1), fit.blend[2], fit.blend[3]] : [0, 1, 0, 1] }),
    },
    has: (spot) => !!spot.fit,
    apply: (st, spot) => {
      const f = spot.fit!, w = fitW(f, spot.elev), k = f.blend[3];
      const what = f.source === "default" ? `${f.how}.`
        : `${f.station ? "" : `${Math.round(spot.elev)} m: `}${pc(w)} of the way to the 700 hPa wind (${freeTxt(st)}), then ×${k.toFixed(2)}. How: ${f.how}.`;
      const turn = f.axisTurn ? `${f.turnAbout}.`
        : !f.turnZ ? undefined : f.station ? `by ${fitAt(f)}'s own fit: ${f.turnAbout}.` : `by ${f.turnAbout}.`;
      const speed = f.arrowZ && f.ref ? ` Speed and direction from ${f.ref.name}'s arrow fit (it stretches and turns the wind, by direction).`
        : f.arrowZ ? ` Speed from ${fitAt(f)}'s arrow fit (it stretches the wind by direction).`
        : f.b != null ? ` Speed grows as speed^${f.b.toFixed(2)} (×${k.toFixed(2)} at ${speedText(POW_S0)}), ${fitAt(f)}'s own power law.` : "";
      return { st: { ...st, w, k, gk: st.gk * k, b: f.b ?? 1, az: f.arrowZ ?? null, tz: f.turnZ ?? null, tf: f.turnFrac ?? 1, ax: f.axisTurn?.axis ?? null, af: f.axisTurn?.frac ?? 0 }, what: what + speed, turn };
    },
  },
  {
    id: "now", label: () => "Latest reading", info: INFO.now,
    infoFor: (spot) => {
      const n = spot.now;
      if (!n) return INFO.now;
      const age = ageTxt(Date.now() - n.reading.at);
      return { ...INFO.now, what: `${n.reading.name} reported ${speedText(n.reading.spd)} at ${fmtClock(n.reading.at)} (${age} old now); this model's fitted wind said ${fmtSpeed(n.fitted)} then. ${INFO.now.what}` };
    },
    has: (spot) => nowAdj(spot) != null,
    apply: (st, spot) => {
      const n = spot.now!, [fu, fv] = outFit(st), j = nowAdj(spot, Math.hypot(fu, fv) * 3.6)!;
      const ahead = (j.k - n.fit.age_h).toFixed(0);
      const what = `${n.reading.name} read ${speedText(n.reading.spd)} at ${fmtClock(n.reading.at)}; the fitted wind said ${fmtSpeed(n.fitted)} then (${sgn(j.e)}). ${Math.round(j.a * 100)}% of it carried to ${ahead} h ahead: ${sgn(j.delta)} ${unitLabel()}.`
        + (j.damp < 1 ? ` The model itself has the wind rising ${speedText(n.fit.rise_kmh)} or more by then, so an ${j.e < 0 ? "downward" : "upward"} correction is cut to ${Math.round(j.damp * 100)}%.` : "");
      return { st: { ...st, nc: (st.nc ?? 0) + j.delta }, what };
    },
  },
];
const BY_ID = Object.fromEntries(CORRECTIONS.map((c) => [c.id, c])) as Record<CorrId, Correction>;
/** When two selected corrections conflict, the earlier one wins. */
const PRIORITY: CorrId[] = ["fit", "wn", "height"];

/** Whether a and b can't both run here; the reason b is off when a is on. */
function conflict(a: CorrId, b: CorrId, spot: Spot): string | null {
  const k = [a, b].sort().join("+");
  if (k === "height+wn") return a === "wn" ? "WindNinja's terrain factor replaces it here (both carry the model's smooth surface to the real terrain)" : "the height blend is on instead";
  if (k === "fit+height") return a === "fit" ? "the fit has its own height mix" : "the height blend is on instead";
  if (k === "fit+wn" && !spot.fit?.wn) {
    if (a !== "fit") return "WindNinja is on instead";
    return spot.fit?.source === "default" ? "with no fit, the Fitted level shows the plain 10 m wind" : "the fit was made on the plain 10 m wind, so it would count the terrain twice";
  }
  return null;
}

/** What the WindNinja switch says on the Fitted level, where `resolve` decides without it (pipeline.spec holds that). */
export const WN_IDLE = "This switch changes nothing while “Fitted to stations” is on: that level uses each model’s fit, or a simpler wind where it has none. WindNinja is part of it only at stations whose own fit was made on WindNinja’s wind, and at pins that use such a station, and there it is always on.";

/** The corrections that run, and why each listed one doesn't. `force` switches one on (for "would give"). */
function resolve(choice: Choice, spot: Spot, force?: CorrId): { act: Set<CorrId>; why: Partial<Record<CorrId, string>> } {
  const act = new Set<CorrId>(), why: Partial<Record<CorrId, string>> = {};
  if (choice.base === "700") return { act, why };
  const sel = new Set(choice.on);
  if (force) sel.add(force);
  const order = (force && force !== "now" ? [force, ...PRIORITY.filter((x) => x !== force)] : PRIORITY).filter((x) => x !== "now");
  for (const id of order) {
    if (!BY_ID[id].has(spot)) continue;
    if (!sel.has(id)) { why[id] = "off"; continue; }
    const by = [...act].map((a) => conflict(a, id, spot)).find((r) => r);
    if (by) { why[id] = by; continue; }
    act.add(id);
  }
  if (act.has("fit") && spot.fit?.wn) { act.add("wn"); delete why.wn; } // this station's fit was made on WindNinja's wind
  if (BY_ID.now.has(spot)) {  // the latest reading corrects the fitted wind, so it needs it
    if (act.has("fit") && sel.has("now")) act.add("now");
    else why.now = sel.has("now") ? "it corrects the station-fitted wind, which is off" : "off";
  }
  return { act, why };
}

function start(uv: readonly number[], base: Base): State {
  const [u10, v10, u7, v7] = uv;
  return { su: u10, sv: v10, fu: u7, fv: v7, w: base === "700" ? 1 : 0, k: 1, gk: 1 };
}
function out(st: State): [number, number] {
  const [u, v] = outFit(st);
  const sp = Math.hypot(u, v);
  if (!st.nc || !(sp > 0)) return [u, v];
  const s = Math.max(0, sp + st.nc / 3.6) / sp;  // the reading's correction moves the speed, not the direction
  return [u * s, v * s];
}
function outFit(st: State): [number, number] {
  const u = (1 - st.w) * st.su + st.w * st.fu, v = (1 - st.w) * st.sv + st.w * st.fv;
  let ou: number, ov: number;
  if (st.az) {  // the arrow: c(θ)·V sets speed and direction together
    const [cr, ci] = arrowC(st.az, u, v);
    return [cr * u - ci * v, cr * v + ci * u];
  }
  const sp = Math.hypot(u, v);
  if (st.b != null && st.b !== 1 && sp > 0) {
    const s = st.k * POW_S0 * Math.pow((sp * 3.6) / POW_S0, st.b) / 3.6;
    ou = (u / sp) * s; ov = (v / sp) * s;
  } else { ou = st.k * u; ov = st.k * v; }
  if (st.tz) {  // the turn: rotate by the angle of c(θ)
    const [cr, ci] = arrowC(st.tz, u, v), a = Math.atan2(ci, cr) * (st.tf ?? 1), c = Math.cos(a), s = Math.sin(a);
    return [c * ou - s * ov, s * ou + c * ov];
  }
  if (st.ax != null && st.af) return towardAxis(ou, ov, st.ax, st.af);
  return [ou, ov];
}

function runChain(uv: readonly number[], spot: Spot, choice: Choice, force?: CorrId) {
  const { act, why } = resolve(choice, spot, force);
  let st = start(uv, choice.base);
  const done: { id: CorrId; st: State; what: string; turn?: string }[] = [];
  for (const c of CORRECTIONS) {
    if (!act.has(c.id)) continue;
    const r = c.apply(st, spot);
    st = r.st;
    done.push({ id: c.id, st, what: r.what, turn: r.turn });
  }
  return { st, act, why, done };
}

export interface Corrected {
  /** Corrected wind, m/s, toward east/north. */
  u: number;
  v: number;
  /** Multiply the model's gust by this (terrain and scale corrections). */
  gk: number;
}

/** The corrected wind (fast path, for series and the map cursor). */
export function corrected(uv: readonly number[], spot: Spot, choice: Choice): Corrected {
  const { st } = runChain(uv, spot, choice);
  const [u, v] = out(st);
  // the gust follows the surface wind's scaling: with a power law or arrow that is the speed ratio here
  let gk = st.gk;
  if (st.nc) {  // the latest-reading correction moves the gust by the same ratio (the branch below sees it in u, v)
    const [fu, fv] = outFit(st), s1 = Math.hypot(fu, fv);
    if (!(st.az || (st.b != null && st.b !== 1)) && s1 > 0) gk *= Math.hypot(u, v) / s1;
  }
  if (st.az || (st.b != null && st.b !== 1)) {
    const bu = (1 - st.w) * st.su + st.w * st.fu, bv = (1 - st.w) * st.sv + st.w * st.fv, s0 = Math.hypot(bu, bv);
    if (s0 > 0) gk = (st.gk / st.k) * (Math.hypot(u, v) / s0);
  }
  return { u, v, gk };
}

/** As a 4-vector for slopeWind with weight 0. */
export const asUv = (c: Corrected): [number, number, number, number] => [c.u, c.v, c.u, c.v];

/** The model's gust after the corrections: scaled like the surface wind, never below the wind. */
export const correctedGust = (g0: number | null | undefined, c: Corrected): number | null =>
  g0 == null ? null : Math.max(kmh(c.u, c.v), g0 * c.gk);

export interface Step {
  /** "turn" is the fit's direction turn: it comes and goes with the fit, but is shown as a step of its own. */
  key: "model" | "turn" | CorrId;
  label: string;
  /** What it did here (or would do), in words. */
  detail: string;
  /** Why it is off, if it is (null when on). */
  off: string | null;
  info: CorrInfo;
  /** For the fit: where its numbers come from, here. */
  source?: string;
  /** Wind after this step (on) or what switching it on would give (off), km/h. */
  speed: number;
  from: number;
}

/**
 * Every correction that exists at this spot, in chain order, applied or not, with what it did or
 * would do. The last step that is on gives the wind shown.
 */
export function trace(uv: readonly number[], spot: Spot, choice: Choice, model: string, run: string | null = null): Step[] {
  const base = choice.base === "700";
  const [u10, v10, u7, v7] = uv;
  const steps: Step[] = [{
    key: "model", label: `${model} ${base ? "700 hPa" : "10 m"}`, off: null, info: base ? INFO.free : INFO.model,
    detail: base ? "the free wind about 3,000 m up, above most ridges" : "the model's surface wind, over its smoothed terrain",
    source: run ?? model,
    speed: base ? kmh(u7, v7) : kmh(u10, v10), from: base ? dirFrom(u7, v7) : dirFrom(u10, v10),
  }];
  if (base) return steps;
  const r = runChain(uv, spot, choice);
  // an arrow fit sets speed and direction together, so it has no turn to split off
  const unturned = (st: State): State => (st.az ? st : { ...st, tz: null, ax: null });
  const windOf = (st: State) => { const [u, v] = out(st); return { speed: kmh(u, v), from: dirFrom(u, v) }; };
  for (const c of CORRECTIONS) {
    if (!c.has(spot)) continue;
    const d = r.done.find((x) => x.id === c.id);
    const step: Step = { key: c.id, label: c.label(spot), info: c.infoFor?.(spot) ?? c.info, off: d ? null : r.why[c.id] ?? "off", detail: "", speed: 0, from: 0 };
    if (c.id === "fit") step.source = spot.fit?.about;
    const f = d ? null : runChain(uv, spot, choice, c.id), at = d ?? f!.done.find((x) => x.id === c.id), st = d ? d.st : f!.st;
    Object.assign(step, { detail: (at?.what ?? "") + (d && c.id === "wn" && r.act.has("fit") && spot.fit?.wn ? `; part of ${fitAt(spot.fit)}'s fit` : ""), ...windOf(c.id === "fit" ? unturned(st) : st) });
    steps.push(step);
    if (c.id === "fit" && at?.turn && !st.az) {
      const to = windOf(st), by = Math.round(((to.from - step.from + 540) % 360) - 180);
      steps.push({ key: "turn", label: "Direction turn", info: INFO.turn, off: d ? null : "it is part of “Fitted to stations”, which is off", ...to,
        detail: `${by ? `${Math.abs(by)}° ${by > 0 ? "clockwise" : "anticlockwise"}` : "No turn at this wind"}: ${at.turn}` });
    }
  }
  return steps;
}

/** The step whose wind is shown: the last one that is on. */
export const shownStep = (steps: Step[]): Step => [...steps].reverse().find((s) => !s.off) ?? steps[0];

// ---------------------------------------------------------------- settings <-> choice

/** The user's choice from the settings: wind level 0 = 10 m, 1 = 700 hPa, 2 = height blend, 3 = fitted; plus WindNinja. */
export function choiceOf(level: Level, wn: boolean): Choice {
  const on = new Set<CorrId>();
  if (level === 2) on.add("height");
  if (level === 3) { on.add("fit"); on.add("now"); }
  if (wn) on.add("wn");
  return { base: level === 1 ? "700" : "10m", on };
}

/** Settings after switching a correction on or off (height and fit share the wind level). */
export function toggle(id: CorrId | "free", on: boolean, level: Level): { level?: Level; wn?: boolean } {
  if (id === "wn") return { wn: on };
  if (id === "now") return {};  // follows the fitted level at stations
  const lv = id === "height" ? 2 : id === "fit" ? 3 : 1;
  return { level: on ? lv : level === lv ? 0 : level };
}

/** A stable string for query keys. */
export const choiceKey = (c: Choice): string => `${c.base}:${[...c.on].sort().join(",")}`;

/** The fixed presets drawn in the chart's "every correction" view. */
export const PRESETS: { key: "10m" | "wn" | "blend" | "700" | "fit"; choice: Choice; needs?: CorrId }[] = [
  { key: "10m", choice: { base: "10m", on: new Set() } },
  { key: "wn", choice: { base: "10m", on: new Set(["wn"]) }, needs: "wn" },
  { key: "blend", choice: { base: "10m", on: new Set(["height"]) }, needs: "height" },
  { key: "700", choice: { base: "700", on: new Set() } },
  { key: "fit", choice: { base: "10m", on: new Set(["fit"]) }, needs: "fit" },
];

/** Whether a correction exists at the spot (e.g. WindNinja only where there is a table). */
export const available = (id: CorrId, spot: Spot): boolean => BY_ID[id].has(spot);

// ---------------------------------------------------------------- the map (GPU shader, arrows, snow)

const GPU = CORRECTIONS.filter((c) => c.gpu);

/**
 * GLSL for the layer shader: the chain's state, every map-wide correction's uniforms, and
 * `St chain(vec4 uv, float elev)`, which runs the corrections switched on by u_on_<id> in chain order.
 * Wind = st.k * mix(st.s, st.f, st.w), as `out` below.
 */
export function mapShaderChain(): string {
  const decl = GPU.flatMap((c) => [`uniform int u_on_${c.id};`, ...Object.entries(c.gpu!.uniforms).map(([n, t]) => `uniform ${t} u_${c.id}_${n};`)]);
  const body = GPU.map((c) => `  if (u_on_${c.id} == 1) { ${c.gpu!.glsl} }`);
  return [
    "struct St { vec2 s; vec2 f; float w; float k; float gk; };",
    "uniform int u_base;   // 0 = the model's 10 m wind, 1 = 700 hPa",
    ...decl,
    "St chain(vec4 uv, float elev) {",
    "  St st = St(uv.xy, uv.zw, u_base == 1 ? 1.0 : 0.0, 1.0, 1.0);",
    "  if (u_base == 0) {",
    ...body.map((l) => "  " + l),
    "  }",
    "  return st;",
    "}",
  ].join("\n");
}

/** Which corrections run on the map: the user's choice, map-wide ones only, conflicts settled as at a spot. */
function mapActive(choice: Choice, fit: FitUse | null): Set<CorrId> {
  const spot: Spot = { elev: 1e5, wn: null, fit }; // every elevation-dependent correction exists somewhere
  const { act } = resolve({ base: choice.base, on: new Set([...choice.on].filter((id) => BY_ID[id].gpu)) }, spot);
  return act;
}

export interface MapUniforms {
  ints: Record<string, number>;
  floats: Record<string, number[]>;
}

/** Uniform values for mapShaderChain under a choice (the map uses the selected model's global fit). */
export function mapUniforms(choice: Choice, fit: FitUse | null): MapUniforms {
  const act = mapActive(choice, fit);
  const ints: Record<string, number> = { u_base: choice.base === "700" ? 1 : 0 }, floats: Record<string, number[]> = {};
  for (const c of GPU) {
    ints[`u_on_${c.id}`] = act.has(c.id) ? 1 : 0;
    for (const [n, v] of Object.entries(c.gpu!.values(fit))) floats[`u_${c.id}_${n}`] = v;
  }
  return { ints, floats };
}

/**
 * The map's wind at one place (the CPU twin of the shader, for arrows and snow): m/s toward
 * east/north. `scaled` false leaves out the speed scale (snow transport mixes heights, not speeds).
 */
export function mapWind(uv: readonly number[], elev: number, choice: Choice, fit: FitUse | null, scaled = true): [number, number] {
  const act = mapActive(choice, fit);
  let st = start(uv, choice.base);
  const spot: Spot = { elev, wn: null, fit };
  for (const c of GPU) if (act.has(c.id) && c.has(spot)) st = c.apply(st, spot).st;
  return scaled ? out(st) : out({ ...st, k: 1 });
}
