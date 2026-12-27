// The pins on the map and in the lists: which are drawn, and what each one's card says.

import type { Map as MapLibreMap } from "maplibre-gl";
import { useMemo } from "react";
import type { PinView } from "../components/PinsTab";
import { cardInfo } from "../lib/glyph";
import { pinsOnMap } from "../lib/pins";
import type { Choice } from "../lib/pipeline";
import type { Spot } from "../lib/spots";
import { spotVerdict } from "../lib/spotsummary";
import type { Manifest, Pin } from "../lib/types";
import { usePinData } from "./queries";
import { useSpotSeries } from "./useSpotSeries";
import { terrainView } from "./useTerrain";

interface Args {
  map: MapLibreMap | null;
  /** Counts the map's moves. */
  view: number;
  pins: Pin[];
  /** The opened point's pin, drawn wherever it is. */
  openId: string | null;
  /** The pins and provisional sites, as the lists show them. */
  spots: Spot[];
  /** The spot list is open. */
  pinsShown: boolean;
  manifest: Manifest | null;
  model: string;
  tMap: number;
  /** The time the cards answer for. */
  answerT: number;
  flatDeg: number;
  choice: Choice;
  /** The map's own wind is in. */
  windReady: boolean;
}

export function usePinViews({ map, view, pins, openId, spots, pinsShown, manifest, model, tMap, answerT, flatDeg, choice, windReady }: Args) {
  // The pins drawn: in view and thinned like the stations; cards only when zoomed in and apart.
  // Their terrain is the 30 m the point view shows, at any zoom (hooks/queries usePinTerrain, lib/pinterrain): kept
  // from earlier visits, else one small file, else that pin's own tile for those drawn (or listed); a pin's card
  // and arrow wait for it. Weather only for those drawn, or all with the list open.
  const mapView = useMemo(() => (map ? terrainView(map) : null), [map, view]);
  const pinsDrawn = useMemo(() => (mapView ? pinsOnMap(pins, mapView.box, mapView.zoom, openId) : { shown: [], cards: new Set<string>() }),
    [pins, mapView, openId]);
  const pinsActive = useMemo(() => new Set((pinsShown ? spots : pinsDrawn.shown).map((p) => p.id)), [spots, pinsShown, pinsDrawn]);
  const pinData = usePinData(manifest, spots, model, tMap, pinsActive);
  // the pins' wind, as their spot views have it: every model's series for those drawn (and, with the list open, all
  // spots), read once the map's own wind is in
  const seriesSpots = useMemo(() => spots.filter((p) => pinsActive.has(p.id)), [spots, pinsActive]);
  const { states: spotStates } = useSpotSeries(manifest, seriesSpots, (id) => pinData.get(id)?.terrain, choice, windReady, { cloud: false });
  const pinViews = new Map<string, PinView>();
  for (const p of spots) {
    const d = pinData.get(p.id);
    if (!d) continue;
    const state = spotStates.get(p.id);
    const answer = state === "error" ? null : state && spotVerdict(state.series, p, answerT);
    const failed = state === "error" || !!state?.failed;
    pinViews.set(p.id, { terrain: d.terrain, info: cardInfo(d.terrain, flatDeg, answer, d.wx, failed) });
  }
  return { mapView, pinsDrawn, pinViews, spotStates };
}
