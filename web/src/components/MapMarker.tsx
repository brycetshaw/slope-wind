import maplibregl, { type Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Props {
  map: MapLibreMap;
  lng: number;
  lat: number;
  /** Fixed classes of the marker element. */
  className: string;
  /** Classes switched on and off. */
  toggles?: Record<string, boolean>;
  title?: string;
  onClick?: () => void;
  children: ReactNode;
}

/** A MapLibre marker whose content is rendered by React. Clicks on it don't reach the map. */
export function MapMarker({ map, lng, lat, className, toggles, title, onClick, children }: Props) {
  const [el] = useState(() => {
    const d = document.createElement("div");
    d.className = className;
    return d;
  });
  const marker = useRef<maplibregl.Marker | null>(null);
  const click = useRef(onClick);
  click.current = onClick;

  useEffect(() => {
    const m = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([lng, lat]).addTo(map);
    marker.current = m;
    const onEl = (e: MouseEvent) => { e.stopPropagation(); click.current?.(); };
    el.addEventListener("click", onEl);
    return () => { el.removeEventListener("click", onEl); m.remove(); marker.current = null; };
  }, [map, el]);
  useEffect(() => { marker.current?.setLngLat([lng, lat]); }, [lng, lat]);
  useEffect(() => {
    for (const [k, on] of Object.entries(toggles ?? {})) el.classList.toggle(k, on);
  });
  useEffect(() => { if (title != null) el.title = title; }, [el, title]);

  return createPortal(children, el);
}
