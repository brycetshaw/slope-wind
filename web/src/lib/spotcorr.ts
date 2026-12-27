// What each wind correction does at the selected spot, for the corrections dialog: the pipeline's own steps for one
// model at one time, plus the gust and the gap-flow estimate, which are not steps.

import { short } from "./corrections";
import type { FitUse } from "./calib";
import { gapAt, type GapFile } from "./gap";
import { corrected, correctedGust, trace, type Choice, type Spot, type Step } from "./pipeline";
import { uvAt } from "./point";
import type { ChartSeries } from "./types";
import type { WnTable } from "./windninja";

export interface HereCtx {
  /** The spot's name, for the heading. */
  name: string;
  elev: number;
  t: number;
  /** A saved pin, a weather station, or any other point on the map. */
  kind: "pin" | "station" | "point";
  series: readonly ChartSeries[];
  fits: Record<string, FitUse> | null;
  wnTables: Record<string, WnTable> | null;
  gap: GapFile | null;
  /** The model whose wind the card shows (the middle one), if any. */
  middle: string | null;
  /** Why the station's latest reading isn't used, if it isn't. */
  nowWhy: string | null;
}

export interface Wind { speed: number; from: number }
export interface Effect {
  /** The wind before and after (km/h); `off`: what switching it on would give, and why it is off. */
  before: Wind; after: Wind; off: string | null; detail: string;
}
export interface Here {
  model: Wind;
  shown: Wind;
  /** What a correction does here, or null where it doesn't exist. */
  effect: (key: Step["key"]) => Effect | null;
  /** The 700 hPa wind: what is shown with that switch on, else what it would give. */
  free: Effect;
  gust: { before: number; after: number } | null;
  gap: Wind | null;
}

/** The models with wind at the spot and time, the card's first. */
export const hereModels = (h: HereCtx): { key: string; label: string }[] =>
  h.series.filter((s) => s.key !== "obs" && !s.extra && uvAt(s, h.t)).map((s) => ({ key: s.key, label: short(s.label) }))
    .sort((a, b) => +(b.key === h.middle) - +(a.key === h.middle));

/** What a step did, without where its numbers come from (the step list has that). */
function brief(s: Step, fit: FitUse | null): string {
  const by = fit?.ref ? `${fit.ref.name}'s own fit` : fit?.station ? "this station's own fit" : null;
  if (s.key === "turn") return s.detail.split(": ")[0]! + (by && fit?.turnZ ? `, by ${by}` : "");
  if (s.key !== "fit") return s.detail;
  const how = fit?.arrowZ ? ", then stretched and turned by direction" : fit?.b != null ? ", then scaled by a power law" : null;
  return (by ? `${by}: ` : "") + (how ? s.detail.split(", then ×")[0]! + how : s.detail.split(". How: ")[0]!);
}

export function hereOf(h: HereCtx, key: string, choice: Choice): Here | null {
  const ser = h.series.find((s) => s.key === key), uv = ser && uvAt(ser, h.t);
  if (!ser || !uv) return null;
  const spot: Spot = { elev: h.elev, wn: h.wnTables?.[key] ?? null, fit: h.fits?.[key] ?? null, now: ser.now ?? null, at: h.t };
  const steps = trace(uv, spot, choice, short(ser.label));
  const on = steps.filter((s) => !s.off), wind = ({ speed, from }: Step): Wind => ({ speed, from });
  const g = gapAt(h.gap, key, h.t);
  // the series keeps the gust as a factor on the model's own 10 m wind
  const j = ser.times.findIndex((x) => x >= h.t), gf = ser.gf?.[j], raw = gf == null ? null : gf * Math.hypot(ser.uv![j]![0]!, ser.uv![j]![1]!) * 3.6;
  const c = corrected(ser.uv![j]!, { ...spot, at: ser.times[j]! }, choice), gust = choice.base === "700" ? null : correctedGust(raw, c);
  const ten = trace(uv, spot, { base: "10m", on: new Set() }, "")[0]!, free = trace(uv, spot, { base: "700", on: new Set() }, "")[0]!;
  return {
    free: { before: wind(ten), after: wind(free), off: choice.base === "700" ? null : "off", detail: "" },
    model: wind(ten), shown: wind(on.at(-1)!),
    effect: (k) => {
      const i = steps.findIndex((s) => s.key === k), s = steps[i];
      if (!s) return null;
      const prev = s.off ? on.at(-1)! : steps.slice(0, i).reverse().find((x) => !x.off)!;
      return { before: wind(prev), after: wind(s), off: s.off, detail: brief(s, spot.fit) };
    },
    gust: raw == null || gust == null ? null : { before: raw, after: gust },
    gap: g && { speed: g.est, from: g.frm },
  };
}
