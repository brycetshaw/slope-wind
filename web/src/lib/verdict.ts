// A plain answer for kiting at a spot: a word beside the wind numbers, whether the direction suits, how far to
// trust it, and the sky. The spot view, the spot list, its pinned times and the pin cards all take their
// answer from here through lib/spotsummary spotVerdict, over every model; lib/spots ranks by the same words.
//
// The word is the mean wind's alone (SCALE; km/h as displayed, so rounded). Gusts never change it: they are a warning
// beside it (gustyOf), as a gust limit called most rideable days blown out (56 stations, December 2026: of 66 days
// called blown out a day ahead, 58 had a mean of 12 to 44). A great day still needs every hour of its stretch to gust
// under GREAT_GUST_UNDER.
//
// Several models are never averaged: the word, speed and direction are the middle model's (the windier of the two when
// even). One that sees much more wind doesn't set the word but is said (`outlier`), and the full range is always
// returned. A model with no gusts is unknown, not calm: it adds nothing to the gust figure. Some models only count on
// days that few others reach (lib/spread notCounted).

import { atTime } from "./met";
import { matchOf, type Match, type Spot } from "./spots"; // spots imports windWord back; both only at call time
import { agreement, agreementText, counting, modelValuesAt, notCounted, splitText, uncountedPeak, VERY_GUSTY_FROM, type ModelValue } from "./spread";
import { nights } from "./sun";
import type { ChartSeries } from "./types";
import { fmtSpeed, unitLabel } from "./units";

const HOUR = 3600e3;

export type Word = "Too light" | "Light" | "Good light" | "Good strong" | "Strong" | "Very strong" | "Extreme" | "Blown out";
/** The mean wind (km/h) each word starts at. */
export const SCALE: readonly (readonly [from: number, word: Word])[] = [
  [0, "Too light"], [12, "Light"], [20, "Good light"], [30, "Good strong"],
  [39, "Strong"], // competent riders, grinning
  [51, "Very strong"], // competent riders, ripping
  [62, "Extreme"], // cranking, with small to tiny kites
  [75, "Blown out"],
];
/** The word for a mean wind. */
export const windWord = (speed: number): Word => SCALE.findLast(([from]) => Math.round(speed) >= from)?.[1] ?? "Too light";
const step = (w: Word): number => SCALE.findIndex(([, x]) => x === w);
export const BLOWN_OUT_FROM = SCALE.at(-1)![0];
/** The highest model's mean `hi` when that is Strong or more and at least two words above this wind, else null. */
const outlierOf = (speed: number, hi: number): number | null =>
  (step(windWord(hi)) >= step("Strong") && step(windWord(hi)) - step(windWord(speed)) >= 2 ? hi : null);
/** Gusts that rule out Very strong wind. */
export const VERY_STRONG_GUST_UNDER = 90;
/** Gusts too big for a good hour or day: from the blown-out part of the scale, or from 90 in Very strong wind, which
 * usually gusts past 75. */
export const gustsBlownOut = (gust: number | null | undefined, word: Word): boolean =>
  Math.round(gust ?? 0) >= (word === "Very strong" ? VERY_STRONG_GUST_UNDER : BLOWN_OUT_FROM);

/** Gusts (km/h) that rule an hour out of a great day, and from which it can be called gusty. */
export const GREAT_GUST_UNDER = 45;
export const tooGustyForGreat = (gust: number | null | undefined): boolean => Math.round(gust ?? 0) >= GREAT_GUST_UNDER;
export { VERY_GUSTY_FROM };
/** Gusts under this many times the mean are what that wind always brings: not said (unless they are over the scale). */
const GUSTY_RATIO = 1.4;
export type Gusty = "Gusty" | "Very gusty";
/** The gust warning beside the word, or null. */
export function gustyOf(speed: number, gust: number | null | undefined): Gusty | null {
  if (gust == null || !tooGustyForGreat(gust)) return null;
  if (Math.round(gust) >= BLOWN_OUT_FROM) return "Very gusty";
  if (gust < GUSTY_RATIO * speed) return null;
  return Math.round(gust) >= VERY_GUSTY_FROM ? "Very gusty" : "Gusty";
}
/** Mean total cloud (%) over the daylight hours: sunny below the first, overcast from the second. */
export const SUNNY_BELOW = 30;
export const OVERCAST_FROM = 85;
/** A day's verdict has to hold this many hours, so one good hour can't stand for a blown-out day. */
const MIN_HOURS = 2;

export type Sky = "sunny" | "mixed" | "overcast" | "unknown";
/** How the direction suits the spot; unknown when the spot has no directions listed. */
export type Suits = Exclude<Match, null> | "not" | "unknown";
type Dirs = Pick<Spot, "acceptable" | "preferred">;

/** Whether there is wind to ride: Light to Very strong. */
export const rideable = (w: Word): boolean => w === "Light" || isGoodWind(w);
export const isGoodWind = (w: Word): boolean => step(w) >= step("Good light") && step(w) <= step("Very strong");
/** Light to Strong: no model may be past this on a great day. */
const greatWind = (w: Word): boolean => rideable(w) && w !== "Very strong";
/** Wind for experts on tiny kites only. */
export const expertOnly = (w: Word): boolean => w === "Extreme";

export interface Verdict {
  word: Word;
  /** The mean wind behind the word, km/h: the middle model's. */
  speed: number;
  /** A warning beside the word when the highest gust is far above that wind. */
  gusty: Gusty | null;
  /** The highest model's mean when it is at least two words above and Strong or more, else null. */
  outlier: number | null;
  /** Lowest and highest model mean wind, km/h. */
  lo: number;
  hi: number;
  /** Highest and lowest model gust, km/h; null: no model has gusts (unknown, not calm). */
  gust: number | null;
  gustLo: number | null;
  /** With `gust` null: the highest gust of a model whose gusts don't count (lib/spread counting). */
  uncountedGust: number | null;
  /** Direction the wind blows from (degrees), in the middle model. */
  from: number;
  /** The models that have it from somewhere else, in words (lib/spread splitText), or null. */
  split: string | null;
  suits: Suits;
  /** Models with a wind, and how many of them have gusts. */
  models: number;
  gustModels: number;
  /** Whether the models agree on wind, direction and gusts; unknown with only one model. */
  confidence: "agree" | "disagree" | "unknown";
  /** The same in words, with the spread. */
  confidenceText: string;
  sky: Sky;
  /** Good light to Strong wind from a direction that suits, under a sunny sky, gusts under GREAT_GUST_UNDER (or unknown),
   * with no model past Strong and at least half of them having rideable wind from a direction that suits: one outlier is not a great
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
  const word = windWord(mid.speed), top = windWord(hi);
  const suits = suitsOf(spot, mid.from);
  const backers = vals.filter((v) => rideable(windWord(v.speed)) && fits(suitsOf(spot, v.from))).length;

  const wind = agreement(vals);
  // gusts agree by the same rule as speeds: one model alone with big gusts means the others may be missing the wind
  const gustsAgree = agreement(gusts.map((g) => ({ speed: g, from: 0 })))?.agree ?? true;
  const confidence = !wind ? "unknown" : wind.agree && gustsAgree ? "agree" : "disagree";
  const gustText = gustsAgree ? "" : `gusts ${fmtSpeed(gustLo!)}–${fmtSpeed(gust!)} ${unitLabel()}`;
  const confidenceText = !wind ? "Only one model" : !gustText ? agreementText(wind)!
    : wind.agree ? `Models disagree on ${gustText}` : `${agreementText(wind)}, ${gustText}`;

  return {
    word, speed: mid.speed, gusty: gustyOf(mid.speed, gust), outlier: outlierOf(mid.speed, hi), lo, hi, gust, gustLo, uncountedGust: shown.length ? Math.max(...shown) : null, from: mid.from, split: splitText(vals, mid), suits, models: vals.length, gustModels: gusts.length,
    confidence, confidenceText, sky,
    great: isGoodWind(word) && greatWind(top) && fits(suits) && sky === "sunny" && !tooGustyForGreat(gust) && backers * 2 >= vals.length,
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
  /** The middle model's strongest daylight wind and its first hour (ms), when that is Strong or more and a word above
   * the verdict's: the day has far more wind than its best stretch. `outlier`, too, is over all the daylight (left out when `windier` already says that word). */
  windier: { speed: number; at: number } | null;
  /** A daylight gust of VERY_GUSTY_FROM or more, from a model whose gusts don't count: it changes nothing but
   * `great`, and is said. `alone`: no gust that counts is that high this day. */
  uncountedPeak: { key: string; gust: number; alone: boolean } | null;
}

/** How good an hour is: wind you can ride from a suiting direction, then an unlisted one, then a wrong one; within
 * those the good winds, Strong, Light, Very strong, then Extreme. Gusty hours come under calmer ones of the same
 * word, so the stretch prefers those, and very gusty Strong under Light (Very strong always gusts, so only from 75 there). Good light and Good strong
 * are one kind, so a stretch may run through both. Hours with blown-out gusts come under everything rideable. Blown out comes above too light, so a day that is one or the other says there
 * was wind. */
function score(v: Verdict): number {
  if (v.word === "Too light") return 0;
  if (v.word === "Blown out") return 1;
  if (gustsBlownOut(v.gust, v.word)) return 2;
  const dir = v.suits === "not" ? 0 : v.suits === "unknown" ? 1 : 2, pref = v.suits === "preferred" ? 1 : 0;
  const gusts = Math.round(v.gust ?? 0) >= VERY_GUSTY_FROM ? 3 : tooGustyForGreat(v.gust) ? 2 : 0;
  const wind = v.word === "Extreme" ? 0 : v.word === "Very strong" ? (Math.round(v.gust ?? 0) >= BLOWN_OUT_FROM ? 0.5 : 1)
    : v.word === "Light" ? 4 - gusts / 2 : v.word === "Strong" ? (gusts === 3 ? 1.5 : 7 - gusts) : 8.5 - gusts;
  return 10 + dir * 10 + wind + pref / 4;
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
  const windiest = rows.reduce((a, r) => (r.v.speed > a.v.speed ? r : a));
  const top = Math.max(...rows.map((r) => r.v.hi)), outlier = outlierOf(v.speed, top);
  const windier = step(windiest.v.word) >= step("Strong") && step(windiest.v.word) > step(v.word) ? { speed: windiest.v.speed, at: windiest.t } : null;
  return {
    // a gust that always gets the badge gets it from any hour of the stretch
    ...v, gusty: best.some((r) => Math.round(r.v.gust ?? 0) >= BLOWN_OUT_FROM) ? "Very gusty" : v.gusty, windier, outlier: windier && step(windWord(top)) <= step(windWord(windier.speed)) ? null : outlier, at, start: isStretch ? first : null, end: isStretch ? Math.min(last + HOUR, sunset, t1) : null,
    coverage, partial, gustsLost: lost != null,
    confidenceText: lost == null ? v.confidenceText
      : `${v.confidenceText}. Gusts here may be missing: ${fmtSpeed(lost)} ${unitLabel()} earlier, from a model with none now`,
    peakGust: peak?.v.gust ?? null,
    peakGustAt: peak?.t ?? null,
    uncountedPeak: shown && { ...shown, alone: Math.round(peak?.v.gust ?? 0) < VERY_GUSTY_FROM },
    great: v.great && !shown && isStretch && !partial && (lost == null || gustsKnown) && !best.some((r) => tooGustyForGreat(r.v.gust) || !greatWind(windWord(r.v.hi))),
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
