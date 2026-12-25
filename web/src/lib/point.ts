// What the map knows about one spot: wind relative to the slope now, weather, and the
// series for the point chart.

import {
  HOUR, aspectOf, cloudSeriesAt, gustSeriesAt, kept, keyToMs, loadManifest, metSeriesAt, seriesAt, slopeWind, type Reads,
} from "./data";
import { fmtRun, thisHour } from "./format";
import { accumulate, atTime, pointWeather, precipSummary, snowFraction, totals } from "./met";
import { stationSeries } from "./stations";
import type { WnTable } from "./windninja";
import type { WindFrame } from "./frames";
import { sampleField } from "./tiles";
import { confidenceOf, errorRange, fitUse, nearestOpenKm, pinFitUse, withPinTurn, type AxisFile, type CalibFile, type FitUse, type Tune } from "./calib";
import { pinReference } from "./pins";
import { PRESETS, asUv, available, corrected, correctedGust, iceSuspect, iceWhy, type Choice, type Nowcast, type Reading, type Spot } from "./pipeline";
import type {
  Bracket, ChartSeries, CloudSeries, VariantKey, WindVariant, GlyphInfo, Manifest, MetSeries, Pin, PointWx, SlopeWind, Station, Terrain, WindSeries,
} from "./types";

export { BLEND } from "./pipeline";
/** Chart series colours on the dark surface, fixed per model. The last two were searched for: each is at least 20 (OKLab
 * ΔE) from every other model and the station line in normal vision, and 10 for red- and green-blind eyes, with a contrast of 4.5 or more. */
export const MODEL_COLORS: Record<string, string> = {
  hrdps: "#338ced", rrfs: "#e76624", gdps: "#00a888", rdps: "#d28e05", ecmwf: "#e24d8b",
  aifs: "#e49cfc", gfs: "#d8fc3c",
};
const OTHER_COLOR = "#9887ef";

/** What's needed to read the current wind at a spot. */
export interface WindCtx {
  manifest: Manifest | null;
  frame: WindFrame | null;
  /** The corrections switched on (lib/pipeline). */
  choice: Choice;
  flatDeg: number;
  /** The fitted level's recipe away from stations (lib/calib); null until known. */
  fit?: FitUse | null;
}

/**
 * The model's [u10, v10, u700, v700] (m/s) at a point in the current frame: from the 2 km tiles, else
 * (a pin on a zoomed-out map, or while the point's tile loads) from what the map draws; null if neither has it.
 */
export function uvHere(ctx: WindCtx, nx: number, ny: number): number[] | null {
  return ctx.frame ? sampleField(ctx.frame.fine, nx, ny) ?? sampleField(ctx.frame.view, nx, ny) : null;
}

/** Wind at a point now (current frame, corrections as chosen), or null. `fu` overrides the context's fit (a station's own). */
export function windHere(ctx: WindCtx, nx: number, ny: number, t: Terrain | null, wn: WnTable | null = null, fu: FitUse | null = null): SlopeWind | null {
  const uv = uvHere(ctx, nx, ny);
  if (!uv) return null;
  const spot: Spot = { elev: t?.elev ?? 2000, wn, fit: fu ?? ctx.fit ?? null };
  return slopeWind(asUv(corrected(uv, spot, ctx.choice)), 0, t);
}

/** Everything the slope cursor shows, for a terrain sample and the current wind there. */
export function glyphInfo(ctx: WindCtx, t: Terrain | null, nx: number, ny: number, wn: WnTable | null = null, fu: FitUse | null = null): GlyphInfo {
  return {
    slope: t?.slope ?? 0, elev: t?.elev ?? 0, flat: !t || t.slope < ctx.flatDeg,
    aspect: t ? aspectOf(t) : 0,
    wind: windHere(ctx, nx, ny, t, wn, fu),
  };
}

/** "RRFS 3 km · run 07/12 12Z +7 h (interpolated)" */
export function describeRun(manifest: Manifest, model: string, br: Bracket | null): string {
  const label = manifest.models[model]?.label || model;
  if (!br) return `${label}: no data at this time`;
  const [run, lead] = br.run;
  return `${label} · run ${fmtRun(run)} +${lead + Math.round(br.f * ((keyToMs(br.b) - keyToMs(br.a)) / HOUR))} h${br.f ? " (interpolated)" : ""}`;
}

// ---------------------------------------------------------------- weather at a point

/** A point's read, null when it failed (lib/data kept: not asked for again at once). */
const cached = <T>(reads: Reads<T | null>, k: string, load: () => Promise<T | null>): Promise<T | null> => kept(reads, k, load).catch(() => null);

const metCache: Reads<MetSeries | null> = new Map();
const cloudCache: Reads<CloudSeries | null> = new Map();
const pointKey = (m: Manifest, model: string, nx: number, ny: number) => `${m.updated}|${model}|${nx.toFixed(7)},${ny.toFixed(7)}`;

export const metFor = (m: Manifest, model: string, nx: number, ny: number) =>
  cached(metCache, pointKey(m, model, nx, ny), () => metSeriesAt(m, model, nx, ny));
export const cloudFor = (m: Manifest, model: string, nx: number, ny: number) =>
  cached(cloudCache, pointKey(m, model, nx, ny), () => cloudSeriesAt(m, model, nx, ny));

/** Weather from a model's series at a spot of elevation elev, at time t; null without data. */
export function weatherFrom(met: MetSeries, cl: CloudSeries | null, elev: number, t: number): PointWx | null {
  const at = (k: "total" | "low" | "mid" | "high") => {
    const a = cl?.[k];
    return a ? atTime(cl!.times, a, t) : null;
  };
  const w = pointWeather(met, elev);
  const temp = atTime(w.times, w.temp, t);
  if (temp == null) return null;
  const tot = totals(w, t, 24);
  return {
    temp, fzl: atTime(w.times, w.fzl, t), inversion: atTime(w.times, w.inversion, t), below: atTime(w.times, w.below, t),
    prate: atTime(w.times, w.prate, t), snowFrac: snowFraction(temp),
    rain24: tot.rain, snow24: tot.snow, covered: tot.covered,
    cloud: at("total"), clow: at("low"), cmid: at("mid"), chigh: at("high"),
  };
}

/** Weather at a spot for one model at time t, or null. */
export async function weatherAt(m: Manifest, model: string, nx: number, ny: number, elev: number, t: number): Promise<PointWx | null> {
  if (!m.models[model]) return null;
  const [met, cl] = await Promise.all([metFor(m, model, nx, ny), cloudFor(m, model, nx, ny)]);
  return met ? weatherFrom(met, cl, elev, t) : null;
}

// ---------------------------------------------------------------- the fits at a spot

/**
 * Each model's fit at a spot: its own station fit at a station, the reference station's at a pin that names one, else
 * its global fit. Used by the point view (App) and the outlook, so both correct a spot the same way.
 */
export function spotFits(manifest: Manifest, point: { lat: number; lng: number; terrain: Terrain; pinId: string | null; stationId: string | null },
  pin: Pin | null, sts: Station[], calib: CalibFile | null, tune: Tune | null, axes: AxisFile | null,
  wnAvail: Record<string, WnTable> | null): Record<string, FitUse> {
  const sid = point.stationId == null ? null : String(point.stationId);
  const ref = sid ? null : pinReference(pin, sts);
  return Object.fromEntries(Object.keys(manifest.models).map((m) => {
    const fu = sid ? fitUse(calib, tune, m, sid, wnAvail?.[m] ?? null)
      : withPinTurn(pinFitUse(calib, tune, m, ref, wnAvail?.[m] ?? null), calib, m, sts, axes, { lat: point.lat, lng: point.lng, elev: point.terrain.elev, pinId: point.pinId });
    // typical windy-hour miss: a station's own fit from its hidden weeks, else the hidden-station table
    const st = sid ? calib?.models[m]?.stations[sid] : undefined;
    if (fu.source === "fitted" && fu.station && st?.mae.cv_station_windy != null && (st.mae.cv_n_windy ?? 0) >= 24) {
      const v = st.mae.cv_station_windy;
      fu.err = { p50: v, p80: null, label: confidenceOf(v), basis: `this station's own ${st.mae.cv_n_windy} windy hours, each predicted by a fit made without its week (mean miss)` };
    } else if (fu.source === "fitted" && !fu.station) {
      fu.err = errorRange(calib, m, point.terrain.elev, nearestOpenKm(calib, m, sts, point.lat, point.lng));
    }
    return [m, fu];
  }));
}

// ---------------------------------------------------------------- chart series

/** One model's wind (relative to the slope) and gust at each of its steps, corrected as chosen. */
export function windLine(s: WindSeries, gAt: ReadonlyMap<number, number | null> | null, spot: Spot, t: Terrain, c: Choice, now: Nowcast | null = null): WindVariant {
  const v: WindVariant = { speed: [], from: [], up: [], cross: [], gust: [] };
  s.times.forEach((tt, j) => {
    const r = corrected([s.u10[j], s.v10[j], s.u700[j], s.v700[j]], now && c.on.has("now") ? { ...spot, now, at: tt } : spot, c), sw = slopeWind(asUv(r), 0, t);
    v.speed.push(sw.speed); v.from.push(sw.from); v.up.push(sw.up); v.cross.push(sw.cross);
    v.gust!.push(gAt ? correctedGust(gAt.get(tt), r) : null);
  });
  if (!gAt || c.base === "700") delete v.gust; // the model's gust is a surface diagnostic
  return v;
}

/** Whether a model still waits for a fit of its own (also while the fits aren't known). */
export const unfitted = (fit: FitUse | null | undefined): boolean => !fit || fit.source === "default";

/** A model's chart colour. */
export const modelColor = (k: string): string => MODEL_COLORS[k] || OTHER_COLOR;

export interface PointSeriesResult {
  series: ChartSeries[];
  /** Set if the data changed under us and the manifest was reloaded. */
  manifest?: Manifest;
}

/**
 * Every model's wind (relative to this slope) with the chosen corrections, weather and cloud at a
 * spot, plus a station's observations if the spot is a station. Each model also carries the
 * "every correction" presets (variants), from the same pipeline.
 */
export async function pointSeries(manifest: Manifest, nx: number, ny: number, t: Terrain, choice: Choice,
  station: Station | null, wnTables: Record<string, WnTable> | null = null, fits: Record<string, FitUse> | null = null,
  reading: Reading | null = null): Promise<PointSeriesResult> {
  let m = manifest;
  let reloaded: Manifest | undefined;
  const models = Object.keys(m.models).filter((k) => m.models[k].keys.length);
  const metsP = Promise.all(models.map((k) => metFor(m, k, nx, ny)));
  const cloudsP = Promise.all(models.map((k) => cloudFor(m, k, nx, ny)));
  const gustsP = Promise.all(models.map((k) => gustSeriesAt(m, k, nx, ny).catch(() => null)));
  let results = await Promise.all(models.map((k) => seriesAt(m, k, nx, ny).catch((e: Error) => e)));
  if (results.some((r) => r instanceof Error && r.message === "stale")) {
    m = reloaded = await loadManifest();
    results = await Promise.all(models.map((k) => (m.models[k] ? seriesAt(m, k, nx, ny).catch((e: Error) => e) : new Error("gone"))));
  }
  const gusts = await gustsP;
  const base = (k: string): ChartSeries => ({ key: k, label: m.models[k]?.label ?? k, color: modelColor(k), times: [] });
  const series: ChartSeries[] = [];
  // 0.38: an iced or dead sensor reads like a calm in a storm: if any model's plain fit says so, no model is corrected
  const ice = { why: null as string | null };
  results.forEach((s, i) => {
    const nf = fits?.[models[i]]?.nowcast;
    if (ice.why || !reading || s instanceof Error || !nf || !choice.on.has("fit") || !choice.on.has("now")) return;
    const rf = readingFits(s, { elev: t.elev, wn: wnTables?.[models[i]] ?? null, fit: fits?.[models[i]] ?? null }, choice, reading);
    if (rf && iceSuspect(reading, rf, nf)) ice.why = iceWhy(reading, rf[0], m.models[models[i]]?.label ?? models[i]);
  });
  const icedAny = !!ice.why;
  results.forEach((s, i) => {
    if (s instanceof Error) return;
    const spot: Spot = { elev: t.elev, wn: wnTables?.[models[i]] ?? null, fit: fits?.[models[i]] ?? null }; // each model has its own fit and WindNinja ratio
    const g = gusts[i], gAt = g ? new Map(g.times.map((tt, j) => [tt, g.gust[j]])) : null;
    // 0.38: at a station, the model's fit corrected by the station's latest reading (only where the model's test passed)
    const nf = fits?.[models[i]]?.nowcast, rf = reading && nf && choice.on.has("fit") && choice.on.has("now") ? readingFits(s, spot, choice, reading) : null;
    const now: Nowcast | null = rf && !icedAny && nf && reading ? { fit: nf, reading, fitted: rf[0] } : null;
    const line = (c: Choice): WindVariant => windLine(s, gAt, spot, t, c, now);
    const main = line(choice);
    const variants: Partial<Record<VariantKey, WindVariant>> = {};
    for (const p of PRESETS) if (!p.needs || available(p.needs, spot)) variants[p.key] = line(p.choice);
    // gust factor: the model's own gust over its 10 m mean (terrain and scale factors cancel)
    const gf = gAt ? s.times.map((tt, j) => {
      const g0 = gAt.get(tt), m10 = Math.hypot(s.u10[j], s.v10[j]) * 3.6;
      return g0 == null || m10 < 5 ? null : g0 / m10;
    }) : undefined;
    series.push({ ...base(models[i]), times: s.times, unfitted: unfitted(fits?.[models[i]]), ...main, gf, variants, uv: s.times.map((_, j) => [s.u10[j], s.v10[j], s.u700[j], s.v700[j]]), ...(now ? { now } : {}), ...(ice.why && nf ? { nowWhy: ice.why } : {}) });
  });
  const mets = await metsP;
  const nowMs = Date.now(), from = thisHour() - 48 * HOUR;
  models.forEach((k, i) => {
    const met = mets[i];
    if (!met) return;
    const pw = pointWeather(met, t.elev);
    let o = series.find((x) => x.key === k);
    if (!o) series.push((o = base(k)));
    // running total from 48 h ago through the forecast; a model that starts later has no comparable
    // total, so it gets no line; one with a hole stops at the hole (never a partial sum drawn as a full one)
    const acc = accumulate(pw, from);
    Object.assign(o, { wtimes: pw.times, temp: pw.temp, fzl: pw.fzl, ptimes: acc.times, precip: acc.total, prain: acc.rain, psnow: acc.snow, psum: precipSummary(pw, nowMs) });
  });
  const clouds = await cloudsP;
  models.forEach((k, i) => {
    const c = clouds[i];
    const o = series.find((x) => x.key === k);
    if (!c || !o) return;
    Object.assign(o, { ctimes: c.times, cloud: c.total, clow: c.low, cmid: c.mid, chigh: c.high });
  });
  if (station) {
    // only the part that overlaps the forecasts (plus a day before), so the time axis stays readable
    const start = Math.min(...series.map((x) => x.times[0] ?? Infinity)) - 24 * HOUR;
    const obs = stationSeries(station, t, Number.isFinite(start) ? start : -Infinity);
    if (obs.times.length) series.unshift(obs);
  }
  return { series, manifest: reloaded };
}

/** A model's plain fitted speed (km/h) at the reading's time and the two hours before it (NaN where it has no data), or null. */
function readingFits(s: { times: number[]; u10: number[]; v10: number[]; u700: number[]; v700: number[] }, spot: Spot, choice: Choice, reading: Reading): number[] | null {
  const ser = { times: s.times, uv: s.times.map((_, j) => [s.u10[j], s.v10[j], s.u700[j], s.v700[j]]) } as ChartSeries;
  const plain: Choice = { ...choice, on: new Set([...choice.on].filter((x) => x !== "now")) };
  const at = (ms: number) => { const uv = uvAt(ser, ms); if (!uv) return NaN; const c = corrected(uv, spot, plain); return Math.hypot(c.u, c.v) * 3.6; };
  const f = [0, 1, 2].map((k) => at(reading.at - k * HOUR));
  return Number.isNaN(f[0]) ? null : f;
}

/** A model series' raw [u10, v10, u700, v700] at t (m/s), linear between steps up to 6 h apart, or null. */
export function uvAt(s: ChartSeries, t: number): number[] | null {
  if (!s.uv?.length) return null;
  const j = s.times.findIndex((tt) => tt >= t);
  if (j < 0) return null;
  if (s.times[j] === t) return s.uv[j];
  if (j === 0 || s.times[j] - s.times[j - 1] > 6 * HOUR) return null;
  const f = (t - s.times[j - 1]) / (s.times[j] - s.times[j - 1]);
  return s.uv[j].map((x, i) => s.uv![j - 1][i] * (1 - f) + x * f);
}
