// Which model a view shows at a time: the one asked for while it has data, else the most accurate one that does.

import { bracket, bracketNearestBefore } from "./data";
import type { Manifest } from "./types";

/** Settings.a when no model has been picked: the most accurate one at each time. */
export const AUTO = "auto";

/**
 * Most accurate first. Measured 2026-12-26 on 30 days of station readings, every model on the same stations and hours
 * with each station's own scale taken out. HRDPS had the smallest miss up to a day ahead, AIFS on each of days 2 to 7
 * (Open-Meteo's earlier runs, 90 stations). GFS did well there too, but Open-Meteo's is a finer grid than our files.
 * RRFS isn't in that archive: in our own runs (372 stations) it had the largest miss of the first five.
 */
const ORDER = ["hrdps", "aifs", "gdps", "rdps", "ecmwf", "gfs", "rrfs"];
const rank = (k: string): number => { const i = ORDER.indexOf(k); return i < 0 ? ORDER.length : i; };

/** Whether a model can be drawn at t: its wind, and in the snow view its snow transport too. */
function hasData(manifest: Manifest, model: string, t: number, snow: boolean): boolean {
  const mm = manifest.models[model];
  return !!mm && bracket(mm, t) != null && (!snow || (!!mm.snow && bracketNearestBefore(mm, t) != null));
}

/**
 * The model to show at t. `except` (the model compared with) is never what AUTO or a stand-in resolves to.
 * With no model at t, or no time yet: the one asked for, else the most accurate there is.
 */
export function modelAt(manifest: Manifest | null, wanted: string, t: number, { snow = false, except = null as string | null } = {}): string {
  if (!manifest) return wanted;
  const keys = Object.keys(manifest.models).sort((a, b) => rank(a) - rank(b));
  const picked = manifest.models[wanted] ? wanted : null;
  const at = Number.isFinite(t) ? t : Date.now();
  if (picked && hasData(manifest, picked, at, snow)) return picked;
  return keys.find((k) => k !== except && hasData(manifest, k, at, snow)) ?? picked ?? keys.find((k) => k !== except) ?? wanted;
}
