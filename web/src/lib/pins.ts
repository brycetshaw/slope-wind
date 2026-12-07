// Pins are shared by everyone: stored by the pins API (/api/pins).
// Pins saved by older versions in this browser (localStorage, ?pins= links) are kept
// aside as "local" until the user adds them to the shared list.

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
export const createPin = (name: string, lng: number, lat: number) => api<Pin>("POST", "", { name: cleanName(name), lat, lng });
export const renamePin = (id: string, name: string) => api<Pin>("PATCH", `/${id}`, { name: cleanName(name) });
export const deletePin = (id: string) => api<unknown>("DELETE", `/${id}`);

/** Same ids and names in the same order (positions never change). */
export const samePins = (a: Pin[], b: Pin[]): boolean =>
  a.length === b.length && a.every((p, i) => p.id === b[i].id && p.name === b[i].name);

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
