// A plain answer for kiting at a spot: a word beside the wind numbers, whether the direction suits, how far to
// trust it, and the sky. The spot list (lib/spots tierOf) uses the same words, so the two can't disagree.
//
// The word, on the Beaufort scale (lib/beaufort; km/h as displayed, so rounded):
//   Too light  mean wind under force 3 (under 12)
//   Light      force 3 (12-19)
//   Good       force 4 and 5 (20-38)
//   Strong     force 6 (39 and up) in the mean or the gusts. Gusts alone don't make it Strong when no model has
//              12 of mean wind: gusts over a near calm are not kiteable, so the word stays and the gust figure tells.
//   Blown out  BLOWN_OUT (45) and up in the gusts, whatever the mean. A mean of 45 gusts at least that, so it counts
//              too: this is stricter at the top than kiteable() (force 8, 74), which only sees the mean.
//
// Several models are never averaged. The mean-wind part of the word is the middle model's (the windier of the two
// when even), gusts count from the gustiest model, because gusts are what blow a day out, and the full range is
// always returned. A model with no gusts is unknown, not calm: it adds nothing to the gust figure.

import { beaufort } from "./beaufort";
import { atTime } from "./met";
import { matchOf, type Match, type Spot } from "./spots"; // spots imports windWord back; both only at call time
import { agreement, agreementText, modelValuesAt, type ModelValue } from "./spread";
import { nights } from "./sun";
import type { ChartSeries } from "./types";
import { fmtSpeed, unitLabel } from "./units";

const HOUR = 3600e3;

/** Gusts (km/h) from which a spot is blown out. */
export const BLOWN_OUT = 45;
/** Mean total cloud (%) over the daylight hours: sunny below the first, overcast from the second. */
export const SUNNY_BELOW = 30;
export const OVERCAST_FROM = 85;
/** A day's verdict has to hold this many hours, so one good hour can't stand for a blown-out day. */
const MIN_HOURS = 2;

export type Word = "Too light" | "Light" | "Good" | "Strong" | "Blown out";
export type Sky = "sunny" | "mixed" | "overcast" | "unknown";
/** How the direction suits the spot; unknown when the spot has no directions listed. */
export type Suits = Exclude<Match, null> | "not" | "unknown";
type Dirs = Pick<Spot, "acceptable" | "preferred">;

/** The word for a mean wind and gust (null: unknown). `hi` is the windiest model's mean, when there are several. */
export function windWord(speed: number, gust: number | null | undefined, hi = speed): Word {
  const peak = Math.max(hi, gust ?? 0);
  if (Math.round(peak) >= BLOWN_OUT) return "Blown out";
  if (beaufort(peak) >= 6 && beaufort(hi) >= 3) return "Strong";
  const n = beaufort(speed);
  return n >= 4 ? "Good" : n === 3 ? "Light" : "Too light";
}

/** Whether there is wind to kite in, and not too much of it. */
export const rideable = (w: Word): boolean => w === "Light" || w === "Good" || w === "Strong";

export interface Verdict {
  word: Word;
  /** Lowest and highest model mean wind, km/h. */
  lo: number;
  hi: number;
  /** Highest and lowest model gust, km/h; null: no model has gusts (unknown, not calm). */
  gust: number | null;
  gustLo: number | null;
  /** Direction the wind blows from (degrees): the middle model's. */
  from: number;
  suits: Suits;
  /** Models with a wind, and how many of them have gusts. */
  models: number;
  gustModels: number;
  /** Whether the models agree on wind, direction and gusts; unknown with only one model. */
  confidence: "agree" | "disagree" | "unknown";
  /** The same in words, with the spread. */
  confidenceText: string;
  sky: Sky;
  /** Good or Strong wind from a direction that suits, under a sunny sky. */
  great: boolean;
}

const middle = <T>(sorted: readonly T[]): T => sorted[Math.floor(sorted.length / 2)]!;

function suitsOf(spot: Dirs, from: number): Suits {
  if (!spot.acceptable.length && !spot.preferred.length) return "unknown";
  return matchOf(spot, from) ?? "not";
}

/** The verdict from every model's wind at one time (lib/spread modelValuesAt); null with no model. */
export function verdict(values: readonly Pick<ModelValue, "speed" | "from" | "gust">[], spot: Dirs, sky: Sky = "unknown"): Verdict | null {
  const vals = values.filter((v) => Number.isFinite(v.speed)).sort((a, b) => a.speed - b.speed);
  if (!vals.length) return null;
  const mid = middle(vals), lo = vals[0]!.speed, hi = vals[vals.length - 1]!.speed;
  const gusts = vals.flatMap((v) => (v.gust != null && Number.isFinite(v.gust) ? [v.gust] : []));
  const gust = gusts.length ? Math.max(...gusts) : null, gustLo = gusts.length ? Math.min(...gusts) : null;
  const word = windWord(mid.speed, gust, hi);
  const suits = suitsOf(spot, mid.from);

  const wind = agreement(vals);
  // gusts agree by the same rule as speeds: one model alone with big gusts means the others may be missing the wind
  const gustsAgree = agreement(gusts.map((g) => ({ speed: g, from: 0 })))?.agree ?? true;
  const confidence = !wind ? "unknown" : wind.agree && gustsAgree ? "agree" : "disagree";
  const gustText = gustsAgree ? "" : `gusts ${fmtSpeed(gustLo!)}–${fmtSpeed(gust!)} ${unitLabel()}`;
  const confidenceText = !wind ? "Only one model" : !gustText ? agreementText(wind)!
    : wind.agree ? `Models disagree on ${gustText}` : `${agreementText(wind)}, ${gustText}`;

  return {
    word, lo, hi, gust, gustLo, from: mid.from, suits, models: vals.length, gustModels: gusts.length,
    confidence, confidenceText, sky,
    great: (word === "Good" || word === "Strong") && (suits === "preferred" || suits === "acceptable") && sky === "sunny",
  };
}

/** The hours of [t0, t1) with the sun up. */
function daylightHours(t0: number, t1: number, lat: number, lng: number): number[] {
  const dark = nights(t0, t1, lat, lng);
  const out: number[] = [];
  for (let t = Math.ceil(t0 / HOUR) * HOUR; t < t1; t += HOUR) if (!dark.some(([a, b]) => t >= a && t < b)) out.push(t);
  return out;
}

/** The sky over these hours: each model's mean total cloud, then the middle model's. */
function skyOver(series: readonly ChartSeries[], hours: readonly number[]): Sky {
  const means = series.flatMap((s) => {
    if (s.key === "obs" || s.extra || !s.ctimes || !s.cloud) return [];
    const v = hours.map((t) => atTime(s.ctimes!, s.cloud!, t)).filter((c): c is number => c != null && Number.isFinite(c));
    // a model that covers less than half the day (its forecast ends, or a hole) says nothing about it
    return v.length && v.length * 2 >= hours.length ? [v.reduce((a, b) => a + b, 0) / v.length] : [];
  }).sort((a, b) => a - b);
  if (!means.length) return "unknown";
  const c = middle(means);
  return c < SUNNY_BELOW ? "sunny" : c >= OVERCAST_FROM ? "overcast" : "mixed";
}

/** The sky over the daylight hours of [t0, t1) (a local day, ms) at a place. */
export const skyOf = (series: readonly ChartSeries[], place: { lat: number; lng: number }, t0: number, t1: number): Sky =>
  skyOver(series, daylightHours(t0, t1, place.lat, place.lng));

export interface DayVerdict extends Verdict {
  /** The hour the verdict is for (ms), in the middle of its stretch. */
  at: number;
  /** The stretch of daylight that is at least this good. */
  start: number;
  end: number;
  /** Daylight hours that are blown out, in the stretch or not: worth saying beside a good verdict. */
  blownOutHours: number;
}

/** How good an hour is: wind you can ride from a suiting direction, then an unlisted one, then a wrong one; blown out
 * comes above too light, so a day that is one or the other says there was wind. */
function score(v: Verdict): number {
  if (!rideable(v.word)) return v.word === "Blown out" ? 1 : 0;
  const dir = v.suits === "not" ? 0 : v.suits === "unknown" ? 1 : 2;
  return 10 + dir * 10 + { Light: 0, Strong: 2, Good: 4 }[v.word as "Light" | "Good" | "Strong"] + (v.suits === "preferred" ? 1 : 0);
}

/**
 * A day's verdict at a spot: its best stretch of daylight, at least MIN_HOURS long. [t0, t1) is the local day (ms).
 * Null without daylight or without a model that day.
 */
export function dayVerdict(series: ChartSeries[], spot: Dirs & { lat: number; lng: number }, t0: number, t1: number): DayVerdict | null {
  const hours = daylightHours(t0, t1, spot.lat, spot.lng);
  const sky = skyOver(series, hours);
  const rows = hours.flatMap((t) => { const v = verdict(modelValuesAt(series, t), spot, sky); return v ? [{ t, v, s: score(v) }] : []; });
  // from the best score down, the longest run of hours at least that good; the first long enough is the day's
  const levels = [...new Set(rows.map((r) => r.s))].sort((a, b) => b - a);
  let best: typeof rows = [];
  for (const level of levels) {
    let run: typeof rows = [];
    best = [];
    for (const r of rows) {
      if (r.s < level) { run = []; continue; }
      run = run.length && r.t - run[run.length - 1]!.t > HOUR ? [r] : [...run, r]; // a hole in the data ends a run
      if (run.length > best.length) best = run;
    }
    if (best.length >= MIN_HOURS) break;
  }
  if (!best.length) return null;
  // speak for the stretch with its weakest hours, which every hour in it matches or beats
  const low = Math.min(...best.map((r) => r.s));
  const pick = middle(best.filter((r) => r.s === low));
  const start = best[0]!.t, end = Math.min(best[best.length - 1]!.t + HOUR, t1);
  return { ...pick.v, at: pick.t, start, end, blownOutHours: rows.filter((r) => r.v.word === "Blown out").length };
}
