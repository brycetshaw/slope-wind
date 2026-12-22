// Point detail chart: small multiples sharing one time axis, one line per model.
//   Total wind (km/h) · temperature and precipitation · cloud cover
// One y-axis per panel, thin lines, one crosshair across all panels, a tooltip with
// every model's values, and a table view.

import { TZ, hourOf } from "./format";
import type { ChartSeries, Station } from "./types";
import { fmtSpeed, unitLabel } from "./units";

const fmtDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const fmtFull = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const fmtShort = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });
const compass = (deg: number): string => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((deg % 360) + 360) % 360 / 45) % 8];

export type Field = "speed" | "temp" | "precip" | "cloud" | "clow" | "cmid" | "chigh" | StationField;
/** Station panels: direction (deg from), mm in each hour, its running total, snow depth (cm), SWE (mm). */
export type StationField = "wdir" | "pcph" | "pcpt" | "snowd" | "swe";
export type TimesKey = "times" | "wtimes" | "ptimes" | "ctimes" | "dtimes" | "htimes" | "qtimes";

/** What a station measured, one time array per sensor (rows without a value left out, so a gap is a gap). */
export interface StationSeries extends ChartSeries, Partial<Record<StationField, number[]>> {
  dtimes?: number[];
  htimes?: number[];
  qtimes?: number[];
  /** Readings further apart than this (h) are not joined: the stretch between is marked "no readings". */
  gapH: number;
}

export interface Panel {
  field: Field;
  short: string;
  title: string;
  /** "zero" = 0..max, "sym" = -lim..lim, "auto" = min..max (padded), "pct" = 0..100. */
  range: "zero" | "sym" | "auto" | "pct" | "dir";
  /** Station panels: "bars" = an amount for the hour ending at each time, "dots" = unjoined readings. */
  mark?: "bars" | "dots";
  /** Panel height, px (default 96, or 130 when alone). */
  h?: number;
  /** Which time array of a series this field uses (default "times"). */
  times?: TimesKey;
  band?: boolean;
  zero?: boolean;
  step?: boolean;
}

/** A series' values for a field (null when it has none). */
export const valuesOf = (s: ChartSeries, field: Field): readonly (number | null)[] | null | undefined => (s as StationSeries)[field];
/** A series' times for a panel's field. */
export const timesOf = (s: ChartSeries, P: Panel): number[] => (s as StationSeries)[P.times || "times"] || [];
const has = (s: ChartSeries, P: Panel) => !!valuesOf(s, P.field)?.length;

/** Tooltip / table text for a value. */
export function fmtVal(field: Field, v: number, s: ChartSeries, i: number): string {
  switch (field) {
    case "speed": {
      const g = s.gust?.[i], gf = s.gf?.[i];
      return `${fmtSpeed(v)} ${unitLabel()}${s.from?.[i] != null ? ` ${compass(s.from[i])}` : ""}${g != null ? `, gust ${fmtSpeed(g)}` : ""}${gf != null && gf >= 1.5 ? ` (×${gf.toFixed(1)})` : ""}`;
    }
    case "temp": return `${v.toFixed(1)} °C`;
    case "precip": {
      if (v < 0.05) return "total 0";
      const sn = s.psnow?.[i] ?? 0, rn = s.prain?.[i] ?? 0;
      const p: string[] = [];
      if (sn >= 0.05) p.push(`${sn.toFixed(sn < 10 ? 1 : 0)} cm snow`);
      if (rn >= 0.05) p.push(`${rn.toFixed(1)} mm rain`);
      return `total ${p.join(" + ")}`;
    }
    case "cloud": return `cloud ${Math.round(v)}%`;
    case "clow": return `low ${Math.round(v)}%`;
    case "cmid": return `mid ${Math.round(v)}%`;
    case "chigh": return `high ${Math.round(v)}%`;
    case "wdir": return `from ${compass(v)} (${Math.round(v)}°)`;
    case "pcph": return `${v.toFixed(1)} mm in the hour`;
    case "pcpt": return `total ${v.toFixed(1)} mm`;
    case "snowd": return `${Math.round(v)} cm`;
    case "swe": return `${Math.round(v)} mm SWE`;
    default: return String(Math.round(v));
  }
}

/** Compact value for the fixed readout table (the column header names the field). */
export function fmtCell(field: Field, v: number, s: ChartSeries, i: number): string {
  switch (field) {
    case "speed": {
      const g = s.gust?.[i];
      return `${fmtSpeed(v)}${s.from?.[i] != null ? ` ${compass(s.from[i])}` : ""}${g != null ? ` g${fmtSpeed(g)}` : ""}`;
    }
    case "temp": return `${v.toFixed(1)}°`;
    case "precip": return v < 0.05 ? "dry" : fmtVal(field, v, s, i).replace(/^total /, "");
    case "cloud": case "clow": case "cmid": case "chigh": return `${Math.round(v)}%`;
    default: return String(Math.round(v));
  }
}

/** The readout table's cell text: fmtCell, with snow as a snowflake in the (long) precipitation cell. */
export function fmtReadoutCell(field: Field, v: number, s: ChartSeries, i: number): string {
  const t = fmtCell(field, v, s, i);
  return field === "precip" ? t.replace(/ cm snow/g, " cm ❄") : t;
}

/** Column widths (in ch) of the readout table, from the longest cell text of each panel over every series' own values
 *  (the strings valueAt gives at any time), the header text, and the time header over a day or two of times. Not per cursor time. */
export function readoutWidths(series: ChartSeries[], panels: Panel[], times: readonly number[], head: (P: Panel) => string): Record<string, number> {
  const ch: Record<string, number> = {};
  for (const P of panels) {
    let n = head(P).length;
    for (const s of series) {
      const vs = valuesOf(s, P.field);
      if (vs) vs.forEach((v, i) => { if (v != null) n = Math.max(n, fmtReadoutCell(P.field, v, s, i).length); });
    }
    ch[P.field] = n + 1;
  }
  ch.time = Math.max(0, ...times.slice(0, 48).map((t) => fmtReadoutTime(t).length)) + 1;
  return ch;
}

// Phones and touch screens: no hover tooltip (it jumps around under a finger). A fixed
// table under the legend shows every model's values at the selected time instead, and
// the time is moved by the time slider, or by tapping / dragging sideways on the chart.
export const TOUCH_QUERY = "(max-width: 700px), (hover: none)";


// range: "zero" = 0..max, "sym" = -lim..lim, "auto" = min..max (padded). times: which time array.
export const WIND_PANELS: Panel[] = [
  { field: "speed", short: "Wind km/h", title: "Total wind, km/h (grey: model range)", range: "zero", band: true },
];
export const WEATHER_PANELS: Panel[] = [
  { field: "temp", short: "Temp", times: "wtimes", title: "Temperature at this elevation, °C", range: "auto", zero: true },
  { field: "precip", short: "Precip total", times: "ptimes", title: "Precip, total since 48 h ago (modelled), mm", range: "zero" },
];
export const CLOUD_PANELS: Panel[] = [
  { field: "cloud", short: "Cloud", times: "ctimes", title: "Total cloud cover, %", range: "pct" },
  { field: "clow", short: "Low", times: "ctimes", title: "Low cloud, %", range: "pct" },
  { field: "cmid", short: "Mid", times: "ctimes", title: "Mid-level cloud, %", range: "pct" },
  { field: "chigh", short: "High", times: "ctimes", title: "High cloud, %", range: "pct" },
];

/** The spot view's one chart page: wind, temperature / precipitation, total cloud only. */
export const SPOT_PANELS: Panel[] = [...WIND_PANELS, ...WEATHER_PANELS, CLOUD_PANELS[0]];

/** The station view's charts, each group with its own time axis. */
export const STATION_GROUPS: { title: string; panels: Panel[] }[] = [
  { title: "Wind", panels: [
    { field: "speed", short: "Wind", title: "Wind, km/h (thin: gusts)", range: "zero", band: true },
    { field: "wdir", short: "From", times: "dtimes", title: "Direction the wind came from", range: "dir", mark: "dots", h: 74 },
  ] },
  { title: "Temperature", panels: [{ field: "temp", short: "Temp", times: "wtimes", title: "Temperature, °C", range: "auto", zero: true, h: 96 }] },
  { title: "Precipitation", panels: [
    { field: "pcph", short: "Per hour", times: "ptimes", title: "Precipitation in each hour, mm", range: "zero", mark: "bars", h: 80 },
    { field: "pcpt", short: "Total", times: "ptimes", title: "Running total of the hours read, mm", range: "zero", h: 80 },
  ] },
  { title: "Snow", panels: [
    { field: "snowd", short: "Depth", times: "htimes", title: "Snow depth, cm", range: "auto", h: 90 },
    { field: "swe", short: "SWE", times: "qtimes", title: "Snow water equivalent, mm", range: "auto", h: 80 },
  ] },
];

/** Hours between two readings that make a gap: 1.6 times the feed's usual spacing (some report every 3 h), at least 1.6 h. */
export function gapHours(st: Station): number {
  const steps = st.times.slice(1).map((t, i) => (t - st.times[i]) / 3600e3).sort((a, b) => a - b);
  return 1.6 * Math.max(1, steps[steps.length >> 1] ?? 1);
}

/** A station's readings as one chart series, from a time on (a feed that died may have kept older rows). */
export function stationReadings(st: Station, from = -Infinity): StationSeries {
  const pick = (vs: readonly (number | null)[] | undefined) => {
    const i = st.times.map((_, k) => k).filter((k) => vs?.[k] != null && st.times[k] >= from);
    return { i, t: i.map((k) => st.times[k]), v: i.map((k) => vs![k]!) };
  };
  const w = pick(st.spd), d = pick(st.dir), c = pick(st.temp), p = pick(st.pcp), h = pick(st.hs), q = pick(st.swe);
  let sum = 0;
  return {
    key: "obs", label: "Measured", color: "#e8e8e8", gapH: gapHours(st),
    times: w.t, speed: w.v, gust: w.i.map((k) => st.gust[k] ?? null),
    dtimes: d.t, wdir: d.v, wtimes: c.t, temp: c.v,
    ptimes: p.t, pcph: p.v, pcpt: p.v.map((v) => Math.max(0, (sum += v))),
    htimes: h.t, snowd: h.v, qtimes: q.t, swe: q.v,
  };
}

/** Stretches of [t0, t1] without readings: more than gapH hours between two. Each reading covers the leadH hours before it. */
export function noReadings(ts: readonly number[], t0: number, t1: number, gapH: number, leadH = 0): [number, number][] {
  const out: [number, number][] = [];
  let prev = t0;
  for (const t of [...ts.filter((x) => x > t0 && x <= t1), t1]) {
    const end = t === t1 && ts[ts.length - 1] !== t1 ? t : t - leadH * 3600e3;
    // at the right edge a feed may simply be running late
    if (t - prev > (t === t1 ? Math.max(gapH, 3) : gapH) * 3600e3 && end > prev) out.push([prev, end]);
    prev = t;
  }
  return out;
}

/** A line path whose lone readings (a gap on both sides) show as dots: a zero-length stroke with round caps. */
export const dotLone = (d: string): string => d.replace(/(M[^ML]+)(?=M|$)/g, "$1h0");

// ---------------------------------------------------------------- layout (pure)

export const fmtTipTime = (t: number): string => fmtFull.format(t);
export const fmtReadoutTime = (t: number): string => fmtShort.format(t).replace(/:00/, "");
export const fmtDayTick = (t: number): string => fmtDay.format(t);

/** The panels worth drawing: those with data, and none otherwise. */
export function visiblePanels(which: Panel[], series: ChartSeries[]): Panel[] {
  // the precipitation panel stays (saying "not enough data") while any model has weather but no usable total
  const noTotal = (P: Panel) => P.field === "precip" && series.some((s) => s.key !== "obs" && !s.extra && s.wtimes?.length);
  return which.filter((P) => (series.some((s) => has(s, P)) || noTotal(P)));
}

/** Every time with a value in any shown panel. */
export function allTimes(panels: Panel[], series: ChartSeries[]): number[] {
  return panels.flatMap((P) => series.flatMap((s) => (has(s, P) ? timesOf(s, P) : [])));
}

const NICE = [1, 2, 5, 10, 20, 50, 100, 200, 250, 500, 1000, 2000];
/** Grid step that splits a span into at most 4 parts. */
export const niceStep = (span: number): number => NICE.find((x) => span / x <= 4) || 5000;

export interface Axis {
  lo: number;
  hi: number;
  step: number;
}

/** Y range and grid step for a panel's values (plus a reference line, if any). */
export function panelAxis(P: Panel, values: readonly (number | null)[], minRaw = 10): Axis {
  const vals = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (P.range === "dir") return { lo: 0, hi: 360, step: 90 };
  if (P.range === "pct") return { lo: 0, hi: 100, step: 50 };
  if (P.range === "auto") {
    const a = Math.min(...vals, P.zero ? 0 : Infinity), b = Math.max(...vals, P.zero ? 0 : -Infinity);
    const step = niceStep(Math.max(b - a, 1));
    const lo = Math.floor(a / step) * step;
    let hi = Math.ceil(b / step) * step;
    if (hi === lo) hi = lo + step;
    return { lo, hi, step };
  }
  const raw = Math.max(P.field === "precip" || P.field === "pcph" || P.field === "pcpt" ? 1 : minRaw, ...vals.map(Math.abs));
  const step = niceStep(raw);
  const hi = Math.ceil(raw / step) * step;
  return { lo: P.range === "sym" ? -hi : 0, hi, step };
}

/** Grid values from lo to hi. */
export function axisTicks({ lo, hi, step }: Axis): number[] {
  const out: number[] = [];
  for (let v = lo; v <= hi + 1e-9; v += step) out.push(v);
  return out;
}

/** "+10" on symmetric axes, "1.5k" for thousands. */
export function tickLabel(P: Panel, v: number): string {
  if (P.range === "dir") return compass(v);
  if (P.range === "sym" && v > 0) return `+${v}`;
  return Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : String(v);
}

/**
 * SVG path for one line; breaks the line at missing values and at time gaps over gapH hours.
 * step: draw as steps (each value held until the next time).
 */
export function linePath(ts: readonly number[], vs: readonly (number | null)[], x: (t: number) => number,
  y: (v: number) => number, gapH = 6, step = false): string {
  let d = "", prev: number | null = null;
  ts.forEach((t, i) => {
    const v = vs[i];
    if (v == null || !Number.isFinite(v)) { prev = null; return; }
    const gap = prev === null || t - prev > gapH * 3600e3;
    if (step && !gap) {
      d += `L${x(prev!).toFixed(1)},${y(v).toFixed(1)}L${x(t).toFixed(1)},${y(v).toFixed(1)}`;
    } else {
      d += `${gap ? "M" : "L"}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
    }
    prev = t;
  });
  return d;
}

/** SVG path for a band between lo and hi, split where times are more than gapH hours apart. */
export function areaPath(ts: readonly number[], lo: readonly number[], hi: readonly number[], x: (t: number) => number,
  y: (v: number) => number, gapH = 6): string {
  const segs: number[][] = [];
  ts.forEach((t, i) => {
    if (!segs.length || t - ts[i - 1] > gapH * 3600e3) segs.push([]);
    segs[segs.length - 1].push(i);
  });
  return segs.filter((g) => g.length > 1).map((g) => {
    const top = g.map((i) => `${x(ts[i]).toFixed(1)},${y(hi[i]).toFixed(1)}`);
    const bot = g.slice().reverse().map((i) => `${x(ts[i]).toFixed(1)},${y(lo[i]).toFixed(1)}`);
    return `M${top.join("L")}L${bot.join("L")}Z`;
  }).join("");
}

/** Index of the time nearest t, within tolH hours, or -1. */
export function nearestIndex(ts: readonly number[], t: number, tolH = 3): number {
  let best = -1, bd = Infinity;
  ts.forEach((tt, i) => { const d = Math.abs(tt - t); if (d < bd) { bd = d; best = i; } });
  return bd <= tolH * 3600e3 ? best : -1;
}

/** A station's missing hour must not read as its neighbour's value. */
export const tolOf = (s: ChartSeries): number => ("gapH" in s ? 0.75 : 3);

/** Text for series s in panel P at time t ("–" if none), via fmt. */
export function valueAt(s: ChartSeries, P: Panel, t: number, fmt: typeof fmtVal): string | null {
  const vs = valuesOf(s, P.field);
  if (!vs?.length) return null;
  const i = nearestIndex(timesOf(s, P), t, tolOf(s));
  const v = i < 0 ? null : vs[i];
  return v == null ? null : fmt(P.field, v, s, i);
}

/** Midnights (local) between t0 and t1, for the shared time axis. */
export function dayTicks(t0: number, t1: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(t0 / 3600e3) * 3600e3; t <= t1; t += 3600e3) if (hourOf(t) === 0) out.push(t);
  return out;
}

/** Thin out axis labels so neighbours stay at least `minPx` apart: keeps every n-th tick (n from the pixel gap). */
export function spacedTicks(ticks: number[], x: (t: number) => number, minPx = 48): number[] {
  if (ticks.length < 2) return ticks;
  const gap = Math.abs(x(ticks[1]) - x(ticks[0])) || 1;
  const n = Math.max(1, Math.ceil(minPx / gap));
  return ticks.filter((_, i) => i % n === 0);
}

/** Horizontal travel (px) before a touch counts as a scrub rather than a tap. */
export const SCRUB_PX = 8;

const HOUR_MS = 3600e3;
/** Start (local midnight) of the day containing t: walk back whole hours, so 23 and 25 h days are right. */
export function dayStart(t: number): number {
  let d = Math.floor(t / HOUR_MS) * HOUR_MS;
  for (let i = 0; i < 25 && hourOf(d) !== 0; i++) d -= HOUR_MS;
  return d;
}
/** The hours (ms) of the local day starting at midnight `d`. */
export function hoursOfDay(d: number): number[] {
  const out = [d];
  while (out.length < 25 && hourOf(out[out.length - 1] + HOUR_MS) !== 0) out.push(out[out.length - 1] + HOUR_MS);
  return out;
}
/** Relative slide: the time `startT` moved by a drag of `dx` px over a plot `plotW` px wide spanning t0..t1, to the hour, kept in range. */
export function slideTime(startT: number, dx: number, plotW: number, t0: number, t1: number): number {
  const t = startT + (dx / (plotW || 1)) * (t1 - t0);
  return Math.min(t1, Math.max(t0, Math.round(t / HOUR_MS) * HOUR_MS));
}
/** Start of every day touched by [t0, t1]. */
export function daysIn(t0: number, t1: number): number[] {
  const out: number[] = [];
  for (let d = dayStart(t0); d <= t1; d = hoursOfDay(d).at(-1)! + HOUR_MS) out.push(d);
  return out;
}

/** Rows of the "Table" view: one per time, one column per series × panel with data. */
export function tableRows(series: ChartSeries[], panels: Panel[], all: number[]): { head: string[]; rows: string[][] } {
  const shown = series.flatMap((s) => panels.filter((P) => has(s, P)).map((P) => [s, P] as const));
  const head = ["Time", ...shown.map(([s, P]) => `${s.label} ${P.title.split(",")[0].toLowerCase()}`)];
  const rows = [...new Set(all)].sort((a, b) => a - b).map((t) => [
    fmtTipTime(t),
    ...shown.map(([s, P]) => {
      const i = timesOf(s, P).indexOf(t);
      const v = i < 0 ? null : valuesOf(s, P.field)![i];
      return v == null ? "" : fmtVal(P.field, v, s, i);
    }),
  ]);
  return { head, rows };
}
