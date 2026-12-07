// Point detail chart: small multiples sharing one time axis, one line per model.
//   Total wind (km/h) · Up (+) / down (−) slope · Cross-slope (+ from your left facing uphill)
// One y-axis per panel, thin lines, one crosshair across all panels, a tooltip with
// every model's values, and a table view. On flat ground only the total is shown.

import type { ChartSeries } from "./types";

const NS = "http://www.w3.org/2000/svg";
const TZ = "America/Edmonton";
const fmtDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const fmtFull = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const fmtShort = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });
export const hourOf = (t: number): number => +new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(t);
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
      const g = s.gust?.[i];
      return `${Math.round(v)} km/h${s.from?.[i] != null ? ` ${compass(s.from[i])}` : ""}${g != null ? `, gust ${Math.round(g)}` : ""}`;
    }
    case "up": return `up ${sg(v)}`;
    case "cross": return `cross ${sg(v)}`;
    case "temp": return `${v.toFixed(1)} °C`;
    case "precip": {
      if (v < 0.05) return "dry so far";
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

function el(tag: string, attrs: Record<string, string | number> = {}, parent?: Element): SVGElement {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  parent?.appendChild(e);
  return e;
}

// range: "zero" = 0..max, "sym" = -lim..lim, "auto" = min..max (padded). times: which time array.
export const WIND_PANELS: Panel[] = [
  { field: "speed", short: "Wind km/h", title: "Total wind, km/h", range: "zero", band: true },
  { field: "up", short: "Up/down", title: "Up / down slope, km/h", range: "sym", top: "uphill", bottom: "downhill", slope: true },
  { field: "cross", short: "Cross", title: "Cross-slope (facing uphill), km/h", range: "sym", top: "from left", bottom: "from right", slope: true },
];
export const WEATHER_PANELS: Panel[] = [
  { field: "temp", short: "Temp", times: "wtimes", title: "Temperature at this elevation, °C", range: "auto", zero: true },
  { field: "precip", short: "Precip from now", times: "ptimes", title: "Precipitation from now, total mm water (≈ cm snow when cold)", range: "zero" },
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
  return which.filter((P) => !(flat && P.slope) && series.some((s) => has(s, P)));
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

// ---------------------------------------------------------------- DOM

export interface ChartOptions {
  now: number;
  current: number;
  onPick?: (t: number) => void;
  flat?: boolean;
  /** Kite wind range [min, max], shaded on the total-wind panel. */
  band?: [number, number] | null;
  panels?: Panel[];
  ref?: { elev?: number };
}

export function renderChart(root: HTMLElement, series: ChartSeries[],
  { now, current, onPick, flat = false, band = null, panels: which = WIND_PANELS, ref = {} }: ChartOptions): { setCurrent: (t: number) => void } | null {
  root.replaceChildren();
  const panels = visiblePanels(which, series, flat);
  const all = allTimes(panels, series);
  if (!all.length) {
    root.textContent = "No model data at this point.";
    return null;
  }
  const W = root.clientWidth || 360, PH = panels.length === 1 ? 130 : 96, GAP = 18;
  const m = { l: 34, r: 10, t: 4, b: 20 };
  const H = m.t + panels.length * PH + (panels.length - 1) * GAP + m.b;
  const t0 = Math.min(...all), t1 = Math.max(...all);
  const x = (t: number) => m.l + ((t - t0) / (t1 - t0 || 1)) * (W - m.l - m.r);
  const shownSeries = series.filter((s) => panels.some((P) => has(s, P)));

  // legend: line keys, text in text colour
  const legend = document.createElement("div");
  legend.className = "legend-row";
  for (const s of shownSeries) {
    const item = document.createElement("span");
    const key = document.createElement("i");
    key.style.background = s.color;
    item.append(key, document.createTextNode(s.label));
    legend.appendChild(item);
  }
  root.appendChild(legend);

  const touch = matchMedia(TOUCH_QUERY).matches;

  // fixed readout at the selected time (shown on touch screens, see style.css)
  const ro = document.createElement("table");
  ro.className = "readout";
  const roHead = ro.createTHead().insertRow();
  const roTime = document.createElement("th");
  roTime.className = "ro-time";
  roHead.appendChild(roTime);
  for (const P of panels) {
    const th = document.createElement("th");
    th.textContent = P.short || P.title.split(",")[0];
    roHead.appendChild(th);
  }
  const roBody = ro.createTBody();
  const roCells = shownSeries.map((s) => {
    const r = roBody.insertRow();
    const name = r.insertCell();
    const key = document.createElement("i");
    key.style.background = s.color;
    name.append(key, document.createTextNode(s.label));
    return panels.map(() => r.insertCell());
  });
  root.appendChild(ro);

  const svg = el("svg", { width: W, height: H, class: "chart", role: "img",
    "aria-label": `${panels.map((P) => P.title).join("; ")}, over time by model` }, root);

  panels.forEach((P, pi) => {
    const top = m.t + pi * (PH + GAP);
    const refV = P.refKey ? ref[P.refKey] ?? null : null;
    const axis = panelAxis(P, series.flatMap((s) => valuesOf(s, P.field) || []), refV);
    const { lo, hi } = axis;
    const y = (v: number) => top + 12 + ((hi - v) / (hi - lo)) * (PH - 12);
    el("text", { x: m.l, y: top + 8, class: "ptitle" }, svg).textContent = P.title;
    if (P.band && band) {
      const y0 = y(Math.min(band[1], hi)), y1 = y(Math.max(band[0], 0));
      if (y1 > y0) el("rect", { x: m.l, y: y0, width: W - m.l - m.r, height: y1 - y0, class: "band" }, svg);
    }
    for (const v of axisTicks(axis)) {
      const isZero = v === 0 && (P.range === "sym" || P.zero);
      el("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: isZero ? "zero" : "grid" }, svg);
      el("text", { x: m.l - 5, y: y(v) + 3, class: "tick", "text-anchor": "end" }, svg).textContent = tickLabel(P, v);
    }
    if (P.top) el("text", { x: W - m.r - 2, y: y(hi) + 10, class: "tick", "text-anchor": "end" }, svg).textContent = P.top;
    if (P.bottom) el("text", { x: W - m.r - 2, y: y(lo) - 4, class: "tick", "text-anchor": "end" }, svg).textContent = P.bottom;
    if (refV != null) {
      el("line", { x1: m.l, x2: W - m.r, y1: y(refV), y2: y(refV), class: "ref" }, svg);
      el("text", { x: W - m.r - 2, y: y(refV) - 3, class: "tick", "text-anchor": "end" }, svg).textContent = `${P.refLabel} ${Math.round(refV)} m`;
    }
    for (const s of series) {
      const vs = valuesOf(s, P.field);
      if (!vs?.length) continue;
      const d = linePath(timesOf(s, P), vs, x, y, s.key === "obs" ? 3 : 6, P.step);
      el("path", { d, stroke: s.color, class: s.key === "obs" ? "series obs" : "series" }, svg);
    }
  });
  if (band && panels.some((P) => P.band)) {
    el("text", { x: W - m.r - 2, y: m.t + 8, class: "tick", "text-anchor": "end" }, svg).textContent = "shaded: kite range";
  }

  // shared time axis
  const yb = H - m.b;
  for (const t of dayTicks(t0, t1)) {
    el("line", { x1: x(t), x2: x(t), y1: m.t + 12, y2: yb, class: "grid" }, svg);
    el("text", { x: x(t) + 3, y: H - 6, class: "tick" }, svg).textContent = fmtDayTick(t);
  }
  if (now >= t0 && now <= t1) el("line", { x1: x(now), x2: x(now), y1: m.t + 12, y2: yb, class: "now" }, svg);
  const cur = el("line", { y1: m.t + 12, y2: yb, class: "current" }, svg);
  const placeCur = (t: number) => {
    cur.setAttribute("visibility", t >= t0 && t <= t1 ? "visible" : "hidden");
    cur.setAttribute("x1", String(x(t))); cur.setAttribute("x2", String(x(t)));
    roTime.textContent = fmtReadoutTime(t);
    shownSeries.forEach((s, si) => panels.forEach((P, pi) => {
      roCells[si][pi].textContent = valueAt(s, P, t, fmtCell) ?? "–";
    }));
  };
  placeCur(current);

  // crosshair + tooltip
  const hair = el("line", { y1: m.t + 12, y2: yb, class: "hair", visibility: "hidden" }, svg);
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.hidden = true;
  root.appendChild(tip);
  const tAt = (clientX: number) => {
    const px = clientX - svg.getBoundingClientRect().left;
    const t = t0 + ((px - m.l) / (W - m.l - m.r)) * (t1 - t0);
    return Math.round(Math.min(t1, Math.max(t0, t)) / 3600e3) * 3600e3;
  };
  const hit = el("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: "transparent", tabindex: 0 }, svg);
  if (touch) {
    // tap, or drag sideways, to move the selected time; vertical drags still scroll the panel
    let last: number | null = null;
    const pick = (e: PointerEvent) => { const t = tAt(e.clientX); if (t !== last) { last = t; onPick?.(t); } };
    hit.addEventListener("pointerdown", (e) => { last = null; hit.setPointerCapture(e.pointerId); pick(e); });
    hit.addEventListener("pointermove", (e) => { if (hit.hasPointerCapture(e.pointerId)) pick(e); });
    root.appendChild(tableView(series, panels, all));
    return { setCurrent: placeCur };
  }
  const show = (t: number) => {
    hair.setAttribute("x1", String(x(t))); hair.setAttribute("x2", String(x(t)));
    hair.setAttribute("visibility", "visible");
    tip.replaceChildren();
    const h = document.createElement("div");
    h.className = "tip-time";
    h.textContent = fmtTipTime(t);
    tip.appendChild(h);
    for (const s of series) {
      const parts = panels.map((P) => valueAt(s, P, t, fmtVal)).filter((v): v is string => v != null);
      if (!parts.length) continue;
      const row = document.createElement("div");
      const key = document.createElement("i");
      key.style.background = s.color;
      const lab = document.createElement("span");
      lab.textContent = ` ${s.label}: ${parts.join(" · ")}`;
      row.append(key, lab);
      tip.appendChild(row);
    }
    tip.hidden = false;
    const left = x(t) > W / 2 ? x(t) - tip.offsetWidth - 8 : x(t) + 8;
    tip.style.left = `${Math.max(0, left)}px`;
  };
  hit.addEventListener("pointermove", (e) => show(tAt(e.clientX)));
  hit.addEventListener("pointerleave", () => { hair.setAttribute("visibility", "hidden"); tip.hidden = true; });
  hit.addEventListener("click", (e) => onPick?.(tAt(e.clientX)));
  hit.addEventListener("focus", () => show(current));
  hit.addEventListener("blur", () => { tip.hidden = true; hair.setAttribute("visibility", "hidden"); });

  root.appendChild(tableView(series, panels, all));
  return { setCurrent: placeCur };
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

/** "Table" disclosure listing every hour. */
function tableView(series: ChartSeries[], panels: Panel[], all: number[]): HTMLDetailsElement {
  const det = document.createElement("details");
  const sum = document.createElement("summary");
  sum.textContent = "Table";
  det.appendChild(sum);
  det.addEventListener("toggle", () => {
    if (!det.open || det.querySelector("table")) return;
    const { head, rows } = tableRows(series, panels, all);
    const tbl = document.createElement("table");
    const hr = tbl.createTHead().insertRow();
    for (const h of head) { const th = document.createElement("th"); th.textContent = h; hr.appendChild(th); }
    const body = tbl.createTBody();
    for (const row of rows) {
      const r = body.insertRow();
      for (const c of row) r.insertCell().textContent = c;
    }
    det.appendChild(tbl);
  });
  return det;
}
