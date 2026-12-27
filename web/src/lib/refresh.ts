// The refresh button: look for newer data on the server now, instead of at the next poll (hooks/queries).
// Model files are keyed by the manifest, so asking for it again is enough to bring in a new run; nothing is
// downloaded twice. The ingest itself runs on its own schedule and is not started from here.

import type { QueryClient } from "@tanstack/react-query";
import { keyToMs } from "./data";
import type { Manifest, ModelMeta, RunRef, StationsFile } from "./types";

/** What else changes on the server while the app is open. Outside services (avalanche bulletins, windgram) keep their own timing. */
const OTHERS = ["pins", "calib", "qc", "decouple", "axis", "windninja", "gap", "pinFile"] as const;
/** Give up waiting after this long; what arrives later is still shown. */
const WAIT = 30e3;

export interface Refreshed {
  /** Which had something newer than what was on screen, and which could not be checked. */
  newer: What[];
  failed: What[];
  /** The latest model run there is, and the latest station reading, ms. */
  run: { label: string; at: number } | null;
  reading: number | null;
}
type What = "a newer forecast" | "newer station readings";

// Newer is judged by the runs and readings themselves: the ingest restamps both files' `updated` on every pass,
// also when its sources gave it nothing new. Newer means a later run or reading than was on screen: with nothing on
// screen yet (the first load) nothing is.
const PARTS = ["hours", "met", "cloud", "gust"] as const;
const latestRun = (refs: (RunRef | undefined)[]): string => refs.reduce((a, r) => (r && r[0] > a ? r[0] : a), "");
const modelRun = (mm: ModelMeta | undefined): string => latestRun(PARTS.flatMap((p) => Object.values(mm?.[p] ?? {})));

function hasNewRun(old: Manifest | undefined, m: Manifest | undefined): boolean {
  if (!old || !m) return false;
  const shown = Object.values(old.models).map(modelRun).reduce((a, r) => (r > a ? r : a), "");
  return Object.entries(m.models).some(([k, mm]) => {
    const was = old.models[k], newest = modelRun(was) || shown;
    // an hour that was on screen needs a later run than it had; a new one, a later run than any of the model's
    return PARTS.some((p) => Object.entries(mm[p] ?? {}).some(([hour, ref]) => ref[0] > (was?.[p]?.[hour]?.[0] ?? newest)));
  });
}

const last = (times: number[]): number => times[times.length - 1] ?? -Infinity;
const newestReading = (f: StationsFile): number => f.stations.reduce((a, s) => Math.max(a, last(s.times)), -Infinity);
function hasNewReading(old: StationsFile | undefined, f: StationsFile | undefined): boolean {
  if (!old || !f) return false;
  const had = new Map(old.stations.map((s) => [s.id, last(s.times)])), shown = newestReading(old);
  // a station that wasn't there counts only with a reading later than any that was
  return f.stations.some((s) => last(s.times) > (had.get(s.id) ?? shown));
}

function newestRun(m: Manifest | undefined): Refreshed["run"] {
  const runOf = (mm: ModelMeta) => Object.values(mm.hours).reduce((a, r) => (r[0] > a ? r[0] : a), "");
  const [run, label] = Object.values(m?.models ?? {}).map((mm) => [runOf(mm), mm.label]).sort((a, b) => +b[0] - +a[0])[0] ?? [];
  return run ? { label: label.split(" (")[0], at: keyToMs(run) } : null;
}

/** Ask for a file again; whether that worked. A query offline waits ("paused") for the network: that is a no, not a wait. */
function ask(client: QueryClient, key: string, wait: number): Promise<boolean> {
  return new Promise((done) => {
    const cache = client.getQueryCache();
    const end = (ok: boolean) => { clearTimeout(timer); stop(); done(ok); };
    const state = () => client.getQueryState([key]);
    const timer = setTimeout(() => end(false), wait);
    // the signal lost between two tries: the promise below would wait until it is back
    const stop = cache.subscribe((e) => { if (e.query.queryKey[0] === key && state()?.fetchStatus === "paused") end(false); });
    void client.invalidateQueries({ queryKey: [key] }).then(() => end(state()?.status === "success" && state()?.fetchStatus === "idle"));
  });
}

export async function refreshAll(client: QueryClient, wait = WAIT): Promise<Refreshed> {
  const files = () => [client.getQueryData<Manifest>(["manifest"]), client.getQueryData<StationsFile>(["stations"])] as const;
  const [m0, s0] = files();
  for (const k of OTHERS) void client.invalidateQueries({ queryKey: [k] });
  const [mOk, sOk] = await Promise.all([ask(client, "manifest", wait), ask(client, "stations", wait)]);
  const [m, s] = files();
  const pick = (forecast: boolean, stations: boolean): What[] => [...(forecast ? ["a newer forecast" as const] : []), ...(stations ? ["newer station readings" as const] : [])];
  const reading = s ? newestReading(s) : -Infinity;
  return {
    newer: pick(mOk && hasNewRun(m0, m), sOk && hasNewReading(s0, s)),
    failed: pick(!mOk, !sOk),
    run: newestRun(m),
    reading: Number.isFinite(reading) ? reading : null,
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
    r.run && `newest model run ${age(r.run.at, now)} (${r.run.label})`,
    r.reading != null && `newest station reading ${age(r.reading, now)}`,
  ].filter(Boolean).join(", ");
  return [
    r.newer.length > 0 && `Found ${r.newer.join(" and ")}.`,
    r.failed.length > 0 && `Couldn't check for ${r.failed.join(" or ")}.`,
    !r.newer.length && !r.failed.length && "Already up to date.",
    ages && `${ages[0].toUpperCase()}${ages.slice(1)}.`,
  ].filter(Boolean).join(" ");
}
