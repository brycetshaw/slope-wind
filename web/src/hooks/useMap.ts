import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useState, type RefObject } from "react";
import { SlopeWindLayer } from "../lib/layer";
import { STATION_LABEL_ZOOM, addLayers, createMap } from "../lib/map";

export interface MapState {
  map: MapLibreMap | null;
  layer: SlopeWindLayer | null;
  /** Style loaded and our layers added (the layer has its GL context). */
  ready: boolean;
  bearing: number;
  /** Bumped after every move, so view-dependent things recompute. */
  view: number;
}

/** Create the map in a container, with the slope-wind layer. */
export function useMap(container: RefObject<HTMLDivElement | null>, wide: boolean): MapState {
  const [state, setState] = useState<MapState>({ map: null, layer: null, ready: false, bearing: 0, view: 0 });

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const map = createMap(el, wide);
    const layer = new SlopeWindLayer();
    setState((s) => ({ ...s, map, layer }));
    const labels = () => map.getContainer().classList.toggle("st-labels", map.getZoom() >= STATION_LABEL_ZOOM);
    map.on("load", () => {
      addLayers(map, layer);
      labels();
      setState((s) => ({ ...s, ready: true, bearing: map.getBearing() }));
    });
    map.on("rotate", () => setState((s) => ({ ...s, bearing: map.getBearing() })));
    map.on("zoomend", labels);
    map.on("moveend", () => setState((s) => ({ ...s, view: s.view + 1 })));
    return () => map.remove();
  }, [container, wide]);

  return state;
}
