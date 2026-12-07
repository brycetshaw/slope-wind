import maplibregl from "maplibre-gl";
import { CLOUD_PANELS, renderChart, WEATHER_PANELS, WIND_PANELS } from "./lib/chart";
import { accumulate, atTime, pointWeather, snowFraction, totals, weatherText } from "./lib/met";
import {
  cloudSeriesAt, metSeriesAt,
  HOUR, blendWeight, compass, keyToMs, loadManifest, loadTile, normBounds, prefetch, sampleFrame, seriesAt,
  slopeWind, terrainAt, terrainPoint, tileInfo, windAt,
} from "./lib/data";
import { glyphMarkerEl, glyphSvg } from "./lib/glyph";
import { SlopeWindLayer } from "./lib/layer";
import { fmtObsWind, loadStations, obsAt, stationMarkerEl, stationSeries } from "./lib/stations";

const TZ = "America/Edmonton";
const BASEMAP = import.meta.env.VITE_BASEMAP || "https://tiles.openfreemap.org/styles/positron";
const TOPO_TILES = ["a", "b", "c"].map((s) => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`);
const AREA = [[-118.75, 50.45], [-114.6, 53.0]]; // Revelstoke - Jasper - Kananaskis
const MAX_TILES = 40;
const BLEND = [1600, 2600];
// Chart series colours: validated categorical slots 1-3 (dark mode), fixed per model.
const MODEL_COLORS = { hrdps: "#338ced", rrfs: "#e76624", gdps: "#00a888" };
const R = 6378137;

const $ = (id) => document.getElementById(id);
const fmtTime = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const fmtTick = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const hourOf = (t) => +new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(t);
const fmtRun = (k) => `${k.slice(6, 8)}/${k.slice(4, 6)} ${k.slice(8, 10)}Z`;
const signed = (v) => `${v > 0 ? "+" : ""}${Math.round(v)}`;
const toNorm = (lng, lat) => [
  (lng + 180) / 360,
  (Math.PI * R - R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / (2 * Math.PI * R),
];
const facing = (t) => (t.slope < 2 ? "flat" : `${compass((Math.atan2(t.de, t.dn) * 180) / Math.PI)}-facing`);

// ------------------------------------------------------------------ state (mirrored in the URL query)
const q = new URLSearchParams(location.search);
const num = (k, d) => (q.has(k) && !Number.isNaN(+q.get(k)) ? +q.get(k) : d);
const state = {
  a: q.get("m") || "rrfs",
  b: q.get("b") || "hrdps",
  compare: ["off", "swipe", "diff"].includes(q.get("cmp")) ? q.get("cmp") : "off",
  level: [0, 1, 2].includes(num("lv", 2)) ? num("lv", 2) : 2,
  comp: num("comp", 0) === 1 ? 1 : 0,
  arrows: q.get("arr") === "1",
  stations: q.get("st") !== "0",
  chartView: ["weather", "cloud"].includes(q.get("cv")) ? q.get("cv") : "wind",
  base: q.get("base") === "light" ? "light" : "topo",
  labels: q.get("lbl") !== "0",
  filter: q.get("f") !== "0",
  smin: num("smin", 15), smax: num("smax", 35),
  slmin: num("slmin", 5), slmax: num("slmax", 25),
  maxOff: num("off", 60),
  flatDeg: num("flat", 4),
  opacity: num("op", 0.75),
  scale: num("sc", 40),
  t: q.has("t") ? Date.parse(q.get("t")) : NaN,
};

function saveUrl() {
  const p = new URLSearchParams({
    m: state.a, cmp: state.compare, lv: state.level, comp: state.comp, arr: state.arrows ? 1 : 0, st: state.stations ? 1 : 0, cv: state.chartView,
    base: state.base, lbl: state.labels ? 1 : 0, f: state.filter ? 1 : 0,
    smin: state.smin, smax: state.smax, slmin: state.slmin, slmax: state.slmax, off: state.maxOff,
    flat: state.flatDeg, op: state.opacity, sc: state.scale,
  });
  if (state.compare !== "off") p.set("b", state.b);
  if (Number.isFinite(state.t)) p.set("t", new Date(state.t).toISOString().slice(0, 13) + ":00Z");
  history.replaceState(history.state, "", `?${p}${location.hash}`);
}

function toast(msg, ms = 5000) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.h);
  if (ms) toast.h = setTimeout(() => (t.hidden = true), ms);
}

// ------------------------------------------------------------------ map
let manifest = null;
let lastA = null; // current wind frame of model A: {data, ...}
const layer = new SlopeWindLayer();
const wide = innerWidth > 700;
const map = new maplibregl.Map({
  container: "map",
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

function arrowImage() {
  const s = 48, c = document.createElement("canvas");
  c.width = c.height = s;
  const g = c.getContext("2d");
  g.fillStyle = "#000";
  g.beginPath();
  g.moveTo(24, 3); g.lineTo(37, 22); g.lineTo(28, 20); g.lineTo(28, 45);
  g.lineTo(20, 45); g.lineTo(20, 20); g.lineTo(11, 22); g.closePath();
  g.fill();
  return g.getImageData(0, 0, s, s);
}

function addLayers() {
  if (map.getLayer(layer.id)) return;
  const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer(layer, firstSymbol);
  // Topo base: under the wind colours, over the light base map's fills.
  map.addSource("topo", {
    type: "raster", tiles: TOPO_TILES, tileSize: 256, maxzoom: 17,
    attribution: 'Topo: © <a href="https://opentopomap.org" target="_blank">OpenTopoMap</a> (CC-BY-SA), SRTM',
  });
  map.addLayer({ id: "topo", type: "raster", source: "topo", paint: { "raster-opacity": 0.9 } }, layer.id);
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
  const hut = ["in", ["get", "subclass"], ["literal", ["alpine_hut", "wilderness_hut", "shelter", "hut"]]];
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
  applyBase();
}

function applyBase() {
  if (!map.getLayer("topo")) return;
  map.setLayoutProperty("topo", "visibility", state.base === "topo" ? "visible" : "none");
  for (const id of ["trails", "trail-names", "peak-dots", "peaks", "hut-dots", "huts"]) {
    map.setLayoutProperty(id, "visibility", state.labels ? "visible" : "none");
  }
  map.setLayoutProperty("arrows", "visibility", state.arrows ? "visible" : "none");
}

// ------------------------------------------------------------------ terrain pyramid
const loaded = new Map(); // tile key -> {handle, data, used, rank, loading}
let coarseData = null;

function pushTiles() {
  const list = [...loaded.values()].filter((v) => v.handle).sort((a, b) => a.rank - b.rank).map((v) => v.handle);
  layer.setTiles(list);
}

function tilesInView(meta, level) {
  const L = meta.levels[level];
  const g = meta.grid;
  const b = map.getBounds();
  const mx = (lon) => (R * lon * Math.PI) / 180;
  const my = (lat) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const px = (L.tile * (g.xmax - g.xmin)) / L.nx, py = (L.tile * (g.ymax - g.ymin)) / L.ny;
  const c0 = Math.max(0, Math.floor((mx(b.getWest()) - g.xmin) / px));
  const c1 = Math.min(L.cols - 1, Math.floor((mx(b.getEast()) - g.xmin) / px));
  const r0 = Math.max(0, Math.floor((g.ymax - my(b.getNorth())) / py));
  const r1 = Math.min(L.rows - 1, Math.floor((g.ymax - my(b.getSouth())) / py));
  const out = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(tileInfo(meta, level, c, r));
  return out;
}

async function updateTerrain() {
  const meta = manifest?.terrain;
  if (!meta || !layer.gl) return;
  const z = map.getZoom();
  const now = performance.now();
  const jobs = [];
  meta.order.forEach((level, rank) => {
    const L = meta.levels[level];
    if (rank > 0 && z < L.minzoom) return;
    const infos = rank === 0 ? [tileInfo(meta, level, 0, 0)] : tilesInView(meta, level);
    for (const info of infos) {
      const have = loaded.get(info.key);
      if (have) { have.used = now; continue; }
      const entry = { used: now, rank, loading: true };
      loaded.set(info.key, entry);
      jobs.push(loadTile(meta, info).then((t) => {
        if (loaded.get(info.key) !== entry) return;
        entry.handle = layer.addTile(t, rank);
        entry.data = t;
        entry.loading = false;
        if (rank === 0) { coarseData = t; updateArrows(); }
        pushTiles();
      }).catch((e) => {
        loaded.delete(info.key);
        if (rank === 0) toast(`Terrain failed to load: ${e.message}`, 0);
      }));
    }
  });
  // evict least recently used (never the overview, never what's in view now)
  const evictable = [...loaded.entries()].filter(([, v]) => v.handle && v.rank > 0 && v.used < now)
    .sort((x, y) => x[1].used - y[1].used);
  let count = [...loaded.values()].filter((v) => v.handle && v.rank > 0).length;
  while (count > MAX_TILES && evictable.length) {
    const [k, v] = evictable.shift();
    layer.dropTile(v.handle);
    loaded.delete(k);
    count--;
  }
  pushTiles();
  await Promise.all(jobs);
}

// ------------------------------------------------------------------ time
let times = []; // hourly ms covering every model
function buildTimes() {
  const all = Object.values(manifest.models).flatMap((m) => m.times);
  if (!all.length) { times = []; return; }
  const t0 = Math.min(...all), t1 = Math.max(...all);
  times = [];
  for (let t = t0; t <= t1; t += HOUR) times.push(t);
  const s = $("time");
  s.min = 0;
  s.max = times.length - 1;
  const now = Math.floor(Date.now() / HOUR) * HOUR;
  if (!Number.isFinite(state.t) || state.t < t0 || state.t > t1) state.t = Math.min(t1, Math.max(t0, now));
  s.value = Math.round((state.t - t0) / HOUR);
  const ticks = $("ticks");
  ticks.replaceChildren();
  const span = t1 - t0 || 1;
  for (const t of times) {
    if (hourOf(t) !== 0) continue;
    const el = document.createElement("span");
    el.style.left = `${((t - t0) / span) * 100}%`;
    el.textContent = fmtTick.format(t);
    ticks.appendChild(el);
  }
  if (now >= t0 && now <= t1) {
    const el = document.createElement("span");
    el.className = "now";
    el.style.left = `${((now - t0) / span) * 100}%`;
    el.textContent = "▲";
    ticks.appendChild(el);
  }
}

function setTime(t) {
  if (!times.length) return;
  state.t = Math.min(times[times.length - 1], Math.max(times[0], t));
  $("time").value = Math.round((state.t - times[0]) / HOUR);
  refreshWind();
  chartApi?.setCurrent(state.t);
  saveUrl();
}

// ------------------------------------------------------------------ wind
let seq = 0;
let prefetchCtl = null;

function describe(model, br) {
  const label = manifest.models[model]?.label || model;
  if (!br) return `${label}: no data at this time`;
  const [run, lead] = br.run;
  return `${label} · run ${fmtRun(run)} +${lead + Math.round(br.f * ((keyToMs(br.b) - keyToMs(br.a)) / HOUR))} h${br.f ? " (interpolated)" : ""}`;
}

async function refreshWind() {
  if (!manifest || !layer.gl) return;
  const my = ++seq;
  $("timeLabel").textContent = fmtTime.format(state.t);
  const needB = state.compare !== "off" && state.b !== state.a;
  const [A, B] = await Promise.all([
    windAt(manifest, state.a, state.t).catch(() => null),
    needB ? windAt(manifest, state.b, state.t).catch(() => null) : null,
  ]);
  if (my !== seq) return;
  lastA = A;
  layer.setWind(manifest.grid, A?.data || null, B?.data || null);
  const st = $("status");
  let txt = describe(state.a, A);
  if (needB) txt += `  vs  ${describe(state.b, B)}`;
  st.textContent = txt;
  st.className = !A || (needB && !B) ? "warn" : "";
  const sw = $("swipe");
  sw.querySelector(".a").textContent = `◀ ${manifest.models[state.a]?.label || ""}`;
  sw.querySelector(".b").textContent = `${manifest.models[state.b]?.label || ""} ▶`;
  updateArrows();
  updatePins();
  updateStations();
  updatePointNow();
}

// ------------------------------------------------------------------ weather stations (observed)
let stationData = null;
const stationMarkers = new Map(); // id -> {marker, el}

async function refreshStations() {
  try { stationData = await loadStations(); } catch { return; }
  for (const st of stationData.stations) {
    const m = stationMarkers.get(st.id);
    if (m) { m.st = st; continue; }
    const el = stationMarkerEl(st, (s) => showPoint(new maplibregl.LngLat(s.lng, s.lat), null, stationMarkers.get(s.id).st));
    const marker = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([st.lng, st.lat]);
    stationMarkers.set(st.id, { marker, el, st });
  }
  updateStations();
  if (point?.station) showPoint(point.lngLat, point.pin, stationMarkers.get(point.station.id)?.st);
}

const fmtAgo = (ms) => { const h = ms / HOUR; return h < 1.5 ? "now" : h < 48 ? `${Math.round(h)} h earlier` : `${Math.round(h / 24)} d earlier`; };

/** Snow-height change (cm) over the `hours` before report i, from the nearest earlier report. */
function hsChange(st, i, hours) {
  if (st.hs?.[i] == null) return null;
  const target = st.times[i] - hours * HOUR;
  for (let j = i; j >= 0; j--) {
    if (st.times[j] <= target + 1.5 * HOUR) {
      if (st.hs[j] == null || st.times[j] < target - 3 * HOUR) return null;
      const d = st.hs[i] - st.hs[j];
      return d > 80 || d < -40 ? null : d; // larger changes are sensor glitches
    }
  }
  return null;
}

function renderStationList() {
  const ul = $("stationList");
  if (!stationData) { ul.replaceChildren(); $("stationHint").textContent = "Loading stations…"; return; }
  const qtxt = $("stationFilter").value.trim().toLowerCase();
  const t = Number.isFinite(state.t) ? state.t : Date.now();
  const c = map.getCenter();
  const dist = (st) => Math.hypot((st.lat - c.lat) * 111, (st.lng - c.lng) * 111 * Math.cos((c.lat * Math.PI) / 180));
  const list = stationData.stations
    .filter((st) => !qtxt || `${st.name} ${st.network}`.toLowerCase().includes(qtxt))
    .sort((a, b) => dist(a) - dist(b));
  $("stationHint").textContent = `${list.length} stations, nearest to the map centre first. Observations for the selected time; updated ${fmtTime.format(Date.parse(stationData.updated)).replace(/\.$/, "")}.`;
  ul.replaceChildren();
  for (const st of list) {
    const o = obsAt(st, t);
    const li = document.createElement("li");
    li.tabIndex = 0;
    const name = document.createElement("span"); name.className = "pin-name"; name.textContent = st.name;
    const wind = document.createElement("span"); wind.className = "pin-wind";
    const sub = document.createElement("div"); sub.className = "pin-sub";
    if (o) {
      const i = o.i;
      if (st.spd[i] != null) {
        const b = document.createElement("b");
        b.textContent = `${Math.round(st.spd[i])}`;
        wind.append(b, ` km/h${st.dir[i] != null ? ` ${compass(st.dir[i])}` : ""}`);
        if (st.gust[i] != null) wind.append(`, gust ${Math.round(st.gust[i])}`);
      } else {
        wind.textContent = "no wind sensor";
        wind.classList.add("muted");
      }
      const bits = [];
      if (st.temp?.[i] != null) bits.push(`${st.temp[i].toFixed(1)} °C`);
      if (st.hs?.[i] != null) bits.push(`snow ${Math.round(st.hs[i])} cm`);
      const d24 = hsChange(st, i, 24);
      if (d24 != null && Math.abs(d24) >= 1) bits.push(`${d24 > 0 ? "+" : ""}${Math.round(d24)} cm in 24 h`);
      const w = document.createElement("span");
      w.textContent = bits.join(" · ");
      sub.append(w);
      if (o.stale) {
        const age = document.createElement("span");
        age.className = "age";
        age.textContent = `latest report, ${fmtAgo(o.stale)}`;
        sub.append(age);
      }
    } else {
      wind.textContent = "no report";
    }
    const meta = document.createElement("span");
    meta.textContent = `${st.elev} m · ${st.network}`;
    if (st.url) {
      const a = document.createElement("a");
      a.href = st.url; a.target = "_blank"; a.rel = "noopener"; a.textContent = "source";
      a.onclick = (e) => e.stopPropagation();
      meta.append(" · ", a);
    }
    sub.append(meta);
    const go = () => {
      map.flyTo({ center: [st.lng, st.lat], zoom: Math.max(map.getZoom(), 12) });
      showPoint(new maplibregl.LngLat(st.lng, st.lat), null, st);
      if (!wide) setCollapsed(true);
    };
    li.onclick = go;
    li.onkeydown = (e) => { if (e.key === "Enter") go(); };
    li.append(name, wind, sub);
    ul.appendChild(li);
  }
}

function updateStations() {
  if (!$("stationsTab").hidden) renderStationList();
  for (const { marker, el, st } of stationMarkers.values()) {
    if (!state.stations) { marker.remove(); continue; }
    if (!marker._map) marker.addTo(map);
    el.update(Number.isFinite(state.t) ? state.t : Date.now(), map.getBearing());
  }
  map.getContainer().classList.toggle("st-labels", map.getZoom() >= 10.5);
}

function startPrefetch() {
  prefetchCtl?.abort();
  prefetchCtl = new AbortController();
  prefetch(manifest, state.a, state.t, prefetchCtl.signal);
  if (state.compare !== "off") prefetch(manifest, state.b, state.t, prefetchCtl.signal);
}

/** Wind at a point now (model A, current time and level), or null. */
function windHere(nx, ny, t) {
  if (!lastA || !manifest) return null;
  const uv = sampleFrame(manifest.grid, lastA.data, nx, ny);
  return slopeWind(uv, blendWeight(state.level, t?.elev ?? 2000, BLEND), t);
}

// ------------------------------------------------------------------ weather at a point (model A)
const metCache = new Map(); // `${updated}|${model}|${nx},${ny}` -> Promise<met series | null>

function metFor(model, nx, ny) {
  const k = `${manifest.updated}|${model}|${nx.toFixed(7)},${ny.toFixed(7)}`;
  if (!metCache.has(k)) {
    if (metCache.size > 300) metCache.delete(metCache.keys().next().value);
    metCache.set(k, metSeriesAt(manifest, model, nx, ny).catch(() => null));
  }
  return metCache.get(k);
}

const cloudCache = new Map(); // same keys -> Promise<cloud series | null>
function cloudFor(model, nx, ny) {
  const k = `${manifest.updated}|${model}|${nx.toFixed(7)},${ny.toFixed(7)}`;
  if (!cloudCache.has(k)) {
    if (cloudCache.size > 300) cloudCache.delete(cloudCache.keys().next().value);
    cloudCache.set(k, cloudSeriesAt(manifest, model, nx, ny).catch(() => null));
  }
  return cloudCache.get(k);
}

/** {temp, fzl, inversion, prate, snowNow, rain24, snow24, covered, cloud, clow, cmid, chigh} at state.t for model A, or null. */
async function weatherHere(nx, ny, elev) {
  if (!manifest) return null;
  const [met, cl] = await Promise.all([metFor(state.a, nx, ny), cloudFor(state.a, nx, ny)]);
  if (!met) return null;
  const at = (k) => (cl?.[k] ? atTime(cl.times, cl[k], state.t) : null);
  const cloud = { cloud: at("total"), clow: at("low"), cmid: at("mid"), chigh: at("high") };
  const w = pointWeather(met, elev);
  const t = state.t;
  const temp = atTime(w.times, w.temp, t);
  if (temp == null) return null;
  const tot = totals(w, t, 24);
  return {
    temp, fzl: atTime(w.times, w.fzl, t), inversion: atTime(w.times, w.inversion, t), below: atTime(w.times, w.below, t),
    prate: atTime(w.times, w.prate, t), snowFrac: snowFraction(temp),
    rain24: tot.rain, snow24: tot.snow, covered: tot.covered, ...cloud,
  };
}

// ------------------------------------------------------------------ wind arrows
function updateArrows() {
  const src = map.getSource("arrows");
  if (!src) return;
  if (!state.arrows || !lastA || !manifest) { src.setData({ type: "FeatureCollection", features: [] }); return; }
  const g = manifest.grid;
  const z = map.getZoom();
  const stride = z < 7 ? 8 : z < 8 ? 5 : z < 9 ? 3 : z < 10 ? 2 : 1;
  const b = map.getBounds();
  const dx = (g.xmax - g.xmin) / g.nx, dy = (g.ymax - g.ymin) / g.ny;
  const features = [];
  for (let j = Math.floor(stride / 2); j < g.ny; j += stride) {
    const Y = g.ymax - (j + 0.5) * dy;
    const lat = (Math.atan(Math.sinh(Y / R)) * 180) / Math.PI;
    if (lat < b.getSouth() - 0.1 || lat > b.getNorth() + 0.1) continue;
    for (let i = Math.floor(stride / 2); i < g.nx; i += stride) {
      const X = g.xmin + (i + 0.5) * dx;
      const lng = (X / R) * 180 / Math.PI;
      if (lng < b.getWest() - 0.1 || lng > b.getEast() + 0.1) continue;
      const [nx, ny] = toNorm(lng, lat);
      const elev = coarseData ? terrainAt(coarseData, manifest.terrain.encoding, nx, ny).elev : 2000;
      const k = (j * g.nx + i) * 4, d = lastA.data;
      const w = blendWeight(state.level, elev, BLEND);
      const u = (d[k] * (1 - w) + d[k + 2] * w) * 3.6, v = (d[k + 1] * (1 - w) + d[k + 3] * w) * 3.6;
      features.push({
        type: "Feature", geometry: { type: "Point", coordinates: [lng, lat] },
        properties: { rot: (Math.atan2(u, v) * 180) / Math.PI, spd: Math.hypot(u, v) },
      });
    }
  }
  src.setData({ type: "FeatureCollection", features });
}

// ------------------------------------------------------------------ pins
// Shared by everyone: stored by the pins API (/api/pins), refreshed every minute.
// Pins saved by older versions in this browser (localStorage, ?pins= links) are kept
// aside as "local" until the user adds them to the shared list.
const API = "api/pins";
const LOCAL_KEY = "slopewind.pins";
let pins = [];
let pinsOk = true;
let localPins = [];
try { localPins = JSON.parse(localStorage.getItem(LOCAL_KEY) || "[]").filter((p) => p && p.name && Number.isFinite(p.lat)); } catch { localPins = []; }
const saveLocal = () => {
  if (localPins.length) localStorage.setItem(LOCAL_KEY, JSON.stringify(localPins.map(({ id, name, lng, lat }) => ({ id, name, lng, lat }))));
  else localStorage.removeItem(LOCAL_KEY);
};
const pinTerrain = new Map(); // id -> Promise<terrain>
const markers = new Map();    // id -> {marker, el}

async function api(method, path = "", body) {
  const r = await fetch(API + path, {
    method, cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `The pin server said ${r.status}.`);
  return data;
}

async function loadPins() {
  try {
    const list = await api("GET");
    pinsOk = true;
    const same = list.length === pins.length && list.every((p, i) => p.id === pins[i].id && p.name === pins[i].name);
    pins = list;
    if (point?.pin) {
      point.pin = pins.find((p) => p.id === point.pin.id) || null;
      $("ptTitle").textContent = point.pin ? point.pin.name : $("ptTitle").textContent;
      $("pinForm").hidden = !!point.pin;
    }
    if (!same) renderPins();
  } catch {
    if (pinsOk) { pinsOk = false; renderPins(); }
  }
}

async function addPin(name, lng, lat) {
  const p = await api("POST", "", { name: name.trim().slice(0, 60), lat, lng });
  if (!pins.some((x) => x.id === p.id)) pins.push(p);
  renderPins();
  return p;
}

async function uploadLocal() {
  const btn = $("uploadLocal");
  btn.disabled = true;
  let n = 0;
  try {
    for (const p of [...localPins]) {
      await addPin(p.name, p.lng, p.lat);
      localPins = localPins.filter((x) => x !== p);
      saveLocal();
      n++;
    }
    toast(`Added ${n} pin${n === 1 ? "" : "s"} to the shared list.`);
  } catch (e) {
    toast(`${n ? `Added ${n}, then: ` : ""}${e.message}`);
  }
  btn.disabled = false;
  renderPins();
}

function terrainFor(p) {
  if (!pinTerrain.has(p.id) && manifest?.terrain) {
    const [nx, ny] = toNorm(p.lng, p.lat);
    pinTerrain.set(p.id, terrainPoint(manifest.terrain, nx, ny).catch(() => null));
  }
  return pinTerrain.get(p.id) || Promise.resolve(null);
}

function flyToPin(p) {
  map.flyTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 13) });
  showPoint(new maplibregl.LngLat(p.lng, p.lat), p);
  if (!wide) setCollapsed(true);
}

function renderPins() {
  $("pinCount").textContent = pins.length ? `(${pins.length})` : "";
  for (const [id, m] of markers) if (!pins.find((p) => p.id === id)) { m.marker.remove(); markers.delete(id); }
  for (const p of pins) {
    if (markers.has(p.id)) continue;
    const el = glyphMarkerEl("pin", p.name);
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const cur = pins.find((x) => x.id === p.id);
      if (cur) flyToPin(cur);
    });
    const marker = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([p.lng, p.lat]).addTo(map);
    markers.set(p.id, { marker, el });
  }
  const ul = $("pinList");
  ul.replaceChildren();
  $("pinHint").hidden = pins.length > 0;
  $("pinError").hidden = pinsOk;
  $("localPins").hidden = localPins.length === 0;
  $("localCount").textContent = `${localPins.length} pin${localPins.length === 1 ? " is" : "s are"}`;
  for (const p of pins) {
    const li = document.createElement("li");
    li.tabIndex = 0;
    li.dataset.id = p.id;
    const name = document.createElement("span"); name.className = "pin-name"; name.textContent = p.name;
    const wind = document.createElement("span"); wind.className = "pin-wind"; wind.textContent = "–";
    const sub = document.createElement("div"); sub.className = "pin-sub";
    const tools = document.createElement("span"); tools.className = "pin-tools";
    const ren = document.createElement("button"); ren.textContent = "✎"; ren.title = "Rename (for everyone)";
    const del = document.createElement("button"); del.textContent = "✕"; del.title = "Delete (for everyone)";
    tools.append(ren, del);
    ren.onclick = async (e) => {
      e.stopPropagation();
      const n = prompt("Rename this pin for everyone", p.name);
      if (!n || !n.trim() || n.trim() === p.name) return;
      try {
        Object.assign(p, await api("PATCH", `/${p.id}`, { name: n.trim().slice(0, 60) }));
        renderPins();
        if (point?.pin?.id === p.id) $("ptTitle").textContent = p.name;
      } catch (err) { toast(err.message); }
    };
    del.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete "${p.name}" from the shared list? Everyone will lose it.`)) return;
      try {
        await api("DELETE", `/${p.id}`);
        pins = pins.filter((x) => x.id !== p.id);
        renderPins();
        if (point?.pin?.id === p.id) { point.pin = null; $("pinForm").hidden = false; updatePointNow(); }
      } catch (err) { toast(err.message); }
    };
    li.onclick = () => flyToPin(p);
    li.onkeydown = (e) => { if (e.key === "Enter") flyToPin(p); };
    li.append(name, wind, sub);
    sub.appendChild(tools);
    ul.appendChild(li);
  }
  updatePins();
}

async function updatePins() {
  if (!manifest) return;
  for (const p of pins) {
    const t = await terrainFor(p);
    const [nx, ny] = toNorm(p.lng, p.lat);
    const info = glyphInfo(t, nx, ny);
    const w = info.wind;
    info.wx = t ? await weatherHere(nx, ny, t.elev) : null;
    markers.get(p.id)?.el.update(info, map.getBearing(), p.name);
    const li = $("pinList").querySelector(`li[data-id="${p.id}"]`);
    if (!li) continue;
    const windEl = li.querySelector(".pin-wind");
    const sub = li.querySelector(".pin-sub");
    const tools = sub.querySelector(".pin-tools");
    windEl.replaceChildren();
    sub.replaceChildren();
    if (!w) {
      windEl.textContent = t ? "no data" : "outside area";
    } else {
      const b = document.createElement("b");
      b.textContent = `${Math.round(w.speed)}`;
      windEl.append(glyphSvg(info, map.getBearing(), 34), b, ` km/h ${compass(w.from)}`);
      if (!info.flat) {
        const up = document.createElement("span");
        up.className = w.up >= 0 ? "up" : "down";
        up.textContent = `${w.up >= 0 ? "↑" : "↓"} ${signed(w.up)} ${w.up >= 0 ? "uphill" : "downhill"}`;
        const cr = document.createElement("span");
        cr.textContent = `cross ${Math.abs(Math.round(w.cross))} from ${w.cross >= 0 ? "left" : "right"}`;
        sub.append(up, cr);
      }
    }
    if (t) {
      const info2 = document.createElement("span");
      info2.textContent = `${Math.round(t.elev)} m · ${info.flat ? "flat ground" : `${Math.round(t.slope)}° ${facing(t)}`}`;
      sub.append(info2);
    }
    const wxt = weatherText(info.wx);
    if (wxt) {
      const wxEl = document.createElement("span");
      wxEl.className = "pin-wx";
      wxEl.textContent = wxt.join(" · ");
      sub.append(wxEl);
    }
    sub.append(tools);
  }
}

/** Old share links (?pins=...) from before pins were shared: keep them as local pins to upload. */
function importPins() {
  const raw = q.get("pins");
  if (!raw) return;
  try {
    const json = decodeURIComponent(escape(atob(raw.replace(/-/g, "+").replace(/_/g, "/"))));
    for (const [name, lat, lng] of JSON.parse(json)) {
      if (typeof name !== "string" || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      if (localPins.some((p) => p.name === name && Math.abs(p.lat - lat) < 1e-4 && Math.abs(p.lng - lng) < 1e-4)) continue;
      localPins.push({ id: `${Date.now().toString(36)}${localPins.length}`, name: name.slice(0, 60), lat, lng });
    }
    saveLocal();
  } catch {
    toast("That pin link couldn't be read.");
  }
  q.delete("pins");
}

// ------------------------------------------------------------------ params + legend
function pushParams() {
  const meta = manifest?.terrain;
  layer.setParams({
    wbounds: manifest ? normBounds(manifest.grid) : null,
    level: state.level, blend: BLEND, comp: state.comp,
    elevEnc: meta ? [meta.encoding.elev_offset, meta.encoding.elev_step] : [0, 1],
    filt: [state.smin, state.smax, state.slmin, state.slmax], maxOff: state.maxOff,
    filter: state.filter, scale: state.scale, diffScale: state.scale / 2, opacity: state.opacity,
    flat: state.flatDeg, compare: state.compare,
  });
  renderLegend();
  saveUrl();
}

function renderLegend() {
  const L = $("legend");
  L.replaceChildren();
  const diff = state.compare === "diff";
  const cross = state.comp === 1;
  const s = diff ? state.scale / 2 : state.scale;
  const ramp = document.createElement("div");
  ramp.className = "ramp";
  ramp.style.background = diff
    ? "linear-gradient(90deg, #0d8c4d, #cccccc 50%, #7338c7)"
    : cross
      ? "linear-gradient(90deg, #00948c, #cccccc 50%, #ed7814)"
      : "linear-gradient(90deg, #1a63cc, #cccccc 50%, #db2b26)";
  const labels = document.createElement("div");
  labels.className = "ramp-labels";
  const what = cross ? "cross-slope" : "uphill";
  const names = diff
    ? [`B more ${what} −${s}`, "same", `+${s} A more ${what}`]
    : cross
      ? [`${s} from right`, "0", `${s} from left km/h`]
      : [`−${s} downhill`, "0", `+${s} uphill km/h`];
  for (const n of names) { const e = document.createElement("span"); e.textContent = n; labels.appendChild(e); }
  const note = document.createElement("div");
  note.className = "legend-note";
  const add = (color, text, opacity) => {
    const e = document.createElement("span");
    const sw = document.createElement("i");
    sw.className = "swatch";
    sw.style.background = color;
    if (opacity) sw.style.opacity = opacity;
    e.append(sw, text);
    note.appendChild(e);
  };
  if (!diff) {
    const e = document.createElement("span");
    const sw = document.createElement("i");
    sw.className = "swatch";
    sw.style.background = "linear-gradient(90deg, #ccc, #fac200)";
    sw.style.width = "22px";
    e.append(sw, `flat ground (< ${state.flatDeg}°): total wind`);
    note.appendChild(e);
  }
  if (state.filter && !diff) add("#eee", "outside kite filter", 0.5);
  if (cross) {
    const e = document.createElement("span");
    e.textContent = "Left/right as you face uphill.";
    note.appendChild(e);
  }
  if (diff) {
    const e = document.createElement("span");
    e.textContent = `A = ${manifest?.models[state.a]?.label ?? state.a}, B = ${manifest?.models[state.b]?.label ?? state.b}`;
    note.appendChild(e);
  }
  L.append(ramp, labels, note);
}

// ------------------------------------------------------------------ point detail
let chartApi = null;
let point = null;     // {lngLat, t, nx, ny, pin}
let lastSeries = null;

/** Everything the slope cursor shows, for a terrain sample and the current wind there. */
function glyphInfo(t, nx, ny) {
  const flat = !t || t.slope < state.flatDeg;
  return {
    slope: t?.slope ?? 0, elev: t?.elev ?? 0, flat,
    aspect: t ? (Math.atan2(t.de, t.dn) * 180) / Math.PI : 0,
    wind: windHere(nx, ny, t),
  };
}

let cursor = null; // maplibregl.Marker with a glyph element

function updatePointNow() {
  if (!point) return;
  const info = glyphInfo(point.t, point.nx, point.ny);
  if (!cursor) {
    const el = glyphMarkerEl("cursor");
    el.addEventListener("click", (e) => e.stopPropagation());
    cursor = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat(point.lngLat).addTo(map);
  }
  cursor.setLngLat(point.lngLat);
  cursor.getElement().update(info, map.getBearing(), point.pin?.name ?? null);
  cursor.getElement().hidden = !!point.pin; // a pin already draws the same icon here
  const at = point;
  weatherHere(point.nx, point.ny, point.t.elev).then((wx) => {
    if (point !== at) return;
    info.wx = wx;
    cursor?.getElement().update(info, map.getBearing(), point.pin?.name ?? null);
    const line = $("ptWx");
    line.replaceChildren();
    const txt = weatherText(wx);
    if (!txt) { line.textContent = "No weather data at this time for the selected model."; return; }
    const tmp = document.createElement("b");
    tmp.textContent = txt[0];
    tmp.className = wx.temp <= 0 ? "cold" : "warm";
    const rest = document.createElement("span");
    rest.textContent = ` · ${txt.slice(1).join(" · ")}`;
    const now = document.createElement("span");
    if (wx.prate >= 0.05) now.textContent = ` · now ${wx.prate.toFixed(1)} mm/h ${wx.snowFrac >= 0.9 ? "snow" : wx.snowFrac <= 0.1 ? "rain" : "mixed"}`;
    line.append(tmp, rest, now);
  });

  // at a station, what it measured comes first: the models can be far off in a valley
  const obsBox = $("ptObs");
  obsBox.replaceChildren();
  const st = point.station;
  const o = st && obsAt(st, Number.isFinite(state.t) ? state.t : Date.now());
  obsBox.hidden = !(o && st.spd[o.i] != null);
  if (!obsBox.hidden) {
    const ob = document.createElement("b");
    ob.textContent = `Observed ${fmtObsWind(st.spd[o.i], st.dir[o.i], st.gust[o.i])}`;
    obsBox.append(ob);
    if (o.stale) {
      const h = Math.round(o.stale / HOUR);
      const age = document.createElement("span");
      age.textContent = ` · latest report, ${h < 48 ? `${h} h` : `${Math.round(h / 24)} d`} before this time`;
      obsBox.append(age);
    }
  }
  const box = $("ptNow");
  box.replaceChildren();
  const w = info.wind;
  if (!w) { box.textContent = "No data at this time for the selected model."; return; }
  box.append(glyphSvg(info, map.getBearing(), 40));
  const b = document.createElement("b");
  b.textContent = `${Math.round(w.speed)} km/h from ${compass(w.from)}`;
  box.append(b);
  if (!info.flat) {
    const up = document.createElement("span");
    up.className = w.up >= 0 ? "up" : "down";
    up.textContent = `${signed(w.up)} ${w.up >= 0 ? "uphill" : "downhill"}`;
    const cr = document.createElement("span");
    cr.textContent = `cross ${Math.abs(Math.round(w.cross))} from ${w.cross >= 0 ? "left" : "right"}`;
    box.append(up, cr);
  } else {
    const f = document.createElement("span");
    f.className = "flat";
    f.textContent = "flat ground: any direction";
    box.append(f);
  }
  const m = document.createElement("span");
  m.style.color = "var(--text-2)";
  m.textContent = `${manifest.models[state.a]?.label} forecast`;
  box.append(m);
}

function nearbyName(lngLat) {
  const p = map.project(lngLat);
  const layers = ["peaks", "huts", "label_village", "label_town", "label_other"].filter((id) => map.getLayer(id));
  const feats = map.queryRenderedFeatures([[p.x - 40, p.y - 40], [p.x + 40, p.y + 40]], { layers });
  let best = null, bd = Infinity;
  for (const f of feats) {
    const name = f.properties["name:en"] || f.properties.name;
    if (!name || f.geometry.type !== "Point") continue;
    const q2 = map.project(f.geometry.coordinates);
    const d = Math.hypot(q2.x - p.x, q2.y - p.y);
    if (d < bd) { bd = d; best = name; }
  }
  return best;
}

async function showPoint(lngLat, pin = null, station = null) {
  if (!manifest) return;
  const [nx, ny] = toNorm(lngLat.lng, lngLat.lat);
  const t = await terrainPoint(manifest.terrain, nx, ny);
  if (!t) return; // outside the area
  point = { lngLat, t, nx, ny, pin, station };
  $("ptTitle").textContent = pin ? pin.name : station ? `${station.name} station` : `${lngLat.lat.toFixed(4)}, ${lngLat.lng.toFixed(4)}`;
  $("ptInfo").textContent = ` · ${Math.round(t.elev)} m · ${t.slope < state.flatDeg ? "flat ground" : `${t.slope.toFixed(0)}° ${facing(t)}`}` +
    ` · ${["10 m wind", "700 hPa wind", "blended wind"][state.level]}`;
  $("pinForm").hidden = !!pin;
  $("pinName").value = "";
  $("pinName").placeholder = station?.name || nearbyName(lngLat) || "Name this place";
  openDetail();
  updatePointNow();
  const chart = $("chart");
  chart.style.opacity = 0.5;
  const w = blendWeight(state.level, t.elev, BLEND);
  const models = Object.keys(manifest.models).filter((m) => manifest.models[m].keys.length);
  const metsP = Promise.all(models.map((m) => metFor(m, nx, ny)));
  const cloudsP = Promise.all(models.map((m) => cloudFor(m, nx, ny)));
  let results = await Promise.all(models.map((m) => seriesAt(manifest, m, nx, ny).catch((e) => e)));
  if (results.some((r) => r?.message === "stale")) {
    manifest = await loadManifest();
    results = await Promise.all(models.map((m) => seriesAt(manifest, m, nx, ny).catch(() => null)));
  }
  if (point?.lngLat !== lngLat) return;
  const series = [];
  results.forEach((s, i) => {
    if (!s || s instanceof Error) return;
    const m = models[i];
    const o = { key: m, label: manifest.models[m].label, color: MODEL_COLORS[m] || "#9887ef", times: s.times, up: [], cross: [], speed: [], from: [] };
    s.times.forEach((_, j) => {
      const r = slopeWind([s.u10[j], s.v10[j], s.u700[j], s.v700[j]], w, t);
      o.up.push(r.up); o.cross.push(r.cross); o.speed.push(r.speed); o.from.push(r.from);
    });
    series.push(o);
  });
  const mets = await metsP;
  if (point?.lngLat !== lngLat) return;
  models.forEach((m, i) => {
    if (!mets[i]) return;
    const w = pointWeather(mets[i], t.elev);
    let o = series.find((x) => x.key === m);
    if (!o) {
      o = { key: m, label: manifest.models[m].label, color: MODEL_COLORS[m] || "#9887ef", times: [] };
      series.push(o);
    }
    const acc = accumulate(w, Math.floor(Date.now() / HOUR) * HOUR);
    Object.assign(o, { wtimes: w.times, temp: w.temp, fzl: w.fzl,
      ptimes: acc.times, precip: acc.total, prain: acc.rain, psnow: acc.snow });
  });
  const clouds = await cloudsP;
  if (point?.lngLat !== lngLat) return;
  models.forEach((m, i) => {
    const c = clouds[i];
    const o = series.find((x) => x.key === m);
    if (!c || !o) return;
    Object.assign(o, { ctimes: c.times, cloud: c.total, clow: c.low, cmid: c.mid, chigh: c.high });
  });
  if (station) {
    // only the part that overlaps the forecasts (plus a day before), so the time axis stays readable
    const start = Math.min(...series.map((x) => x.times[0] ?? Infinity)) - 24 * HOUR;
    const obs = stationSeries(station, t, Number.isFinite(start) ? start : -Infinity);
    if (obs.times.length) series.unshift(obs);
  }
  chart.style.opacity = 1;
  lastSeries = series;
  drawChart();
}

function drawChart() {
  if (!lastSeries) return;
  chartApi = renderChart($("chart"), lastSeries, {
    now: Date.now(), current: state.t, onPick: setTime,
    flat: !!point && point.t.slope < state.flatDeg, band: state.filter ? [state.smin, state.smax] : null,
    panels: { weather: WEATHER_PANELS, cloud: CLOUD_PANELS }[state.chartView] || WIND_PANELS, ref: { elev: point?.t.elev },
  });
}

// On a phone the point view fills the screen (style.css); the back gesture closes it too.
const PHONE = matchMedia("(max-width: 700px)");
function openDetail() {
  if ($("detail").hidden && PHONE.matches && !history.state?.detail) history.pushState({ detail: 1 }, "", location.href);
  $("detail").hidden = false;
  document.body.classList.add("detail-open");
}
function closeDetail() {
  $("detail").hidden = true; point = null; chartApi = null; lastSeries = null;
  document.body.classList.remove("detail-open");
  cursor?.remove(); cursor = null;
}
new ResizeObserver(([e]) => document.documentElement.style.setProperty("--tb-h", `${Math.ceil(e.target.offsetHeight)}px`))
  .observe($("timebar"));
new ResizeObserver(([e]) => document.documentElement.style.setProperty("--hd-h", `${Math.ceil(e.target.offsetHeight + 6)}px`))
  .observe(document.querySelector("#detail header"));
if (history.state?.detail) history.replaceState(null, "", location.href); // reloaded with the view open
addEventListener("popstate", () => { if (!$("detail").hidden && !history.state?.detail) closeDetail(); });
let resizeTimer = 0;
addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (!$("detail").hidden) drawChart(); }, 150);
});

// ------------------------------------------------------------------ controls
function fillModels() {
  for (const id of ["modelA", "modelB"]) {
    const sel = $(id);
    sel.replaceChildren();
    for (const [k, m] of Object.entries(manifest.models)) {
      const o = document.createElement("option");
      o.value = k;
      o.textContent = m.keys.length ? m.label : `${m.label} (no data yet)`;
      sel.appendChild(o);
    }
  }
  if (!manifest.models[state.a]) state.a = Object.keys(manifest.models)[0];
  if (!manifest.models[state.b]) state.b = Object.keys(manifest.models).find((k) => k !== state.a) || state.a;
  $("modelA").value = state.a;
  $("modelB").value = state.b;
}

function setCollapsed(c) {
  $("panel").classList.toggle("collapsed", c);
  $("collapse").setAttribute("aria-expanded", String(!c));
  $("collapse").textContent = c ? "▸" : "▾";
  $("collapse").title = c ? "Show panel" : "Hide panel";
}

function selectTab(which) {
  for (const [tab, panel, key] of [["tabMap", "controls", "map"], ["tabPins", "pins", "pins"], ["tabStations", "stationsTab", "stations"]]) {
    $(tab).setAttribute("aria-selected", String(which === key));
    $(panel).hidden = which !== key;
  }
  if (which === "stations") renderStationList();
  if ($("panel").classList.contains("collapsed")) setCollapsed(false);
}

function radios(name, get, set) {
  for (const r of document.querySelectorAll(`input[name=${name}]`)) {
    r.checked = String(get()) === r.value;
    r.onchange = () => set(r.value);
  }
}

function bindControls() {
  $("modelA").onchange = (e) => { state.a = e.target.value; refreshWind(); startPrefetch(); saveUrl(); };
  $("modelB").onchange = (e) => { state.b = e.target.value; refreshWind(); startPrefetch(); saveUrl(); };
  const compareUi = () => {
    $("modelB").disabled = state.compare === "off";
    $("swipe").hidden = state.compare !== "swipe";
    $("filter").disabled = state.compare === "diff";
  };
  radios("compare", () => state.compare, (v) => { state.compare = v; compareUi(); pushParams(); refreshWind(); startPrefetch(); });
  compareUi();
  radios("comp", () => state.comp, (v) => { state.comp = +v; pushParams(); });
  radios("level", () => state.level, (v) => {
    state.level = +v; pushParams(); updateArrows(); updatePins();
    if (point) showPoint(point.lngLat, point.pin);
  });
  radios("base", () => state.base, (v) => { state.base = v; applyBase(); saveUrl(); });
  $("labels").checked = state.labels;
  $("labels").onchange = (e) => { state.labels = e.target.checked; applyBase(); saveUrl(); };
  $("arrows").checked = state.arrows;
  $("arrows").onchange = (e) => { state.arrows = e.target.checked; applyBase(); updateArrows(); saveUrl(); };
  $("blendLo").textContent = BLEND[0];
  $("blendHi").textContent = BLEND[1];
  const nums = { smin: "smin", smax: "smax", slmin: "slmin", slmax: "slmax", maxoff: "maxOff", flatdeg: "flatDeg" };
  for (const [id, key] of Object.entries(nums)) {
    $(id).value = state[key];
    $(id).oninput = (e) => {
      if (e.target.value === "") return;
      state[key] = +e.target.value;
      pushParams();
      if (key === "flatDeg") { updatePins(); updatePointNow(); drawChart(); }
      if (key === "smin" || key === "smax") drawChart();
    };
  }
  $("filter").checked = state.filter;
  $("filter").onchange = (e) => { state.filter = e.target.checked; pushParams(); };
  $("opacity").value = state.opacity;
  $("opacity").oninput = (e) => { state.opacity = +e.target.value; pushParams(); };
  $("scale").value = state.scale;
  $("scaleOut").textContent = `±${state.scale} km/h`;
  $("scale").oninput = (e) => { state.scale = +e.target.value; $("scaleOut").textContent = `±${state.scale} km/h`; pushParams(); };

  $("time").oninput = (e) => setTime(times[0] + +e.target.value * HOUR);
  $("prev").onclick = () => setTime(state.t - HOUR);
  $("next").onclick = () => setTime(state.t + HOUR);
  $("nowBtn").onclick = () => setTime(Math.floor(Date.now() / HOUR) * HOUR);
  let timer = null;
  $("play").onclick = () => {
    if (timer) { clearInterval(timer); timer = null; $("play").textContent = "▶"; return; }
    $("play").textContent = "❚❚";
    timer = setInterval(() => {
      if (state.t >= times[times.length - 1]) setTime(times[0]); else setTime(state.t + HOUR);
    }, 700);
  };
  document.addEventListener("keydown", (e) => {
    if (e.target.closest("input, select, textarea")) return;
    if (e.key === "Escape" && !$("detail").hidden) $("ptClose").click();
    if (e.key === "ArrowLeft") setTime(state.t - HOUR);
    if (e.key === "ArrowRight") setTime(state.t + HOUR);
  });
  $("collapse").onclick = () => setCollapsed(!$("panel").classList.contains("collapsed"));
  if (!wide) setCollapsed(true);
  $("tabMap").onclick = () => selectTab("map");
  $("tabPins").onclick = () => selectTab("pins");
  $("tabStations").onclick = () => selectTab("stations");
  $("stationFilter").oninput = renderStationList;
  map.on("moveend", () => { if (!$("stationsTab").hidden) renderStationList(); });
  $("uploadLocal").onclick = uploadLocal;
  $("discardLocal").onclick = () => {
    if (!confirm("Forget the pins saved only in this browser?")) return;
    localPins = []; saveLocal(); renderPins();
  };
  $("pinForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!point) return;
    const name = $("pinName").value.trim() || ($("pinName").placeholder !== "Name this place" ? $("pinName").placeholder : "");
    if (!name) { $("pinName").focus(); return; }
    const at = point;
    $("pinBtn").disabled = true;
    let p;
    try { p = await addPin(name, at.lngLat.lng, at.lngLat.lat); }
    catch (err) { toast(err.message); return; }
    finally { $("pinBtn").disabled = false; }
    if (point !== at) return;
    point.pin = p;
    $("ptTitle").textContent = p.name;
    $("pinForm").hidden = true;
    updatePointNow();
    toast(`Pinned "${p.name}".`, 2500);
  };
  $("ptClose").onclick = () => {
    if (history.state?.detail) history.back(); // popstate closes it
    else closeDetail();
  };
  map.on("rotate", () => { updatePointNow(); updatePins(); updateStations(); });
  map.on("zoomend", () => map.getContainer().classList.toggle("st-labels", map.getZoom() >= 10.5));
  radios("chartView", () => state.chartView, (v) => { state.chartView = v; saveUrl(); drawChart(); });
  $("stations").checked = state.stations;
  $("stations").onchange = (e) => { state.stations = e.target.checked; saveUrl(); updateStations(); };
  map.on("click", (e) => showPoint(e.lngLat));
  map.on("moveend", () => { updateTerrain(); updateArrows(); });

  // swipe handle
  const sw = $("swipe");
  const place = () => { sw.style.left = `${layer.split * 100}%`; map.triggerRepaint(); };
  place();
  sw.querySelector(".grip").addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const move = (ev) => {
      const r = map.getContainer().getBoundingClientRect();
      layer.split = Math.min(0.98, Math.max(0.02, (ev.clientX - r.left) / r.width));
      place();
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
}

// ------------------------------------------------------------------ boot
async function refreshManifest(first = false) {
  try {
    const m = await loadManifest();
    if (!first && m.updated === manifest?.updated) return;
    manifest = m;
  } catch (e) {
    if (first) toast(`Could not load forecast data (${e.message}). The ingest may still be starting.`, 0);
    return;
  }
  $("updated").textContent = `Data updated ${fmtTime.format(Date.parse(manifest.updated))}`;
  if (first) { fillModels(); bindControls(); } else fillModels();
  buildTimes();
  pushParams();
  await refreshWind();
  startPrefetch();
}

importPins();
loadPins();
refreshStations();
setInterval(() => { if (!document.hidden) refreshStations(); }, 10 * 60000);
setInterval(() => { if (!document.hidden) loadPins(); }, 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadPins(); });
map.on("load", async () => {
  addLayers();
  await refreshManifest(true);
  renderPins();
  saveUrl();
  await updateTerrain();
  setInterval(refreshManifest, 10 * 60e3);
});
