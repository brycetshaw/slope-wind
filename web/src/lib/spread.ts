// How far apart the models are at a spot. Models of different resolution fail in different
// directions, so we never average them: we show the range and say whether they agree.

import { dayStart } from "./chart";
import { compass } from "./data";
import { MODELS } from "./models";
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

/** Models further than this (deg) from the direction shown give another answer, not a variation on it. */
const SPLIT_DEG = 60;

/**
 * The models whose wind comes from somewhere else than the direction shown: how many of how many, and from where (most
 * models first). Models under 10 km/h don't count: light wind has no steady direction. Null when none differs, or when
 * the wind shown is itself that light.
 */
export function splitText(vals: readonly { speed: number; from: number }[], shown: { speed: number; from: number }): string | null {
  const moving = vals.filter((v) => v.speed >= 10);
  const off = moving.filter((v) => Math.abs(((v.from - shown.from + 540) % 360) - 180) > SPLIT_DEG);
  if (shown.speed < 10 || !off.length) return null;
  const by = new Map<string, number>();
  for (const v of off) by.set(compass(v.from), (by.get(compass(v.from)) ?? 0) + 1);
  const names = [...by].sort((a, b) => b[1] - a[1]).map(([d]) => d);
  return `models split: ${off.length} of ${moving.length} ${off.length === 1 ? "says" : "say"} ${names.join(", ")}`;
}

const models = (series: readonly ChartSeries[]) => series.filter((s) => s.key !== "obs" && !s.extra && s.speed?.length);

export interface ModelValue { key: string; label: string; color: string; speed: number; from: number; gust: number | null; /** A gust it has that doesn't count (then `gust` is null). */ uncountedGust?: number | null; up: number | null; cross: number | null }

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
    if (s.times[j] === t) { out.push({ ...base, speed: s.speed![j], from: s.from![j], gust: s.gust?.[j] ?? null, uncountedGust: s.uncountedGust?.[j] ?? null, up: s.up?.[j] ?? null, cross: s.cross?.[j] ?? null }); continue; }
    if (j === 0 || s.times[j] - s.times[j - 1] > gapH * HOUR) continue;
    const f = (t - s.times[j - 1]) / (s.times[j] - s.times[j - 1]);
    const k = f < 0.5 ? j - 1 : j;
    const lerp = (a: readonly number[] | undefined) => (a ? a[j - 1] * (1 - f) + a[j] * f : null);
    out.push({ ...base, speed: lerp(s.speed)!, from: s.from![k], gust: s.gust?.[k] ?? null, uncountedGust: s.uncountedGust?.[k] ?? null, up: lerp(s.up), cross: lerp(s.cross) });
  }
  return out.filter((v) => Number.isFinite(v.speed));
}

/** With this many other models on a day, the stand-ins (lib/models) don't count. */
const ENOUGH = 3;
/** The first day they may, today being 0: the days before are what the other models are for. */
const FROM_DAY = 4;
/** Gusts (km/h) that can be called very gusty (lib/verdict gustyOf). */
export const VERY_GUSTY_FROM = 55;
const NONE: ReadonlySet<string> = new Set();

/**
 * The models that don't count on a day, for wind, gusts, direction, agreement and sky alike: a stand-in without a fit of
 * its own never does (raw wind decides no day). One with a fit does before FROM_DAY only if no other model has any wind,
 * and from then on if fewer than ENOUGH of the others have wind for half of `hours` (the day's hours being judged) or
 * more. One answer for the whole day, so that no model comes and goes within a verdict. lib/spotsummary dayCounts gives
 * it for a time.
 */
export function notCounted(series: readonly ChartSeries[], hours: readonly number[], now = Date.now()): ReadonlySet<string> {
  const standIns = series.filter((s) => MODELS[s.key]?.standIn);
  if (!standIns.length) return NONE;
  const cover = models(series).filter((s) => !standIns.includes(s)).map((s) => hours.filter((t) => modelValuesAt([s], t).length).length).filter((n) => n > 0);
  const day = hours.length ? Math.round((dayStart(hours[0]!) - dayStart(now)) / (24 * HOUR)) : 0;
  const enough = day < FROM_DAY ? cover.length > 0 : cover.filter((n) => n * 2 >= hours.length).length >= ENOUGH;
  return new Set(standIns.filter((s) => enough || s.unfitted).map((s) => s.key));
}

/** What counts of the series: these models left out, and gusts that are only shown (lib/models) moved aside, not lost. */
export const counting = (series: readonly ChartSeries[], out: ReadonlySet<string>): ChartSeries[] =>
  series.filter((s) => !out.has(s.key))
    .map((s) => (s.gust && MODELS[s.key]?.gustsShownOnly ? { ...s, gust: undefined, uncountedGust: s.gust } : s));

/** The highest gust over these hours from a model whose gusts are only shown, from VERY_GUSTY_FROM.
 * Not from one without a fit: raw wind decides no day. */
export function uncountedPeak(series: readonly ChartSeries[], hours: readonly number[]): { key: string; gust: number } | null {
  let top: { key: string; gust: number } | null = null;
  for (const s of series) {
    if (!MODELS[s.key]?.gustsShownOnly || s.unfitted) continue;
    for (const t of hours) for (const { gust } of modelValuesAt([s], t)) if (gust != null && Math.round(gust) >= VERY_GUSTY_FROM && gust > (top?.gust ?? 0)) top = { key: s.key, gust };
  }
  return top;
}

/** Agreement between the models at time t. */
export const agreementAt = (series: ChartSeries[], t: number) => agreement(modelValuesAt(series, t));

/** "Models agree: 25–32 km/h W" / "Models disagree: 12–40 km/h, directions 70° apart". */
export function agreementText(a: Agreement | null): string | null {
  if (!a) return null;
  const range = `${fmtSpeed(a.lo)}–${fmtSpeed(a.hi)} ${unitLabel()}`;
  if (a.agree) return `${a.n} models agree: ${range}${a.lo >= 5 ? ` ${compass(a.from)}` : ""}`;
  const dir = a.hi >= 10 && a.dirSpread > 22.5 ? `, directions up to ${Math.round(a.dirSpread * 2 / 5) * 5}° apart` : "";
  return `${a.n} models disagree: ${range}${dir}`;
}

/** Lowest-to-highest speed of the models that count (`skip`: those that don't, at a time) wherever two have a value. */
export function spreadBand(series: ChartSeries[], skip: (t: number) => ReadonlySet<string> = () => NONE): { times: number[]; lo: number[]; hi: number[] } {
  const ms = models(series);
  const times = [...new Set(ms.flatMap((s) => s.times))].sort((a, b) => a - b);
  const out = { times: [] as number[], lo: [] as number[], hi: [] as number[] };
  for (const t of times) {
    const no = skip(t), v = ms.filter((s) => !no.has(s.key)).map((s) => s.speed![s.times.indexOf(t)]).filter((x) => x != null && Number.isFinite(x));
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
