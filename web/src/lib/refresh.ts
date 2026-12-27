// The refresh button: look for newer data on the server now, instead of at the next poll (hooks/queries).
// Model files are keyed by the manifest's `updated` stamp, so asking for the manifest again is enough to bring
// in a new run; nothing is downloaded twice. The ingest itself runs on its own schedule and is not started from here.

import type { QueryClient } from "@tanstack/react-query";
import type { Manifest, StationsFile } from "./types";

/** The two files that say how current the app is. */
const MAIN = ["manifest", "stations"] as const;
/** What else changes on the server while the app is open. Outside services (avalanche bulletins, windgram) keep their own timing. */
const OTHERS = ["pins", "calib", "qc", "decouple", "axis", "windninja", "gap", "pinFile"] as const;

export interface Refreshed {
  /** Something newer than what was on screen came in. */
  changed: boolean;
  /** Which of the forecast and the stations could not be checked. */
  failed: ("forecast" | "stations")[];
  /** When the server last wrote each, ms; null if never loaded. */
  forecast: number | null;
  stations: number | null;
}

const stamp = (client: QueryClient, key: string): number | null => {
  const at = Date.parse(client.getQueryData<Manifest | StationsFile>([key])?.updated ?? "");
  return Number.isFinite(at) ? at : null;
};

export async function refreshAll(client: QueryClient): Promise<Refreshed> {
  const before = MAIN.map((k) => stamp(client, k));
  for (const k of OTHERS) void client.invalidateQueries({ queryKey: [k] });
  await Promise.all(MAIN.map((k) => client.invalidateQueries({ queryKey: [k] })));
  const [forecast, stations] = MAIN.map((k) => stamp(client, k));
  // offline, a query waits ("paused") rather than failing
  const bad = MAIN.map((k) => {
    const q = client.getQueryState([k]);
    return !q || q.status !== "success" || q.fetchStatus === "paused";
  });
  return {
    changed: forecast !== before[0] || stations !== before[1],
    failed: [...(bad[0] ? ["forecast" as const] : []), ...(bad[1] ? ["stations" as const] : [])],
    forecast, stations,
  };
}

/** "just now", "12 min ago", "3 h ago". */
const age = (at: number, now: number): string => {
  const min = Math.round((now - at) / 60e3);
  return min < 1 ? "just now" : min < 90 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
};

/** What the refresh found, in words. */
export function refreshText(r: Refreshed, now = Date.now()): string {
  const ages = [
    r.forecast != null && `forecast ${age(r.forecast, now)}`,
    r.stations != null && `stations ${age(r.stations, now)}`,
  ].filter(Boolean).join(", ");
  const head = r.failed.length ? `Couldn't check the ${r.failed.join(" or the ")} for new data.` : r.changed ? "New data loaded." : "Already up to date.";
  return ages ? `${head} Last updated: ${ages}.` : head;
}
