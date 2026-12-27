// The app: map, side panel (map settings, pins, stations, provisional pins), time bar, and the point view.
// MapLibre and the WebGL layer are driven imperatively from effects; everything else is React.

import maplibregl from "maplibre-gl";
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { setUnit } from "../lib/units";
import { useMap } from "../hooks/useMap";
import { usePins } from "../hooks/usePins";
import { useAxis, useCalib, useDecouple, useGap, useQc, useManifest, usePinData, usePointSeries, useRefresh, useSnow, useStations, useTune, useWeather, useWeatherAll, useWind, useWindNinja } from "../hooks/queries";
import { fitUse, decoupledAt, suspectAt } from "../lib/calib";
import { AUTO, modelAt } from "../lib/bestmodel";
import { gapRelevant } from "../lib/gap";
import { choiceOf, mapUniforms, mapWind, readingStatus } from "../lib/pipeline";
import { wnTablesFor } from "../lib/windninja";
import { useDismissed } from "../hooks/useDismissed";
import { flushSettingsUrl, useSettings } from "../hooks/useSettings";
import { useThrottled } from "../hooks/useThrottled";
import { useSpotSeries } from "../hooks/useSpotSeries";
import { dirsAt, middleModel, spotVerdict } from "../lib/spotsummary";
import type { HereCtx } from "../lib/spotcorr";
import { cardInfo } from "../lib/glyph";
import type { PinView } from "./PinsTab";
import { terrainView, useTerrainPyramid } from "../hooks/useTerrain";
import { keyTimes, stepKey } from "../lib/keytimes";
import { bracket, clampTime, hourlyTimes, terrainPoint, toNorm } from "../lib/data";
import { prefetch } from "../lib/frames";
import { sampleField } from "../lib/tiles";
import { latestOnly } from "../hooks/latestOnly";
import { useNeed } from "../hooks/useNeed";
import { atLevel, classify } from "../lib/snow";
import { dayStart } from "../lib/chart";
import { thisHour } from "../lib/format";
import { applyBase, arrowFeatures, nearbyName, setArrows, setDataBounds, syncRelief } from "../lib/map";
import { describeRun, spotFits } from "../lib/point";
import { pinsOnMap } from "../lib/pins";
import { PROV_GAP_PX, SITES, mapSites, pinName, type ProvSite } from "../lib/provisional";
import { mergeSpots, type Spot } from "../lib/spots";
import type { Tab } from "../lib/settings";
import type { Pin, Station, Terrain } from "../lib/types";
import { upwindLimits } from "../lib/upwind";
import { Controls } from "./Controls";
import { Detail } from "./Detail";
import { StationDetail } from "./StationDetail";
import { GlyphMarkerBody } from "./Glyph";
import { Heading } from "./Heading";
import { MapMarker } from "./MapMarker";
import { Outlook } from "./Outlook";
import { PinsTab } from "./PinsTab";
import { AddPinCrosshair, AddPinModal, type AddPinValues } from "./AddPin";
import { ProvMarker } from "./ProvMarker";
import { StationMarker } from "./StationMarker";
import { nearView, obsAt, stationsInView, thinOnScreen } from "../lib/stations";
import { StationsTab } from "./StationsTab";
import { Swipe } from "./Swipe";
import { TimeBar } from "./TimeBar";
import { Toast, useToast } from "./Toast";

const wide = innerWidth > 700;
// On a phone the point view fills the screen (style.css); the back gesture closes it too.
const PHONE = matchMedia("(max-width: 700px)");

interface PointState {
  /** New for every opened spot. */
  id: number;
  lng: number;
  lat: number;
  nx: number;
  ny: number;
  /** Null in the station view, which shows readings only: the terrain is loaded when its model forecast is asked for. */
  terrain: Terrain | null;
  pinId: string | null;
  stationId: string | null;
  /** The station as opened, should a later file drop it. */
  station: Station | null;
  /** Back from this station's model view. */
  returned?: boolean;
  placeholder: string;
  /** The open daily view's local day (ms start), and whether it was opened from the outlook. */
  day: number | null;
  fromOutlook?: boolean;
}

/** A point whose model view is open. */
type ModelPoint = PointState & { terrain: Terrain };

let pointIds = 0;

/** On a phone the daily view has its own history entry, so the back gesture leaves it before the point view. */
function pushDay(): void {
  if (!PHONE.matches || !history.state?.detail || history.state.day) return;
  flushSettingsUrl();
  history.pushState({ detail: 1, day: 1 }, "", location.href);
}

/** How often the map, the URL and the network follow a dragged time at most (the cursor and chart readouts follow every step). */
const MAP_TIME_MS = 200;

/** An error anywhere used to unmount everything, leaving the black page: offer a reload instead. */
class Boundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) { return { err }; }
  componentDidCatch(err: Error) { console.error(err); }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div role="alert" style={{ position: "fixed", inset: 0, display: "grid", placeContent: "center", gap: 12, color: "#eee", textAlign: "center", padding: 24 }}>
        <p>Something went wrong.</p>
        <button type="button" onClick={() => location.reload()}>Reload</button>
      </div>
    );
  }
}

export function App() {
  return <Boundary><Main /></Boundary>;
}

function Main() {
  const [toastState, toast] = useToast();
  const toastStay = useCallback((msg: string) => toast(msg, 0), [toast]);
  const mapEl = useRef<HTMLDivElement>(null);
  const { map, layer, ready, bearing, view, lost, remount } = useMap(mapEl, wide);
  const [asked, set] = useSettings();
  setUnit(asked.units);  // before anything below formats a speed: lib/units.ts holds the unit for the display text
  const manifest = useManifest(toastStay);
  // the time the map and the loads follow: a drag steps s.t many times a second; each step meant new
  // frames, a texture upload and a burst of requests (rate-limited here, the last step always applied)
  const tMap = useThrottled(asked.t, MAP_TIME_MS);
  // everything below reads s, whose model is the one shown: the one asked for, or the best where it has no data
  const except = asked.compare !== "off" && asked.comp !== 2 ? asked.b : null;
  const shownModel = modelAt(manifest, asked.a, tMap, { except, snow: asked.comp === 2 });
  const s = useMemo(() => ({ ...asked, a: shownModel }), [asked, shownModel]);
  const stationData = useStations();
  const { busy: refreshing, refresh } = useRefresh(toast);
  const pinsApi = usePins(toast);
  const { pins } = pinsApi;
  const [dismissed, setDismissed] = useDismissed();
  const [collapsed, setCollapsed] = useState(!wide && s.tab === "map"); // a link to a tab opens it
  const tab = s.tab;
  const [point, setPoint] = useState<PointState | null>(null);
  // add-pin flow: pan under the centre pin ("pick"), then the details modal at the chosen spot
  const [adding, setAdding] = useState<null | "pick" | { lng: number; lat: number }>(null);
  const pointRef = useRef(point);
  pointRef.current = point;
  // every open and close takes a number: a slower, older one's answer is dropped
  const [opens] = useState(latestOnly);
  // everything from the models hangs on this: null while only a station's own readings are shown
  const modelPoint = point?.terrain ? point as ModelPoint : null;

  // ---------------------------------------------------------------- time
  const times = useMemo(() => hourlyTimes(manifest), [manifest]);
  const keyed = useMemo(() => keyTimes(times), [times]);
  const setTime = useCallback((t: number) => { if (times.length) set({ t: clampTime(times, t) }); }, [times, set]);

  // when the data changes: keep the models and the time valid
  useEffect(() => {
    if (!manifest) return;
    set((old) => {
      const keys = Object.keys(manifest.models);
      const a = manifest.models[old.a] ? old.a : AUTO;
      const b = manifest.models[old.b] ? old.b : keys.find((k) => k !== a) || keys[0];
      const t = times.length && (!Number.isFinite(old.t) || old.t < times[0] || old.t > times[times.length - 1])
        ? clampTime(times, thisHour()) : old.t;
      return { a, b, t };
    });
  }, [manifest, times, set]);

  // ---------------------------------------------------------------- wind on the map
  const snowView = s.comp === 2;
  // the tiles to load: the view's, and those under the opened point (for its snow class)
  const pinsShown = tab === "pins" && !collapsed;
  // the shared pins and the provisional sites that aren't one of them, as one list
  const spots = useMemo(() => mergeSpots(pins, SITES, dismissed), [pins, dismissed]);
  const points = useMemo(() => (modelPoint ? [[modelPoint.lng, modelPoint.lat] as const] : []), [modelPoint]);
  const need = useNeed(map, ready, view, manifest, points);
  const wind = useWind(manifest, s.a, s.b, s.compare !== "off" && !snowView, tMap, need);
  // the model of the wind on screen: its fit and label go with it until the next model's frame is in
  const drawn = wind?.a ?? s.a;
  const snow = useSnow(manifest, s.a, tMap, snowView, need);
  useEffect(() => {
    if (!manifest || !layer?.gl || !ready) return;
    if (snowView) layer.setWind(snow?.win.view ?? null, snow?.prior.view ?? null);
    else if (wind) layer.setWind(wind.A?.view ?? null, wind.B?.view ?? null);
  }, [manifest, layer, ready, wind, snow, snowView]);

  const status = manifest && wind
    ? describeRun(manifest, drawn, wind.A) + (wind.needB ? `  vs  ${describeRun(manifest, wind.b, wind.B)}` : "")
    : "";
  const statusWarn = !!wind && (!wind.A || (wind.needB && !wind.B));

  // warm the cache around the selected time when the model or data changes
  const tRef = useRef(s.t);
  tRef.current = s.t;
  // (only the tiles in view)
  const viewPlan = need?.view;
  useEffect(() => {
    if (!manifest || !viewPlan || !Number.isFinite(tRef.current)) return;
    const ctl = new AbortController();
    prefetch(manifest, s.a, tRef.current, viewPlan, ctl.signal);
    if (s.compare !== "off") prefetch(manifest, s.b, tRef.current, viewPlan, ctl.signal);
    return () => ctl.abort();
  }, [manifest, s.a, s.b, s.compare, Number.isFinite(s.t), viewPlan]);

  // the fitted level (calibration against the stations, or your tuning from /skill)
  const calib = useCalib();
  const qc = useQc();
  const dcpl = useDecouple();
  const axes = useAxis();
  const tune = useTune();
  const globalFit = useMemo(() => fitUse(calib, tune, drawn, null, null), [calib, tune, drawn]);
  const choice = useMemo(() => choiceOf(s.level, s.wn), [s.level, s.wn]);
  const chain = useMemo(() => mapUniforms(choice, globalFit), [choice, globalFit]);

  // layer parameters
  useEffect(() => {
    if (!layer) return;
    const meta = manifest?.terrain;
    layer.setParams({
      chain, comp: s.comp,
      elevEnc: meta ? [meta.encoding.elev_offset, meta.encoding.elev_step] : [0, 1],
      filt: [s.smin, s.smax, s.slmin, s.slmax], maxOff: s.maxOff,
      upwind: upwindLimits(s.upDeg, s.upKmh, s.smax, s.slmax),
      filter: s.filter, scale: s.scale, diffScale: s.scale / 2, opacity: s.opacity,
      flat: s.flatDeg, compare: s.compare, stripes: s.stripes,
    });
  }, [layer, manifest, chain, s.comp, s.smin, s.smax, s.slmin, s.slmax, s.maxOff, s.upDeg, s.upKmh, s.filter, s.scale, s.opacity, s.flatDeg, s.compare, s.stripes]);

  useEffect(() => { if (map && ready) applyBase(map, s.base, s.labels, s.arrows); }, [map, ready, s.base, s.labels, s.arrows]);

  // 3D terrain follows the pitch (or the setting)
  useEffect(() => {
    if (!map || !ready) return;
    const sync = () => syncRelief(map, s.relief);
    sync();
    map.on("pitch", sync);
    return () => { map.off("pitch", sync); };
  }, [map, ready, s.relief]);

  useEffect(() => { if (map && manifest) setDataBounds(map, manifest.grid); }, [map, manifest?.grid]);
  const coarse = useTerrainPyramid(map, layer, ready, manifest?.terrain, view, toastStay);

  useEffect(() => {
    if (!map || !ready) return;
    if (!s.arrows || !wind?.A || !manifest) { setArrows(map, []); return; }
    const b = map.getBounds();
    setArrows(map, arrowFeatures(manifest, wind.A.view, (uv, elev) => mapWind(uv, elev, choice, globalFit), coarse, map.getZoom(),
      { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }));
  }, [map, ready, s.arrows, wind, manifest, choice, globalFit, coarse, view]);

  // ---------------------------------------------------------------- spots: the point view and pins
  // The pins drawn: in view and thinned like the stations; cards only when zoomed in and apart.
  // Their terrain is the 30 m the point view shows, at any zoom (hooks/queries usePinTerrain, lib/pinterrain): kept
  // from earlier visits, else one small file, else that pin's own tile for those drawn (or listed); a pin's card
  // and arrow wait for it. Weather only for those drawn, or all with the list open.
  const mapView = useMemo(() => (map ? terrainView(map) : null), [map, view]);
  const pinsDrawn = useMemo(() => (mapView ? pinsOnMap(pins, mapView.box, mapView.zoom, point?.pinId ?? null) : { shown: [], cards: new Set<string>() }),
    [pins, mapView, point?.pinId]);
  const pinsActive = useMemo(() => new Set((pinsShown ? spots : pinsDrawn.shown).map((p) => p.id)), [spots, pinsShown, pinsDrawn]);
  const pinData = usePinData(manifest, spots, s.a, tMap, pinsActive);
  const wnFile = useWindNinja();
  const answerT = Number.isFinite(s.t) ? s.t : Date.now();
  // the pins' wind, as their spot views have it: every model's series for those drawn (and, with the list open, all
  // spots), read once the map's own wind is in
  const seriesSpots = useMemo(() => spots.filter((p) => pinsActive.has(p.id)), [spots, pinsActive]);
  const { states: spotStates } = useSpotSeries(manifest, seriesSpots, (id) => pinData.get(id)?.terrain, choice, wind !== null, { cloud: false });
  const pinViews = new Map<string, PinView>();
  for (const p of spots) {
    const d = pinData.get(p.id);
    if (!d) continue;
    const state = spotStates.get(p.id);
    const answer = state === "error" ? null : state && spotVerdict(state.series, p, answerT);
    const failed = state === "error" || !!state?.failed;
    pinViews.set(p.id, { terrain: d.terrain, info: cardInfo(d.terrain, s.flatDeg, answer, d.wx, failed) });
  }

  /** Open the point view; name (a provisional site's) is offered as the pin name. */
  const showPoint = useCallback(async (lng: number, lat: number, pin: Pin | null = null, station: Station | null = null, name: string | null = null, day: number | null = null) => {
    const current = opens();
    const [nx, ny] = toNorm(lng, lat);
    let terrain: Terrain | null = null;
    if (!station) { // a station opens on its readings: no terrain or model data needed
      if (!manifest?.terrain) return;
      terrain = await terrainPoint(manifest.terrain, nx, ny);
      if (!terrain || !current()) return; // outside the area, or something else was opened or closed meanwhile
    }
    const placeholder = station?.name || name || (map ? nearbyName(map, [lng, lat]) : null) || "Name this place";
    if (!pointRef.current && PHONE.matches && !history.state?.detail) {
      flushSettingsUrl(); // the new entry copies the URL: not a stale one
      history.pushState({ detail: 1 }, "", location.href);
    }
    if (day != null) pushDay();
    setPoint({ id: ++pointIds, lng, lat, nx, ny, terrain, pinId: pin?.id ?? null, stationId: station?.id ?? null, station, placeholder, day, fromOutlook: day != null });
  }, [manifest, map, opens]);

  /** The station view's "Model forecast here", and the way back. */
  const [opening, setOpening] = useState<number | null>(null);
  const openForecast = async () => {
    const at = pointRef.current;
    if (!at || !manifest?.terrain) return;
    const current = opens();
    setOpening(at.id);
    const terrain = await terrainPoint(manifest.terrain, at.nx, at.ny).catch(() => null);
    setOpening((id) => (id === at.id ? null : id));
    if (!current()) return;
    if (terrain) setPoint((p) => (p?.id === at.id ? { ...p, terrain } : p));
    else toast("No model forecast could be loaded at this station.");
  };
  const closeForecast = () => { opens(); setPoint((p) => p && { ...p, terrain: null, returned: true, day: null, fromOutlook: false }); };

  const addingRef = useRef(adding);
  addingRef.current = adding;
  // when the add-pin flow ends, focus goes back to its button (if the panel still shows it)
  const wasAdding = useRef(false);
  useEffect(() => {
    if (wasAdding.current && !adding) document.getElementById("addPinBtn")?.focus();
    wasAdding.current = !!adding;
  }, [adding]);
  const showRef = useRef(showPoint);
  showRef.current = showPoint;
  useEffect(() => {
    if (!map) return;
    const onClick = (e: maplibregl.MapMouseEvent) => { if (!addingRef.current) showRef.current(e.lngLat.lng, e.lngLat.lat); };
    map.on("click", onClick);
    return () => { map.off("click", onClick); };
  }, [map]);

  const pin = point?.pinId ? pins.find((p) => p.id === point.pinId) ?? null : null;
  const station = point?.stationId ? stationData?.stations.find((x) => x.id === point.stationId) ?? point.station : null;

  // WindNinja terrain table for an opened pin or station (when the worker has made one)
  // (each model's own: the speed-up is relative to the model's grid cell)
  const wnAvail = useMemo(() => (modelPoint && manifest ? wnTablesFor(wnFile, modelPoint.pinId, modelPoint.stationId == null ? null : String(modelPoint.stationId), Object.keys(manifest.models)) : null),
    [modelPoint, manifest, wnFile]);
  // each model's fit at this spot (lib/point spotFits)
  const pointFits = useMemo(() => (modelPoint && manifest
    ? spotFits(manifest, modelPoint, pin, stationData?.stations ?? [], calib, tune, axes, wnAvail) : null),
    [modelPoint, manifest, calib, tune, wnAvail, stationData, axes, pin]);
  const suspect = station ? suspectAt(qc, String(station.id), Number.isFinite(s.t) ? s.t : Date.now()) : null;
  const decoupled = station ? decoupledAt(dcpl, String(station.id), Number.isFinite(s.t) ? s.t : Date.now()) : false;
  const stationSuspect = useCallback((t: number) => suspectAt(qc, String(point?.stationId), t), [qc, point?.stationId]);
  // 0.38: the station's newest reading, for the latest-reading correction (none when stale or flagged by QC)
  const [minute, setMinute] = useState(0);  // a reading ages while the tab stays open: look again every minute
  useEffect(() => { const id = setInterval(() => setMinute((m) => m + 1), 60_000); return () => clearInterval(id); }, []);
  const readingSt = useMemo(() => {
    const maxAge = Object.values(calib?.models ?? {}).find((m) => m.nowcast?.ready)?.nowcast?.max_age_h;
    return modelPoint && station && maxAge ? readingStatus(station, qc, maxAge) : { reading: null, why: null };
  }, [modelPoint, station, qc, calib, minute]);
  const reading = readingSt.reading;
  const seriesQ = usePointSeries(manifest, modelPoint, choice, modelPoint && station, wnAvail, pointFits, reading);
  const baseSeries = modelPoint ? seriesQ.data ?? null : null;
  const loading = seriesQ.isFetching;
  // gap flow (valley channelling) at an opened pin or station in a valley or basin
  const gapKey = modelPoint ? (modelPoint.pinId ? `pin:${modelPoint.pinId}` : modelPoint.stationId != null ? `st:${modelPoint.stationId}` : null) : null;
  const gapFileAll = useGap(gapKey);
  const gapFile = gapFileAll && gapRelevant(gapFileAll.site) ? gapFileAll : null;
  const pointSnow = useMemo(() => {
    const point = modelPoint;
    if (!snowView || !snow || !point) return null;
    const qw = sampleField(snow.win.fine, point.nx, point.ny), qp = sampleField(snow.prior.fine, point.nx, point.ny);
    if (!qw || !qp) return null; // its tile is loading
    const q = atLevel(qw, point.terrain.elev, choice, globalFit);
    const p = atLevel(qp, point.terrain.elev, choice, globalFit);
    return classify(q, p, point.terrain);
  }, [snowView, snow, modelPoint, choice, globalFit]);
  // the opened point's marker, where it isn't a pin's: the answer its spot view gives, from the same series
  const cursorAnswer = !modelPoint || seriesQ.isFetching ? undefined
    : baseSeries ? spotVerdict(baseSeries, { lat: modelPoint.lat, lng: modelPoint.lng, ...dirsAt(pin, modelPoint.lat, modelPoint.lng) }, answerT)
    : seriesQ.isError ? null : undefined;
  // (while fetching, `missing` may still be the point opened before)
  const cursorFailed = seriesQ.isError || (!seriesQ.isFetching && !!(seriesQ.missing?.wind.length || seriesQ.missing?.gust.length));
  const spotWx = useMemo(() => modelPoint && { nx: modelPoint.nx, ny: modelPoint.ny, elev: modelPoint.terrain.elev }, [modelPoint]);
  // the point view shows one manifest: its weather and run names follow the series on screen
  const shownManifest = seriesQ.manifest ?? manifest;
  const pointWx = useWeather(shownManifest, s.a, spotWx, tMap, seriesQ.readAt);
  const pointWxAll = useWeatherAll(shownManifest, spotWx, tMap, seriesQ.readAt);
  const runOf = useCallback((m: string) => {
    const mm = shownManifest?.models[m];
    return mm && shownManifest ? describeRun(shownManifest, m, bracket(mm, s.t)) : null;
  }, [shownManifest, s.t]);
  const labels = useMemo(() => Object.fromEntries(Object.entries(manifest?.models ?? {}).map(([k, m]) => [k, m.label])), [manifest]);

  const closeDetail = useCallback(() => { opens(); setPoint(null); }, [opens]);
  const requestClose = useCallback(() => {
    if (history.state?.day) history.go(-2); // past the daily view and the point view
    else if (history.state?.detail) history.back(); // popstate closes it
    else closeDetail();
  }, [closeDetail]);

  useEffect(() => {
    if (history.state?.detail) history.replaceState(null, "", location.href); // reloaded with the view open
    const pop = () => {
      if (!pointRef.current) return;
      if (!history.state?.detail) closeDetail();
      else if (!history.state.day && PHONE.matches) setPoint((p) => p && { ...p, day: null, fromOutlook: false });
    };
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, [closeDetail]);

  useEffect(() => { document.body.classList.toggle("detail-open", !!point); }, [point]);

  const openDay = useCallback((day: number | null) => {
    if (day != null) pushDay();
    else if (history.state?.day) { history.back(); return; } // popstate closes it
    setPoint((p) => p && { ...p, day, fromOutlook: day != null && p.fromOutlook });
  }, []);
  const dayBack = point?.fromOutlook
    ? { label: "Outlook", go: () => { requestClose(); setCollapsed(false); } }
    : { label: "Spot view", go: () => openDay(null) };

  // keyboard: ← → step to the previous / next key time, Esc closes the point view
  const keys = useRef({ t: s.t, keyed, setTime, requestClose });
  keys.current = { t: s.t, keyed, setTime, requestClose };
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if ((e.target as Element | null)?.closest?.("input, select, textarea")) return;
      const k = keys.current;
      if (e.key === "Escape" && pointRef.current) k.requestClose();
      if (e.key === "ArrowLeft") k.setTime(stepKey(k.keyed, k.t, -1));
      if (e.key === "ArrowRight") k.setTime(stepKey(k.keyed, k.t, 1));
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, []);

  const flyTo = (lng: number, lat: number, zoom: number) => {
    map?.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), zoom) });
    if (!wide) setCollapsed(true);
  };
  const openPin = (p: Pin, day: number | null = null) => { flyTo(p.lng, p.lat, 13); showPoint(p.lng, p.lat, p, null, null, day); };
  const openStation = (st: Station, fly: boolean) => { if (fly) flyTo(st.lng, st.lat, 12); showPoint(st.lng, st.lat, null, st); };
  const openSpot = (sp: Spot, day: number | null = null) => (sp.pin ? openPin(sp.pin, day) : openProv(sp.site!, null, day));
  const openProv = (site: ProvSite, added: Pin | null, day: number | null = null) => {
    if (added) { openPin(added, day); return; }
    flyTo(site.lng, site.lat, 12);
    showPoint(site.lng, site.lat, null, null, pinName(site), day);
  };

  /** A provisional site becomes a shared pin (the same call as the point view's Pin button). */
  const addProv = async (site: ProvSite): Promise<boolean> => {
    try {
      const p = await pinsApi.add(pinName(site), site.lng, site.lat);
      setPoint((cur) => (cur && !cur.pinId && cur.lng === site.lng && cur.lat === site.lat ? { ...cur, pinId: p.id } : cur));
      toast(`Pinned "${p.name}".`, 2500);
      return true;
    } catch (err) {
      toast((err as Error).message);
      return false;
    }
  };
  // the provisional sites in view, thinned like the stations
  const provOnMap = useMemo(() => (s.prov && mapView
    ? thinOnScreen(mapSites(SITES, dismissed, pins).filter((x) => nearView(mapView.box, x.lng, x.lat)), mapView.zoom, PROV_GAP_PX)
    : []), [s.prov, dismissed, pins, mapView]);

  const startAdd = () => { requestClose(); setCollapsed(true); setAdding("pick"); };
  const pickAdd = () => { if (map) { const c = map.getCenter(); setAdding({ lng: c.lng, lat: c.lat }); } };
  const saveAdd = async (v: AddPinValues): Promise<string | null> => {
    if (typeof adding !== "object" || !adding) return "Pick a spot first.";
    try {
      const p = await pinsApi.add(v.name, adding.lng, adding.lat, { acceptable: v.acceptable, preferred: v.preferred, description: v.description });
      setAdding(null);
      selectTab("pins");
      toast(`Pinned "${p.name}".`, 2500);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  const selectTab = (which: Tab) => { set({ tab: which }); setCollapsed(false); };
  const now = Number.isFinite(s.t) ? s.t : Date.now();
  const here: HereCtx | null = !modelPoint || !baseSeries ? null : {
    name: pin?.name ?? (station ? `${station.name} station` : "This spot"), elev: modelPoint.terrain.elev, t: now,
    kind: modelPoint.pinId ? "pin" : station ? "station" : "point", series: baseSeries, fits: pointFits, wnTables: wnAvail, gap: gapFile,
    middle: middleModel(baseSeries, { lat: modelPoint.lat, lng: modelPoint.lng, ...dirsAt(pin, modelPoint.lat, modelPoint.lng) }, now), nowWhy: readingSt.why,
  };
  const mapNow = Number.isFinite(tMap) ? tMap : Date.now();
  const center = useMemo(() => (map ? map.getCenter() : null), [map, view]);
  // ~400 stations over BC + Alberta: only those in view, none when zoomed far out, thinned so markers don't pile up
  const stationsShown = useMemo(() => {
    if (!map || !stationData) return [];
    const b = map.getBounds();
    const box = { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
    return stationsInView(stationData.stations, box, map.getZoom(), (st) => !!obsAt(st, mapNow), point?.stationId ?? null);
  }, [map, stationData, view, mapNow, point?.stationId]);
  const label = (k: string) => manifest?.models[k]?.label ?? "";

  return (
    <>
      <div id="map" ref={mapEl} aria-label="Map" />
      {lost && (
        <button type="button" onClick={remount} style={{ position: "fixed", top: "40%", left: "50%", transform: "translateX(-50%)", zIndex: 5, padding: "10px 16px" }}>
          Map paused. Tap to reload the map
        </button>
      )}
      <Heading map={map} />
      <Swipe map={map} layer={layer} hidden={s.compare !== "swipe"} labelA={label(s.a)} labelB={label(s.b)} />

      <aside id="panel" className={collapsed ? "collapsed" : tab === "outlook" ? "outlook-open" : undefined}>
        <header>
          <h1>Slope wind</h1>
          <div className="tabs" role="tablist">
            <button role="tab" id="tabMap" aria-selected={tab === "map"} aria-controls="controls" onClick={() => selectTab("map")}>Map</button>
            <button role="tab" id="tabPins" aria-selected={tab === "pins"} aria-controls="pins" onClick={() => selectTab("pins")}>
              Spots <span id="pinCount">{spots.length ? `(${spots.length})` : ""}</span>
            </button>
            <button role="tab" id="tabOutlook" aria-selected={tab === "outlook"} aria-controls="outlook" onClick={() => selectTab("outlook")}>Outlook</button>
            <button role="tab" id="tabStations" aria-selected={tab === "stations"} aria-controls="stationsTab" onClick={() => selectTab("stations")}>Stations</button>
          </div>
          <button id="collapse" className="icon" aria-expanded={!collapsed} title={collapsed ? "Show panel" : "Hide panel"}
            onClick={() => setCollapsed((c) => !c)}>{collapsed ? "▸" : "▾"}</button>
        </header>
        <Controls s={s} picked={asked.a} set={set} manifest={manifest} hidden={tab !== "map"} fit={globalFit} here={here} onAddPin={startAdd} />
        <PinsTab hidden={tab !== "pins"} api={pinsApi} spots={spots} views={pinViews} bearing={bearing} range={[s.smin, s.scale]} s={s} set={set}
          dismissed={dismissed} setDismissed={setDismissed} onOpen={openSpot} onAdd={addProv} toast={toast} states={spotStates} shown={pinsShown} />
        <Outlook hidden={tab !== "outlook"} on={tab === "outlook" && !collapsed} manifest={manifest} choice={choice} spots={spots} views={pinViews}
          onOpen={(spot, at) => { openSpot(spot, dayStart(at)); setTime(at); }} />
        <StationsTab hidden={tab !== "stations"} data={stationData} t={now} center={center} onOpen={(st) => openStation(st, true)} />
      </aside>

      {adding === "pick" && <AddPinCrosshair onPick={pickAdd} onCancel={() => setAdding(null)} />}
      {adding && adding !== "pick" && <AddPinModal at={adding} onSave={saveAdd} onCancel={() => setAdding(null)} />}

      <TimeBar times={times} t={s.t} setTime={setTime} status={status} warn={statusWarn} observed={tab === "stations"} sun={center && { lat: center.lat, lng: center.lng }} pinned={s.pt} setPinned={(pt) => set({ pt })}
        refreshing={refreshing} onRefresh={refresh} />

      {point && station && !modelPoint && (
        <StationDetail key={`st-${point.id}`} st={station} pin={pin} suspectAt={stationSuspect} s={s} t={now} setTime={setTime}
          onForecast={manifest?.terrain ? openForecast : null} opening={opening === point.id} returned={!!point.returned} onClose={requestClose} />
      )}
      {modelPoint && (
        <Detail key={modelPoint.id} point={modelPoint} onBack={station ? closeForecast : null} pin={pin} station={station} nowWhy={readingSt.why} suspect={suspect} decoupled={decoupled} snow={pointSnow} wnTables={wnAvail} fits={pointFits} wx={pointWxAll} runOf={runOf}
          day={point!.day} onDay={openDay} dayBack={dayBack}
          gap={gapFile} here={here} bearing={bearing} labels={labels} s={s} set={set} series={baseSeries} loading={loading} failed={seriesQ.isError} missing={seriesQ.missing} oldSince={seriesQ.oldSince} setTime={setTime}
          onClose={requestClose} />
      )}

      <Toast {...toastState} />

      {/* pin markers mount empty until their data is in; the card shows on hover where it's thinned out */}
      {map && pinsDrawn.shown.map((p) => {
        const v = pinViews.get(p.id);
        return (
          <MapMarker key={p.id} map={map} lng={p.lng} lat={p.lat} className="glyph-marker pin" toggles={{ "no-card": !pinsDrawn.cards.has(p.id) }}
            onClick={() => openPin(p)}>
            {v && <GlyphMarkerBody info={v.info} bearing={bearing} range={[s.smin, s.scale]} name={p.name} />}
          </MapMarker>
        );
      })}
      {map && modelPoint && !pin && (
        <MapMarker key={`cursor-${modelPoint.id}`} map={map} lng={modelPoint.lng} lat={modelPoint.lat} className="glyph-marker cursor">
          <GlyphMarkerBody info={cardInfo(modelPoint.terrain, s.flatDeg, cursorAnswer, pointWx, cursorFailed)} bearing={bearing} range={[s.smin, s.scale]} />
        </MapMarker>
      )}
      {map && provOnMap.map((site) => <ProvMarker key={site.id} map={map} site={site} onClick={(x) => openProv(x, null)} />)}
      {map && stationsShown.filter((st) => s.stations || st.id === point?.stationId).map((st) => (
        <StationMarker key={st.id} map={map} st={st} t={mapNow} open={st.id === point?.stationId} bearing={bearing} onClick={(x) => openStation(x, false)} />
      ))}
    </>
  );
}
