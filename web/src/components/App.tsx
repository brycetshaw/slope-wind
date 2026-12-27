// The app: map, side panel (map settings, pins, stations, provisional pins), time bar, and the point view.
// MapLibre and the WebGL layer are driven imperatively from effects; everything else is React.

import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { setUnit } from "../lib/units";
import { useMap } from "../hooks/useMap";
import { usePins } from "../hooks/usePins";
import { useCalib, useManifest, useRefresh, useSnow, useStations, useTune, useWind } from "../hooks/queries";
import { fitUse } from "../lib/calib";
import { AUTO, modelAt } from "../lib/bestmodel";
import { choiceOf, mapUniforms, mapWind } from "../lib/pipeline";
import { useDismissed } from "../hooks/useDismissed";
import { useSettings } from "../hooks/useSettings";
import { useThrottled } from "../hooks/useThrottled";
import { useAddPin } from "../hooks/useAddPin";
import { usePinViews } from "../hooks/usePinViews";
import { useClickToOpen, usePointData, usePointHistory, usePointView } from "../hooks/usePointView";
import { dirsAt, middleModel } from "../lib/spotsummary";
import type { HereCtx } from "../lib/spotcorr";
import { cardInfo } from "../lib/glyph";
import { useTerrainPyramid } from "../hooks/useTerrain";
import { keyTimes, stepKey } from "../lib/keytimes";
import { clampTime, hourlyTimes } from "../lib/data";
import { prefetch } from "../lib/frames";
import { useNeed } from "../hooks/useNeed";
import { dayStart } from "../lib/chart";
import { thisHour } from "../lib/format";
import { applyBase, arrowFeatures, setArrows, setDataBounds, syncRelief } from "../lib/map";
import { describeRun } from "../lib/point";
import { PROV_GAP_PX, SITES, mapSites, pinName, type ProvSite } from "../lib/provisional";
import { mergeSpots, type Spot } from "../lib/spots";
import type { Tab } from "../lib/settings";
import type { Pin, Station } from "../lib/types";
import { upwindLimits } from "../lib/upwind";
import { Controls } from "./Controls";
import { Detail } from "./Detail";
import { StationDetail } from "./StationDetail";
import { GlyphMarkerBody } from "./Glyph";
import { Heading } from "./Heading";
import { MapMarker } from "./MapMarker";
import { Outlook } from "./Outlook";
import { PinsTab } from "./PinsTab";
import { AddPinCrosshair, AddPinModal } from "./AddPin";
import { ProvMarker } from "./ProvMarker";
import { StationMarker } from "./StationMarker";
import { nearView, obsAt, stationsInView, thinOnScreen } from "../lib/stations";
import { StationsTab } from "./StationsTab";
import { Swipe } from "./Swipe";
import { TimeBar } from "./TimeBar";
import { Toast, useToast } from "./Toast";

const wide = innerWidth > 700;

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
  const { point, setPoint, pointRef, modelPoint, showPoint, opening, openForecast, closeForecast, closeDetail, requestClose, openDay } = usePointView(manifest, map, toast);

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
  const answerT = Number.isFinite(s.t) ? s.t : Date.now();
  const { mapView, pinsDrawn, pinViews, spotStates } = usePinViews({ map, view, pins, openId: point?.pinId ?? null, spots, pinsShown,
    manifest, model: s.a, tMap, answerT, flatDeg: s.flatDeg, choice, windReady: wind !== null });

  const selectTab = (which: Tab) => { set({ tab: which }); setCollapsed(false); };
  const { adding, addingRef, startAdd, pickAdd, saveAdd, cancelAdd, addProv } = useAddPin({ map, pinsApi, toast, setPoint, requestClose, setCollapsed, selectTab });
  useClickToOpen(map, showPoint, addingRef);

  const pin = point?.pinId ? pins.find((p) => p.id === point.pinId) ?? null : null;
  const station = point?.stationId ? stationData?.stations.find((x) => x.id === point.stationId) ?? point.station : null;

  const { wnAvail, pointFits, suspect, decoupled, stationSuspect, readingSt, seriesQ, baseSeries, loading, gapFile, pointSnow,
    cursorAnswer, cursorFailed, pointWx, pointWxAll, runOf } = usePointData({ manifest, s, tMap, modelPoint, stationId: point?.stationId, pin, station,
    stationData, calib, tune, choice, globalFit, snow, snowView, answerT });
  const labels = useMemo(() => Object.fromEntries(Object.entries(manifest?.models ?? {}).map(([k, m]) => [k, m.label])), [manifest]);

  usePointHistory(point, pointRef, setPoint, closeDetail);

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

  // the provisional sites in view, thinned like the stations
  const provOnMap = useMemo(() => (s.prov && mapView
    ? thinOnScreen(mapSites(SITES, dismissed, pins).filter((x) => nearView(mapView.box, x.lng, x.lat)), mapView.zoom, PROV_GAP_PX)
    : []), [s.prov, dismissed, pins, mapView]);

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

      {adding === "pick" && <AddPinCrosshair onPick={pickAdd} onCancel={cancelAdd} />}
      {adding && adding !== "pick" && <AddPinModal at={adding} onSave={saveAdd} onCancel={cancelAdd} />}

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
