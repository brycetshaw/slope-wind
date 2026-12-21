// Provisional pins: researched kite-skiing candidates around Canmore, Golden, Revelstoke, Jasper, Fernie and New Denver (provisional.json), not verified
// spots. Each can be added to the shared pins or dismissed as a bad idea (kept in this browser).

import { cleanName } from "./pins";
import raw from "./provisional.json";
import type { Pin } from "./types";

export const DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export type Dir = (typeof DIRS)[number];
export type Category = "day" | "hut" | "lofty";

/** Towns day trips start from; sites without a base are from Canmore. */
export const BASES = ["Canmore", "Golden", "Revelstoke", "Jasper", "Fernie", "New Denver"] as const;
export type Base = (typeof BASES)[number];

export const CATEGORIES: readonly [Category, string][] = [
  ["day", "Day trips"],
  ["hut", "Hut & lodge bases"],
  ["lofty", "Big objectives"],
];

export interface ProvSite {
  /** Slug of the name; stable, used for the dismissed list. */
  id: string;
  name: string;
  /** Name for the pin (≤ 60 characters) when the full name is longer. */
  pin?: string;
  category: Category;
  /** Town a day trip starts from (default Canmore). */
  base?: Base;
  lat: number;
  lng: number;
  elev_m: number;
  /** Directions the wind can come from. */
  winds: Dir[];
  aspects: string;
  terrain: string;
  access: string;
  hut: string | null;
  why: string;
  cautions: string;
  /** Whether anyone has reported kiting there (false: inferred from terrain only). */
  reports?: boolean;
  sources: string[];
}

export const SITES = raw as ProvSite[];

export const slug = (s: string): string =>
  s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** The name a pin made from this site gets. */
export const pinName = (site: ProvSite): string => cleanName(site.pin ?? site.name);

/** The winds in compass order, e.g. "NE E SW W". */
export const windText = (site: ProvSite): string => DIRS.filter((d) => site.winds.includes(d)).join(" ");

export const worksFor = (site: ProvSite, wind: Dir | null): boolean => !wind || site.winds.includes(wind);

/** Metres between two points (haversine). */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371e3 * Math.asin(Math.sqrt(h));
}

/** Provisional markers closer than this on screen (px) are thinned to one (lib/stations thinOnScreen). */
export const PROV_GAP_PX = 24;

/** Within this distance an existing pin counts as this site already added. */
export const MATCH_M = 1000;

/** The pin this site was already added as: one within MATCH_M, or one with the same name. */
export function matchPin(site: ProvSite, pins: readonly Pin[]): Pin | null {
  const names = new Set([pinName(site), cleanName(site.name)].map((n) => n.toLowerCase()));
  return pins.find((p) => distanceM(site, p) <= MATCH_M) ?? pins.find((p) => names.has(cleanName(p.name).toLowerCase())) ?? null;
}

export const baseOf = (site: ProvSite): Base => site.base ?? "Canmore";

/** Sites per group that work for a wind and aren't dismissed: day trips per base town (in BASES
 * order), then the other categories (in CATEGORIES order); within a group, SW/W sites first. */
export interface SiteGroup { key: string; cat: Category; title: string; sites: ProvSite[] }

/** Whether a site works in the prevailing SW or W wind. */
export const prevailing = (site: ProvSite): boolean => site.winds.includes("SW") || site.winds.includes("W");

export function groupSites(sites: readonly ProvSite[], wind: Dir | null, dismissed: ReadonlySet<string>): SiteGroup[] {
  // Sites that work in the prevailing SW/W wind first (stable: survey order otherwise).
  const ok = sites.filter((s) => !dismissed.has(s.id) && worksFor(s, wind))
    .sort((x, y) => Number(prevailing(y)) - Number(prevailing(x)));
  return CATEGORIES.flatMap(([cat, title]): SiteGroup[] => cat === "day"
    ? BASES.map((b) => ({ key: `day-${b}`, cat, title: `${title} from ${b}`, sites: ok.filter((s) => s.category === cat && baseOf(s) === b) }))
    : [{ key: cat, cat, title, sites: ok.filter((s) => s.category === cat) }],
  ).filter((g) => g.sites.length > 0);
}

/** Sites drawn on the map: not dismissed and not already a pin. */
export const mapSites = (sites: readonly ProvSite[], dismissed: ReadonlySet<string>, pins: readonly Pin[]): ProvSite[] =>
  sites.filter((s) => !dismissed.has(s.id) && !matchPin(s, pins));

// ---------------------------------------------------------------- dismissed ("bad idea"), in this browser

export const DISMISSED_KEY = "slopewind.provisional.dismissed";

export function readDismissed(storage: Pick<Storage, "getItem">): Set<string> {
  try {
    const v: unknown = JSON.parse(storage.getItem(DISMISSED_KEY) || "[]");
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function writeDismissed(storage: Pick<Storage, "setItem" | "removeItem">, ids: ReadonlySet<string>): void {
  if (ids.size) storage.setItem(DISMISSED_KEY, JSON.stringify([...ids].sort()));
  else storage.removeItem(DISMISSED_KEY);
}

/** A new set with the id dismissed (on) or restored (off). */
export function setDismissed(ids: ReadonlySet<string>, id: string, on: boolean): Set<string> {
  const next = new Set(ids);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}
