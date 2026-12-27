// Adding a pin: from the crosshair (pan under the centre pin, then the details), or from a provisional site.

import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { AddPinValues } from "../components/AddPin";
import { pinName, type ProvSite } from "../lib/provisional";
import type { Tab } from "../lib/settings";
import type { PointState } from "./usePointView";
import type { usePins } from "./usePins";

interface Args {
  map: MapLibreMap | null;
  pinsApi: ReturnType<typeof usePins>;
  toast: (msg: string, ms?: number) => void;
  setPoint: Dispatch<SetStateAction<PointState | null>>;
  requestClose: () => void;
  setCollapsed: (collapsed: boolean) => void;
  selectTab: (which: Tab) => void;
}

export function useAddPin({ map, pinsApi, toast, setPoint, requestClose, setCollapsed, selectTab }: Args) {
  // pan under the centre pin ("pick"), then the details modal at the chosen spot
  const [adding, setAdding] = useState<null | "pick" | { lng: number; lat: number }>(null);
  const addingRef = useRef(adding);
  addingRef.current = adding;
  // when the add-pin flow ends, focus goes back to its button (if the panel still shows it)
  const wasAdding = useRef(false);
  useEffect(() => {
    if (wasAdding.current && !adding) document.getElementById("addPinBtn")?.focus();
    wasAdding.current = !!adding;
  }, [adding]);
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

  return { adding, addingRef, startAdd, pickAdd, saveAdd, cancelAdd: () => setAdding(null), addProv };
}
