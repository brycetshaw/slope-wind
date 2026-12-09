// How the point view's wind number is built, one step at a time, so each correction shows what it
// did: the model's wind, the height blend toward 700 hPa, or instead WindNinja's terrain factor on
// the 10 m wind (the two are alternative ways from the model's smooth surface to the real terrain).

import { BLEND } from "./point";
import { blendWeight, compass, type Level } from "./data";
import { wnLookup, type WnTable } from "./windninja";
import { fitW, type FitUse } from "./calib";

export interface WindStep {
  key: "model" | "height" | "wn" | "fit";
  label: string;
  /** What the step did, in words. */
  detail: string;
  /** Where its numbers come from (attribution). */
  source?: string;
  /** Wind after this step, km/h, and where it comes from. */
  speed: number;
  from: number;
  /** For an optional step: whether it is applied (if not, `speed` is what it would give). */
  on?: boolean;
  /** The setting a checkbox on this row switches, if any. */
  toggle?: "wn" | "fit";
}

const from = (u: number, v: number) => ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
const kmh = (u: number, v: number) => Math.hypot(u, v) * 3.6;

const PROVIDER: [RegExp, string][] = [
  [/^(HRDPS|RDPS|GDPS)/i, "Environment and Climate Change Canada (MSC Datamart)"],
  [/^RRFS/i, "NOAA NCEP (NOMADS)"],
  [/^ECMWF/i, "ECMWF open data (CC BY 4.0)"],
];
const provider = (model: string) => PROVIDER.find(([re]) => re.test(model))?.[1] ?? "the model's publisher";

const SRC_BLEND = `the app's fixed rule, ${BLEND[0]}–${BLEND[1]} m smoothstep (a guess, not fitted: it ran 15–35 km/h high at high stations; scores on /skill)`;
const SRC_WN = "WindNinja 4.0 (US Forest Service fire lab): mass-consistent solver on a 100 m terrain mesh, run for this spot for 16 wind directions; no thermal, drainage or gap flow";

/** WindNinja's ratio and turn on a 10 m wind (m/s). */
function wnApply(u: number, v: number, wn: WnTable) {
  const f0 = from(u, v), [ratio, turn] = wnLookup(wn, f0), f = ((f0 + turn) * Math.PI) / 180, s = Math.hypot(u, v) * ratio;
  const what = `×${ratio.toFixed(2)}${Math.abs(turn) >= 3 ? `, turned ${Math.round(Math.abs(turn))}° ${turn > 0 ? "clockwise" : "anticlockwise"}` : ""}`;
  const kind = ratio >= 1.03 ? "speed-up" : ratio <= 0.97 ? "sheltered" : "about the same";
  return { u: -s * Math.sin(f), v: -s * Math.cos(f), what: `${what} on the 10 m wind from ${compass(f0)} (${kind} on the 100 m terrain)` };
}

/**
 * The steps from the model's wind at a spot ([u10, v10, u700, v700] m/s) to the wind the point view
 * shows, every correction listed whether applied or not, each with its source. The last step that
 * is on gives the shown wind. `run` names the model run ("RRFS 3 km · run 08/12 12Z +7 h").
 */
export function windSteps(uv: readonly number[], elev: number, level: Level, model: string, wn: WnTable | null, wnOn: boolean,
  fit: FitUse | null = null, run: string | null = null): WindStep[] {
  const steps: WindStep[] = [];
  const [u10, v10, u7, v7] = uv;
  const src = `${run ?? model}, from ${provider(model)}`;
  if (level === 3 && fit) return fittedSteps(uv, elev, model, fit, wn, src);
  if (level === 1) {
    steps.push({ key: "model", label: `${model} 700 hPa`, detail: "the free wind about 3,000 m up, above most ridges", source: src, speed: kmh(u7, v7), from: from(u7, v7) });
  } else {
    steps.push({ key: "model", label: `${model} 10 m`, detail: "the model's surface wind, over its smoothed terrain", source: src, speed: kmh(u10, v10), from: from(u10, v10) });
  }
  const w = blendWeight(level, elev, BLEND);
  let u = u10 * (1 - w) + u7 * w, v = v10 * (1 - w) + v7 * w;
  const wnUsed = !!wn && wnOn && level !== 1;
  if (level === 2 && w > 0) {
    steps.push({
      key: "height", label: "Height blend", on: !wnUsed, source: SRC_BLEND,
      detail: w >= 1 ? `above ${BLEND[1]} m: the 700 hPa wind (${Math.round(kmh(u7, v7))} from ${compass(from(u7, v7))})`
        : `${Math.round(elev)} m: ${Math.round(w * 100)}% of the way to the 700 hPa wind (${Math.round(kmh(u7, v7))} from ${compass(from(u7, v7))})`,
      speed: kmh(u, v), from: from(u, v),
    });
  }
  if (wnUsed || (wn && level !== 1)) { u = u10; v = v10; } // WindNinja works on the surface wind
  if (wn && level !== 1 && kmh(u, v) > 0) {
    const a = wnApply(u, v, wn);
    steps.push({
      key: "wn", label: "WindNinja terrain", on: wnOn, toggle: "wn", source: SRC_WN,
      detail: `${a.what}${level === 2 && w > 0 ? "; replaces the height blend" : ""}`,
      speed: kmh(a.u, a.v), from: from(a.u, a.v),
    });
  }
  // the station-fitted correction, listed (off) so it's visible what it would give
  if (fit && level !== 1) {
    const f = fittedSteps(uv, elev, model, fit, null, src);
    steps.push({ ...f[f.length - 1], on: false });
  }
  return steps;
}

/** Height-blend rows that WindNinja replaced say so. */
export const stepNote = (st: WindStep): string => (st.key === "height" && st.on === false ? "not used with WindNinja (its terrain factor is for the surface wind): " : "");

/** The step whose wind is shown: the last one that is applied. */
export const shownStep = (steps: WindStep[]): WindStep => [...steps].reverse().find((s) => s.on !== false) ?? steps[0];

/**
 * The fitted level: model 10 m, WindNinja if this station's fit uses it (else listed as not used),
 * then the fitted mix and scale.
 */
function fittedSteps(uv: readonly number[], elev: number, model: string, fit: FitUse, wn: WnTable | null, src: string): WindStep[] {
  const [u10, v10, u7, v7] = uv;
  const steps: WindStep[] = [{ key: "model", label: `${model} 10 m`, detail: "the model's surface wind, over its smoothed terrain", source: src, speed: kmh(u10, v10), from: from(u10, v10) }];
  let bu = u10, bv = v10;
  if (fit.wn && kmh(u10, v10) > 0) {
    const a = wnApply(u10, v10, fit.wn);
    bu = a.u; bv = a.v;
    steps.push({ key: "wn", label: "WindNinja terrain", detail: `${a.what}; part of this station's fit`, source: SRC_WN, speed: kmh(bu, bv), from: from(bu, bv) });
  } else if (wn && kmh(u10, v10) > 0) {
    const a = wnApply(u10, v10, wn);
    steps.push({ key: "wn", label: "WindNinja terrain", on: false, source: SRC_WN, speed: kmh(a.u, a.v), from: from(a.u, a.v),
      detail: `${a.what}. Not used: ${fit.source === "default" ? "with no fit, the Fitted level shows the model's plain 10 m wind (the 10 m level shows it with WindNinja)" : "the fit was made on the plain 10 m wind, so it would count the terrain twice"}` });
  }
  const w = fitW(fit, elev), k = fit.blend[3];
  const u = (bu * (1 - w) + u7 * w) * k, v = (bv * (1 - w) + v7 * w) * k;
  const none = fit.source === "default";
  steps.push({
    key: "fit", toggle: "fit", source: fit.about,
    label: none ? `No ${model} fit yet: 10 m wind` : fit.station ? "Fitted to this station" : "Fitted to stations",
    detail: none ? `${fit.how}.`
      : `${fit.station ? "" : `${Math.round(elev)} m: `}${Math.round(w * 100)}% of the way to the 700 hPa wind (${Math.round(kmh(u7, v7))} from ${compass(from(u7, v7))}), then ×${k.toFixed(2)}. How: ${fit.how}.`,
    speed: kmh(u, v), from: from(u, v),
  });
  return steps;
}
