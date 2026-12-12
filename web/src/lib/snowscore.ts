// /skill/snow: each model's snowfall against BC's automated snow pillows. Numbers come from
// data/verify/snow.json (ingest/slopewind/snowverify.py); nothing is recomputed here.

export interface SnowMetrics {
  days: number; stations?: number; bias?: number | null; mae?: number | null; r?: number | null;
  event_days?: number; forecast_days?: number; hit?: number | null; false_alarm?: number | null; csi?: number | null;
}
export interface RatioStats { n: number; median?: number; q1?: number; q3?: number }
export interface ThreeDay { n: number; pillow_storms?: number; model_storms?: number; mae?: number; bias?: number; within_30pct?: number | null }
/** What the page shows for one winter and one model: by region, storm totals, cold-day snowfall ratio, and the same
 *  on the model's own cold days (whatever the other models say about that day). */
export interface SnowBlock {
  regions: Record<string, SnowMetrics>; three_day: ThreeDay; season_ratio: RatioStats;
  own: SnowMetrics & { season_ratio: RatioStats };
}
export interface SnowModel { label: string; scores: Record<string, SnowBlock> }
export interface SnowStat { days: number; bias: number | null; mae: number | null; model_mm: number; pillow_mm: number; ratio: number | null }
export interface SnowStation {
  id: string; name: string; region: string; elev: number | null; lat: number | null; lng: number | null;
  scores: Record<string, Record<string, SnowStat>>;
}
/** One October-April winter: how much of it the stored forecasts cover, which models were compared, and why not. */
export interface SnowWinter {
  id: string; expected_days: number; to_date: boolean; partial: boolean; given_up: number;
  days_present: Record<string, number>; months: string[];
  eligible: string[]; excluded: { model: string; label: string; days_present: number }[];
  scored_days: number; reason: string | null;
  cold_filter: { days: number; dropped_days: number; event_days: number; dropped_event_days: number | null } | null;
}
export interface SnowFile {
  generated: string;
  window: { first: string | null; last: string | null };
  winters: SnowWinter[];
  backfill_pending: { start: string; end: string } | null;
  rules: { cold_c: number; event_mm: number; storm_mm: number; max_jump_mm: number; min_hours: number; ratio_min_days: number; ratio_min_mm: number; eligible_share: number; partial_share: number; max_attempts: number };
  regions: Record<string, string>;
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

export const REGION_ORDER = ["all", "columbia_kootenay", "okanagan", "fraser_interior", "coast", "north"];
export const REGION_LABEL: Record<string, string> = {
  all: "All of BC", columbia_kootenay: "Columbia / Kootenay", okanagan: "Okanagan / Similkameen",
  fraser_interior: "Fraser, Thompson and central interior", coast: "South Coast, Island and Lower Fraser", north: "Northern BC", other: "Other",
};

/** 0.62 -> "62%"; missing -> "–". */
export const pct = (v: number | null | undefined) => (v == null ? "–" : `${Math.round(v * 100)}%`);
/** One decimal, with a sign when asked; missing -> "–". */
export const num = (v: number | null | undefined, sign = false) =>
  v == null || !Number.isFinite(v) ? "–" : `${sign && v > 0 ? "+" : ""}${v.toFixed(1)}`;

/** Does the winter have scores to show? */
export const hasScores = (w: SnowWinter) => w.reason == null && w.scored_days > 0;

/** The winter to open on: the newest that has scores, else the newest. */
export function defaultKey(file: SnowFile): string {
  return (file.winters.filter(hasScores).at(-1) ?? file.winters.at(-1))?.id ?? "";
}

/** Wording for a winter: "2025-26", "2026-27 (to date)", "2025-26 (partial)". */
export function winterLabel(file: SnowFile, id: string) {
  const w = file.winters.find((x) => x.id === id);
  const tags = [w?.to_date ? "to date" : "", w?.partial ? "partial" : "", w && !hasScores(w) ? "no scores" : ""].filter(Boolean);
  return tags.length ? `${id} (${tags.join(", ")})` : id;
}

/** Stations that have a score for the model in the winter, ordered by a column (missing values last). */
export function stationRows(file: SnowFile, key: string, model: string, by: "name" | "elev" | "days" | "mae" | "bias" | "ratio", dir = 1) {
  const rows = file.stations.filter((s) => s.scores[key]?.[model]).map((s) => ({ s, m: s.scores[key][model] }));
  const val = (x: (typeof rows)[number]): number | string | null =>
    by === "name" ? x.s.name : by === "elev" ? x.s.elev : by === "bias" ? x.m.bias : by === "mae" ? x.m.mae : by === "days" ? x.m.days : x.m.ratio;
  return rows.sort((a, b) => {
    const x = val(a), y = val(b);
    if (x == null) return y == null ? 0 : 1;
    if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y)) * dir;
  });
}
