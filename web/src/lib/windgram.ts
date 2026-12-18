// Windgram: one model's wind, temperature and cloud on pressure levels above a point, against time
// (the canadarasp.com idea, coloured for kiting). The ingest only keeps 10 m and 700 hPa, so the
// profile comes straight from Open-Meteo's forecast API (CC BY 4.0), fetched by the browser for the
// clicked point. It is the raw model: none of the map's corrections apply.
//
// Open-Meteo fills levels that lie under the model's ground (e.g. 1000 hPa in the Rockies) with
// near-surface values, so only levels whose height reaches this spot's own elevation are drawn:
// the column of air above the spot.

/** Our model keys -> Open-Meteo model ids. RRFS is not on Open-Meteo. */
export const OM_MODELS: Record<string, string> = {
  hrdps: "gem_hrdps_continental",
  rdps: "gem_regional",
  gdps: "gem_global",
  ecmwf: "ecmwf_ifs025",
};
/** The model a windgram shows when the map's model has no profile on Open-Meteo. */
export const FALLBACK_MODEL = "hrdps";
export const gramModel = (m: string): string => (m in OM_MODELS ? m : FALLBACK_MODEL);

/** hPa, bottom to top. ECMWF lacks the 25/75 levels; levels a model doesn't have are dropped. */
export const LEVELS = [1000, 975, 950, 925, 900, 875, 850, 800, 750, 700, 650, 600, 550, 500] as const;
const VARS = ["wind_speed", "wind_direction", "temperature", "relative_humidity", "geopotential_height", "cloud_cover"] as const;
/** Axis top, m above sea level: well over the highest Rockies summits, under 500 hPa (~5.5 km). */
export const TOP = 5000;
const HOUR = 3600e3;

export function profileUrl(model: string, lat: number, lng: number): string {
  const hourly = VARS.flatMap((v) => LEVELS.map((l) => `${v}_${l}hPa`)).join(",");
  const q = new URLSearchParams({
    latitude: lat.toFixed(4), longitude: lng.toFixed(4), hourly, models: OM_MODELS[gramModel(model)],
    wind_speed_unit: "kmh", timeformat: "unixtime", past_hours: "6", forecast_hours: "72",
  });
  return `https://api.open-meteo.com/v1/forecast?${q}`;
}

type Col = (number | null)[];
export interface GramLevel {
  hpa: number;
  /** Per time: height (m ASL), speed (km/h), direction the wind comes from (°), °C, RH %, cloud %. */
  z: Col; speed: Col; from: Col; temp: Col; rh: Col; cloud: Col;
}
export interface Windgram {
  /** Hourly times (ms), trimmed to those with data. */
  times: number[];
  /** Levels bottom to top, only those the model has. */
  levels: GramLevel[];
}

interface OmResponse { hourly?: Record<string, Col | undefined> & { time?: number[] }; error?: boolean; reason?: string }

/** Open-Meteo's JSON -> a windgram (levels the model lacks and times with no data dropped). */
export function parseProfile(json: OmResponse): Windgram {
  if (!json.hourly?.time) throw new Error(json.reason || "No profile data");
  const h = json.hourly;
  const time = h.time!;
  const pick = (v: string, l: number): Col => h[`${v}_${l}hPa`] ?? [];
  let levels: GramLevel[] = LEVELS.map((l) => ({
    hpa: l, z: pick("geopotential_height", l), speed: pick("wind_speed", l), from: pick("wind_direction", l),
    temp: pick("temperature", l), rh: pick("relative_humidity", l), cloud: pick("cloud_cover", l),
  })).filter((L) => L.speed.some((v) => v != null) && L.z.some((v) => v != null));
  const keep = time.map((_, i) => levels.some((L) => L.speed[i] != null && L.z[i] != null));
  const idx = keep.flatMap((k, i) => (k ? [i] : []));
  const sub = (c: Col) => idx.map((i) => c[i] ?? null);
  levels = levels.map((L) => ({ ...L, z: sub(L.z), speed: sub(L.speed), from: sub(L.from), temp: sub(L.temp), rh: sub(L.rh), cloud: sub(L.cloud) }));
  return { times: idx.map((i) => time[i] * 1000), levels };
}

export interface Cell {
  level: GramLevel;
  /** Level height and the cell's vertical extent (halfway to the levels around it), m ASL. */
  z: number; lo: number; hi: number;
  speed: number; from: number | null; temp: number | null; rh: number | null; cloud: number | null;
}

/** The cells of one time column above `floor` (the spot's elevation), bottom to top, clipped to [floor, TOP]. */
export function column(g: Windgram, i: number, floor: number): Cell[] {
  const ok = g.levels.filter((L) => L.z[i] != null && L.speed[i] != null).sort((a, b) => a.z[i]! - b.z[i]!);
  const zs = ok.map((L) => L.z[i]!);
  const cells: Cell[] = [];
  ok.forEach((L, k) => {
    const z = zs[k];
    const below = k > 0 ? (zs[k - 1] + z) / 2 : z - (k + 1 < zs.length ? (zs[k + 1] - z) / 2 : 250);
    const above = k + 1 < zs.length ? (z + zs[k + 1]) / 2 : z + (k > 0 ? (z - zs[k - 1]) / 2 : 250);
    const lo = Math.max(below, floor), hi = Math.min(above, TOP);
    if (hi <= lo || z < floor - 1) return; // under this spot's ground (the model fills these)
    cells.push({ level: L, z, lo, hi, speed: L.speed[i]!, from: L.from[i], temp: L.temp[i], rh: L.rh[i], cloud: L.cloud[i] });
  });
  if (cells.length) cells[0].lo = floor; // the lowest level above the spot reaches down to it
  return cells;
}

/** Height of the lowest 0 °C crossing above `floor` (m ASL): "below" when it is already freezing at
 *  the spot, "above" when the whole drawn column is warmer, null without temperatures. */
export function freezingAt(g: Windgram, i: number, floor: number): number | "below" | "above" | null {
  const pts = g.levels.filter((L) => L.z[i] != null && L.temp[i] != null)
    .map((L) => [L.z[i]!, L.temp[i]!] as const).sort((a, b) => a[0] - b[0]);
  if (!pts.length) return null;
  // the temperature at the spot: interpolated between the levels around it
  let prev: readonly [number, number] | null = null;
  for (const p of pts) {
    if (p[0] < floor) { prev = p; continue; }
    if (prev == null) { prev = p; if (p[1] <= 0) return "below"; continue; }
    if (prev[0] < floor) {
      const tf = prev[1] + ((floor - prev[0]) / (p[0] - prev[0])) * (p[1] - prev[1]);
      if (tf <= 0) return "below";
      prev = [floor, tf];
    }
    if (prev[1] > 0 && p[1] <= 0) return prev[0] + (prev[1] / (prev[1] - p[1])) * (p[0] - prev[0]);
    prev = p;
  }
  return prev && prev[1] <= 0 ? "below" : "above";
}

/** The time index nearest t (or -1). */
export function indexAt(g: Windgram, t: number): number {
  let best = -1, d = Infinity;
  g.times.forEach((x, i) => { const e = Math.abs(x - t); if (e < d) { d = e; best = i; } });
  return best >= 0 && d <= 3 * HOUR ? best : -1;
}

// ---------------------------------------------------------------- colours

const mix = (a: string, b: string, f: number): string => {
  const p = (c: string, k: number) => parseInt(c.slice(1 + 2 * k, 3 + 2 * k), 16);
  const k = Math.min(1, Math.max(0, f));
  return `rgb(${[0, 1, 2].map((j) => Math.round(p(a, j) + (p(b, j) - p(a, j)) * k)).join(",")})`;
};

/** Where orange gives way to red: 25 km/h above the top of the band. */
export const overRed = (hi: number): number => hi + 25;

/** Wind cell colour: greys-blues under the kite range, gold through it, orange then red above. */
export function speedColor(v: number, band: [number, number]): string {
  const [lo, hi] = band;
  if (v < lo) return mix("#262a31", "#3f5f8c", v / lo);
  if (v <= hi) return mix("#c9a100", "#ffd84d", (v - lo) / Math.max(1, hi - lo));
  const red = overRed(hi);
  if (v < red) return mix("#ef8a1c", "#e2551f", (v - hi) / (red - hi));
  return mix("#cc2b26", "#8c1230", (v - red) / 40);
}
/** Dark text on light cells. */
export const inkOn = (v: number, band: [number, number]): string => (v >= band[0] && v <= band[1] ? "#191919" : "#efefef");

/** Cloud cell colour (the "cloud" shading): clear = dark, overcast = light grey. */
export const cloudColor = (c: number): string => mix("#20242b", "#c8ccd2", c / 100);

// ---------------------------------------------------------------- cloud icons

/** Fixed wind steps for a cloud's shape (km/h, not the kite range): puffy under 15; stretched and
 *  leaning downwind from 15; a low torn cloud with wisps trailing downwind from 30; a flat, shredded
 *  one with long ragged wisps from 60. */
export const CLOUD_STEPS = { stretched: 15, torn: 30, shredded: 60 } as const;
export type CloudKind = "puffy" | "stretched" | "torn" | "shredded";
export const cloudKind = (speed: number): CloudKind =>
  speed >= CLOUD_STEPS.shredded ? "shredded" : speed >= CLOUD_STEPS.torn ? "torn" : speed >= CLOUD_STEPS.stretched ? "stretched" : "puffy";
/** How far a stretched cloud leans, 0 at the step to 1 at the next one. */
export const cloudLean = (speed: number): number =>
  Math.min(1, Math.max(0, (speed - CLOUD_STEPS.stretched) / (CLOUD_STEPS.torn - CLOUD_STEPS.stretched)));
/** Half width and half height (px at scale 1) of an icon, for placing it and keeping arrows clear of it. */
export const cloudBox = (kind: CloudKind, lean = 0): { hw: number; hh: number } =>
  kind === "puffy" ? { hw: 12.5, hh: 8.5 }
    : kind === "stretched" ? { hw: 13 + 5 * lean, hh: 8.5 * (0.8 - 0.25 * lean) }
      : kind === "torn" ? { hw: 13.5, hh: 5 } : { hw: 14, hh: 6.5 };

/** Under this cover (%) a layer counts as clear and nothing is drawn. */
export const CLEAR_UNDER = 10;
/** How much cloud to draw for a cover: size 0.6..1 of the full icon, opacity 0.5..1. Null = nothing
 *  to draw (clear, or no data: see `hasCloud` to tell them apart). */
export function cloudLook(cover: number | null): { size: number; opacity: number } | null {
  if (cover == null || cover < CLEAR_UNDER) return null;
  const f = Math.min(1, cover / 100);
  return { size: 0.6 + 0.4 * f, opacity: 0.5 + 0.5 * f };
}

/** Does the model give any cloud cover at all? (Missing data is not clear sky.) */
export const hasCloud = (g: Windgram): boolean => g.levels.some((L) => L.cloud.some((v) => v != null));

/** The cells of several hours as one: per level, cover is the mean plus 30 % of the way to the peak (so a
 *  short cloudy spell still shows, but one hour in seven is not drawn as half cover), speed the mean, direction and heights from the middle hour. A level
 *  with no cloud value in any hour stays null. */
export function summarise(cols: Cell[][]): Cell[] {
  const mid = cols[cols.length >> 1] ?? [];
  return mid.map((m) => {
    const same = cols.flatMap((c) => c.filter((x) => x.level.hpa === m.level.hpa));
    const cl = same.flatMap((c) => (c.cloud == null ? [] : [c.cloud]));
    const mean = cl.length ? cl.reduce((a, b) => a + b, 0) / cl.length : 0;
    const cover = cl.length ? mean + 0.3 * (Math.max(...cl) - mean) : null;
    return { ...m, cloud: cover, speed: same.reduce((a, c) => a + c.speed, 0) / same.length };
  });
}

export interface CloudLayer {
  /** Extent (m ASL) and drawn centre. */
  lo: number; hi: number; z: number;
  /** Cover % (null: no data), mean wind (km/h) and direction it comes from. */
  cover: number | null; speed: number; from: number | null;
}

/** Cells bottom to top -> layers at least `minPx` tall (`pxPerM` pixels per metre), so thin levels merge
 *  rather than give tiny icons. A layer takes the cloudiest member's cover, a cover-weighted wind and
 *  centre. */
export function cloudLayers(cells: Cell[], pxPerM: number, minPx = 18): CloudLayer[] {
  const out: CloudLayer[] = [];
  let grp: Cell[] = [];
  const flush = () => {
    if (!grp.length) return;
    const cv = grp.flatMap((c) => (c.cloud == null ? [] : [c.cloud]));
    const w = grp.map((c) => ((c.cloud ?? 0) >= CLEAR_UNDER ? c.cloud! : 0.01)); // centre on the cloud, not the clear levels
    const sum = w.reduce((a, b) => a + b, 0);
    const top = grp.reduce((a, c) => ((c.cloud ?? -1) > (a.cloud ?? -1) ? c : a));
    out.push({
      lo: grp[0].lo, hi: grp[grp.length - 1].hi,
      z: grp.reduce((a, c, k) => a + ((c.lo + c.hi) / 2) * w[k], 0) / sum,
      cover: cv.length ? Math.max(...cv) : null,
      speed: grp.reduce((a, c, k) => a + c.speed * w[k], 0) / sum,
      from: top.from,
    });
    grp = [];
  };
  for (const c of cells) {
    grp.push(c);
    if ((grp[grp.length - 1].hi - grp[0].lo) * pxPerM >= minPx) flush();
  }
  flush();
  return out;
}

/** Arrow half-length (px) for a wind speed: 3 + v/10 up to 60 km/h (9 px, as before), then growing
 *  to `max` px at 120 km/h. */
export const arrowLen = (v: number, max = ARROW_HALF): number =>
  v <= 60 ? 3 + v / 10 : Math.min(max, 9 + ((Math.min(v, 120) - 60) / 60) * (max - 9));

export interface Pair {
  /** The slice's x range and the columns in it. */
  a: number; b: number; cols: number[];
  /** Arrow centre x and its column (the hour the arrow shows), icon centre x and the most width it may have. */
  arrowX: number; arrowCol: number; iconX: number; iconW: number;
}
/** Longest arrow, px each way from its centre (120 km/h). */
export const ARROW_HALF = 13;

/** Wind + cloud layout: the plot is cut into slices of about `pairW` px (whole columns; `edges[i]` is column
 *  i's [x0, x1]); a wide column is a slice of its own. Each slice holds one arrow, in a zone the longest arrow
 *  fits, and beside it one icon (in the rest of the slice) that stands for all the slice's hours. The arrow
 *  shows the column nearest to it. Both lie inside the slice. A short tail joins the slice before it. */
export function pairSlices(edges: [number, number][], pairW = 48): Pair[] {
  const groups: number[][] = [];
  let cur: number[] = [], w = 0;
  edges.forEach((e, i) => {
    cur.push(i); w += e[1] - e[0];
    if (w >= pairW * 0.9) { groups.push(cur); cur = []; w = 0; }
  });
  if (cur.length) {
    if (groups.length && w < pairW * 0.75) groups[groups.length - 1].push(...cur); else groups.push(cur);
  }
  return groups.map((cols) => {
    const a = edges[cols[0]][0], b = edges[cols[cols.length - 1]][1], wd = b - a;
    const arrowX = a + Math.max(ARROW_HALF, (wd * ARROW_HALF) / pairW);
    const lo = Math.min(b - 1, arrowX + ARROW_HALF + 1);
    const arrowCol = cols.reduce((best, i) => (Math.abs((edges[i][0] + edges[i][1]) / 2 - arrowX) < Math.abs((edges[best][0] + edges[best][1]) / 2 - arrowX) ? i : best), cols[0]);
    return { a, b, cols, arrowX, arrowCol, iconX: (lo + b - 1) / 2, iconW: Math.max(0, b - 1 - lo), };
  });
}

/** Which arrows of one column to draw when their vertical reach (`half` px each way, plus 1) would cross the
 *  previous one drawn: thins levels out rather than shortening any arrow. `ys` are the arrows' centres, bottom
 *  to top order does not matter. */
export function thinArrows(items: { y: number; half: number }[]): number[] {
  const order = items.map((_, i) => i).sort((p, q) => items[q].y - items[p].y);
  const keep: number[] = [];
  let top = Infinity; // the highest edge (smallest y) drawn so far
  for (const i of order) {
    const { y, half } = items[i];
    if (y + half + 1 <= top) { keep.push(i); top = y - half - 1; }
  }
  return keep.sort((p, q) => p - q);
}

/** Icon centre in px: where the cloud is (`yz`), but clearly inside its band [top, bottom] (not on its edge). */
export const iconY = (yz: number, top: number, bottom: number, hh: number, margin = 3): number =>
  Math.min(Math.max(yz, top + hh + margin), Math.max(top + hh + margin, bottom - hh - margin));
