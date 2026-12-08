// WindNinja terrain tables (v2): for every pin and weather station the windninja worker ran the
// US Forest Service's WindNinja (mass-consistent solver, 100 m mesh) for 16 inflow directions and
// kept how much the terrain speeds up (ratio) and turns (degrees) the 10 m wind at the spot. Here
// a model's 10 m wind is reshaped with it. No thermal or drainage (katabatic) flow.

/** "<deg from>" -> [speed ratio, turn in degrees (+ = veers clockwise)]. */
export type WnTable = Record<string, [number, number]>;

export interface WnSite {
  lat: number;
  lon: number;
  name?: string;
  dem_elev: number;
  table: WnTable;
}

export interface WnFile {
  updated: string;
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

/**
 * The model's 10 m wind ([u10, v10, ...]) reshaped by the terrain table, as a 4-vector for slopeWind
 * with weight 0. WindNinja's ratio is the terrain's speed-up of the surface wind, so it replaces the
 * height blend rather than multiplying it: on the 700 hPa wind it counts the ridge twice (0.15.0 did,
 * and overshot Lookout by +61 km/h on average where 10 m × WindNinja was −5).
 */
export function wn10(uv: readonly number[], table: WnTable): [number, number, number, number] {
  const a = wnAdjust(uv[0], uv[1], table);
  return [a.u, a.v, a.u, a.v];
}

/** The table for a pin or station, if the worker has finished one. */
export function wnTableFor(file: WnFile | null, pinId: string | null, stationId: string | null): WnTable | null {
  if (!file) return null;
  const site = (pinId && file.sites[`pin:${pinId}`]) || (stationId && file.sites[`st:${stationId}`]) || null;
  return site && Object.keys(site.table).length >= 16 ? site.table : null;
}

export async function loadWindNinja(): Promise<WnFile | null> {
  const r = await fetch("/data/windninja/tables.json", { cache: "no-cache" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`windninja: HTTP ${r.status}`);
  return r.json();
}
