// The MapLibre map: base layers, overlays, wind arrows. Imperative; React drives it from hooks.

import type { Feature, Point } from "geojson";
import maplibregl, { type GeoJSONSource, type LngLatLike, type Map as MapLibreMap } from "maplibre-gl";
import { latOf, lngOf, terrainAt, toNorm } from "./data";
import type { SlopeWindLayer } from "./layer";
import type { Manifest, Tile } from "./types";

const BASEMAP = (import.meta.env.VITE_BASEMAP as string | undefined) || "https://tiles.openfreemap.org/styles/positron";
const TOPO_TILES = ["a", "b", "c"].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`);
// Satellite: Esri World Imagery (Maxar and others; sub-metre in most of the Rockies, older in places).
const SAT_TILES = ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"];

/** The base map under the wind colours. */
export type Base = "light" | "topo" | "satellite";
const AREA: [[number, number], [number, number]] = [[-118.75, 50.45], [-114.6, 53.0]]; // Revelstoke - Jasper - Kananaskis
const LABEL_LAYERS = ["trails", "trail-names", "peak-dots", "peaks", "hut-dots", "huts"];
/** Station labels show from this zoom. */
export const STATION_LABEL_ZOOM = 10.5;

export function createMap(container: HTMLElement, wide: boolean): MapLibreMap {
  const map = new maplibregl.Map({
    container,
    style: BASEMAP,
    bounds: AREA,
    fitBoundsOptions: { padding: wide ? { left: 320, right: 20, top: 20, bottom: 110 } : { left: 10, right: 10, top: 60, bottom: 130 } },
    maxBounds: [[-121.5, 49.5], [-112.5, 54.0]],
    hash: "map",
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), "top-right");
  map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }), "top-right");
  map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
  map.on("error", (e) => console.warn(e.error || e));
  return map;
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
      "icon-size": ["interpolate", ["linear"], ["get", "spd"], 0, 0.25, 30, 0.5, 80, 0.85],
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
export function arrowFeatures(manifest: Manifest, wind: Float32Array, windAt: (uv: readonly number[], elev: number) => [number, number],
  coarse: Tile | null, zoom: number, box: { west: number; south: number; east: number; north: number }): Feature<Point>[] {
  const g = manifest.grid;
  const stride = arrowStride(zoom);
  const dx = (g.xmax - g.xmin) / g.nx, dy = (g.ymax - g.ymin) / g.ny;
  const features: Feature<Point>[] = [];
  for (let j = Math.floor(stride / 2); j < g.ny; j += stride) {
    const lat = latOf(g.ymax - (j + 0.5) * dy);
    if (lat < box.south - 0.1 || lat > box.north + 0.1) continue;
    for (let i = Math.floor(stride / 2); i < g.nx; i += stride) {
      const lng = lngOf(g.xmin + (i + 0.5) * dx);
      if (lng < box.west - 0.1 || lng > box.east + 0.1) continue;
      const [nx, ny] = toNorm(lng, lat);
      const elev = coarse && manifest.terrain ? terrainAt(coarse, manifest.terrain.encoding, nx, ny).elev : 2000;
      const i4 = (j * g.nx + i) * 4;
      const [u, v] = windAt(Array.from(wind.subarray(i4, i4 + 4)), elev).map((x) => x * 3.6);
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
