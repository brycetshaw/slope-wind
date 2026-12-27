// What the spot summary (components/SpotSummary) needs on top of lib/verdict. No rules of its own.

import { dayStart, hoursOfDay } from "./chart";
import { thisHour, TZ } from "./format";
import { short } from "./corrections";
import { modelLabel } from "./models";
import { SITES } from "./provisional";
import { counting, modelValuesAt, notCounted } from "./spread";
import { mergeSpots, type Spot } from "./spots";
import type { ChartSeries, Pin } from "./types";
import { fmtSpeed, unitLabel } from "./units";
import { daylight, dayVerdict, tooGustyForGreat, verdict, type DayVerdict, type Verdict } from "./verdict";

/**
 * The directions that work at the point being looked at, as the spot list has them: the pin's, else those of the
 * provisional site opened there (it is opened at its own position). Anywhere else has none.
 */
export function dirsAt(pin: Pin | null, lat: number, lng: number): Pick<Spot, "acceptable" | "preferred"> {
  const site = pin ? undefined : SITES.find((s) => s.lat === lat && s.lng === lng);
  const spot = pin ? mergeSpots([pin])[0] : site && mergeSpots([], [site])[0];
  return { acceptable: spot?.acceptable ?? [], preferred: spot?.preferred ?? [] };
}

const hourText = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric" });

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

export type SpotVerdict = Verdict & { up: number | null; cross: number | null };

/**
 * A spot's answer at a time, the one the spot view, the list rows, the pinned times and the pin cards all give: the
 * verdict over the models that count that day, with the middle model's slope components. Null: no model has data then.
 * The series are the point view's (lib/point pointSeries, or lib/outlook spotSeries).
 */
export function spotVerdict(series: readonly ChartSeries[], spot: Pick<Spot, "lat" | "lng" | "acceptable" | "preferred">, t: number, now = thisHour()): SpotVerdict | null {
  const values = modelValuesAt(counting(series, dayCounts(series, spot, now)(t)), t);
  const v = verdict(values, spot);
  if (!v) return null;
  const mid = values.find((m) => m.speed === v.speed && m.from === v.from)!;
  return { ...v, up: mid.up, cross: mid.cross };
}

/** The model whose wind the verdict and the card show: the one with the middle speed. */
export function middleModel(series: readonly ChartSeries[], spot: Pick<Spot, "lat" | "lng" | "acceptable" | "preferred">, t: number, now = thisHour()): string | null {
  const v = spotVerdict(series, spot, t, now);
  return v && modelValuesAt(counting(series, dayCounts(series, spot, now)(t)), t).find((m) => m.speed === v.speed && m.from === v.from)?.key || null;
}

/** "Wind to 62 km/h around 3 p.m.": wind far above the verdict's at another hour of the day, or null. */
export const windierText = ({ windier }: Pick<DayVerdict, "windier">): string | null =>
  (windier == null ? null : `Wind to ${fmtSpeed(windier.speed)} ${unitLabel()} around ${hourText.format(windier.at)}`);

/** What to say when one model sees much more wind than the word does, or null. */
export const outlierText = ({ outlier }: Pick<Verdict, "outlier">): string | null =>
  (outlier == null ? null : `The windiest model says ${fmtSpeed(outlier)} ${unitLabel()}`);

/** A verdict's gusts in words; a gust that doesn't count is named as that. */
export function gustsText({ gust, uncountedGust }: Pick<Verdict, "gust" | "uncountedGust">): string | null {
  return gust != null ? `gusts ${fmtSpeed(gust)}` : uncountedGust != null ? `gusts ${fmtSpeed(uncountedGust)}, not counted` : null;
}

/** "GFS alone: gusts to 75": a day's very high gust that doesn't count, or null. */
export function uncountedText({ uncountedPeak: p }: Pick<DayVerdict, "uncountedPeak">): string | null {
  return p && `${short(modelLabel(p.key))}${p.alone ? " alone" : ""}: gusts to ${fmtSpeed(p.gust)}`;
}

/** A day's highest gust when it has to be said beside the verdict's own: too big for a great day, and higher. */
export function peakBeyond({ gust, peakGust, peakGustAt }: Pick<DayVerdict, "gust" | "peakGust" | "peakGustAt">): { gust: number; at: number } | null {
  if (peakGust == null || !tooGustyForGreat(peakGust) || Math.round(peakGust) <= Math.round(gust ?? 0)) return null;
  return { gust: peakGust, at: peakGustAt! };
}
