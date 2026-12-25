// The daily view's numbers and sentences (components/DayView), from the series the point view already has. No rules
// about what is good to kite: the day's verdict and the words are lib/verdict's. Hours are local days (lib/chart),
// speeds km/h until the text is made. Missing is null, never zero.

import { beaufort } from "./beaufort";
import { hoursOfDay } from "./chart";
import { compass } from "./data";
import { hourOf } from "./format";
import { gustWords } from "./spotsummary";
import { atTime } from "./met";
import { uvAt } from "./point";
import { modelValuesAt } from "./spread";
import { nights } from "./sun";
import type { ChartSeries } from "./types";
import { fmtSpeed, unitLabel } from "./units";
import { OVERCAST_FROM, SUNNY_BELOW, tooGustyForGreat, windWord, type Sky, type Verdict } from "./verdict";

const HOUR = 3600e3;
/** A model step is at most this long where we still read between its hours (as lib/spread does). */
const MAX_STEP = 6 * HOUR;
/** Under this (km/h) a direction says little. */
const CALM = 6;

export interface Range { lo: number; mid: number; hi: number }
export interface Flow { speed: number; from: number; /** Largest angle between a model and `from`. */ spread: number }
export interface Cloud { total: number | null; low: number | null; mid: number | null; high: number | null }

export interface DayRow {
  t: number;
  /** The sun is up. */
  light: boolean;
  /** Hours between the steps of the finest model here: 1 where an hour can be named. */
  res: number;
  /** Mean wind across models, as the verdict sees it (corrections applied). */
  wind: Range | null;
  gust: Range | null;
  /** A model has gusts this hour that don't count. */
  gustUncounted?: boolean;
  /** Middle mean wind of the models that have gusts, to compare the gust with. */
  gustWind: number | null;
  /** 10 m: the corrected wind the verdict uses, `wind.mid` with the models' direction. 700 mb: the raw models. */
  low: Flow | null;
  aloft: Flow | null;
  cloud: Cloud;
  temp: Range | null;
  fzl: number | null;
}

const models = (series: readonly ChartSeries[]) => series.filter((s) => s.key !== "obs" && !s.extra);

/** The middle value, the higher of the two when even (as lib/verdict takes it). */
export const middle = (xs: readonly number[]): number | null =>
  (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : null);
const range = (xs: readonly number[]): Range | null =>
  (xs.length ? { lo: Math.min(...xs), mid: middle(xs)!, hi: Math.max(...xs) } : null);

/** Degrees between two directions, 0 to 180. */
export const angle = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);
/** Circular mean of directions; null without any, or when they cancel out. */
export function meanDir(dirs: readonly number[]): number | null {
  let x = 0, y = 0;
  for (const d of dirs) { x += Math.sin((d * Math.PI) / 180); y += Math.cos((d * Math.PI) / 180); }
  return Math.hypot(x, y) < 1e-6 ? null : ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}

function flow(v: readonly { speed: number; from: number }[], speed = middle(v.map((x) => x.speed))): Flow | null {
  if (!v.length) return null;
  const moving = v.filter((x) => x.speed >= 2);
  const from = meanDir((moving.length ? moving : v).map((x) => x.from)) ?? v[0]!.from;
  return { speed: speed!, from, spread: Math.max(0, ...moving.map((x) => angle(x.from, from))) };
}

/** A raw model wind from its components (m/s). */
const polar = (u: number, n: number) => ({ speed: Math.hypot(u, n) * 3.6, from: ((Math.atan2(-u, -n) * 180) / Math.PI + 360) % 360 });

/** The step (h) of a series around t, or null outside it. */
function stepAt(times: readonly number[], t: number): number | null {
  const j = times.findIndex((x) => x >= t);
  if (j < 0 || (j === 0 && times[0] !== t)) return null;
  const steps = [j > 0 ? times[j]! - times[j - 1]! : Infinity, times[j] === t && j + 1 < times.length ? times[j + 1]! - t : Infinity];
  const d = Math.min(...steps);
  return d <= MAX_STEP ? d / HOUR : null;
}

/** Every hour of the local day starting at `day` (23 or 25 of them when the clocks change). */
export function dayRows(series: readonly ChartSeries[], place: { lat: number; lng: number }, day: number): DayRow[] {
  const hours = hoursOfDay(day);
  const dark = nights(day, hours[hours.length - 1]! + HOUR, place.lat, place.lng);
  const ms = models(series);
  return hours.map((t) => {
    const vals = modelValuesAt(series as ChartSeries[], t);
    const gusty = vals.filter((v) => v.gust != null && Number.isFinite(v.gust));
    const uv = ms.flatMap((s) => { const x = uvAt(s, t); return x ? [x] : []; });
    const at = (times: number[] | undefined, a: readonly (number | null)[] | null | undefined) =>
      (times && a ? atTime(times, a, t) : null);
    const mid = (f: (s: ChartSeries) => number | null) =>
      middle(ms.flatMap((s) => { const v = f(s); return v != null && Number.isFinite(v) ? [v] : []; }));
    const temps = ms.flatMap((s) => { const v = at(s.wtimes, s.temp); return v != null ? [v] : []; });
    const steps = vals.flatMap((v) => stepAt(ms.find((s) => s.key === v.key)!.times, t) ?? []);
    return {
      t, light: !dark.some(([a, b]) => t >= a && t < b), res: steps.length ? Math.min(...steps) : 1,
      wind: range(vals.map((v) => v.speed)),
      gust: range(gusty.map((v) => v.gust!)),
      gustUncounted: vals.some((v) => v.uncountedGust != null),
      gustWind: middle(gusty.map((v) => v.speed)),
      low: flow(vals),
      aloft: flow(uv.map((x) => polar(x[2]!, x[3]!))),
      cloud: { total: mid((s) => at(s.ctimes, s.cloud)), low: mid((s) => at(s.ctimes, s.clow)), mid: mid((s) => at(s.ctimes, s.cmid)), high: mid((s) => at(s.ctimes, s.chigh)) },
      temp: range(temps),
      fzl: mid((s) => at(s.wtimes, s.fzl)),
    };
  });
}

/**
 * The hours the sentences speak for: on today those from this hour on, as the day's verdict does; the whole day when
 * no daylight is left to judge.
 */
export function judgedRows(rows: readonly DayRow[], now: number): DayRow[] {
  const left = rows.filter((r) => r.t + HOUR > now);
  return rows[0] && rows[0].t <= now && left.some((r) => r.light) ? left : [...rows];
}
/** These rows start part-way through the day, so "all day" would claim too much. */
const fromNow = (rows: readonly DayRow[]): boolean => !!rows[0] && hourOf(rows[0].t) > 0;

// ---------------------------------------------------------------- saying when

/** "10 am", "noon". */
export function clock(t: number): string {
  const h = hourOf(t);
  return h === 0 ? "midnight" : h === 12 ? "noon" : `${h % 12} ${h < 12 ? "am" : "pm"}`;
}
/** The part of the day, for models too coarse to name an hour. */
const part = (t: number): string => {
  const h = hourOf(t);
  return h < 11 ? "the morning" : h < 14 ? "midday" : h < 17 ? "the afternoon" : "the evening";
};
type When = Pick<DayRow, "t" | "res">;
const inPart = (t: number): string => (part(t) === "midday" ? "around midday" : `in ${part(t)}`);
/** "at 3 pm", or "in the afternoon" where the models can't name an hour. */
export const atWhen = (r: When): string => (r.res > 1 ? inPart(r.t) : `at ${clock(r.t)}`);
const when = (r: When): string => (r.res > 1 ? part(r.t) : clock(r.t));
/** "1 to 4 pm", "11 am to 2 pm", "around midday", "from midday to the afternoon". */
export function span(a: When, b: When): string {
  // one style: if either end is too coarse for an hour, both are parts of the day
  const coarse = a.res > 1 || b.res > 1;
  const x = coarse ? part(a.t) : clock(a.t), y = coarse ? part(b.t) : clock(b.t);
  if (x === y) return coarse ? inPart(a.t) : `around ${x}`;
  const sx = x.match(/^(\d+) ([ap]m)$/), sy = y.match(/ ([ap]m)$/);
  if (coarse) return `from ${x} to ${y}`;
  return sx && sy && sx[2] === sy[1] ? `${sx[1]} to ${y}` : `${x} to ${y}`;
}

const speed = (v: number): string => `${fmtSpeed(v)} ${unitLabel()}`;
const spread = (a: number, b: number): string => (fmtSpeed(a) === fmtSpeed(b) ? speed(b) : `${fmtSpeed(a)} to ${speed(b)}`);

/** What the daylight hours don't cover, in words; "" when they are all there. */
function gaps(light: readonly DayRow[], has: (r: DayRow) => boolean, what = "forecast"): string {
  const got = light.filter(has);
  if (got.length === light.length) return "";
  const first = got[0]!, last = got[got.length - 1]!;
  const ends = [first !== light[0] && `before ${clock(first.t)}`, last !== light[light.length - 1] && `after ${clock(last.t)}`].filter(Boolean);
  return ends.length ? ` No ${what} ${ends.join(" or ")}.` : ` Part of the day has no ${what}.`;
}

// ---------------------------------------------------------------- wind

/** When it builds, when it is strongest and when it drops off, from the middle model over the daylight hours. */
export function windSentence(rows: readonly DayRow[]): string {
  const light = rows.filter((r) => r.light);
  const got = light.filter((r) => r.wind);
  if (!got.length) return "No wind forecast for this day’s daylight.";
  const m = got.map((r) => r.wind!.mid);
  const peak = Math.max(...m), low = Math.min(...m), swing = peak - low;
  const gusts = got.flatMap((r) => (r.gust ? [r.gust.mid] : []));
  const top = gusts.length ? Math.max(...gusts) : null;
  const missing = gaps(light, (r) => !!r.wind);
  const day = fromNow(rows) ? "the rest of the day" : "the day";
  if (swing < Math.max(8, 0.25 * peak)) {
    const from = windWord(low, null), to = windWord(peak, null);
    if (from === to) return `Little change through ${day}: ${spread(low, peak)}.${missing}`;
    // a change of word is worth telling, unless the wind just sits on the line between two
    if (swing < 4) return `${spread(low, peak)} ${missing ? "in the hours forecast" : fromNow(rows) ? "for the rest of the day" : "all day"}, on the line between ${from} and ${to}.${missing}`;
  }
  const n = m.length, i = m.indexOf(peak), near = peak - Math.max(4, 0.2 * swing), half = peak - 0.5 * swing;
  let a = i, b = i;
  while (a > 0 && m[a - 1]! >= near) a--;
  while (b < n - 1 && m[b + 1]! >= near) b++;
  const builds = m[0]! < half, drops = m[n - 1]! < half;
  // another strong spell with a real dip before it
  const again = m.findIndex((v, j) => v >= near && (j > b ? Math.min(...m.slice(b, j)) : j < a ? Math.min(...m.slice(j, a)) : peak) < half);
  const figures = `(${speed(peak)}${top == null ? "" : `, gusts ${fmtSpeed(top)}`})`;
  const toDark = b === n - 1 && !missing;
  const strongest = toDark ? `strongest from ${when(got[a]!)} to dark`
    : a === 0 ? `strongest until ${when(got[b]!)}`
      : `strongest ${span(got[a]!, got[b]!)}`;
  const clauses: string[] = [];
  if (builds && a > 0) {
    const floor = Math.min(...m.slice(0, a + 1)), leaves = floor + 0.2 * (peak - floor);
    let s = a;
    while (s > 0 && m[s - 1]! > leaves) s--;
    clauses.push(s > 0 ? `builds from ${when(got[s]!)}` : hourOf(got[0]!.t) < 11 ? "builds through the morning" : "building");
  }
  clauses.push(`${strongest} ${figures}`);
  if (drops && b < n - 1 && !(again > b)) {
    let e = b + 1;
    while (e < n - 1 && m[e]! >= peak - 0.4 * swing) e++;
    clauses.push(got[e]!.res > 1 ? `dropping off ${inPart(got[e]!.t)}` : `dropping after ${clock(got[e]!.t)}`);
  }
  const text = clauses.join(", ");
  const other = again < 0 ? "" : ` Another strong spell around ${when(got[again]!)}, with a lull between.`;
  return `${text[0]!.toUpperCase()}${text.slice(1)}.${other}${missing}`;
}

/**
 * When it is gusty. It follows the verdict's own reading: where the gusts set the word, or any model has a gust too
 * big for a great day, it is never "not gusty" and that gust is named. Hours without a gust are said to be without.
 */
export function gustSentence(rows: readonly DayRow[], v?: Pick<Verdict, "word" | "hi"> | null): string {
  const light = rows.filter((r) => r.light);
  const has = (r: DayRow) => !!r.gust && r.gustWind != null;
  const got = light.filter(has);
  const uncounted = light.some((r) => !has(r) && r.gustUncounted);
  if (!got.length) return uncounted ? "The only gusts for this day are from a model whose gusts aren’t counted (see the table)." : "No model gives gusts for this day.";
  const gusty = got.map((r) => r.gust!.mid >= 20 && r.gust!.mid >= 1.5 * r.gustWind!);
  const top = Math.max(...got.map((r) => r.gust!.mid)), most = Math.max(...got.map((r) => r.gust!.hi));
  const peak = got.find((r) => r.gust!.hi === most)!;
  const strong = tooGustyForGreat(most) || (!!v && gustWords(v).long !== v.word);
  const big = strong ? fmtSpeed(most) !== fmtSpeed(top) : most >= 30 && most >= 1.3 * top;
  const worst = big ? ` The gustiest model reaches ${speed(most)} ${atWhen(peak)}.` : "";
  // beside another model's bigger number, say whose the first one is
  const whose = big ? " in the middle model" : "";
  const missing = gaps(light, has, uncounted ? "counted gust forecast" : "gust forecast");
  const tail = `${worst}${missing}`;
  const count = gusty.filter(Boolean).length;
  if (!count) return `${strong ? "Gusts" : "Not especially gusty: gusts"} to ${speed(top)}${whose}.${tail}`;
  if (count === got.length && !missing) return `Gusty ${fromNow(rows) ? "for the rest of the day" : "all day"}: gusts to ${speed(top)}${whose}.${tail}`;
  if (count >= 0.8 * got.length) return `Gusty most of the time: gusts to ${speed(top)}${whose}.${tail}`;
  let best = [0, -1], start = 0;
  gusty.forEach((g, i) => {
    if (!g) start = i + 1;
    else if (i - start > best[1]! - best[0]!) best = [start, i];
  });
  const [a, b] = best as [number, number];
  return `Gusty ${span(got[a]!, got[b]!)}${count > b - a + 1 ? " and at other times" : ""}, gusts to ${speed(top)}${whose}.${tail}`;
}

// ---------------------------------------------------------------- direction and levels

/** The one model behind the day's word, as the heading shows it. */
export interface Head { speed: number; from: number; at: number }

/**
 * Where the 10 m wind comes from over the daylight hours, and whether it turns. The heading is one model at one hour,
 * so where its direction or speed isn't what the models' middle shows, that is said.
 */
export function directionSentence(rows: readonly DayRow[], head?: Head): string {
  const text = direction(rows);
  const row = head && rows.find((r) => r.t === head.at);
  if (!row?.low || !row.wind) return text;
  const off = compass(head!.from) !== compass(meanDir(rows.flatMap((r) => (r.light && r.low && r.low.speed >= CALM ? [r.low.from] : []))) ?? head!.from);
  const faster = fmtSpeed(head!.speed) !== fmtSpeed(row.wind.mid);
  if (!off && !faster) return text;
  return `${text} The heading’s ${speed(head!.speed)} ${compass(head!.from)} is from one model ${atWhen(row)}, the one behind the day’s word.`;
}

function direction(rows: readonly DayRow[]): string {
  const all = rows.filter((r) => r.light && r.low);
  if (!all.length) return "No direction forecast for this day.";
  const got = all.filter((r) => r.low!.speed >= CALM);
  const light = rows.filter((r) => r.light);
  const missing = gaps(light, (r) => !!r.low, "direction forecast");
  if (got.length < Math.max(2, all.length / 3)) return `Light and variable at 10 m: mostly near calm.${missing}`;
  const dirs = got.map((r) => r.low!.from);
  const third = Math.max(1, Math.floor(got.length / 3));
  const from = meanDir(dirs.slice(0, third)), to = meanDir(dirs.slice(-third)), mean = meanDir(dirs);
  const differ = middle(got.map((r) => r.low!.spread))! > 45 ? " The models differ on direction." : "";
  if (from != null && to != null && angle(from, to) >= 45 && compass(from) !== compass(to)) {
    // the first hour from which it stays nearer the new direction
    let i = got.length - 1;
    while (i > 0 && angle(dirs[i - 1]!, to) < angle(dirs[i - 1]!, from)) i--;
    return `Turns from ${compass(from)} to ${compass(to)} ${got[i]!.res > 1 ? inPart(got[i]!.t) : `by ${clock(got[i]!.t)}`}.${differ}${missing}`;
  }
  if (mean == null || dirs.filter((d) => angle(d, mean) > 60).length > 0.3 * dirs.length) {
    return `Direction wanders${mean == null ? "" : `, mostly ${compass(mean)}`}.${differ}${missing}`;
  }
  // only hours that have a wind can have come from anywhere
  const when = got.length < light.length ? "when there is wind" : fromNow(rows) ? "for the rest of the day" : "all day";
  return `From the ${compass(mean)} ${when}.${differ}${missing}`;
}

/** Whether 700 mb blows from the same side as 10 m. */
export function levelsSentence(rows: readonly DayRow[]): string {
  const got = rows.filter((r) => r.light && r.low && r.aloft && r.low.speed >= CALM && r.aloft.speed >= CALM);
  if (got.length < 2) return "Too light to compare the levels.";
  const same = got.map((r) => angle(r.low!.from, r.aloft!.from) <= 45);
  const share = same.filter(Boolean).length / got.length;
  const low = compass(meanDir(got.map((r) => r.low!.from)) ?? got[0]!.low!.from);
  const aloft = compass(meanDir(got.map((r) => r.aloft!.from)) ?? got[0]!.aloft!.from);
  if (share >= 0.75) return "About the same direction at 10 m and 700 mb.";
  if (share <= 0.25) return `The levels differ: ${low} at 10 m, ${aloft} at 700 mb.`;
  const a = same.indexOf(true), b = same.lastIndexOf(true);
  return `The levels only agree part of the day (${span(got[a]!, got[b]!)}); 700 mb is mostly ${aloft}, 10 m ${low}.`;
}

/** How the 700 mb wind (about 3,000 m) compares with the wind and gusts at the ground. */
export function aloftSentence(rows: readonly DayRow[]): string {
  const got = rows.filter((r) => r.light && r.low && r.aloft);
  if (!got.length) return "No 700 mb forecast for this day.";
  const lows = got.map((r) => r.low!.speed), ups = got.map((r) => r.aloft!.speed);
  const low = avg(lows), up = avg(ups), third = Math.max(1, Math.floor(got.length / 3));
  const change = avg(ups.slice(-third)) - avg(ups.slice(0, third));
  const gusts = got.flatMap((r) => (r.gust ? [r.gust.hi] : []));
  const gust = gusts.length ? Math.max(...gusts) : null;
  const unsure = gusts.length < got.length ? ` (gusts not ${got.some((r) => !r.gust && r.gustUncounted) ? "counted" : "known"} for all of the day)` : "";
  // at the ground: a wind the verdict would call Good or more, not merely Light
  const good = (v: number) => !["Too light", "Light"].includes(windWord(Math.min(v, 30), null));
  const what = up >= 30 && low >= 0.5 * up && good(low) ? "Strong aloft and reaching the ground"
    : up >= 30 && gust != null && good(gust) ? `Strong aloft, partly reaching the ground in gusts (to ${speed(gust)})`
      : up >= 30 && good(Math.max(...lows)) ? "Strong aloft, only partly reaching the ground"
        : up >= 30 ? (unsure ? `Strong aloft, light wind at the ground${unsure}` : "Strong aloft but not reaching the ground")
          : low >= 15 && low > 1.2 * up ? "Windier at the ground than aloft: a local or channelled wind"
            : up < 20 && low < 15 ? `Light at both levels${gust != null && beaufort(gust) >= 6 ? `, but gusts to ${speed(gust)} at the ground` : ""}`
              : "Somewhat stronger aloft than at the ground";
  return `${what}${change >= 10 ? ", rising aloft" : change <= -10 ? ", easing aloft" : ""}: ${spread(Math.min(...lows), Math.max(...lows))} at 10 m, ${spread(Math.min(...ups), Math.max(...ups))} at 700 mb.`;
}

// ---------------------------------------------------------------- sky and temperature

const SKY: Record<Sky, string> = { sunny: "Sunny", mixed: "Mixed sun and cloud", overcast: "Overcast", unknown: "" };

export interface CloudModels {
  /** Each model that covers half the daylight: its mean total cloud, %, and whether it gives low / mid / high layers. */
  each: { key: string; total: number; layered: boolean }[];
}

const avg = (x: readonly number[]): number => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : 0);

/** One model's cloud at t; null where it has none. */
export function cloudOf(s: ChartSeries, t: number): Cloud {
  const at = (a: readonly (number | null)[] | null | undefined) => (s.ctimes && a ? atTime(s.ctimes, a, t) : null);
  return { total: at(s.cloud), low: at(s.clow), mid: at(s.cmid), high: at(s.chigh) };
}

export function cloudModels(series: readonly ChartSeries[], rows: readonly DayRow[]): CloudModels {
  const light = rows.filter((r) => r.light);
  return {
    each: models(series).flatMap((s) => {
      const got = light.map((r) => cloudOf(s, r.t));
      const total = got.flatMap((c) => c.total ?? []);
      // half the daylight, as the verdict's sky asks
      return total.length && total.length * 2 >= light.length
        ? [{ key: s.key, total: avg(total), layered: got.some((c) => c.low != null || c.mid != null || c.high != null) }] : [];
    }),
  };
}

const list = (x: readonly string[]): string => (x.length < 2 ? x.join("") : `${x.slice(0, -1).join(", ")} and ${x[x.length - 1]}`);

/** `sky` is the verdict's (lib/verdict skyOf), so the word matches the rest of the app. */
export function cloudSentence(rows: readonly DayRow[], sky: Sky, m: CloudModels, name: (key: string) => string = (k) => k): string {
  const light = rows.filter((r) => r.light);
  const got = light.filter((r) => r.cloud.total != null);
  if (!got.length || sky === "unknown") return "No cloud forecast for this day.";
  const total = got.map((r) => r.cloud.total!);
  const third = Math.max(1, Math.floor(total.length / 3));
  const change = avg(total.slice(-third)) - avg(total.slice(0, third));
  const trend = change >= 25 ? "increasing" : change <= -25 ? "decreasing" : "steady";
  const sunny = m.each.filter((x) => x.total < SUNNY_BELOW), overcast = m.each.filter((x) => x.total >= OVERCAST_FROM);
  const split = sunny.length > 0 && overcast.length > 0;
  const lo = Math.min(...m.each.map((x) => x.total)), hi = Math.max(...m.each.map((x) => x.total));

  const levels = ([["low", "low"], ["mid", "mid-level"], ["high", "high"]] as const)
    .map(([k, label]) => [label, avg(got.flatMap((r) => r.cloud[k] ?? []))] as const).sort((a, b) => b[1] - a[1]);
  const [first, second] = [levels[0]!, levels[1]!];
  const kind = first[1] < 20 ? "" : first[1] - second[1] >= 20 ? `mostly ${first[0]} cloud` : "cloud at several levels";
  const layered = m.each.filter((x) => x.layered);
  // layers from models that see a different sky from the middle one are said to be theirs
  const apart = layered.length > 0 && Math.abs(avg(layered.map((x) => x.total)) - avg(total)) >= 30;
  const who = `${list(layered.map((x) => name(x.key)))}${layered.length === 1 ? ", the only one with layers, has" : ", with layers, have"}`;
  const where = !kind ? "" : apart || split ? ` ${who} ${kind}.`
    : sky === "sunny" ? ` A little ${first[0]} cloud.` : ` ${kind[0]!.toUpperCase()}${kind.slice(1)}.`;
  const rest = gaps(light, (r) => r.cloud.total != null);

  if (split) {
    const side = (x: typeof sunny, word: string) =>
      `${x.length > m.each.length / 2 ? "most models" : list(x.map((y) => name(y.key)))} ${word}`;
    const [a, b] = overcast.length > sunny.length ? [side(overcast, "overcast"), side(sunny, "sunny")] : [side(sunny, "sunny"), side(overcast, "overcast")];
    return `Uncertain: ${a}, ${b}. The day’s rating goes by the middle model: ${SKY[sky].toLowerCase()}.${where}${rest}`;
  }
  const doubt = hi - lo >= 50 ? ` Models disagree: ${Math.round(lo)} to ${Math.round(hi)} % cloud.` : "";
  return `${SKY[sky]}, ${trend}.${doubt}${where}${rest}`;
}

/** Low and high at the spot's elevation in daylight (the middle model), and the freezing level. */
export function tempSentences(rows: readonly DayRow[], elev: number): string[] {
  const light = rows.filter((r) => r.light);
  const got = light.filter((r) => r.temp);
  if (!got.length) return ["No temperature forecast for this day."];
  const deg = (v: number) => `${Math.round(v)} °C`.replace("-", "−");
  const mids = got.map((r) => r.temp!.mid);
  const lo = Math.min(...got.map((r) => r.temp!.lo)), hi = Math.max(...got.map((r) => r.temp!.hi));
  const out = [`Low ${deg(Math.min(...mids))}, high ${deg(Math.max(...mids))} at ${Math.round(elev)} m in daylight (all models ${deg(lo)} to ${deg(hi)}).${gaps(light, (r) => !!r.temp)}`];
  const fz = got.flatMap((r) => r.fzl ?? []);
  if (fz.length) {
    const m = (v: number) => (Math.round(v / 100) * 100).toLocaleString("en-CA");
    const a = Math.min(...fz), b = Math.max(...fz);
    const whole = fz.length === light.length && !fromNow(rows);
    out.push(b <= elev ? `Freezing level below the spot${whole ? " all day" : ""}.`
      : a <= elev ? `Freezing level crosses the spot: up to ${m(b)} m.`
        : `Freezing level above the spot: ${m(a) === m(b) ? m(a) : `${m(a)} to ${m(b)}`} m.`);
  }
  return out;
}

// ---------------------------------------------------------------- the chart

/** Where the verdict's word changes as the mean wind rises (km/h), read from lib/verdict so the chart can't differ. */
export function wordBands(): { from: number; word: string }[] {
  const out: { from: number; word: string }[] = [];
  let prev = windWord(0, null);
  for (let v = 1; v <= 90; v++) {
    const w = windWord(v, null);
    if (w !== prev) out.push({ from: v - 0.5, word: (prev = w) });
  }
  return out;
}

export interface Peak { speed: number; gust: number | null; at: DayRow }

/** One model's strongest daylight hour, and its highest daylight gust; null when it has none that day. */
export function modelPeak(series: ChartSeries, rows: readonly DayRow[]): Peak | null {
  let best: Peak | null = null, gust: number | null = null;
  for (const r of rows) {
    if (!r.light) continue;
    const v = modelValuesAt([series], r.t)[0];
    if (!v) continue;
    if (v.gust != null) gust = Math.max(gust ?? 0, v.gust);
    if (!best || v.speed > best.speed) best = { speed: v.speed, gust: null, at: { ...r, res: stepAt(series.times, r.t) ?? 1 } };
  }
  return best && { ...best, gust };
}
