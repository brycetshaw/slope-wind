// How the point view's wind number is built, one step at a time, so each correction shows what it
// did: the model's wind, the height blend toward 700 hPa, or instead WindNinja's terrain factor on
// the 10 m wind (the two are alternative ways from the model's smooth surface to the real terrain).

import { BLEND } from "./point";
import { blendWeight, compass, type Level } from "./data";
import { wnLookup, type WnTable } from "./windninja";

export interface WindStep {
  key: "model" | "height" | "wn";
  label: string;
  /** What the step did, in words. */
  detail: string;
  /** Wind after this step, km/h, and where it comes from. */
  speed: number;
  from: number;
  /** For an optional step: whether it is applied (if not, `speed` is what it would give). */
  on?: boolean;
}

const from = (u: number, v: number) => ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;

/**
 * The steps from the model's wind at a spot ([u10, v10, u700, v700] m/s) to the wind the point view
 * shows. The last step that is on gives the shown wind.
 */
export function windSteps(uv: readonly number[], elev: number, level: Level, model: string, wn: WnTable | null, wnOn: boolean): WindStep[] {
  const kmh = (u: number, v: number) => Math.hypot(u, v) * 3.6;
  const steps: WindStep[] = [];
  const [u10, v10, u7, v7] = uv;
  if (level === 1) {
    steps.push({ key: "model", label: `${model} 700 hPa`, detail: "the free wind about 3,000 m up, above most ridges", speed: kmh(u7, v7), from: from(u7, v7) });
  } else {
    steps.push({ key: "model", label: `${model} 10 m`, detail: "the model's surface wind, over its smoothed terrain", speed: kmh(u10, v10), from: from(u10, v10) });
  }
  const w = blendWeight(level, elev, BLEND);
  let u = u10 * (1 - w) + u7 * w, v = v10 * (1 - w) + v7 * w;
  const wnUsed = !!wn && wnOn && level !== 1;
  if (level === 2 && w > 0) {
    steps.push({
      key: "height", label: "Height blend", on: !wnUsed,
      detail: w >= 1 ? `above ${BLEND[1]} m: the 700 hPa wind (${Math.round(kmh(u7, v7))} from ${compass(from(u7, v7))})`
        : `${Math.round(elev)} m: ${Math.round(w * 100)}% of the way to the 700 hPa wind (${Math.round(kmh(u7, v7))} from ${compass(from(u7, v7))})`,
      speed: kmh(u, v), from: from(u, v),
    });
  }
  if (wnUsed || (wn && level !== 1)) { u = u10; v = v10; } // WindNinja works on the surface wind
  if (wn && level !== 1 && kmh(u, v) > 0) {
    const f0 = from(u, v), [ratio, turn] = wnLookup(wn, f0), f = ((f0 + turn) * Math.PI) / 180, s = Math.hypot(u, v) * ratio;
    const what = `×${ratio.toFixed(2)}${Math.abs(turn) >= 3 ? `, turned ${Math.round(Math.abs(turn))}° ${turn > 0 ? "clockwise" : "anticlockwise"}` : ""}`;
    steps.push({
      key: "wn", label: "WindNinja terrain", on: wnOn,
      detail: `${what} on the 10 m wind from ${compass(f0)} (${ratio >= 1.03 ? "speed-up" : ratio <= 0.97 ? "sheltered" : "about the same"} on the 100 m terrain)${level === 2 && w > 0 ? "; replaces the height blend" : ""}`,
      speed: s * 3.6, from: (from(-s * Math.sin(f), -s * Math.cos(f))),
    });
    u = -s * Math.sin(f); v = -s * Math.cos(f);
  }
  return steps;
}

/** The step whose wind is shown: the last one that is applied. */
/** Height-blend rows that WindNinja replaced say so. */
export const stepNote = (st: WindStep): string => (st.key === "height" && st.on === false ? "not used with WindNinja (its terrain factor is for the surface wind): " : "");

export const shownStep = (steps: WindStep[]): WindStep => [...steps].reverse().find((s) => s.on !== false) ?? steps[0];
