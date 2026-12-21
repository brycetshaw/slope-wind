// Pins are shared by everyone: stored by the pins API (/api/pins).
// Pins saved by older versions in this browser (localStorage, ?pins= links) are kept
// aside as "local" until the user adds them to the shared list.

import { nearView, thinOnScreen, toScreen } from "./stations";
import type { Pin } from "./types";

const API = "api/pins";
export const LOCAL_KEY = "slopewind.pins";

async function api<T>(method: string, path = "", body?: unknown): Promise<T> {
  const r = await fetch(API + path, {
    method, cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `The pin server said ${r.status}.`);
  return data as T;
}

export const cleanName = (name: string): string => name.trim().slice(0, 60);

export const listPins = () => api<Pin[]>("GET");
export type PinExtras = Pick<Pin, "acceptable" | "preferred" | "description">;
export const createPin = (name: string, lng: number, lat: number, extras: PinExtras = {}) => api<Pin>("POST", "", { name: cleanName(name), lat, lng, ...extras });
export const renamePin = (id: string, name: string) => api<Pin>("PATCH", `/${id}`, { name: cleanName(name) });
/** Change a pin's acceptable and preferred wind directions and description (for everyone). */
export const editPin = (id: string, patch: PinExtras) => api<Pin>("PATCH", `/${id}`, patch);
export const deletePin = (id: string) => api<unknown>("DELETE", `/${id}`);

/** Same ids, names and directions in the same order (positions never change). */
export const samePins = (a: Pin[], b: Pin[]): boolean =>
  a.length === b.length && a.every((p, i) => p.id === b[i].id && p.name === b[i].name && p.acceptable?.join() === b[i].acceptable?.join() && p.preferred?.join() === b[i].preferred?.join());

const isPin = (p: unknown): p is Pin => !!p && typeof p === "object" && !!(p as Pin).name && Number.isFinite((p as Pin).lat);

export function readLocalPins(storage: Pick<Storage, "getItem">): Pin[] {
  try {
    const v: unknown = JSON.parse(storage.getItem(LOCAL_KEY) || "[]");
    return Array.isArray(v) ? v.filter(isPin) : [];
  } catch {
    return [];
  }
}

export function writeLocalPins(storage: Pick<Storage, "setItem" | "removeItem">, pins: Pin[]): void {
  if (pins.length) storage.setItem(LOCAL_KEY, JSON.stringify(pins.map(({ id, name, lng, lat }) => ({ id, name, lng, lat }))));
  else storage.removeItem(LOCAL_KEY);
}

/**
 * Old share links (?pins=, base64url JSON of [name, lat, lng] triples) from before pins were shared:
 * merge them into the local pins, skipping ones already there. Throws if the link can't be read.
 */
export function mergeShareLink(raw: string, local: Pin[], now = Date.now()): Pin[] {
  const json = decodeURIComponent(escape(atob(raw.replace(/-/g, "+").replace(/_/g, "/"))));
  const out = [...local];
  for (const [name, lat, lng] of JSON.parse(json) as [unknown, unknown, unknown][]) {
    if (typeof name !== "string" || typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (out.some((p) => p.name === name && Math.abs(p.lat - lat) < 1e-4 && Math.abs(p.lng - lng) < 1e-4)) continue;
    out.push({ id: `${now.toString(36)}${out.length}`, name: name.slice(0, 60), lat, lng });
  }
  return out;
}

// ---------------------------------------------------------------- on the map

/** Below this zoom pins show their glyph only (the card shows on hover). */
export const PIN_CARD_ZOOM = 8;
/** Glyphs closer than this on screen (px) are thinned to one (the ring is 44 px across, plus the fall-line pointer). */
export const PIN_GAP_PX = 50;
/** A card on screen (px): its size, and how far below the pin it starts (style.css .glyph-label). */
const CARD = { w: 240, h: 64, top: 28 };
/** The glyph's ring radius (px). */
const RING = 22;

/**
 * The pins to draw for a view, like the stations (lib/stations): those in the box (plus a little), no two
 * glyphs closer than PIN_GAP_PX, in a fixed order (by id) so the same ones stay put as the map moves; and
 * which of them carry their card: none below PIN_CARD_ZOOM, and none that would overlap another card or
 * cover another pin's glyph. `keep` (the open pin) always stays, with its card.
 */
export function pinsOnMap<T extends Pick<Pin, "id" | "lat" | "lng">>(pins: readonly T[], box: { west: number; south: number; east: number; north: number },
  zoom: number, keep: string | null = null): { shown: T[]; cards: Set<string> } {
  const ranked = pins.filter((p) => p.id === keep || nearView(box, p.lng, p.lat))
    .sort((a, b) => Number(b.id === keep) - Number(a.id === keep) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const shown = thinOnScreen(ranked, zoom, PIN_GAP_PX, keep);
  const xy = new Map(shown.map((p) => [p.id, toScreen(p.lng, p.lat, zoom)]));
  // b's position relative to a's
  const rel = (a: T, b: T) => { const [ax, ay] = xy.get(a.id)!, [bx, by] = xy.get(b.id)!; return [bx - ax, by - ay]; };
  const coversGlyph = (a: T, b: T) => {
    const [dx, dy] = rel(a, b);
    return Math.abs(dx) < CARD.w / 2 + RING && dy > CARD.top - RING && dy < CARD.top + CARD.h + RING;
  };
  const cardsOverlap = (a: T, b: T) => { const [dx, dy] = rel(a, b); return Math.abs(dx) < CARD.w && Math.abs(dy) < CARD.h; };
  const cards: T[] = [];
  for (const p of shown) {
    if (p.id === keep || (zoom >= PIN_CARD_ZOOM && !shown.some((q) => q !== p && coversGlyph(p, q)) && !cards.some((q) => cardsOverlap(p, q)))) cards.push(p);
  }
  return { shown, cards: new Set(cards.map((p) => p.id)) };
}
