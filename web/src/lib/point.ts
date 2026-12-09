// What the map knows about one spot: wind relative to the slope now, weather, and the
// series for the point chart.

import {
  HOUR, aspectOf, blendWeight, cloudSeriesAt, gustSeriesAt, keyToMs, loadManifest, metSeriesAt, sampleFrame, seriesAt, slopeWind,
  type Level,
} from "./data";
import { fmtRun, thisHour } from "./format";
import { accumulate, atTime, pointWeather, snowFraction, totals } from "./met";
import { stationSeries } from "./stations";
import { wn10, wnAdjust, type WnTable } from "./windninja";
import { fitUv, fitW, type FitUse } from "./calib";
import type {
  Bracket, ChartSeries, CloudSeries, VariantKey, WindVariant, GlyphInfo, Manifest, MetSeries, PointWx, SlopeWind, Station, Terrain, WindFrame,
} from "./types";

/** Elevations (m) where the blended wind goes from 10 m to 700 hPa. */
export const BLEND = [1600, 2600] as const;
/** Chart series colours: validated categorical slots 1-5 (dark mode), fixed per model; stations use slot 7. */
export const MODEL_COLORS: Record<string, string> = {
  hrdps: "#338ced", rrfs: "#e76624", gdps: "#00a888", rdps: "#d28e05", ecmwf: "#e24d8b",
};
const OTHER_COLOR = "#9887ef";

export const LEVEL_NAMES = ["10 m wind", "700 hPa wind", "blended wind", "wind fitted to stations"] as const;

/** What's needed to read the current wind at a spot. */
export interface WindCtx {
  manifest: Manifest | null;
  frame: WindFrame | null;
  level: Level;
  flatDeg: number;
  /** The fitted level's recipe away from stations (lib/calib); null until known. */
  fit?: FitUse | null;
}

/** The model's [u10, v10, u700, v700] (m/s) at a point in the current frame, or null. */
export function uvHere(ctx: WindCtx, nx: number, ny: number): number[] | null {
  return ctx.frame && ctx.manifest ? Array.from(sampleFrame(ctx.manifest.grid, ctx.frame.data, nx, ny)) : null;
}

/**
 * Wind at a point now (current frame and level), or null. With a WindNinja table: its 10 m wind
 * reshaped by the terrain. On the fitted level: the fit (fu, else the context's), WindNinja only if the fit uses it.
 */
export function windHere(ctx: WindCtx, nx: number, ny: number, t: Terrain | null, wn: WnTable | null = null, fu: FitUse | null = null): SlopeWind | null {
  const uv = uvHere(ctx, nx, ny);
  if (!uv) return null;
  const f = fu ?? ctx.fit;
  if (ctx.level === 3 && f) return slopeWind(fitUv(uv, f), fitW(f, t?.elev ?? 2000), t);
  const w = blendWeight(ctx.level, t?.elev ?? 2000, BLEND);
  return wn ? slopeWind(wn10(uv, wn), 0, t) : slopeWind(uv, w, t);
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

function cached<T>(cache: Map<string, Promise<T | null>>, k: string, load: () => Promise<T | null>): Promise<T | null> {
  let p = cache.get(k);
  if (!p) {
    if (cache.size > 300) cache.delete(cache.keys().next().value!);
    p = load().catch(() => null);
    cache.set(k, p);
  }
  return p;
}

const metCache = new Map<string, Promise<MetSeries | null>>();
const cloudCache = new Map<string, Promise<CloudSeries | null>>();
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

// ---------------------------------------------------------------- chart series

export interface PointSeriesResult {
  series: ChartSeries[];
  /** Set if the data changed under us and the manifest was reloaded. */
  manifest?: Manifest;
}

/**
 * Every model's wind (relative to this slope), weather and cloud at a spot, plus a station's
 * observations if the spot is a station.
 */
export async function pointSeries(manifest: Manifest, nx: number, ny: number, t: Terrain, level: Level,
  station: Station | null, wn: WnTable | null = null, wnTable: WnTable | null = wn, fits: Record<string, FitUse> | null = null): Promise<PointSeriesResult> {
  let m = manifest;
  let reloaded: Manifest | undefined;
  const w = blendWeight(level, t.elev, BLEND);
  const models = Object.keys(m.models).filter((k) => m.models[k].keys.length);
  const metsP = Promise.all(models.map((k) => metFor(m, k, nx, ny)));
  const cloudsP = Promise.all(models.map((k) => cloudFor(m, k, nx, ny)));
  const gustsP = Promise.all(models.map((k) => gustSeriesAt(m, k, nx, ny).catch(() => null)));
  let results = await Promise.all(models.map((k) => seriesAt(m, k, nx, ny).catch((e: Error) => e)));
  if (results.some((r) => r instanceof Error && r.message === "stale")) {
    m = reloaded = await loadManifest();
    results = await Promise.all(models.map((k) => (m.models[k] ? seriesAt(m, k, nx, ny).catch((e: Error) => e) : new Error("gone"))));
  }
  const base = (k: string): ChartSeries => ({ key: k, label: m.models[k]?.label ?? k, color: MODEL_COLORS[k] || OTHER_COLOR, times: [] });
  const series: ChartSeries[] = [];
  results.forEach((s, i) => {
    if (s instanceof Error) return;
    const fit = fits?.[models[i]] ?? null; // each model has its own fit
    const o = { ...base(models[i]), times: s.times, up: [] as number[], cross: [] as number[], speed: [] as number[], from: [] as number[] };
    // every level and correction, for the corrections view (WindNinja whenever a table exists)
    const wb = blendWeight(2, t.elev, BLEND);
    const vk: [VariantKey, (uv: number[]) => SlopeWind][] = [
      ["10m", (uv) => slopeWind(uv, 0, t)], ["blend", (uv) => slopeWind(uv, wb, t)], ["700", (uv) => slopeWind(uv, 1, t)],
      ...(wnTable ? [["wn", (uv: number[]) => slopeWind(wn10(uv, wnTable), 0, t)] as [VariantKey, (uv: number[]) => SlopeWind]] : []),
      ...(fit ? [["fit", (uv: number[]) => slopeWind(fitUv(uv, fit), fitW(fit, t.elev), t)] as [VariantKey, (uv: number[]) => SlopeWind]] : []),
    ];
    const variants: Partial<Record<VariantKey, WindVariant>> = {};
    for (const [k] of vk) variants[k] = { speed: [], from: [], up: [], cross: [] };
    s.times.forEach((_, j) => {
      const uvj = [s.u10[j], s.v10[j], s.u700[j], s.v700[j]];
      for (const [k, f] of vk) {
        const r = f(uvj), d = variants[k]!;
        d.speed.push(r.speed); d.from.push(r.from); d.up.push(r.up); d.cross.push(r.cross);
      }
    });
    (o as ChartSeries).variants = variants;
    s.times.forEach((_, j) => {
      const uv = [s.u10[j], s.v10[j], s.u700[j], s.v700[j]];
      const r = level === 3 && fit ? slopeWind(fitUv(uv, fit), fitW(fit, t.elev), t)
        : wn ? slopeWind(wn10(uv, wn), 0, t) : slopeWind(uv, w, t);
      o.up.push(r.up); o.cross.push(r.cross); o.speed.push(r.speed); o.from.push(r.from);
    });
    series.push(o);
  });
  const gusts = await gustsP;
  series.forEach((o) => {
    const i = models.indexOf(o.key), g = gusts[i], s = results[i];
    if (!g || s instanceof Error) return;
    const at = new Map(g.times.map((tt, j) => [tt, g.gust[j]]));
    const fit = level === 3 ? fits?.[o.key] ?? null : null;
    // the fitted level scales the model's gust like the wind (×scale, WindNinja if the fit uses it), never below the wind
    const fitGust = (f: FitUse, g0: number | null, j: number, speed: number | undefined): number | null => {
      if (g0 == null || speed == null) return g0;
      return Math.max(speed, g0 * f.blend[3] * (f.wn ? wnAdjust(s.u10[j], s.v10[j], f.wn).ratio : 1));
    };
    // with WindNinja, gusts scale with the terrain speed-up of the 10 m wind
    o.gust = o.times.map((tt, j) => {
      const g0 = at.get(tt) ?? null;
      if (fit) return fitGust(fit, g0, j, o.speed?.[j]);
      return g0 == null || !wn ? g0 : g0 * wnAdjust(s.u10[j], s.v10[j], wn).ratio;
    });
    if (o.variants?.fit && fits?.[o.key]) {
      const f0 = fits[o.key], v = o.variants.fit;
      v.gust = o.times.map((tt, j) => fitGust(f0, at.get(tt) ?? null, j, v.speed[j]));
    }
    // the model's gust belongs with its 10 m wind; scaled with WindNinja's terrain factor on that line
    if (o.variants?.["10m"]) o.variants["10m"].gust = o.times.map((tt) => at.get(tt) ?? null);
    if (o.variants?.wn && wnTable) o.variants.wn.gust = o.times.map((tt, j) => {
      const g0 = at.get(tt) ?? null;
      return g0 == null ? null : g0 * wnAdjust(s.u10[j], s.v10[j], wnTable).ratio;
    });
    // gust factor against the 10 m mean (the gust is a 10 m diagnostic whatever level is shown)
    o.gf = o.times.map((_, j) => {
      const wr = fit ? (fit.wn ? wnAdjust(s.u10[j], s.v10[j], fit.wn).ratio : 1) : wn ? wnAdjust(s.u10[j], s.v10[j], wn).ratio : 1;
      const m10 = Math.hypot(s.u10[j], s.v10[j]) * 3.6 * wr;
      const gj = fit ? (at.get(o.times[j]) ?? null) && at.get(o.times[j])! * wr : o.gust![j]; // the model's own gust factor
      return gj == null || m10 < 5 ? null : gj / m10;
    });
  });
  const mets = await metsP;
  const from = thisHour();
  models.forEach((k, i) => {
    const met = mets[i];
    if (!met) return;
    const pw = pointWeather(met, t.elev);
    let o = series.find((x) => x.key === k);
    if (!o) series.push((o = base(k)));
    const acc = accumulate(pw, from);
    Object.assign(o, { wtimes: pw.times, temp: pw.temp, fzl: pw.fzl, ptimes: acc.times, precip: acc.total, prain: acc.rain, psnow: acc.snow });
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
