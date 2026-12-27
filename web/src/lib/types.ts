// Shapes of what the ingest writes under /data, and of the values passed between modules.

import type { TileSpec } from "./tiles";

/** An EPSG:3857 rectangle split into nx × ny cells (metres). */
export interface Grid {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  nx: number;
  ny: number;
}

/** [x0, y0 (north), x1, y1] in MapLibre's normalized mercator units [0, 1]. */
export type NormBounds = [number, number, number, number];

export interface TerrainLevel {
  nx: number;
  ny: number;
  tile: number;
  cols: number;
  rows: number;
  minzoom: number;
  /** Which tiles exist (0.29; absent: all): base64 bitmap, bit r·cols + c, least significant bit first. Tiles with no DEM at all (ocean, outside Canada) aren't written. */
  have?: string;
}

export interface TerrainEncoding {
  elev_offset: number;
  elev_step: number;
  flat_deg?: number;
}

export interface TerrainMeta {
  grid: Grid;
  encoding: TerrainEncoding;
  levels: Record<string, TerrainLevel>;
  /** Level names, coarsest first. */
  order: string[];
  /** When the terrain was built (UTC): its version, for what is kept per pin (lib/pinterrain). */
  built?: string;
}

/**
 * [run key YYYYMMDDHH, lead hours]. A met entry at lead 0 is [run, 0, precipRun] when its precipitation is real;
 * [run, 0] means the precipitation for that step is MISSING (not zero).
 */
export type RunRef = [string, number] | [string, number, string];

export interface ModelMeta {
  label: string;
  hours: Record<string, RunRef>;
  met?: Record<string, RunRef>;
  cloud?: Record<string, RunRef>;
  gust?: Record<string, RunRef>;
  /** 1 when snow/{model}/{key}.bin exists for every wind hour. */
  snow?: number;
  // filled in by loadManifest()
  keys: string[];
  times: number[];
  metKeys: string[];
  metTimes: number[];
  /** False where a met step's precipitation is missing (lead 0 without a precip run). */
  metPrecipOk: boolean[];
  cloudKeys: string[];
  cloudTimes: number[];
  gustKeys: string[];
  gustTimes: number[];
}

export interface Manifest {
  updated: string;
  grid: Grid;
  series_block: number;
  wind_scale: number;
  snow_scale?: number;
  terrain: TerrainMeta | null;
  models: Record<string, ModelMeta>;
  /** Layout of the wind and snow tiles (0.28; absent: whole-grid files only). See lib/tiles. */
  tiles?: TileSpec;
}

export interface TileInfo {
  key: string;
  level: string;
  c: number;
  r: number;
  w: number;
  h: number;
  bounds: NormBounds;
}

export interface DecodedTile {
  rgba: Uint8Array;
  elev: Uint8Array;
  w: number;
  h: number;
  /** Some pixels have no DEM (drawn transparent). */
  nodata?: boolean;
}

export type Tile = TileInfo & DecodedTile;

/** Terrain at a point: downslope unit vector, slope (deg), elevation (m). */
export interface Terrain {
  de: number;
  dn: number;
  slope: number;
  elev: number;
}

/** Two stored frames around a time, and how far between them (0..1). */
export interface Bracket {
  a: string;
  b: string;
  f: number;
  run: RunRef;
}

/** Wind relative to a slope, km/h. */
export interface SlopeWind {
  u: number;
  v: number;
  speed: number;
  /** Direction the wind blows from, degrees. */
  from: number;
  /** + uphill, − downhill. */
  up: number;
  /** + from your left as you face uphill. */
  cross: number;
}

export interface WindSeries {
  times: number[];
  u10: number[];
  v10: number[];
  u700: number[];
  v700: number[];
}

export interface MetSeries {
  times: number[];
  /** Model ground height, m. */
  hgt: number;
  t2: number[];
  t700: number[];
  z700: number[];
  /** mm/h. */
  prate: number[];
  /** False at a step whose precipitation is missing (not zero). */
  precipOk?: boolean[];
}

export interface CloudSeries {
  times: number[];
  total: (number | null)[] | null;
  low: (number | null)[] | null;
  mid: (number | null)[] | null;
  high: (number | null)[] | null;
}

/** Weather at a point and time, as shown in labels. */
export interface PointWx {
  temp: number;
  fzl: number | null;
  inversion: boolean | null;
  below: boolean | null;
  prate: number | null;
  snowFrac: number;
  rain24: number;
  snow24: number;
  covered: boolean;
  cloud: number | null;
  clow: number | null;
  cmid: number | null;
  chigh: number | null;
}

export interface Station {
  id: string;
  name: string;
  lat: number;
  lng: number;
  elev: number | null;
  network: string;
  src?: string;
  url?: string;
  /** Anemometer height (m), where the feed gives it (readings are moved to 10 m for training and the nowcast). */
  sensor_m?: number;
  times: number[];
  spd: (number | null)[];
  gust: (number | null)[];
  dir: (number | null)[];
  temp?: (number | null)[];
  hs?: (number | null)[];
  /**
   * mm in the hour ending at the time, on the hour only (null between, at stations that report every 15 min).
   * Null = no reading, never 0. Small negatives (down to -2 mm) are gauge noise, published as reported:
   * keep them in any sum (dropping them biases the total up). Absent on a station carried over from an older pass.
   */
  pcp?: (number | null)[];
  /** Snow water equivalent (mm of water in the snowpack, a snow pillow): a level, not an hourly amount. Absent as pcp. */
  swe?: (number | null)[];
  /** The precipitation gauge reads rainfall only and under-reads snow: a 0 in winter means "no rain", not "dry". */
  rain_only?: boolean;
}

export interface StationsFile {
  updated: string;
  stations: Station[];
  /** Partner stations with no wind sensor (spd, gust and dir all null). Never in `stations`; add them when listing every station. */
  no_wind?: Station[];
}

export interface Pin {
  id: string;
  name: string;
  lat: number;
  lng: number;
  /** Wind directions (from) it works in, and the ones it is really good in (the shared pins only). */
  acceptable?: import("./provisional").Dir[] | null;
  preferred?: import("./provisional").Dir[] | null;
  description?: string;
  /** Id of the weather station that stands for it, picked by hand: the pin uses that station's own fits (lib/calib pinFitUse). */
  station?: string | null;
}

/** Everything the slope cursor shows. */
export interface GlyphInfo {
  slope: number;
  elev: number;
  flat: boolean;
  /** Downhill direction, degrees. */
  aspect: number;
  wind: SlopeWind | null;
  wx?: PointWx | null;
}

export type VariantKey = "10m" | "wn" | "blend" | "700" | "fit";
export interface WindVariant {
  speed: number[];
  from: number[];
  up: number[];
  cross: number[];
  gust?: (number | null)[];
}

/** One line in the point chart: a model or a station, with whichever fields it has. */
export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  times: number[];
  /** Not a model (e.g. the gap-flow estimate): drawn, but left out of the model range and agreement. */
  extra?: boolean;
  /** Line style: "dash" for an estimate drawn dashed (gap flow). */
  dash?: boolean;
  /** Models only: the wind at `times` at every level and correction, for the chart's corrections view. */
  variants?: Partial<Record<VariantKey, WindVariant>>;
  /** Models only: the raw [u10, v10, u700, v700] (m/s) at `times`, for the point view's step-by-step corrections. */
  uv?: number[][];
  /** Stations only (0.38): this model's fit corrected by the station's latest reading; see lib/pipeline.ts. */
  now?: import("./pipeline").Nowcast;
  /** Stations only: why this model's latest-reading correction was refused (an iced-looking reading). */
  nowWhy?: string;
  up?: number[];
  cross?: number[];
  speed?: number[];
  from?: number[];
  /** Gusts at `times`, km/h (models: their 10 m gust diagnostic; stations: measured). */
  gust?: (number | null)[];
  /** Models only: no fit was made for it yet, so its wind is raw (lib/spread notCounted). */
  unfitted?: boolean;
  /** Set by lib/spread counting in place of `gust`: gusts this model has that don't count. */
  uncountedGust?: (number | null)[];
  /** Models only: gust ÷ 10 m mean wind at `times`. */
  gf?: (number | null)[];
  /** The model's own gust at each step, uncorrected, km/h. */
  gust0?: (number | null)[];
  // weather
  wtimes?: number[];
  temp?: (number | null)[];
  fzl?: number[];
  ptimes?: number[];
  precip?: number[];
  prain?: number[];
  psnow?: number[];
  /** Models only: modelled precipitation for the last 24/48/72 h and next 24 h from the real now (lib/met). */
  psum?: import("./met").PrecipSummary;
  // cloud
  ctimes?: number[];
  cloud?: (number | null)[] | null;
  clow?: (number | null)[] | null;
  cmid?: (number | null)[] | null;
  chigh?: (number | null)[] | null;
}
