import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useState } from "react";
import type { SlopeWindLayer } from "../lib/layer";

/** Drag handle splitting the map between model A (left) and B (right). */
export function Swipe({ map, layer, hidden, labelA, labelB }: {
  map: MapLibreMap | null; layer: SlopeWindLayer | null; hidden: boolean; labelA: string; labelB: string;
}) {
  const [split, setSplit] = useState(layer?.split ?? 0.5);
  // a map made anew (after a lost GL context) has a new layer: give it the handle's position
  useEffect(() => { if (layer) { layer.split = split; map?.triggerRepaint(); } }, [layer]); // eslint-disable-line react-hooks/exhaustive-deps
  const start = (e: React.PointerEvent) => {
    if (!map || !layer) return;
    e.preventDefault();
    const move = (ev: PointerEvent) => {
      const r = map.getContainer().getBoundingClientRect();
      layer.split = Math.min(0.98, Math.max(0.02, (ev.clientX - r.left) / r.width));
      setSplit(layer.split);
      map.triggerRepaint();
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div id="swipe" hidden={hidden} style={{ left: `${split * 100}%` }}>
      <div className="grip" title="Drag to compare" onPointerDown={start} />
      <span className="lab a">◀ {labelA}</span>
      <span className="lab b">{labelB} ▶</span>
    </div>
  );
}
