// Which way the view is looking, shown whenever the map is rotated or tilted. Replaces MapLibre's own compass:
// tapping resets to north-up and flat.
import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useState } from "react";
import { compass } from "../lib/data";
import { wrap360, windFromLooking } from "../lib/heading";

export function Heading({ map }: { map: MapLibreMap | null }) {
  const [v, setV] = useState({ bearing: 0, pitch: 0 });
  useEffect(() => {
    if (!map) return;
    const sync = () => setV({ bearing: map.getBearing(), pitch: map.getPitch() });
    sync();
    map.on("rotate", sync);
    map.on("pitch", sync);
    return () => { map.off("rotate", sync); map.off("pitch", sync); };
  }, [map]);

  const b = wrap360(v.bearing);
  if (!map || (Math.abs(b) < 0.5 || Math.abs(b - 360) < 0.5) && v.pitch < 5) return null;
  const deg = Math.round(b) % 360;
  return (
    <button type="button" id="heading" title="Reset to north-up and flat" aria-label={`Looking ${compass(b)}, ${deg} degrees. Reset to north up`}
      onClick={() => map.easeTo({ bearing: 0, pitch: 0, duration: 600 })}>
      <svg viewBox="-12 -12 24 24" width="28" height="28" aria-hidden="true">
        <circle r="11" className="hd-ring" />
        <g transform={`rotate(${-b})`}>
          <path d="M0 -9 L3.5 0 L-3.5 0 Z" className="hd-n" />
          <path d="M0 9 L3.5 0 L-3.5 0 Z" className="hd-s" />
        </g>
      </svg>
      <span className="hd-txt">
        <b>Looking {compass(b)} ({deg}°)</b>
        <small>= the view a {compass(windFromLooking(b))} wind blows along</small>
      </span>
    </button>
  );
}
