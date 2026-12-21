// Plan view of a slope: the brown arrow is the fall line (downhill), and the wind arrows blow across it.
// The shown wind takes the slope hue (same scale as the map); other models are thin grey arrows.
// North up by default; give `bearing` (the map's) to turn it with the map, like the Glyph beside it.

import { useId } from "react";
import { offUpslope, slopeText } from "../lib/slopecolor";
import { bearingVec, bftLabel, slopeCaption, windToward } from "../lib/slopediagram";

export interface DiagramWind { speed: number; from: number; up: number; cross: number }

const CALM = "#9aa0a6";
export const windColor = (w: DiagramWind, slope: number): string => (w.speed < 1 ? CALM : slopeText(offUpslope(w.up, w.speed, slope)));

/** Arrow centred on the origin, tip at (x, y). Widths and head sizes are in user units. */
const arrow = (x: number, y: number, col: string, w: number, hl: number, hw: number, key?: string | number) => {
  const L = Math.hypot(x, y) || 1, ux = x / L, uy = y / L;
  const bx = x - ux * hl, by = y - uy * hl;
  return (
    <g key={key}>
      <line x1={-x} y1={-y} x2={bx + ux} y2={by + uy} stroke={col} strokeWidth={w} strokeLinecap="round" />
      <path d={`M${x},${y}L${bx - uy * hw},${by + ux * hw}L${bx + uy * hw},${by - ux * hw}Z`} fill={col} />
    </g>
  );
};

/** size: px box. Compact is for pin rows: heavier strokes and bigger heads in screen px, no others, no label. */
export function SlopeDiagram({ aspect, slope, wind, others = [], size = 150, compact = false, bearing = 0 }: {
  aspect: number; slope: number; wind: DiagramWind; others?: DiagramWind[]; size?: number; compact?: boolean; bearing?: number;
}) {
  const id = useId();
  const k = 120 / size; // user units per screen px
  const R = compact ? 56 : 40, calm = wind.speed < 1;
  const len = (w: DiagramWind) => (compact ? 30 : 14) + (compact ? 40 : 24) * Math.min(w.speed, 60) / 60;
  const toward = (w: DiagramWind) => bearingVec(windToward(w.from), len(w) / 2);
  const [fx, fy] = bearingVec(aspect, R * 0.75);
  const [wx, wy] = toward(wind);
  return (
    <svg className="slope-diagram" viewBox="-60 -60 120 120" width={size} height={size} role="img" aria-label={slopeCaption(wind.up, wind.cross, wind.speed, slope)}>
      <defs>
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={-fx / 0.75} y1={-fy / 0.75} x2={fx / 0.75} y2={fy / 0.75}>
          <stop offset="0" stopColor="#7a6a52" /><stop offset="1" stopColor="#2a2622" />
        </linearGradient>
      </defs>
      <g transform={`rotate(${-bearing})`}>
        <circle r={R} fill={`url(#${id})`} stroke="#777" strokeWidth={compact ? k : 1} />
        {!compact && <text x="0" y="-48" className="sd-n" textAnchor="middle">N</text>}
        {!compact && !calm && others.map((o, i) => arrow(toward(o)[0], toward(o)[1], "#8a8a8a", 1, 6, 3, i))}
        {arrow(fx, fy, "#c08a50", compact ? 1.5 * k : 2, compact ? 5 * k : 7, compact ? 2.5 * k : 4)}
        {!calm && arrow(wx, wy, windColor(wind, slope), compact ? 2 * k : 3.5, compact ? 6 * k : 10, compact ? 3.5 * k : 5.5)}
      </g>
    </svg>
  );
}

/** Diagram plus its one-line caption, for the detail panel. */
export function SlopeFigure({ aspect, slope, wind, others }: { aspect: number; slope: number; wind: DiagramWind; others: DiagramWind[] }) {
  const calm = wind.speed < 1;
  return (
    <div className="slope-fig">
      <SlopeDiagram aspect={aspect} slope={slope} wind={wind} others={others} />
      <div className="sf-text">
        <b style={{ color: windColor(wind, slope) }}>{slopeCaption(wind.up, wind.cross, wind.speed, slope)}</b>
        <span>{!calm && `${bftLabel(wind.speed)} · `}brown arrow points downhill{!calm && ", grey arrows are the other models"}</span>
      </div>
    </div>
  );
}
