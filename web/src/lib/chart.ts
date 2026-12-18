// Point detail chart: small multiples sharing one time axis, one line per model.
//   Total wind (km/h) · Up (+) / down (−) slope · Cross-slope (+ from your left facing uphill)
// One y-axis per panel, thin lines, one crosshair across all panels, a tooltip with
// every model's values, and a table view. On flat ground only the total is shown.

import { TZ, hourOf } from "./format";
import type { ChartSeries } from "./types";

const fmtDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const fmtFull = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const fmtShort = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });
const compass = (deg: number): string => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((deg % 360) + 360) % 360 / 45) % 8];
const sg = (v: number): string => `${v > 0 ? "+" : ""}${Math.round(v)}`;

export type Field = "speed" | "up" | "cross" | "temp" | "precip" | "fzl" | "cloud" | "clow" | "cmid" | "chigh";
export type TimesKey = "times" | "wtimes" | "ptimes" | "ctimes";

export interface Panel {
  field: Field;
  short: string;
  title: string;
  /** "zero" = 0..max, "sym" = -lim..lim, "auto" = min..max (padded), "pct" = 0..100. */
  range: "zero" | "sym" | "auto" | "pct";
  /** Which time array of a series this field uses (default "times"). */
  times?: TimesKey;
  band?: boolean;
  slope?: boolean;
  top?: string;
  bottom?: string;
  zero?: boolean;
  refKey?: "elev";
  refLabel?: string;
  step?: boolean;
}

/** A series' values for a field (null when it has none). */
export const valuesOf = (s: ChartSeries, field: Field): readonly (number | null)[] | null | undefined => s[field];
/** A series' times for a panel's field. */
export const timesOf = (s: ChartSeries, P: Panel): number[] => s[P.times || "times"] || [];
const has = (s: ChartSeries, P: Panel) => !!valuesOf(s, P.field)?.length;

/** Tooltip / table text for a value. */
export function fmtVal(field: Field, v: number, s: ChartSeries, i: number): string {
  switch (field) {
    case "speed": {
      const g = s.gust?.[i], gf = s.gf?.[i];
      return `${Math.round(v)} km/h${s.from?.[i] != null ? ` ${compass(s.from[i])}` : ""}${g != null ? `, gust ${Math.round(g)}` : ""}${gf != null && gf >= 1.5 ? ` (×${gf.toFixed(1)})` : ""}`;
    }
    case "up": return `up ${sg(v)}`;
    case "cross": return `cross ${sg(v)}`;
    case "temp": return `${v.toFixed(1)} °C`;
    case "precip": {
      if (v < 0.05) return "total 0";
      const sn = s.psnow?.[i] ?? 0, rn = s.prain?.[i] ?? 0;
      const p: string[] = [];
      if (sn >= 0.05) p.push(`${sn.toFixed(sn < 10 ? 1 : 0)} cm snow`);
      if (rn >= 0.05) p.push(`${rn.toFixed(1)} mm rain`);
      return `total ${p.join(" + ")}`;
    }
    case "fzl": return `FZL ${Math.round(v / 10) * 10} m`;
    case "cloud": return `cloud ${Math.round(v)}%`;
    case "clow": return `low ${Math.round(v)}%`;
    case "cmid": return `mid ${Math.round(v)}%`;
    case "chigh": return `high ${Math.round(v)}%`;
    default: return String(Math.round(v));
  }
}

/** Compact value for the fixed readout table (the column header names the field). */
export function fmtCell(field: Field, v: number, s: ChartSeries, i: number): string {
  switch (field) {
    case "speed": {
      const g = s.gust?.[i];
      return `${Math.round(v)}${s.from?.[i] != null ? ` ${compass(s.from[i])}` : ""}${g != null ? ` g${Math.round(g)}` : ""}`;
    }
    case "up": case "cross": return sg(v);
    case "temp": return `${v.toFixed(1)}°`;
    case "precip": return v < 0.05 ? "dry" : fmtVal(field, v, s, i).replace(/^total /, "");
    case "fzl": return `${Math.round(v / 10) * 10} m`;
    case "cloud": case "clow": case "cmid": case "chigh": return `${Math.round(v)}%`;
    default: return String(Math.round(v));
  }
}

// Phones and touch screens: no hover tooltip (it jumps around under a finger). A fixed
// table under the legend shows every model's values at the selected time instead, and
// the time is moved by the time slider, or by tapping / dragging sideways on the chart.
export const TOUCH_QUERY = "(max-width: 700px), (hover: none)";


// range: "zero" = 0..max, "sym" = -lim..lim, "auto" = min..max (padded). times: which time array.
export const WIND_PANELS: Panel[] = [
  { field: "speed", short: "Wind km/h", title: "Total wind, km/h (dashed: gusts, grey: model range)", range: "zero", band: true },
  { field: "up", short: "Up/down", title: "Up / down slope, km/h", range: "sym", top: "uphill", bottom: "downhill", slope: true },
  { field: "cross", short: "Cross", title: "Cross-slope (facing uphill), km/h", range: "sym", top: "from left", bottom: "from right", slope: true },
];
export const WEATHER_PANELS: Panel[] = [
  { field: "temp", short: "Temp", times: "wtimes", title: "Temperature at this elevation, °C", range: "auto", zero: true },
  { field: "precip", short: "Precip total", times: "ptimes", title: "Precip, total since 48 h ago (modelled), mm", range: "zero" },
  { field: "fzl", short: "Freezing lvl", times: "wtimes", title: "Freezing level, m", range: "auto", refKey: "elev", refLabel: "this spot" },
];
export const CLOUD_PANELS: Panel[] = [
  { field: "cloud", short: "Total", times: "ctimes", title: "Total cloud cover, %", range: "pct" },
  { field: "clow", short: "Low", times: "ctimes", title: "Low cloud, %", range: "pct" },
  { field: "cmid", short: "Mid", times: "ctimes", title: "Mid-level cloud, %", range: "pct" },
  { field: "chigh", short: "High", times: "ctimes", title: "High cloud, %", range: "pct" },
];

// ---------------------------------------------------------------- layout (pure)

export const fmtTipTime = (t: number): string => fmtFull.format(t);
export const fmtReadoutTime = (t: number): string => fmtShort.format(t).replace(/:00/, "");
export const fmtDayTick = (t: number): string => fmtDay.format(t);

/** The panels worth drawing: those with data, minus the slope panels on flat ground. */
export function visiblePanels(which: Panel[], series: ChartSeries[], flat: boolean): Panel[] {
  // the precipitation panel stays (saying "not enough data") while any model has weather but no usable total
  const noTotal = (P: Panel) => P.field === "precip" && series.some((s) => s.key !== "obs" && !s.extra && s.wtimes?.length);
  return which.filter((P) => !(flat && P.slope) && (series.some((s) => has(s, P)) || noTotal(P)));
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
export function panelAxis(P: Panel, values: readonly (number | null)[], refV: number | null = null): Axis {
  const vals = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (refV != null) vals.push(refV);
  if (P.range === "pct") return { lo: 0, hi: 100, step: 50 };
  if (P.range === "auto") {
    const a = Math.min(...vals, P.zero ? 0 : Infinity), b = Math.max(...vals, P.zero ? 0 : -Infinity);
    const step = niceStep(Math.max(b - a, 1));
    const lo = Math.floor(a / step) * step;
    let hi = Math.ceil(b / step) * step;
    if (hi === lo) hi = lo + step;
    return { lo, hi, step };
  }
  const raw = Math.max(P.range === "zero" && P.field === "precip" ? 1 : 10, ...vals.map(Math.abs));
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

/** Index of the time nearest t, within 3 h, or -1. */
export function nearestIndex(ts: readonly number[], t: number): number {
  let best = -1, bd = Infinity;
  ts.forEach((tt, i) => { const d = Math.abs(tt - t); if (d < bd) { bd = d; best = i; } });
  return bd <= 3 * 3600e3 ? best : -1;
}

/** Text for series s in panel P at time t ("–" if none), via fmt. */
export function valueAt(s: ChartSeries, P: Panel, t: number, fmt: typeof fmtVal): string | null {
  const vs = valuesOf(s, P.field);
  if (!vs?.length) return null;
  const i = nearestIndex(timesOf(s, P), t);
  const v = i < 0 ? null : vs[i];
  return v == null ? null : fmt(P.field, v, s, i);
}

/** Midnights (local) between t0 and t1, for the shared time axis. */
export function dayTicks(t0: number, t1: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(t0 / 3600e3) * 3600e3; t <= t1; t += 3600e3) if (hourOf(t) === 0) out.push(t);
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
