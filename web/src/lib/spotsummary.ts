// What the spot summary (components/SpotSummary) needs on top of lib/verdict. No rules of its own.

import { dayStart, hoursOfDay } from "./chart";
import { thisHour } from "./format";
import { short } from "./corrections";
import { modelLabel } from "./models";
import { SITES } from "./provisional";
import { notCounted, type ModelValue } from "./spread";
import { mergeSpots, type Spot } from "./spots";
import type { ChartSeries, Pin } from "./types";
import { fmtSpeed } from "./units";
import { daylight, dayVerdict, tooGustyForGreat, windWord, type DayVerdict, type Verdict, type Word } from "./verdict";

/**
 * The wind speed to put beside a verdict's word: that of the model that set the word, which is the one whose
 * direction the verdict carries (lib/verdict), so the number, the direction and the word are one model's.
 */
export const speedBehind = (values: readonly Pick<ModelValue, "speed" | "from">[], v: { from: number; hi: number }): number =>
  values.find((m) => m.from === v.from)?.speed ?? v.hi;

/**
 * The directions that work at the point being looked at, as the spot list has them: the pin's, else those of the
 * provisional site opened there (it is opened at its own position). Anywhere else has none.
 */
export function dirsAt(pin: Pin | null, lat: number, lng: number): Pick<Spot, "acceptable" | "preferred"> {
  const site = pin ? undefined : SITES.find((s) => s.lat === lat && s.lng === lng);
  const spot = pin ? mergeSpots([pin])[0] : site && mergeSpots([], [site])[0];
  return { acceptable: spot?.acceptable ?? [], preferred: spot?.preferred ?? [] };
}

/** A day's verdict (lib/verdict dayVerdict), today's from this hour on: null once today's daylight is over. */
export function judgeDay(series: ChartSeries[], spot: Parameters<typeof dayVerdict>[1], day: number, nextDay: number, now = Date.now()): DayVerdict | null {
  return dayVerdict(series, spot, day === dayStart(now) ? thisHour(now) : day, nextDay, day, now);
}

/**
 * For any time, the models that don't count on its day (lib/spread notCounted), from the same hours judgeDay judges:
 * today's from this hour on, or all of them once none is left. So a selected time, its day's chip and the outlook
 * count the same models.
 */
export function dayCounts(series: readonly ChartSeries[], place: { lat: number; lng: number }, now = Date.now()): (t: number) => ReadonlySet<string> {
  const days = new Map<number, ReadonlySet<string>>();
  return (t) => {
    const day = dayStart(t), known = days.get(day);
    if (known) return known;
    const end = hoursOfDay(day).at(-1)! + 3600e3;
    const lit = (from: number) => daylight(from, end, place.lat, place.lng).hours;
    const left = lit(day === dayStart(now) ? thisHour(now) : day);
    const out = notCounted(series, left.length ? left : lit(day), now);
    days.set(day, out);
    return out;
  };
}

/** The word as shown, saying so when the gusts and not the wind set it: in full, and short enough for a day's chip. */
export function gustWords({ word, hi }: Pick<Verdict, "word" | "hi">): { long: Word | "Strong gusts" | "Blown out by gusts"; short: Word | "Strong gusts" | "Gusted out" } {
  // gusts only ever raise a word to these two; without them it would have been something else
  if ((word === "Strong" || word === "Blown out") && windWord(hi, null) !== word) {
    return word === "Strong" ? { long: "Strong gusts", short: "Strong gusts" } : { long: "Blown out by gusts", short: "Gusted out" };
  }
  return { long: word, short: word };
}

/** A verdict's gusts in words; a gust that doesn't count is named as that. */
export function gustsText({ gust, uncountedGust }: Pick<Verdict, "gust" | "uncountedGust">): string | null {
  return gust != null ? `gusts ${fmtSpeed(gust)}` : uncountedGust != null ? `gusts ${fmtSpeed(uncountedGust)}, not counted` : null;
}

/** "GFS alone: gusts to 75": a day's gust that is over the limit but doesn't count, or null. */
export function uncountedText({ uncountedPeak: p }: Pick<DayVerdict, "uncountedPeak">): string | null {
  return p && `${short(modelLabel(p.key))}${p.alone ? " alone" : ""}: gusts to ${fmtSpeed(p.gust)}`;
}

/** A day's highest gust when it has to be said beside the verdict's own: too big for a great day, and higher. */
export function peakBeyond({ gust, peakGust, peakGustAt }: Pick<DayVerdict, "gust" | "peakGust" | "peakGustAt">): { gust: number; at: number } | null {
  if (peakGust == null || !tooGustyForGreat(peakGust) || Math.round(peakGust) <= Math.round(gust ?? 0)) return null;
  return { gust: peakGust, at: peakGustAt! };
}
