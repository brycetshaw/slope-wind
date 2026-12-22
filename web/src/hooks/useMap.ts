import type { JumpToOptions, Map as MapLibreMap } from "maplibre-gl";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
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
  /** The WebGL context was lost (the browser took the GPU memory back): the map draws nothing until remade. */
  lost: boolean;
  /** Make the map anew (after a lost context), at the same view. */
  remount: () => void;
}

/** Create the map in a container, with the slope-wind layer. */
export function useMap(container: RefObject<HTMLDivElement | null>, wide: boolean): MapState {
  const [gen, setGen] = useState(0);
  // the camera of a map made anew (removing a map also takes its position out of the URL hash)
  const camera = useRef<JumpToOptions | null>(null);
  const [state, setState] = useState<Omit<MapState, "remount">>({ map: null, layer: null, ready: false, bearing: 0, view: 0, lost: false });
  // the old map goes out of the state in the same render as the remount: no effect may reach it once removed
  const remount = useCallback(() => {
    setState((s) => ({ ...s, map: null, layer: null, ready: false }));
    setGen((g) => g + 1);
  }, []);

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const map = createMap(el, wide);
    if (camera.current) map.jumpTo(camera.current);
    const layer = new SlopeWindLayer();
    setState((s) => ({ ...s, map, layer, ready: false, lost: false }));
    const labels = () => map.getContainer().classList.toggle("st-labels", map.getZoom() >= STATION_LABEL_ZOOM);
    map.on("load", () => {
      addLayers(map, layer);
      labels();
      setState((s) => ({ ...s, ready: true, bearing: map.getBearing() }));
    });
    map.on("rotate", () => setState((s) => ({ ...s, bearing: map.getBearing() })));
    map.on("zoomend", labels);
    map.on("moveend", () => setState((s) => ({ ...s, view: s.view + 1 })));
    // A lost context draws black and MapLibre won't bring our layer's textures back: preventDefault asks the
    // browser to restore the context, and once it does (or on a tap on the notice) the map is made anew.
    const canvas = map.getCanvas();
    const lost = (e: Event) => { e.preventDefault(); setState((s) => ({ ...s, lost: true })); };
    const restored = () => remount();
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restored);
    return () => {
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
      camera.current = { center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() };
      map.remove();
    };
  }, [container, wide, gen, remount]);

  return { ...state, remount };
}
