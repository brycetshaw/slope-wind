import maplibregl from "maplibre-gl";
import { renderChart } from "./chart.js";
import {
  HOUR, keyToMs, loadManifest, loadTile, normBounds, prefetch, seriesAt, terrainAt, tileInfo, windAt,
} from "./data.js";
import { SlopeWindLayer } from "./layer.js";

const TZ = "America/Edmonton";
const BASEMAP = import.meta.env.VITE_BASEMAP || "https://tiles.openfreemap.org/styles/positron";
const FINE_ZOOM = 11;
const MAX_FINE = 30;
const BLEND = [1600, 2600];
// Chart series colours: validated categorical slots 1-3 (dark mode), fixed per model.
const MODEL_COLORS = { hrdps: "#338ced", rrfs: "#e76624", gdps: "#00a888" };

const $ = (id) => document.getElementById(id);
const fmtTime = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const fmtTick = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const hourOf = (t) => +new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(t);
const fmtRun = (k) => `${k.slice(6, 8)}/${k.slice(4, 6)} ${k.slice(8, 10)}Z`;

// ------------------------------------------------------------------ state (mirrored in the URL query)
const q = new URLSearchParams(location.search);
const num = (k, d) => (q.has(k) && !Number.isNaN(+q.get(k)) ? +q.get(k) : d);
const state = {
  a: q.get("m") || "hrdps",
  b: q.get("b") || "rrfs",
  compare: ["off", "swipe", "diff"].includes(q.get("cmp")) ? q.get("cmp") : "off",
  level: [0, 1, 2].includes(num("lv", 2)) ? num("lv", 2) : 2,
  filter: q.get("f") !== "0",
  smin: num("smin", 15), smax: num("smax", 35),
  slmin: num("slmin", 5), slmax: num("slmax", 25),
  maxOff: num("off", 60),
  opacity: num("op", 0.8),
  scale: num("sc", 40),
  t: q.has("t") ? Date.parse(q.get("t")) : NaN,
};

function saveUrl() {
  const p = new URLSearchParams({
    m: state.a, cmp: state.compare, lv: state.level, f: state.filter ? 1 : 0,
    smin: state.smin, smax: state.smax, slmin: state.slmin, slmax: state.slmax, off: state.maxOff,
    op: state.opacity, sc: state.scale,
  });
  if (state.compare !== "off") p.set("b", state.b);
  if (Number.isFinite(state.t)) p.set("t", new Date(state.t).toISOString().slice(0, 13) + ":00Z");
  history.replaceState(null, "", `?${p}${location.hash}`);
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
const layer = new SlopeWindLayer();
const map = new maplibregl.Map({
  container: "map",
  style: BASEMAP,
  bounds: [[-115.9, 50.45], [-114.6, 51.3]],
  fitBoundsOptions: {
    padding: innerWidth > 700 ? { left: 320, right: 20, top: 20, bottom: 110 } : { left: 10, right: 10, top: 60, bottom: 130 },
  },
  maxBounds: [[-117.5, 49.8], [-113.0, 52.0]],
  hash: "map",
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), "top-right");
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }), "top-right");
map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
map.on("error", (e) => console.warn(e.error || e));

function addLayer() {
  if (map.getLayer(layer.id)) return;
  const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer(layer, firstSymbol);
}

// ------------------------------------------------------------------ terrain tiles
const fine = new Map(); // key -> {handle, used} | {loading}
let coarse = null;

function pushTiles() {
  const list = [];
  if (coarse) list.push(coarse);
  for (const v of fine.values()) if (v.handle) list.push(v.handle);
  layer.setTiles(list);
}

async function updateTerrain() {
  const meta = manifest?.terrain;
  if (!meta || !layer.gl) return;
  if (!coarse) {
    try {
      coarse = layer.addTile(await loadTile(meta, tileInfo(meta, "90", 0, 0)), true);
      pushTiles();
    } catch (e) {
      toast(`Terrain failed to load: ${e.message}`, 0);
      return;
    }
  }
  if (map.getZoom() < FINE_ZOOM) return;
  const L = meta.levels["30"];
  const b = map.getBounds();
  const g = meta.grid;
  const R = 6378137;
  const mx = (lon) => (R * lon * Math.PI) / 180;
  const my = (lat) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const px = (L.tile * (g.xmax - g.xmin)) / L.nx, py = (L.tile * (g.ymax - g.ymin)) / L.ny;
  const c0 = Math.max(0, Math.floor((mx(b.getWest()) - g.xmin) / px));
  const c1 = Math.min(L.cols - 1, Math.floor((mx(b.getEast()) - g.xmin) / px));
  const r0 = Math.max(0, Math.floor((g.ymax - my(b.getNorth())) / py));
  const r1 = Math.min(L.rows - 1, Math.floor((g.ymax - my(b.getSouth())) / py));
  const now = performance.now();
  const jobs = [];
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const info = tileInfo(meta, "30", c, r);
      const have = fine.get(info.key);
      if (have) { have.used = now; continue; }
      const entry = { used: now, loading: true };
      fine.set(info.key, entry);
      jobs.push(loadTile(meta, info).then((t) => {
        entry.handle = layer.addTile(t);
        entry.tileData = t; // CPU copy for point lookups
        entry.loading = false;
        pushTiles();
      }).catch(() => fine.delete(info.key)));
    }
  }
  // evict least recently used
  const done = [...fine.entries()].filter(([, v]) => v.handle).sort((x, y) => x[1].used - y[1].used);
  while (done.length > MAX_FINE) {
    const [k, v] = done.shift();
    layer.dropTile(v.handle);
    fine.delete(k);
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
  // day ticks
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
  layer.setWind(manifest.grid, A?.data || null, B?.data || null);
  const st = $("status");
  let txt = describe(state.a, A);
  if (needB) txt += `  vs  ${describe(state.b, B)}`;
  st.textContent = txt;
  st.className = !A || (needB && !B) ? "warn" : "";
  const sw = $("swipe");
  // .a sits left of the line (model A is drawn on the left), .b right of it
  sw.querySelector(".a").textContent = `◀ ${manifest.models[state.a]?.label || ""}`;
  sw.querySelector(".b").textContent = `${manifest.models[state.b]?.label || ""} ▶`;
}

function startPrefetch() {
  prefetchCtl?.abort();
  prefetchCtl = new AbortController();
  prefetch(manifest, state.a, state.t, prefetchCtl.signal);
  if (state.compare !== "off") prefetch(manifest, state.b, state.t, prefetchCtl.signal);
}

// ------------------------------------------------------------------ params + legend
function pushParams() {
  const meta = manifest?.terrain;
  layer.setParams({
    wbounds: manifest ? normBounds(manifest.grid) : null,
    level: state.level, blend: BLEND,
    elevEnc: meta ? [meta.encoding.elev_offset, meta.encoding.elev_step] : [0, 1],
    filt: [state.smin, state.smax, state.slmin, state.slmax], maxOff: state.maxOff,
    filter: state.filter, scale: state.scale, diffScale: state.scale / 2, opacity: state.opacity,
    flat: meta?.encoding.flat_deg ?? 2, compare: state.compare,
  });
  renderLegend();
  saveUrl();
}

function renderLegend() {
  const L = $("legend");
  L.replaceChildren();
  const diff = state.compare === "diff";
  const s = diff ? state.scale / 2 : state.scale;
  const ramp = document.createElement("div");
  ramp.className = "ramp";
  ramp.style.background = diff
    ? "linear-gradient(90deg, #0d8c4d, #cccccc 50%, #7338c7)"
    : "linear-gradient(90deg, #1a63cc, #cccccc 50%, #db2b26)";
  const labels = document.createElement("div");
  labels.className = "ramp-labels";
  const names = diff
    ? [`B more uphill −${s}`, "same", `+${s} A more uphill`]
    : [`−${s} downhill`, "0", `+${s} uphill km/h`];
  for (const n of names) { const e = document.createElement("span"); e.textContent = n; labels.appendChild(e); }
  const note = document.createElement("div");
  note.className = "legend-note";
  const flat = document.createElement("span");
  flat.innerHTML = '<i class="swatch" style="background:#ccc"></i>';
  flat.append(`flat < ${manifest?.terrain?.encoding.flat_deg ?? 2}°`);
  note.appendChild(flat);
  if (state.filter && !diff) {
    const w = document.createElement("span");
    w.innerHTML = '<i class="swatch" style="background:#eee;opacity:.5"></i>';
    w.append("outside kite filter");
    note.appendChild(w);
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
let point = null;

async function showPoint(lngLat) {
  if (!manifest) return;
  const R = 6378137;
  const X = (R * lngLat.lng * Math.PI) / 180, Y = R * Math.log(Math.tan(Math.PI / 4 + (lngLat.lat * Math.PI) / 360));
  const g = manifest.grid;
  if (X < g.xmin || X > g.xmax || Y < g.ymin || Y > g.ymax) return;
  point = lngLat;
  const nx = (X + Math.PI * R) / (2 * Math.PI * R), ny = (Math.PI * R - Y) / (2 * Math.PI * R);
  // best terrain available here: a loaded 30 m tile, else the 90 m overview
  const meta = manifest.terrain;
  let tile = null;
  for (const v of fine.values()) {
    const b = v.tileData?.bounds;
    if (b && nx >= b[0] && nx < b[2] && ny >= b[1] && ny < b[3]) tile = v.tileData;
  }
  if (!tile) {
    const L = meta.levels["30"];
    const c = Math.floor(((X - g.xmin) / (g.xmax - g.xmin)) * L.nx / L.tile);
    const r = Math.floor(((g.ymax - Y) / (g.ymax - g.ymin)) * L.ny / L.tile);
    tile = await loadTile(meta, tileInfo(meta, "30", c, r)).catch(() => null);
  }
  if (!tile) return;
  const tr = terrainAt(tile, meta.encoding, nx, ny);
  const aspect = (Math.atan2(tr.de, tr.dn) * 180 / Math.PI + 360) % 360;
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  $("ptTitle").textContent = `${lngLat.lat.toFixed(4)}, ${lngLat.lng.toFixed(4)}`;
  $("ptInfo").textContent = ` · ${Math.round(tr.elev)} m · ${tr.slope.toFixed(0)}° ` +
    (tr.slope < 2 ? "flat" : `${dirs[Math.round(aspect / 45) % 8]}-facing`) +
    ` · ${["10 m wind", "700 hPa wind", "blended wind"][state.level]}`;
  $("detail").hidden = false;
  const chart = $("chart");
  chart.style.opacity = 0.5;
  const k = Math.min(1, Math.max(0, (tr.elev - BLEND[0]) / (BLEND[1] - BLEND[0])));
  const w = state.level === 0 ? 0 : state.level === 1 ? 1 : k * k * (3 - 2 * k); // smoothstep, as in the shader
  const models = Object.keys(manifest.models).filter((m) => manifest.models[m].keys.length);
  let results = await Promise.all(models.map((m) => seriesAt(manifest, m, nx, ny).catch((e) => e)));
  if (results.some((r) => r?.message === "stale")) {
    manifest = await loadManifest();
    results = await Promise.all(models.map((m) => seriesAt(manifest, m, nx, ny).catch(() => null)));
  }
  if (point !== lngLat) return;
  const series = [];
  results.forEach((s, i) => {
    if (!s || s instanceof Error) return;
    const m = models[i];
    const up = [], speed = [], from = [];
    s.times.forEach((_, j) => {
      const u = (s.u10[j] * (1 - w) + s.u700[j] * w) * 3.6;
      const v = (s.v10[j] * (1 - w) + s.v700[j] * w) * 3.6;
      up.push(-(u * tr.de + v * tr.dn));
      speed.push(Math.hypot(u, v));
      from.push((Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360);
    });
    series.push({ key: m, label: manifest.models[m].label, color: MODEL_COLORS[m] || "#9887ef", times: s.times, up, speed, from });
  });
  chart.style.opacity = 1;
  chartApi = renderChart(chart, series, { now: Date.now(), current: state.t, onPick: setTime });
}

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

function bindControls() {
  $("modelA").onchange = (e) => { state.a = e.target.value; refreshWind(); startPrefetch(); saveUrl(); };
  $("modelB").onchange = (e) => { state.b = e.target.value; refreshWind(); startPrefetch(); saveUrl(); };
  for (const r of document.querySelectorAll('input[name=compare]')) {
    r.checked = r.value === state.compare;
    r.onchange = () => {
      state.compare = r.value;
      $("modelB").disabled = state.compare === "off";
      $("swipe").hidden = state.compare !== "swipe";
      $("filter").disabled = state.compare === "diff";
      pushParams(); refreshWind(); startPrefetch();
    };
  }
  $("modelB").disabled = state.compare === "off";
  $("swipe").hidden = state.compare !== "swipe";
  $("filter").disabled = state.compare === "diff";
  for (const r of document.querySelectorAll('input[name=level]')) {
    r.checked = +r.value === state.level;
    r.onchange = () => { state.level = +r.value; pushParams(); if (point) showPoint(point); };
  }
  $("blendLo").textContent = BLEND[0];
  $("blendHi").textContent = BLEND[1];
  const nums = { smin: "smin", smax: "smax", slmin: "slmin", slmax: "slmax", maxoff: "maxOff" };
  for (const [id, key] of Object.entries(nums)) {
    $(id).value = state[key];
    $(id).oninput = (e) => { if (e.target.value !== "") { state[key] = +e.target.value; pushParams(); } };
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
    if (e.key === "ArrowLeft") setTime(state.t - HOUR);
    if (e.key === "ArrowRight") setTime(state.t + HOUR);
  });
  const setCollapsed = (c) => {
    $("panel").classList.toggle("collapsed", c);
    $("collapse").setAttribute("aria-expanded", String(!c));
    $("collapse").textContent = c ? "▸" : "▾";
    $("collapse").title = c ? "Show controls" : "Hide controls";
  };
  $("collapse").onclick = () => setCollapsed(!$("panel").classList.contains("collapsed"));
  if (matchMedia("(max-width: 700px)").matches) setCollapsed(true);
  $("ptClose").onclick = () => { $("detail").hidden = true; point = null; chartApi = null; };
  map.on("click", (e) => showPoint(e.lngLat));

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

map.on("load", async () => {
  addLayer();
  await refreshManifest(true);
  await updateTerrain();
  map.on("moveend", updateTerrain);
  setInterval(refreshManifest, 10 * 60e3);
});
// re-add if the basemap style is ever swapped
map.on("styledata", () => { if (map.isStyleLoaded() && !map.getLayer(layer.id) && manifest) addLayer(); });
