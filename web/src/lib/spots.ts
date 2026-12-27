// One list of spots: the shared pins and the researched provisional sites together, with the ones that
// are good right now (good wind from a direction they work in) ranked first.

import { DIRS, SITES, distanceM, pinName, type Dir, type ProvSite } from "./provisional";
import type { Pin } from "./types";
import { gustsBlownOut, isGoodWind, tooGustyForGreat, windWord } from "./verdict";

/** Bearing (degrees, wind from) of each of the 8 points. */
export const DIR_DEG: Record<Dir, number> = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 };

/** A wind from this far off a listed direction still counts (a spot good on W is also good on NW and SW). */
export const NEAR_DEG = 45;

/** A provisional site this close to a pin is that pin. */
export const DUPLICATE_M = 1000;

export interface Spot {
  /** The pin's id, or the site's. */
  id: string;
  name: string;
  lat: number;
  lng: number;
  pin: Pin | null;
  /** The provisional site this is (or, for a pin, the one it duplicates). */
  site: ProvSite | null;
  /** Directions it works in (a site's winds), and the better ones. */
  acceptable: Dir[];
  preferred: Dir[];
  description: string;
}

export type Match = "preferred" | "acceptable" | null;

/** A wind at a spot, km/h. gust: null or left out when not known, which is not the same as calm. */
export interface WindNow { from: number; speed: number; gust?: number | null }

const angleDiff = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/** Whether a wind from this bearing is within NEAR_DEG of one of the directions. */
export const near = (from: number, dirs: readonly Dir[]): boolean => dirs.some((d) => angleDiff(from, DIR_DEG[d]) <= NEAR_DEG);

/** How the wind direction suits the spot; preferred directions also count as acceptable. */
export function matchOf(spot: Pick<Spot, "acceptable" | "preferred">, from: number): Match {
  if (near(from, spot.preferred)) return "preferred";
  return near(from, spot.acceptable) ? "acceptable" : null;
}

/** 0: good wind (lib/verdict isGoodWind: Good light, from 20 km/h, to Very strong) from a preferred direction, gusts not too big for a great day; 1: from an acceptable one, or a preferred one with such gusts or Very strong wind; 2: the rest, Light, Extreme wind and gusts of 75 (90 in Very strong wind) included. */
export function tierOf(spot: Pick<Spot, "acceptable" | "preferred">, wind: WindNow | null | undefined): 0 | 1 | 2 {
  if (!wind || !isGoodWind(windWord(wind.speed)) || gustsBlownOut(wind.gust, windWord(wind.speed))) return 2;
  const m = matchOf(spot, wind.from);
  // Very strong wind gusts past the great limit, known or not
  return m === "preferred" && windWord(wind.speed) !== "Very strong" && !tooGustyForGreat(wind.gust) ? 0 : m ? 1 : 2;
}

/** Spots in display order: tier first (see tierOf), otherwise the order they came in. */
export function rankSpots<T extends Pick<Spot, "id" | "acceptable" | "preferred">>(spots: readonly T[], windOf: (id: string) => WindNow | null | undefined): { spot: T; tier: 0 | 1 | 2 }[] {
  return spots.map((spot) => ({ spot, tier: tierOf(spot, windOf(spot.id)) }))
    .map((r, i) => ({ ...r, i }))
    .sort((a, b) => a.tier - b.tier || a.i - b.i)
    .map(({ spot, tier }) => ({ spot, tier }));
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether this pin is the site: the same name, or within DUPLICATE_M. */
const duplicates = (site: ProvSite, p: Pin): boolean =>
  sameName(p.name, site.name) || sameName(p.name, pinName(site)) || distanceM(site, p) <= DUPLICATE_M;

/**
 * Pins first, then the provisional sites that aren't dismissed and don't duplicate a pin. A site's winds
 * are its acceptable directions; a pin whose directions were never set takes those of the nearest site within reach.
 */
export function mergeSpots(pins: readonly Pin[], sites: readonly ProvSite[] = SITES, dismissed: ReadonlySet<string> = new Set()): Spot[] {
  const fromPin = (p: Pin): Spot => {
    // the nearest site within reach
    const site = sites.filter((s) => duplicates(s, p)).sort((a, b) => distanceM(a, p) - distanceM(b, p))[0] ?? null;
    // null: never set, so borrow the site's winds; an empty list was saved on purpose
    const own = p.acceptable ?? (site ? DIRS.filter((d) => site.winds.includes(d)) : []);
    return { id: p.id, name: p.name, lat: p.lat, lng: p.lng, pin: p, site,
      acceptable: own, preferred: p.preferred ?? [], description: p.description ?? "" };
  };
  const fromSite = (s: ProvSite): Spot => ({ id: s.id, name: s.name, lat: s.lat, lng: s.lng, pin: null, site: s,
    acceptable: DIRS.filter((d) => s.winds.includes(d)), preferred: [], description: s.why });
  return [
    ...pins.map(fromPin),
    ...sites.filter((s) => !dismissed.has(s.id) && !pins.some((p) => duplicates(s, p))).map(fromSite),
  ];
}

export type Tier = 0 | 1 | 2;

/**
 * Spots in display order when times are pinned: the more pinned times a spot is good at (tier < 2), the
 * higher; then the more of them great (tier 0); then the fewer known not good (a time with no data, windAt
 * null or undefined, counts as neither good nor bad); then its tier now; otherwise the order they came in.
 * `tiers` holds the spot's tier at each pinned time, in the order given, null where there is no data.
 */
export function rankAcross<T extends Pick<Spot, "id" | "acceptable" | "preferred">>(spots: readonly T[], times: readonly number[],
  windAt: (id: string, t: number) => WindNow | null | undefined, windNow: (id: string) => WindNow | null | undefined,
): { spot: T; tier: Tier; tiers: (Tier | null)[]; good: number }[] {
  return spots.map((spot, i) => {
    const tiers = times.map((t) => { const w = windAt(spot.id, t); return w ? tierOf(spot, w) : null; });
    const n = (k: Tier) => tiers.filter((x) => x === k).length;
    return { spot, tier: tierOf(spot, windNow(spot.id)), tiers, good: n(0) + n(1), great: n(0), bad: n(2), i };
  })
    .sort((a, b) => b.good - a.good || b.great - a.great || a.bad - b.bad || a.tier - b.tier || a.i - b.i)
    .map(({ spot, tier, tiers, good }) => ({ spot, tier, tiers, good }));
}
