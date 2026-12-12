// /skill/snow: each model's snowfall against BC's automated snow pillows. Numbers come from
// data/verify/snow.json (ingest/slopewind/snowverify.py); nothing is recomputed here.

export interface SnowMetrics {
  days: number; stations?: number; bias?: number | null; mae?: number | null; r?: number | null;
  event_days?: number; forecast_days?: number; hit?: number | null; false_alarm?: number | null; csi?: number | null;
}
export interface RatioStats { n: number; median?: number; q1?: number; q3?: number }
export interface SnowModel {
  label: string;
  regions: Record<string, SnowMetrics>;
  three_day: { n: number; obs_mean_mm?: number; mae?: number; bias?: number; within_30pct?: number };
  season_ratio: Record<string, RatioStats>;
}
export interface SnowStation {
  id: string; name: string; region: string; elev: number | null; lat: number; lng: number;
  models: Record<string, { days: number; bias: number | null; mae: number | null; model_mm: number; pillow_mm: number; ratio: number | null }>;
}
export interface SnowFile {
  generated: string;
  window: { first: string | null; last: string | null };
  rules: { cold_c: number; event_mm: number; max_jump_mm: number; min_hours: number; ratio_min_days: number; ratio_min_mm: number };
  forecast: string;
  pillows: string;
  models: Record<string, SnowModel>;
  stations: SnowStation[];
}

/** null when the scoreboard hasn't been written yet. */
export async function loadSnow(): Promise<SnowFile | null> {
  const r = await fetch("/data/verify/snow.json", { cache: "no-cache" });
  if (r.status === 404 || (r.headers.get("content-type") ?? "").includes("text/html")) return null;  // a dev server answers a missing file with the page
  if (!r.ok) throw new Error(`snow ${r.status}`);
  return r.json();
}

export const REGION_ORDER = ["all", "columbia_kootenay", "fraser_interior", "south_coast_island", "north"];
export const REGION_LABEL: Record<string, string> = {
  all: "All of BC", columbia_kootenay: "Columbia / Kootenay", fraser_interior: "Fraser and northern interior",
  south_coast_island: "South Coast / Island", north: "North", other: "Other",
};

/** 0.62 -> "62%"; missing -> "–". */
export const pct = (v: number | null | undefined) => (v == null ? "–" : `${Math.round(v * 100)}%`);
/** One decimal, with a sign when asked; missing -> "–". */
export const num = (v: number | null | undefined, sign = false) =>
  v == null || !Number.isFinite(v) ? "–" : `${sign && v > 0 ? "+" : ""}${v.toFixed(1)}`;

/** Stations that have a score for the model, ordered by a column (missing values last). */
export function stationRows(file: SnowFile, model: string, by: "name" | "elev" | "days" | "mae" | "bias" | "ratio", dir = 1) {
  const rows = file.stations.filter((s) => s.models[model]).map((s) => ({ s, m: s.models[model] }));
  const val = (x: (typeof rows)[number]): number | string | null =>
    by === "name" ? x.s.name : by === "elev" ? x.s.elev : by === "bias" ? x.m.bias : by === "mae" ? x.m.mae : by === "days" ? x.m.days : x.m.ratio;
  return rows.sort((a, b) => {
    const x = val(a), y = val(b);
    if (x == null) return y == null ? 0 : 1;
    if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y)) * dir;
  });
}
