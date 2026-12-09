// WindNinja terrain tables (v2): for every pin and weather station the windninja worker ran the
// US Forest Service's WindNinja (mass-consistent solver, 100 m mesh) for 16 inflow directions and
// kept how much the terrain speeds up (ratio) and turns (degrees) the 10 m wind at the spot. Here
// a model's 10 m wind is reshaped with it. No thermal or drainage (katabatic) flow.
//
// Per model (0.19): a model's 10 m wind is already the mean over its own grid cell, which sees part
// of the terrain (HRDPS's 2.5 km cells see a big ridge; ECMWF's 28 km cells see almost nothing). So
// the speed-up a model gets is the spot's speed over the mean speed in a box the size of its cell,
// not over the 12 km domain: wnModelTable divides by the box mean the worker stored.

/** "<deg from>" -> [speed ratio, turn in degrees (+ = veers clockwise)]. */
export type WnTable = Record<string, [number, number]>;

export interface WnSite {
  lat: number;
  lon: number;
  name?: string;
  dem_elev: number;
  table: WnTable;
  /** Mean speed ratio over boxes around the spot ("2500", "3000", "10000", "domain"), per direction. */
  box?: Record<string, Record<string, number>>;
}

export interface WnFile {
  updated: string;
  /** Which box a model's grid cell corresponds to. */
  model_box?: Record<string, string>;
  sites: Record<string, WnSite>;
}

/** Ratio and turn for a wind from `from` degrees, linear between the table's directions (wrapping at north). */
export function wnLookup(table: WnTable, from: number): [number, number] {
  const ds = Object.entries(table).map(([k, v]) => [+k, v] as const).sort((a, b) => a[0] - b[0]);
  if (!ds.length) return [1, 0];
  const f = ((from % 360) + 360) % 360;
  for (let i = 0; i < ds.length; i++) {
    const [d, v] = ds[i], [d2, v2] = ds[(i + 1) % ds.length];
    const span = ((d2 - d + 360) % 360) || 360;
    const off = (f - d + 360) % 360;
    if (off <= span) {
      const w = off / span;
      return [v[0] * (1 - w) + v2[0] * w, v[1] * (1 - w) + v2[1] * w];
    }
  }
  return [1, 0];
}

/** A 10 m wind (u, v toward east/north, any unit) reshaped by the terrain table; also the ratio used. */
export function wnAdjust(u: number, v: number, table: WnTable): { u: number; v: number; ratio: number } {
  const s = Math.hypot(u, v);
  if (s === 0) return { u, v, ratio: 1 };
  const from = (Math.atan2(-u, -v) * 180) / Math.PI;
  const [ratio, turn] = wnLookup(table, from);
  const f2 = ((from + turn) * Math.PI) / 180;
  return { u: -s * ratio * Math.sin(f2), v: -s * ratio * Math.cos(f2), ratio };
}

/** A site's table for one model: speed ratios relative to the mean over the model's grid cell (tables
 * made before the worker stored boxes stay relative to the 12 km domain average). */
export function wnModelTable(site: WnSite, box: string | undefined): WnTable {
  const b = box ? site.box?.[box] : undefined;
  if (!b) return site.table;
  return Object.fromEntries(Object.entries(site.table).map(([d, [r, turn]]) => [d, [b[d] ? r / b[d] : r, turn]]));
}

/** The site of a pin or station, if the worker has finished its table. */
export function wnSiteFor(file: WnFile | null, pinId: string | null, stationId: string | null): WnSite | null {
  if (!file) return null;
  const site = (pinId && file.sites[`pin:${pinId}`]) || (stationId && file.sites[`st:${stationId}`]) || null;
  return site && Object.keys(site.table).length >= 16 ? site : null;
}

/** The table a model uses at a pin or station, if the worker has finished one. */
export function wnTableFor(file: WnFile | null, pinId: string | null, stationId: string | null, model: string): WnTable | null {
  const site = wnSiteFor(file, pinId, stationId);
  return site ? wnModelTable(site, file?.model_box?.[model]) : null;
}

/** Every model's table at a pin or station (null without one). */
export function wnTablesFor(file: WnFile | null, pinId: string | null, stationId: string | null, models: string[]): Record<string, WnTable> | null {
  if (!wnSiteFor(file, pinId, stationId)) return null;
  return Object.fromEntries(models.map((m) => [m, wnTableFor(file, pinId, stationId, m)!]));
}

export async function loadWindNinja(): Promise<WnFile | null> {
  const r = await fetch("/data/windninja/tables.json", { cache: "no-cache" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`windninja: HTTP ${r.status}`);
  return r.json();
}
