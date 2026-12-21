// /skill/snow: each model's snowfall against BC's automated snow pillows. Numbers come from
// data/verify/snow.json (ingest/slopewind/snowverify.py); nothing is recomputed here.

import { showLabels } from "./models";

export interface SnowMetrics {
  days: number; stations?: number; thin?: boolean;  // thin: too few pillows or station-days, counts only
  bias?: number | null; mae?: number | null; r?: number | null;
  event_days?: number; forecast_days?: number; hit?: number | null; false_alarm?: number | null; csi?: number | null;
}
export interface RatioStats { n: number; median?: number | null; q1?: number | null; q3?: number | null }
export interface ThreeDay { n: number; thin?: boolean; pillow_storms?: number; model_storms?: number; mae?: number; bias?: number; within_30pct?: number | null }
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
  eligible: string[]; excluded: { model: string; label: string; days_present: number; pillows?: number }[];
  pillows?: number;
  scored_days: number; reason: string | null;
  cold_filter: { days: number; dropped_days: number; event_days: number; dropped_event_days: number | null } | null;
}
/** What the data runs to, and which sources have stopped (no new day for more than rules.stall_days). */
export interface SnowFreshness {
  today: string; expected_to: string; pillows_last: string | null; forecast_last: Record<string, string>;
  stalled: { what: string; label: string; since: string | null }[];
}
export interface SnowFile {
  generated: string;
  freshness?: SnowFreshness;
  window: { first: string | null; last: string | null };
  winters: SnowWinter[];
  backfill_pending: { start: string; end: string } | null;
  rules: { cold_c: number; event_mm: number; storm_mm: number; max_jump_mm: number; min_hours: number; ratio_min_days: number; ratio_min_mm: number; eligible_share: number; partial_share: number; max_attempts: number;
    ratio_min_pillows?: number; region_min_pillows?: number; region_min_days?: number; min_events?: number; min_storms?: number; station_min_days?: number; pillow_share?: number; lag_days?: number };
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
  return JSON.parse(showLabels(await r.text()));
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

/** A winter with fewer scored station-days than this is just beginning: the page opens on the one before it. */
export const MIN_OPEN_DAYS = 1000;

/** The winter to open on: the newest with at least MIN_OPEN_DAYS scored station-days, else the newest that has any
 *  scores, else the newest. */
export function defaultKey(file: SnowFile): string {
  const scored = file.winters.filter(hasScores);
  return (scored.filter((w) => w.scored_days >= MIN_OPEN_DAYS).at(-1) ?? scored.at(-1) ?? file.winters.at(-1))?.id ?? "";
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

/** Fewest pillows a season ratio may rest on; the file says (rules.ratio_min_pillows), this is the fallback for an older file. */
export const RATIO_MIN_PILLOWS = 10;

/** The season ratio as the page words it: nothing, "too few pillows yet (n)" (also when an older file still carries a median
 *  from fewer pillows than the minimum), or the median with its middle half. */
export function ratioText(r: RatioStats, min = RATIO_MIN_PILLOWS): string {
  if (!r || r.n === 0) return "–";
  if (r.n < min || r.median == null) return `too few pillows yet (${r.n})`;
  return `${r.median.toFixed(2)} (${r.q1?.toFixed(2)}–${r.q3?.toFixed(2)}, ${r.n} pillows)`;
}

/** No forecasts stored at all: nothing to score or tabulate. */
export const isEmpty = (file: SnowFile) => file.winters.length === 0;

/** "No new data since 2026-12-01: pillow readings; HRDPS forecasts" ("No data yet: ..." for a source with nothing), or null. */
export function stallText(file: SnowFile): string | null {
  const st = file.freshness?.stalled ?? [];
  const parts = [...new Set(st.map((x) => x.since))].map((d) => {
    const l = st.filter((x) => x.since === d).map((x) => x.label).join(", ");
    return d ? `No new data since ${d}: ${l}` : `No data yet: ${l}`;
  });
  return parts.length ? parts.join(". ") : null;
}
