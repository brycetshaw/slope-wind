// How far apart the models are at a spot. Models of different resolution fail in different
// directions, so we never average them: we show the range and say whether they agree.

import { compass } from "./data";
import type { ChartSeries } from "./types";
import { fmtSpeed, unitLabel } from "./units";

const HOUR = 3600e3;

export interface Agreement {
  /** Number of models with a value. */
  n: number;
  lo: number;
  hi: number;
  /** Circular mean of the directions the wind blows from, degrees. */
  from: number;
  /** Largest angle between a model's direction and that mean, degrees. */
  dirSpread: number;
  agree: boolean;
}

/** Speeds agree within 30 % (at least 8 km/h), directions within about 45° of each other (ignored in light wind). */
export function agreement(vals: { speed: number; from: number }[]): Agreement | null {
  if (vals.length < 2) return null;
  const sp = vals.map((v) => v.speed);
  const lo = Math.min(...sp), hi = Math.max(...sp);
  const mean = sp.reduce((a, b) => a + b, 0) / sp.length;
  const rad = (d: number) => (d * Math.PI) / 180;
  const sx = vals.reduce((a, v) => a + Math.sin(rad(v.from)), 0);
  const sy = vals.reduce((a, v) => a + Math.cos(rad(v.from)), 0);
  const from = ((Math.atan2(sx, sy) * 180) / Math.PI + 360) % 360;
  const dirSpread = Math.max(...vals.map((v) => Math.abs(((v.from - from + 540) % 360) - 180)));
  const agree = hi - lo <= Math.max(8, 0.3 * mean) && (mean < 10 || dirSpread <= 22.5);
  return { n: vals.length, lo, hi, from, dirSpread, agree };
}

const models = (series: ChartSeries[]) => series.filter((s) => s.key !== "obs" && !s.extra && s.speed?.length);

export interface ModelValue { key: string; label: string; color: string; speed: number; from: number; gust: number | null; up: number | null; cross: number | null }

/**
 * Each model's wind at t (as drawn on the chart, so with the same corrections): speed linear between
 * its steps up to gapH hours apart, direction and gust of the nearer step.
 */
export function modelValuesAt(series: ChartSeries[], t: number, gapH = 6): ModelValue[] {
  const out: ModelValue[] = [];
  for (const s of models(series)) {
    const j = s.times.findIndex((tt) => tt >= t);
    if (j < 0) continue;
    const base = { key: s.key, label: s.label, color: s.color };
    if (s.times[j] === t) { out.push({ ...base, speed: s.speed![j], from: s.from![j], gust: s.gust?.[j] ?? null, up: s.up?.[j] ?? null, cross: s.cross?.[j] ?? null }); continue; }
    if (j === 0 || s.times[j] - s.times[j - 1] > gapH * HOUR) continue;
    const f = (t - s.times[j - 1]) / (s.times[j] - s.times[j - 1]);
    const k = f < 0.5 ? j - 1 : j;
    const lerp = (a: readonly number[] | undefined) => (a ? a[j - 1] * (1 - f) + a[j] * f : null);
    out.push({ ...base, speed: lerp(s.speed)!, from: s.from![k], gust: s.gust?.[k] ?? null, up: lerp(s.up), cross: lerp(s.cross) });
  }
  return out.filter((v) => Number.isFinite(v.speed));
}

const valuesAt = (series: ChartSeries[], t: number) => modelValuesAt(series, t);

/** Agreement between the models at time t. */
export const agreementAt = (series: ChartSeries[], t: number) => agreement(valuesAt(series, t));

/** "Models agree: 25–32 km/h W" / "Models disagree: 12–40 km/h, directions 70° apart". */
export function agreementText(a: Agreement | null): string | null {
  if (!a) return null;
  const range = `${fmtSpeed(a.lo)}–${fmtSpeed(a.hi)} ${unitLabel()}`;
  if (a.agree) return `${a.n} models agree: ${range}${a.lo >= 5 ? ` ${compass(a.from)}` : ""}`;
  const dir = a.hi >= 10 && a.dirSpread > 22.5 ? `, directions up to ${Math.round(a.dirSpread * 2 / 5) * 5}° apart` : "";
  return `${a.n} models disagree: ${range}${dir}`;
}

/** Lowest-to-highest model speed at every time where at least two models have a value. */
export function spreadBand(series: ChartSeries[]): { times: number[]; lo: number[]; hi: number[] } {
  const ms = models(series);
  const times = [...new Set(ms.flatMap((s) => s.times))].sort((a, b) => a - b);
  const out = { times: [] as number[], lo: [] as number[], hi: [] as number[] };
  for (const t of times) {
    const v = ms.map((s) => s.speed![s.times.indexOf(t)]).filter((x) => x != null && Number.isFinite(x));
    if (v.length < 2) continue;
    out.times.push(t); out.lo.push(Math.min(...v)); out.hi.push(Math.max(...v));
  }
  return out;
}

/** Gust factor words for kiting: ≥ 1.5 gusty, ≥ 1.8 very gusty. */
export function gustiness(gf: number | null | undefined): string | null {
  if (gf == null || !Number.isFinite(gf)) return null;
  return gf >= 1.8 ? "very gusty" : gf >= 1.5 ? "gusty" : "steady";
}
