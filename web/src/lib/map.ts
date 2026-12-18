// The MapLibre map: base layers, overlays, wind arrows. Imperative; React drives it from hooks.

import type { Feature, Point } from "geojson";
import maplibregl, { type GeoJSONSource, type LngLatLike, type Map as MapLibreMap } from "maplibre-gl";
import { latOf, lngOf, mercX, mercY, terrainAt, toNorm } from "./data";
import type { SlopeWindLayer } from "./layer";
import { reliefWanted, type Relief } from "./relief";
import { fieldCell, sampleField, type Field } from "./tiles";
import type { Grid, Manifest, Tile } from "./types";

const BASEMAP = (import.meta.env.VITE_BASEMAP as string | undefined) || "https://tiles.openfreemap.org/styles/positron";
const TOPO_TILES = ["a", "b", "c"].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`);
// Satellite: Esri World Imagery (Maxar and others; sub-metre in most of the Rockies, older in places).
const SAT_TILES = ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"];
// 3D relief: AWS Terrain Tiles (Mapzen's Terrarium PNGs; CDEM over Canada, SRTM elsewhere). Keyless. Fetched only
// while the terrain is on. z12 is ~25 m a pixel here, about as fine as the source DEM, so deeper tiles are overzoomed.
const DEM_TILES = ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"];
const DEM_MAXZOOM = 12;
/** Vertical exaggeration of the 3D relief. */
export const EXAGGERATION = 1.2;
/** Pitch the 3D button tilts to. */
const PITCH_3D = 60;

/** The base map under the wind colours. */
export type Base = "light" | "topo" | "satellite";
type LngLatBox = [[number, number], [number, number]];
/**
 * Where the map opens without a saved view (#map=… in the URL): Revelstoke – Jasper – Kananaskis (Rogers Pass,
 * Golden, Banff, Canmore), the first area. The data can cover much more (BC + Alberta); its bounds come from the
 * manifest (setDataBounds).
 */
const HOME: LngLatBox = [[-118.75, 50.45], [-114.6, 53.0]];
/** Where pins may go (pins/server.py BOUNDS, 0.28.1): BC + Alberta. The map always pans at least this far. */
const PIN_AREA: LngLatBox = [[-140.5, 47.5], [-108.5, 61.0]];
const LABEL_LAYERS = ["trails", "trail-names", "peak-dots", "peaks", "hut-dots", "huts"];
/** Station labels show from this zoom. */
export const STATION_LABEL_ZOOM = 10.5;

export function createMap(container: HTMLElement, wide: boolean): MapLibreMap {
  const map = new maplibregl.Map({
    container,
    style: BASEMAP,
    bounds: HOME,
    fitBoundsOptions: { padding: fitPadding(wide) },
    maxBounds: PIN_AREA,
    hash: "map",
    attributionControl: { compact: true },
    maxPitch: 70,
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
  map.addControl(new PitchControl(), "top-right");
  map.addControl(new FitAllControl(wide), "top-right");
  map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }), "top-right");
  map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
  map.on("error", (e) => console.warn(e.error || e));
  return map;
}

const fitPadding = (wide: boolean) => (wide ? { left: 320, right: 20, top: 20, bottom: 110 } : { left: 10, right: 10, top: 60, bottom: 130 });

/** The data's lng/lat box (the wind and terrain grid). */
export function dataBox(g: Grid): LngLatBox {
  return [[lngOf(g.xmin), latOf(g.ymin)], [lngOf(g.xmax), latOf(g.ymax)]];
}

/**
 * How far the map may pan: a quarter of the data's size past it (at least 2° of longitude and 1° of latitude),
 * and never less than the pin area.
 */
export function panBox(g: Grid): LngLatBox {
  const [[w, s], [e, n]] = dataBox(g);
  const px = Math.max(2, (e - w) / 4), py = Math.max(1, (n - s) / 4);
  return [
    [Math.max(-180, Math.min(PIN_AREA[0][0], w - px)), Math.max(-85, Math.min(PIN_AREA[0][1], s - py))],
    [Math.min(180, Math.max(PIN_AREA[1][0], e + px)), Math.min(85, Math.max(PIN_AREA[1][1], n + py))],
  ];
}

const fitAll = new WeakMap<MapLibreMap, LngLatBox>();
/** Limit panning to around the data and point the "whole area" button at it (once the manifest is in). */
export function setDataBounds(map: MapLibreMap, g: Grid): void {
  map.setMaxBounds(panBox(g));
  fitAll.set(map, dataBox(g));
}

/** A button that fits the whole data area in view. */
class FitAllControl implements maplibregl.IControl {
  private el: HTMLDivElement | null = null;
  constructor(private wide: boolean) {}

  onAdd(map: MapLibreMap): HTMLElement {
    const el = document.createElement("div");
    el.className = "maplibregl-ctrl maplibregl-ctrl-group fit-ctrl";
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = "⤢";
    b.title = "Show the whole map area";
    b.setAttribute("aria-label", "Show the whole map area");
    b.addEventListener("click", () => {
      const box = fitAll.get(map);
      if (box) map.fitBounds(box, { padding: fitPadding(this.wide), pitch: 0, bearing: 0, duration: 800 });
    });
    el.append(b);
    this.el = el;
    return el;
  }

  onRemove(): void {
    this.el?.remove();
    this.el = null;
  }
}

/** A "3D" button: tilts the map to look across the slopes, and back to flat. */
class PitchControl implements maplibregl.IControl {
  private el: HTMLDivElement | null = null;
  private map: MapLibreMap | null = null;
  private sync = () => {
    const b = this.el?.querySelector("button");
    if (b && this.map) b.setAttribute("aria-pressed", String(this.map.getPitch() >= 5));
  };

  onAdd(map: MapLibreMap): HTMLElement {
    this.map = map;
    const el = document.createElement("div");
    el.className = "maplibregl-ctrl maplibregl-ctrl-group pitch-ctrl";
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = "3D";
    b.title = "Tilt the map (3D terrain). Two fingers up/down, or right-drag, also tilts.";
    b.setAttribute("aria-label", "Toggle 3D tilt");
    b.addEventListener("click", () => map.easeTo({ pitch: map.getPitch() >= 5 ? 0 : PITCH_3D, duration: 800 }));
    el.append(b);
    this.el = el;
    map.on("pitchend", this.sync);
    this.sync();
    return el;
  }

  onRemove(): void {
    this.map?.off("pitchend", this.sync);
    this.el?.remove();
    this.el = this.map = null;
  }
}

/** Turn MapLibre's 3D terrain on or off for the setting and the current pitch (call on every pitch change). */
export function syncRelief(map: MapLibreMap, mode: Relief): void {
  if (!map.getSource("dem")) return;
  const on = !!map.getTerrain();
  const want = reliefWanted(mode, map.getPitch(), on);
  if (want !== on) map.setTerrain(want ? { source: "dem", exaggeration: EXAGGERATION } : null);
}

function arrowImage(): ImageData {
  const s = 48, c = document.createElement("canvas");
  c.width = c.height = s;
  const g = c.getContext("2d")!;
  g.fillStyle = "#000";
  g.beginPath();
  g.moveTo(24, 3); g.lineTo(37, 22); g.lineTo(28, 20); g.lineTo(28, 45);
  g.lineTo(20, 45); g.lineTo(20, 20); g.lineTo(11, 22); g.closePath();
  g.fill();
  return g.getImageData(0, 0, s, s);
}

/** Add the slope-wind layer and the overlays around it (once the style has loaded). */
export function addLayers(map: MapLibreMap, layer: SlopeWindLayer): void {
  if (map.getLayer(layer.id)) return;
  const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer(layer, firstSymbol);
  // Topo base: under the wind colours, over the light base map's fills.
  map.addSource("topo", {
    type: "raster", tiles: TOPO_TILES, tileSize: 256, maxzoom: 17,
    attribution: 'Topo: © <a href="https://opentopomap.org" target="_blank">OpenTopoMap</a> (CC-BY-SA), SRTM',
  });
  map.addLayer({ id: "topo", type: "raster", source: "topo", paint: { "raster-opacity": 0.9 } }, layer.id);
  map.addSource("satellite", {
    type: "raster", tiles: SAT_TILES, tileSize: 256, maxzoom: 18,
    attribution: 'Imagery: © <a href="https://www.esri.com" target="_blank">Esri</a>, Maxar, Earthstar Geographics, GIS User Community',
  });
  map.addLayer({ id: "satellite", type: "raster", source: "satellite", layout: { visibility: "none" } }, layer.id);
  // Elevation for the 3D relief (no layer uses it: tiles load only while the terrain is on).
  map.addSource("dem", {
    type: "raster-dem", tiles: DEM_TILES, tileSize: 256, encoding: "terrarium", maxzoom: DEM_MAXZOOM,
    attribution: 'Relief: <a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank">Mapzen Terrain Tiles</a> (AWS Open Data; CDEM © NRCan, SRTM)',
  });
  // Trails over the wind colours (they're what you navigate by), under the labels.
  map.addLayer({
    id: "trails", type: "line", source: "openmaptiles", "source-layer": "transportation", minzoom: 11,
    filter: ["in", ["get", "class"], ["literal", ["path", "track"]]],
    paint: {
      "line-color": "#5a2d0c", "line-width": ["interpolate", ["linear"], ["zoom"], 11, 0.8, 15, 2],
      "line-dasharray": [3, 2], "line-opacity": 0.85,
    },
  }, firstSymbol);
  map.addLayer({
    id: "trail-names", type: "symbol", source: "openmaptiles", "source-layer": "transportation_name", minzoom: 13,
    filter: ["in", ["get", "class"], ["literal", ["path", "track"]]],
    layout: { "symbol-placement": "line", "text-field": ["get", "name"], "text-font": ["Noto Sans Italic"], "text-size": 11 },
    paint: { "text-color": "#5a2d0c", "text-halo-color": "#fff", "text-halo-width": 1.5 },
  });
  map.addLayer({
    id: "peak-dots", type: "circle", source: "openmaptiles", "source-layer": "mountain_peak", minzoom: 8,
    filter: ["has", "name"],
    paint: { "circle-radius": 3, "circle-color": "#3b2b1a", "circle-stroke-color": "#fff", "circle-stroke-width": 1.2 },
  });
  map.addLayer({
    id: "peaks", type: "symbol", source: "openmaptiles", "source-layer": "mountain_peak", minzoom: 8,
    filter: ["has", "name"],
    layout: {
      "text-field": ["case", ["has", "ele"], ["concat", ["get", "name"], "\n", ["to-string", ["get", "ele"]], " m"], ["get", "name"]],
      "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 8, 10, 13, 12.5],
      "text-anchor": "top", "text-offset": [0, 0.4], "text-max-width": 8,
    },
    paint: { "text-color": "#2b1d10", "text-halo-color": "#fff", "text-halo-width": 1.6 },
  });
  const hut: maplibregl.FilterSpecification = ["in", ["get", "subclass"], ["literal", ["alpine_hut", "wilderness_hut", "shelter", "hut"]]];
  map.addLayer({
    id: "hut-dots", type: "circle", source: "openmaptiles", "source-layer": "poi", minzoom: 10, filter: hut,
    paint: { "circle-radius": 4, "circle-color": "#b5361d", "circle-stroke-color": "#fff", "circle-stroke-width": 1.5 },
  });
  map.addLayer({
    id: "huts", type: "symbol", source: "openmaptiles", "source-layer": "poi", minzoom: 11, filter: hut,
    layout: {
      "text-field": ["get", "name"], "text-font": ["Noto Sans Italic"], "text-size": 11.5,
      "text-anchor": "left", "text-offset": [0.7, 0],
    },
    paint: { "text-color": "#7a1f0d", "text-halo-color": "#fff", "text-halo-width": 1.6 },
  });
  map.addImage("wind-arrow", arrowImage(), { sdf: true });
  map.addSource("arrows", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer({
    id: "arrows", type: "symbol", source: "arrows",
    layout: {
      "icon-image": "wind-arrow", "icon-rotate": ["get", "rot"], "icon-rotation-alignment": "map",
      "icon-allow-overlap": true, "icon-ignore-placement": true,
      "icon-size": ["interpolate", ["linear"], ["get", "spd"], 0, 0.25, 30, 0.5, 80, 0.85, 120, 1.1],
    },
    paint: { "icon-color": "#111", "icon-halo-color": "#fff", "icon-halo-width": 1.2, "icon-opacity": 0.85 },
  });
}

/** Show the chosen base (topo or satellite over the light map), the label overlays and the wind arrows. */
export function applyBase(map: MapLibreMap, base: Base, labels: boolean, arrows: boolean): void {
  if (!map.getLayer("topo")) return;
  map.setLayoutProperty("topo", "visibility", base === "topo" ? "visible" : "none");
  if (map.getLayer("satellite")) map.setLayoutProperty("satellite", "visibility", base === "satellite" ? "visible" : "none");
  for (const id of LABEL_LAYERS) map.setLayoutProperty(id, "visibility", labels ? "visible" : "none");
  map.setLayoutProperty("arrows", "visibility", arrows ? "visible" : "none");
}

/** Arrow stride (in wind-grid cells) for a zoom: sparser when zoomed out. */
export const arrowStride = (z: number): number => (z < 7 ? 8 : z < 8 ? 5 : z < 9 ? 3 : z < 10 ? 2 : 1);

/** Wind arrows on the wind grid inside a lng/lat box (with a little margin). */
export function arrowFeatures(manifest: Manifest, wind: Field, windAt: (uv: readonly number[], elev: number) => [number, number],
  coarse: Tile | null, zoom: number, box: { west: number; south: number; east: number; north: number }): Feature<Point>[] {
  const g = manifest.grid;
  const own = wind.grid.nx === g.nx && wind.grid.ny === g.ny; // else the overview: sample it at the cell
  const stride = arrowStride(zoom);
  const dx = (g.xmax - g.xmin) / g.nx, dy = (g.ymax - g.ymin) / g.ny;
  const features: Feature<Point>[] = [];
  // only the rows and columns near the view (BC + Alberta is ~950 × 660 cells)
  const first = (k: number) => Math.max(0, Math.floor(k / stride) * stride) + Math.floor(stride / 2);
  const j0 = first((g.ymax - mercY(Math.min(85, box.north + 0.1))) / dy - 1), j1 = (g.ymax - mercY(Math.max(-85, box.south - 0.1))) / dy + 1;
  const i0 = first((mercX(box.west - 0.1) - g.xmin) / dx - 1), i1 = (mercX(box.east + 0.1) - g.xmin) / dx + 1;
  for (let j = j0; j < Math.min(g.ny, j1); j += stride) {
    const lat = latOf(g.ymax - (j + 0.5) * dy);
    if (lat < box.south - 0.1 || lat > box.north + 0.1) continue;
    for (let i = i0; i < Math.min(g.nx, i1); i += stride) {
      const lng = lngOf(g.xmin + (i + 0.5) * dx);
      if (lng < box.west - 0.1 || lng > box.east + 0.1) continue;
      const [nx, ny] = toNorm(lng, lat);
      const elev = coarse && manifest.terrain ? terrainAt(coarse, manifest.terrain.encoding, nx, ny).elev : 2000;
      const uv = own ? fieldCell(wind, i, j) : sampleField(wind, nx, ny);
      if (!uv) continue; // not loaded
      const [u, v] = windAt(Array.from(uv), elev).map((x) => x * 3.6);
      features.push({
        type: "Feature", geometry: { type: "Point", coordinates: [lng, lat] },
        properties: { rot: (Math.atan2(u, v) * 180) / Math.PI, spd: Math.hypot(u, v) },
      });
    }
  }
  return features;
}

export function setArrows(map: MapLibreMap, features: Feature[]): void {
  (map.getSource("arrows") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features });
}

/** Name of the nearest peak, hut or place label within 40 px of a point, or null. */
export function nearbyName(map: MapLibreMap, lngLat: LngLatLike): string | null {
  const p = map.project(lngLat);
  const layers = ["peaks", "huts", "label_village", "label_town", "label_other"].filter((id) => map.getLayer(id));
  const feats = map.queryRenderedFeatures([[p.x - 40, p.y - 40], [p.x + 40, p.y + 40]], { layers });
  let best: string | null = null, bd = Infinity;
  for (const f of feats) {
    const name = f.properties["name:en"] || f.properties.name;
    if (!name || f.geometry.type !== "Point") continue;
    const q2 = map.project(f.geometry.coordinates as [number, number]);
    const d = Math.hypot(q2.x - p.x, q2.y - p.y);
    if (d < bd) { bd = d; best = name; }
  }
  return best;
}
