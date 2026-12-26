// The map's settings, mirrored in the URL query so a link reopens the same view.

import type { Level } from "./data";
import type { Compare } from "./layer";
import { RELIEFS, type Relief } from "./relief";
import { AUTO } from "./bestmodel";
import { BEST } from "./corrections";
import { UPWIND_DEG, UPWIND_KMH } from "./upwind";
import { UNITS, type Unit } from "./units";
import { TZ } from "./format";

export type ChartView = "charts" | "gram";

export const TABS = ["map", "pins", "outlook", "stations"] as const;
export type Tab = (typeof TABS)[number];

export interface Settings {
  /** The side panel's open tab. */
  tab: Tab;
  /** Model asked for (A; AUTO: the most accurate at each time, see lib/bestmodel) and compared with (B). */
  a: string;
  b: string;
  compare: Compare;
  level: Level;
  /** 0 = up/down slope, 1 = cross-slope, 2 = snow transport. */
  comp: 0 | 1 | 2;
  arrows: boolean;
  /** Dashes along the wind on terrain that passes the kite filter. */
  stripes: boolean;
  stations: boolean;
  /** Draw the provisional pins (researched candidate sites) on the map. */
  prov: boolean;
  chartView: ChartView;
  base: "light" | "topo" | "satellite";
  labels: boolean;
  /** 3D terrain: when the map is pitched (auto), always, or never. */
  relief: Relief;
  filter: boolean;
  /** Kite filter: wind km/h, slope degrees, maximum angle off upslope. */
  smin: number;
  smax: number;
  slmin: number;
  slmax: number;
  maxOff: number;
  /** Kite filter: the slope you can kite straight up against this wind (lib/upwind.ts); 0 degrees = rule off. */
  upDeg: number;
  upKmh: number;
  flatDeg: number;
  opacity: number;
  scale: number;
  /** Use WindNinja terrain tables at pins and stations that have one. */
  wn: boolean;
  /** Point chart lines: every model at the chosen level, or one model at every level and correction. */
  lines: "models" | "corr";
  /** Show the gap-flow estimate at pins and stations in valleys and basins. */
  gap: boolean;
  /** Wind speed shown as km/h, knots or m/s; everything inside stays km/h. */
  units: Unit;
  /** Selected time (ms), NaN until the data says what's available. */
  t: number;
  /** Pinned times (ms, whole hours, oldest first, at most MAX_PINNED) to compare spots across. */
  pt: number[];
}

/** How many times can be pinned. */
export const MAX_PINNED = 3;

/** Letter of the pinned time at index i ("A", "B", "C"). */
export const pinLetter = (i: number): string => String.fromCharCode(65 + i);

const pinFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", hour: "numeric" });
/** Short label of a pinned time: "Sat 2 p.m.". */
export const pinLabel = (t: number): string => pinFmt.format(t).replace(",", "");

const isoHour = (t: number) => new Date(t).toISOString().slice(0, 13) + ":00Z";

/** Add a time to the pinned ones (rounded to the hour); a new one past MAX_PINNED drops the oldest. */
export function pinTime(pt: readonly number[], t: number): number[] {
  const h = Math.round(t / 3600e3) * 3600e3;
  if (!Number.isFinite(h) || pt.includes(h)) return [...pt];
  return [...pt, h].slice(-MAX_PINNED);
}

export function parseSettings(search: string): Settings {
  const q = new URLSearchParams(search);
  const num = (k: string, d: number) => {
    const v = q.get(k);
    return v != null && v !== "" && !Number.isNaN(+v) ? +v : d;
  };
  const oneOf = <T extends string>(k: string, opts: readonly T[], d: T): T => (opts as readonly string[]).includes(q.get(k) ?? "") ? q.get(k) as T : d;
  // Fitted by default (0.44): out of sample against stations it beat plain 10 m and the blend for every
  // model that has a fit, and a model without one shows plain 10 m. Every link carries lev, so old links keep theirs.
  // The key changed from "lv" when the blend (lv=2) was retired as the default, which ran +20 to +35 km/h high above 2,200 m.
  // "wmax" (was "smax") so old links, which always carry smax=35, get the 15–70 default; same trick as "lev" for "lv".
  const lv = num("lev", BEST.level);
  return {
    tab: oneOf("tab", TABS, "map"),
    // "model" (was "m") so old links, which always carry m=rrfs, the old default, get the best one; same trick as "lev".
    // Another model in an old link was picked by someone, so it stays.
    a: q.get("model") || (q.get("m") !== "rrfs" && q.get("m")) || AUTO,
    b: q.get("b") || "hrdps",
    compare: oneOf("cmp", ["off", "swipe", "diff"], "off"),
    level: lv === 0 || lv === 1 || lv === 2 || lv === 3 ? lv : BEST.level,
    comp: ([0, 1, 2] as const).find((c) => c === num("comp", 0)) ?? 0,
    arrows: q.get("arr") === "1",
    stripes: q.get("str") !== "0",
    stations: q.get("st") !== "0",
    prov: q.get("prov") !== "0",
    // the old per-topic pages (wind, weather, cloud) are all the one "charts" page now
    chartView: q.get("cv") === "gram" ? "gram" : "charts",
    base: oneOf("base", ["light", "topo", "satellite"], "topo"),
    labels: q.get("lbl") !== "0",
    relief: oneOf("3d", RELIEFS, "auto"),
    filter: q.get("f") !== "0",
    smin: num("smin", 15), smax: num("wmax", 70),
    slmin: num("slmin", 5), slmax: num("slmax", 25),
    maxOff: num("off", 60),
    upDeg: num("updeg", UPWIND_DEG), upKmh: num("upkmh", UPWIND_KMH),
    flatDeg: num("flat", 4),
    opacity: num("op", 0.75),
    scale: num("sc", 40),
    wn: q.get("wn") !== "0",
    gap: q.get("gap") !== "0",
    lines: q.get("ln") === "corr" ? "corr" : "models",
    units: oneOf("u", UNITS, "kmh"),
    t: q.has("t") ? Date.parse(q.get("t")!) : NaN,
    pt: (q.get("pt") ?? "").split(",").filter(Boolean).map((x) => Date.parse(x)).filter(Number.isFinite)
      .reduce<number[]>((a, t) => pinTime(a, t), []),
  };
}

/** The query string for a set of settings (without "?"). */
export function settingsQuery(s: Settings): string {
  const p = new URLSearchParams({
    model: s.a, cmp: s.compare, lev: String(s.level), comp: String(s.comp), arr: s.arrows ? "1" : "0",
    st: s.stations ? "1" : "0", cv: s.chartView, base: s.base, lbl: s.labels ? "1" : "0", f: s.filter ? "1" : "0",
    smin: String(s.smin), wmax: String(s.smax), slmin: String(s.slmin), slmax: String(s.slmax), off: String(s.maxOff),
    updeg: String(s.upDeg), upkmh: String(s.upKmh),
    flat: String(s.flatDeg), op: String(s.opacity), sc: String(s.scale),
  });
  if (s.tab !== "map") p.set("tab", s.tab);
  if (s.relief !== "auto") p.set("3d", s.relief);
  if (!s.wn) p.set("wn", "0");
  if (!s.gap) p.set("gap", "0");
  if (!s.stripes) p.set("str", "0");
  if (!s.prov) p.set("prov", "0");
  if (s.units !== "kmh") p.set("u", s.units);
  if (s.lines === "corr") p.set("ln", "corr");
  if (s.compare !== "off") p.set("b", s.b);
  if (Number.isFinite(s.t)) p.set("t", isoHour(s.t));
  if (s.pt.length) p.set("pt", s.pt.map(isoHour).join(","));
  return p.toString();
}
