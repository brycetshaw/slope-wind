// What the colour legend says for the current settings.

import type { Settings } from "./settings";
import { css, fullSpeed, slopeAlpha, slopeColor, slopeStrength } from "./slopecolor";
import { SNOW_FULL, SNOW_MIN_SLOPE } from "./snow";
import type { Manifest } from "./types";
import { fmtSpeed, unitLabel } from "./units";

export interface LegendNote {
  text: string;
  swatch?: string;
  opacity?: number;
  /** A gradient swatch, drawn wider. */
  wide?: boolean;
}

export interface LegendModel {
  /** CSS background of the colour ramp. */
  ramp: string;
  /** Left, middle and right labels under the ramp. */
  labels: [string, string, string];
  /** The wind-strength strip, over a light ground. `min` marks the minimum wind (`at`: share of the width), where there is room. */
  fade?: { ramp: string; full: string; min: { at: number; label: string } | null; text: string };
  notes: LegendNote[];
}

const gradient = (n: number, at: (x: number) => string) =>
  `linear-gradient(90deg, ${Array.from({ length: n + 1 }, (_, i) => `${at(i / n)} ${Math.round((1000 * i) / n) / 10}%`).join(", ")})`;

export function legendModel(s: Pick<Settings, "compare" | "comp" | "scale" | "smin" | "flatDeg" | "filter" | "stripes" | "a" | "b">, manifest: Manifest | null): LegendModel {
  if (s.comp === 2) {
    return {
      ramp: "linear-gradient(90deg, #cccccc, #9e1a85)",
      labels: ["none", "loading", `strong (${SNOW_FULL}+)`],
      notes: [
        { text: "cross-loading", swatch: "#ed9919" },
        { text: "scouring (windward)", swatch: "#739ecc" },
        { text: "reverse loading", swatch: "repeating-linear-gradient(135deg, #ffdb1a 0 3px, #9e1a85 3px 6px)", wide: true },
        { text: `slopes under ${SNOW_MIN_SLOPE}° grey; 1 = one hour of ${fmtSpeed(50)} ${unitLabel()} wind over loose snow` },
      ],
    };
  }
  const diff = s.compare === "diff";
  const cross = s.comp === 1;
  const k = diff ? s.scale / 2 : s.scale;
  const angle = !diff && !cross;                    // the up/down slope view: hue by angle, strength by total wind
  const green = css(slopeColor(0, 0.5));
  const ramp = diff
    ? "linear-gradient(90deg, #0d8c4d, #cccccc 50%, #7338c7)"
    : cross
      ? "linear-gradient(90deg, #00948c, #cccccc 50%, #ed7814)"
      : gradient(12, (x) => css(slopeColor(180 * x, 0.5)));
  const what = cross ? "cross-slope" : "uphill";
  const labels: [string, string, string] = diff
    ? [`B more ${what} −${fmtSpeed(k)}`, "same", `+${fmtSpeed(k)} A more ${what}`]
    : cross
      ? [`${fmtSpeed(k)} from right`, "0", `${fmtSpeed(k)} from left ${unitLabel()}`]
      : ["up the slope", "across", "down the slope"];
  const full = fullSpeed(s.smin, s.scale);
  const fade: LegendModel["fade"] = angle
    ? {
        ramp: gradient(24, (x) => css(slopeColor(0, slopeStrength(x * full, s.smin, s.scale)), slopeAlpha(x * full, s.smin, s.scale))),
        full: `${fmtSpeed(full)}+ ${unitLabel()}`,
        min: s.smin / full >= 0.1 && s.smin / full <= 0.7 ? { at: s.smin / full, label: fmtSpeed(s.smin) } : null,
        text: s.smin > 0
          ? `Total wind: nearly clear below ${fmtSpeed(s.smin)} ${unitLabel()}, then more solid and darker up to ${fmtSpeed(full)}`
          : `Total wind: more solid and darker up to ${fmtSpeed(full)} ${unitLabel()}`,
      }
    : undefined;
  const notes: LegendNote[] = [];
  if (angle) notes.push({ text: `flat ground (< ${s.flatDeg}°): green in any wind direction`, swatch: green });
  if (cross) notes.push({ text: `flat ground (< ${s.flatDeg}°): total wind`, swatch: `linear-gradient(90deg, #ccc, ${green})`, wide: true });
  if (s.filter && !diff) notes.push(angle ? { text: "pale grey: enough wind, but outside the kite filter", swatch: "#dcdad6" } : { text: "outside kite filter", swatch: "#eee", opacity: 0.5 });
  if (s.filter && s.stripes && !diff) {
    notes.push({ text: "stripes: wind direction, point and dark end downwind", swatch: "linear-gradient(90deg, #11111100, #111) center / 18px 2px no-repeat " + green, wide: true });
  }
  if (cross) notes.push({ text: "Left/right as you face uphill." });
  if (diff) notes.push({ text: `A = ${manifest?.models[s.a]?.label ?? s.a}, B = ${manifest?.models[s.b]?.label ?? s.b}` });
  return { ramp, labels, fade, notes };
}
