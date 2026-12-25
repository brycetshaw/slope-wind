// A plain answer for kiting at a spot: a word beside the wind numbers, whether the direction suits, how far to
// trust it, and the sky. The spot list (lib/spots tierOf) uses the same words, but from the selected model alone and,
// until gusts are loaded for the list, from its mean wind only: it can still call good what this calls blown out.
//
// The word, on the Beaufort scale (lib/beaufort; km/h as displayed, so rounded):
//   Too light  mean wind under force 3 (under 12)
//   Light      force 3 (12-19)
//   Good       force 4 and 5 (20-38)
//   Strong     force 6 (39 and up) in the mean or the gusts, short of blown out. Gusts alone don't make it Strong when no model has
//              12 of mean wind: gusts over a near calm are not kiteable, so the word stays and the gust figure tells.
//   Blown out  BLOWN_OUT_GUST (55) and up in the gusts, whatever the mean, or BLOWN_OUT_MEAN (45) and up in the
//              mean: this is stricter at the top than kiteable() (force 8, 74), which only sees the mean.
//   Great      is held to lower gusts (under GREAT_GUST_UNDER, 45) than Blown out, in every hour of the day's
//              stretch: such an hour may well be kiteable, but it is not one to single out.
//
// Several models are never averaged. Too light, Light and Good are the middle model's mean (the windier of the two
// when even); Strong and Blown out come from the model with the highest mean or gust, because one that sees too much
// wind is worth a warning. The direction is that of the model that set the word, and the full range is always
// returned. A model with no gusts is unknown, not calm: it adds nothing to the gust figure. Some models only count on
// days that few others reach (lib/spread notCounted).

import { beaufort } from "./beaufort";
import { atTime } from "./met";
import { matchOf, type Match, type Spot } from "./spots"; // spots imports windWord back; both only at call time
import { agreement, agreementText, BLOWN_OUT_GUST, counting, modelValuesAt, notCounted, uncountedPeak, type ModelValue } from "./spread";
import { nights } from "./sun";
import type { ChartSeries } from "./types";
import { fmtSpeed, unitLabel } from "./units";

const HOUR = 3600e3;

/** Mean wind and gusts (km/h) from which a spot is blown out. */
export const BLOWN_OUT_MEAN = 45;
export { BLOWN_OUT_GUST };
const blownOut = (mean: number, gust: number | null | undefined): boolean =>
  Math.round(mean) >= BLOWN_OUT_MEAN || Math.round(gust ?? 0) >= BLOWN_OUT_GUST;
/** Gusts (km/h) that rule an hour out of a great day. Lower than BLOWN_OUT_GUST: 45 to 54 is often rideable, never great. */
export const GREAT_GUST_UNDER = 45;
export const tooGustyForGreat = (gust: number | null | undefined): boolean => Math.round(gust ?? 0) >= GREAT_GUST_UNDER;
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

/** The word for a mean wind and gust (null: unknown). With several models: the middle mean, the highest gust, and
 * the highest mean as `hi`. */
export function windWord(speed: number, gust: number | null | undefined, hi = speed): Word {
  if (blownOut(hi, gust)) return "Blown out";
  const peak = Math.max(hi, gust ?? 0);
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
  /** With `gust` null: the highest gust of a model whose gusts don't count (lib/spread counting). */
  uncountedGust: number | null;
  /** Direction the wind blows from (degrees), in the model that set the word. */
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
  /** Good or Strong wind from a direction that suits, under a sunny sky, gusts under GREAT_GUST_UNDER (or unknown),
   * with at least half the models each having rideable wind from a direction that suits: one outlier is not a great
   * day. */
  great: boolean;
}

const middle = <T>(sorted: readonly T[]): T => sorted[Math.floor(sorted.length / 2)]!;

function suitsOf(spot: Dirs, from: number): Suits {
  if (!spot.acceptable.length && !spot.preferred.length) return "unknown";
  return matchOf(spot, from) ?? "not";
}

const fits = (s: Suits): boolean => s === "preferred" || s === "acceptable";

/** The verdict from every model's wind at one time (lib/spread modelValuesAt); null with no model. */
export function verdict(values: readonly Pick<ModelValue, "speed" | "from" | "gust" | "uncountedGust">[], spot: Dirs, sky: Sky = "unknown"): Verdict | null {
  // models tied on speed, so their order can't decide: the direction that suits least stands, then the lower bearing
  const rank = (v: { from: number }) => ["not", "unknown", "acceptable", "preferred"].indexOf(suitsOf(spot, v.from));
  const vals = values.filter((v) => Number.isFinite(v.speed))
    .sort((a, b) => a.speed - b.speed || rank(a) - rank(b) || a.from - b.from);
  if (!vals.length) return null;
  const mid = vals.find((v) => v.speed === middle(vals).speed)!, lo = vals[0]!.speed, hi = vals[vals.length - 1]!.speed;
  const gusts = vals.flatMap((v) => (v.gust != null && Number.isFinite(v.gust) ? [v.gust] : []));
  const gust = gusts.length ? Math.max(...gusts) : null, gustLo = gusts.length ? Math.min(...gusts) : null;
  const shown = gusts.length ? [] : vals.flatMap((v) => v.uncountedGust ?? []);
  const word = windWord(mid.speed, gust, hi);
  const peak = (v: (typeof vals)[number]) => Math.max(v.speed, v.gust ?? 0);
  const setter = word === "Strong" || word === "Blown out" ? vals.reduce((a, v) => (peak(v) > peak(a) ? v : a)) : mid;
  const suits = suitsOf(spot, setter.from);
  const backers = vals.filter((v) => rideable(windWord(v.speed, v.gust)) && fits(suitsOf(spot, v.from))).length;

  const wind = agreement(vals);
  // gusts agree by the same rule as speeds: one model alone with big gusts means the others may be missing the wind
  const gustsAgree = agreement(gusts.map((g) => ({ speed: g, from: 0 })))?.agree ?? true;
  const confidence = !wind ? "unknown" : wind.agree && gustsAgree ? "agree" : "disagree";
  const gustText = gustsAgree ? "" : `gusts ${fmtSpeed(gustLo!)}–${fmtSpeed(gust!)} ${unitLabel()}`;
  const confidenceText = !wind ? "Only one model" : !gustText ? agreementText(wind)!
    : wind.agree ? `Models disagree on ${gustText}` : `${agreementText(wind)}, ${gustText}`;

  return {
    word, lo, hi, gust, gustLo, uncountedGust: shown.length ? Math.max(...shown) : null, from: setter.from, suits, models: vals.length, gustModels: gusts.length,
    confidence, confidenceText, sky,
    great: (word === "Good" || word === "Strong") && fits(suits) && sky === "sunny" && !tooGustyForGreat(gust) && backers * 2 >= vals.length,
  };
}

/** The whole hours of [t0, t1) with the sun up, and the nights around them. */
export function daylight(t0: number, t1: number, lat: number, lng: number): { hours: number[]; dark: [number, number][] } {
  const dark = nights(t0, t1, lat, lng);
  return { hours: hoursOf(t0, t1).filter((t) => !dark.some(([a, b]) => t >= a && t < b)), dark };
}

function hoursOf(t0: number, t1: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(t0 / HOUR) * HOUR; t < t1; t += HOUR) out.push(t);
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

/** The sky over the daylight hours of [t0, t1) (a local day, ms) at a place, from the models that count then. */
export function skyOf(series: readonly ChartSeries[], place: { lat: number; lng: number }, t0: number, t1: number, now = Date.now()): Sky {
  const { hours } = daylight(t0, t1, place.lat, place.lng);
  return skyOver(counting(series, notCounted(series, hours, now)), hours);
}

export interface DayVerdict extends Verdict {
  /** The hour the verdict is for (ms), inside the stretch when there is one. */
  at: number;
  /** The stretch of daylight that is at least this good, ending by sunset; null when it would be under MIN_HOURS. */
  start: number | null;
  end: number | null;
  /** Share (0-1) of the daylight hours with any model's wind; partial: under half, so never `great`. */
  coverage: number;
  partial: boolean;
  /** A model had gusts of GREAT_GUST_UNDER or more earlier this day but is missing gusts in some hour of this stretch:
   * its calmer look may only be missing data. Said in confidenceText, and not `great` unless another model has gusts
   * all through the stretch. */
  gustsLost: boolean;
  /** Highest gust (km/h) of any daylight hour judged, in the stretch or not, and the first hour (ms) with it; null: no
   * gusts. Worth saying beside a verdict whose own gust is lower. */
  peakGust: number | null;
  peakGustAt: number | null;
  /** A daylight gust that would blow the spot out, from a model whose gusts don't count: it changes nothing but
   * `great`, and is said. `alone`: no gust that counts is that high this day. */
  uncountedPeak: { key: string; gust: number; alone: boolean } | null;
}

/** How good an hour is: wind you can ride from a suiting direction, then an unlisted one, then a wrong one; Strong
 * with gusts too big for a great day comes under other Strong, so the stretch prefers the calmer hours; blown out
 * comes above too light, so a day that is one or the other says there was wind. */
function score(v: Verdict): number {
  if (!rideable(v.word)) return v.word === "Blown out" ? 1 : 0;
  const dir = v.suits === "not" ? 0 : v.suits === "unknown" ? 1 : 2;
  const strong = tooGustyForGreat(v.gust) ? 2 : 4;
  return 10 + dir * 10 + { Light: 0, Strong: strong, Good: 6 }[v.word as "Light" | "Good" | "Strong"] + (v.suits === "preferred" ? 1 : 0);
}

interface Row { t: number; vals: ModelValue[]; v: Verdict; s: number; cover: number }

/** From the best score down, the longest run of hours at least that good; the first MIN_HOURS long wins. */
function bestStretch(rows: readonly Row[]): Row[] {
  let best: Row[] = [];
  for (const level of [...new Set(rows.map((r) => r.s))].sort((a, b) => b - a)) {
    let run: Row[] = [];
    best = [];
    for (const r of rows) {
      if (r.s < level) { run = []; continue; }
      run = run.length && r.t - run[run.length - 1]!.t > HOUR ? [r] : [...run, r]; // a hole in the data ends a run
      if (run.length > best.length) best = run;
    }
    if (best.length >= MIN_HOURS) break;
  }
  return best;
}

/** What an hour has data for: its models, and which of them have gusts. */
const sources = (r: Row): string => r.vals.map((m) => m.key + (m.gust != null ? "+gust" : "")).sort().join();

/** Two hours' scores from only the models both have (and only the gusts both have); null if they share none. */
function likeWithLike(a: Row, b: Row, spot: Dirs): [number, number] | null {
  const on = (x: Row, y: Row) => {
    const v = verdict(x.vals.flatMap((m) => {
      const o = y.vals.find((n) => n.key === m.key);
      return o ? [o.gust == null ? { ...m, gust: null } : m] : [];
    }), spot);
    return v && score(v);
  };
  const sa = on(a, b), sb = on(b, a);
  return sa == null || sb == null ? null : [sa, sb];
}

const worst = (rows: readonly Row[]): number => Math.min(...rows.map((r) => r.s));

/**
 * Drops the hours that only look better because a model came or went. Hour h holds hour t back when they have
 * different sources and h is at least as good on the models they share (on a tie, or with none shared, when h is the
 * better covered). t may then score no more than such hours really did, taking the best score MIN_HOURS of them reach;
 * if it scores more, it is dropped. An improvement that the shared models show too is never held back.
 *
 * Pairwise judgements over changing models can run in a circle, so no winner is picked from them: each hour is
 * tested once against all the others as they came, dropped or not, and the kept hours are then ranked by their one
 * full score. So the order of the hours can't matter, and since an hour is only dropped for lower-scoring ones, the
 * lowest always stay and there is always an answer.
 */
function comparable(rows: readonly Row[], spot: Dirs): Row[] {
  return rows.filter((t) => {
    const holds = rows.filter((h) => {
      if (sources(h) === sources(t)) return false;
      const shared = likeWithLike(h, t, spot);
      return shared && shared[0] !== shared[1] ? shared[0] > shared[1] : h.cover > t.cover;
    }).map((h) => h.s).sort((a, b) => b - a);
    return holds.length < MIN_HOURS || t.s <= holds[MIN_HOURS - 1]!;
  });
}

/**
 * A day's verdict at a spot: its best stretch of daylight, at least MIN_HOURS long. [t0, t1) is the local day (ms),
 * or what is left of it; `gustsFrom` is then the day's start, so gusts a model had earlier are still missed.
 * Only the models that count on the day are looked at (lib/spread notCounted). Null without daylight or without a
 * model in it.
 */
export function dayVerdict(all: ChartSeries[], spot: Dirs & { lat: number; lng: number }, t0: number, t1: number, gustsFrom = t0, now = Date.now()): DayVerdict | null {
  const { hours, dark } = daylight(t0, t1, spot.lat, spot.lng);
  const series = counting(all, notCounted(all, hours, now));
  const sky = skyOver(series, hours);
  const rows = hours.flatMap((t): Row[] => {
    const vals = modelValuesAt(series, t), v = verdict(vals, spot, sky);
    // hours with some gusts outrank hours with none, then more models, then more of them with gusts
    return v ? [{ t, vals, v, s: score(v), cover: (v.gustModels ? 1e4 : 0) + v.models * 100 + v.gustModels }] : [];
  });
  const best = bestStretch(comparable(rows, spot));
  if (!best.length) return null;
  // speak for the stretch with its weakest hours, which every hour in it matches or beats; of those, the best covered
  const low = best.filter((r) => r.s === worst(best)), cover = Math.max(...low.map((r) => r.cover));
  const { t: at, v } = middle(low.filter((r) => r.cover === cover));

  const first = best[0]!.t, last = best[best.length - 1]!.t;
  const isStretch = best.length >= MIN_HOURS;
  const sunset = dark.find(([a]) => a > last)?.[0] ?? t1;
  const coverage = rows.length / hours.length, partial = coverage < 0.5;
  const lost = lostGust(series, best, gustsFrom);
  const gustsKnown = best.every((r) => r.v.gust != null);
  const peak = rows.reduce<Row | null>((a, r) => (r.v.gust != null && (!a || r.v.gust > a.v.gust!) ? r : a), null);
  const shown = uncountedPeak(all, hours);
  return {
    ...v, at, start: isStretch ? first : null, end: isStretch ? Math.min(last + HOUR, sunset, t1) : null,
    coverage, partial, gustsLost: lost != null,
    confidenceText: lost == null ? v.confidenceText
      : `${v.confidenceText}. Gusts here may be missing: ${fmtSpeed(lost)} ${unitLabel()} earlier, from a model with none now`,
    peakGust: peak?.v.gust ?? null,
    peakGustAt: peak?.t ?? null,
    uncountedPeak: shown && { ...shown, alone: Math.round(peak?.v.gust ?? 0) < BLOWN_OUT_GUST },
    great: v.great && !shown && isStretch && !partial && (lost == null || gustsKnown) && !best.some((r) => tooGustyForGreat(r.v.gust)),
  };
}

/** The highest gust too big for a great day, earlier in the day (night included) from a model with no gust at some hour of the stretch. */
function lostGust(series: ChartSeries[], stretch: readonly Row[], t0: number): number | null {
  const seen = new Map<string, number>(); // model → its highest such gust so far
  const inStretch = new Set(stretch.map((r) => r.t));
  let lost: number | null = null;
  for (const t of hoursOf(t0, stretch[stretch.length - 1]!.t + 1)) {
    const gusts = new Map(modelValuesAt(series, t).map((m) => [m.key, m.gust]));
    if (inStretch.has(t)) for (const [k, g] of seen) if (gusts.get(k) == null) lost = Math.max(lost ?? 0, g);
    for (const [k, g] of gusts) if (g != null && tooGustyForGreat(g)) seen.set(k, Math.max(seen.get(k) ?? 0, g));
  }
  return lost;
}
