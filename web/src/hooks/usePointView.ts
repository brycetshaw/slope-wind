// The point view: what is open, how it opens and closes, its history entries, and the data it shows.

import type { Map as MapLibreMap, MapMouseEvent } from "maplibre-gl";
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { decoupledAt, suspectAt, type CalibFile, type FitUse, type Tune } from "../lib/calib";
import { bracket, terrainPoint, toNorm } from "../lib/data";
import { gapRelevant } from "../lib/gap";
import { nearbyName } from "../lib/map";
import { readingStatus, type Choice } from "../lib/pipeline";
import { closeSteps, dayEntry, describeRun, detailEntry, popped, spotFits } from "../lib/point";
import type { Settings } from "../lib/settings";
import { atLevel, classify } from "../lib/snow";
import { dirsAt, spotVerdict } from "../lib/spotsummary";
import { sampleField } from "../lib/tiles";
import type { Manifest, Pin, Station, Terrain } from "../lib/types";
import { wnTablesFor } from "../lib/windninja";
import { latestOnly } from "./latestOnly";
import { useAxis, useDecouple, useGap, usePointSeries, useQc, useWeather, useWeatherAll, useWindNinja, type useSnow, type useStations } from "./queries";
import { flushSettingsUrl } from "./useSettings";

// On a phone the point view fills the screen (style.css); the back gesture closes it too.
const PHONE = matchMedia("(max-width: 700px)");

export interface PointState {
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
export type ModelPoint = PointState & { terrain: Terrain };

let pointIds = 0;

/** On a phone the daily view has its own history entry, so the back gesture leaves it before the point view. */
function pushDay(): void {
  const entry = dayEntry(history.state, PHONE.matches);
  if (!entry) return;
  flushSettingsUrl();
  history.pushState(entry, "", location.href);
}

/** The opened point and the ways in and out of it. */
export function usePointView(manifest: Manifest | null, map: MapLibreMap | null, toast: (msg: string) => void) {
  const [point, setPoint] = useState<PointState | null>(null);
  const pointRef = useRef(point);
  pointRef.current = point;
  // every open and close takes a number: a slower, older one's answer is dropped
  const [opens] = useState(latestOnly);
  // everything from the models hangs on this: null while only a station's own readings are shown
  const modelPoint = point?.terrain ? point as ModelPoint : null;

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
    const entry = detailEntry(history.state, PHONE.matches, !!pointRef.current);
    if (entry) {
      flushSettingsUrl(); // the new entry copies the URL: not a stale one
      history.pushState(entry, "", location.href);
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

  const closeDetail = useCallback(() => { opens(); setPoint(null); }, [opens]);
  const requestClose = useCallback(() => {
    const steps = closeSteps(history.state);
    if (steps) history.go(-steps); // popstate closes it
    else closeDetail();
  }, [closeDetail]);

  const openDay = useCallback((day: number | null) => {
    if (day != null) pushDay();
    else if (history.state?.day) { history.back(); return; } // popstate closes it
    setPoint((p) => p && { ...p, day, fromOutlook: day != null && p.fromOutlook });
  }, []);
  return { point, setPoint, pointRef, modelPoint, showPoint, opening, openForecast, closeForecast, closeDetail, requestClose, openDay };
}

/** The back gesture, and the page behind an open point view. */
export function usePointHistory(point: PointState | null, pointRef: RefObject<PointState | null>, setPoint: Dispatch<SetStateAction<PointState | null>>, closeDetail: () => void) {
  useEffect(() => {
    if (history.state?.detail) history.replaceState(null, "", location.href); // reloaded with the view open
    const pop = () => {
      if (!pointRef.current) return;
      const to = popped(history.state, PHONE.matches);
      if (to === "close") closeDetail();
      else if (to === "spot") setPoint((p) => p && { ...p, day: null, fromOutlook: false });
    };
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, [closeDetail]);

  useEffect(() => { document.body.classList.toggle("detail-open", !!point); }, [point]);
}

/** A click on the map opens that spot, unless the click is spoken for. */
export function useClickToOpen(map: MapLibreMap | null, showPoint: (lng: number, lat: number) => void, taken: RefObject<unknown>) {
  const showRef = useRef(showPoint);
  showRef.current = showPoint;
  useEffect(() => {
    if (!map) return;
    const onClick = (e: MapMouseEvent) => { if (!taken.current) showRef.current(e.lngLat.lng, e.lngLat.lat); };
    map.on("click", onClick);
    return () => { map.off("click", onClick); };
  }, [map]);
}

interface DataArgs {
  manifest: Manifest | null;
  s: Settings;
  tMap: number;
  modelPoint: ModelPoint | null;
  /** The open point's station, whether or not the latest file has it. */
  stationId: string | null | undefined;
  pin: Pin | null;
  station: Station | null;
  stationData: ReturnType<typeof useStations>;
  calib: CalibFile | null;
  tune: Tune;
  choice: Choice;
  globalFit: FitUse;
  snow: ReturnType<typeof useSnow>;
  snowView: boolean;
  /** The time the marker answers for. */
  answerT: number;
}

/** What the open point view and its marker show. */
export function usePointData({ manifest, s, tMap, modelPoint, stationId, pin, station, stationData, calib, tune, choice, globalFit, snow, snowView, answerT }: DataArgs) {
  const qc = useQc();
  const dcpl = useDecouple();
  const axes = useAxis();
  const wnFile = useWindNinja();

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
  const stationSuspect = useCallback((t: number) => suspectAt(qc, String(stationId), t), [qc, stationId]);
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

  return { wnAvail, pointFits, suspect, decoupled, stationSuspect, readingSt, seriesQ, baseSeries, loading, gapFile, pointSnow,
    cursorAnswer, cursorFailed, pointWx, pointWxAll, runOf };
}
