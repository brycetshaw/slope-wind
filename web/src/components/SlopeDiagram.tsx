// Plan view (north up) of a slope: the brown arrow is the fall line (downhill), and the wind arrows blow across it.
// The shown wind takes the slope hue (same scale as the map); other models are thin grey arrows.

import { offUpslope, slopeText } from "../lib/slopecolor";
import { bearingVec, bftLabel, slopeCaption, windToward } from "../lib/slopediagram";

export interface DiagramWind { speed: number; from: number; up: number; cross: number }

const arrow = (x: number, y: number, col: string, w: number, key?: string | number) => {
  const L = Math.hypot(x, y) || 1, ux = x / L, uy = y / L, hl = w * 2.4 + 3, hw = w * 1.3 + 2;
  const bx = x - ux * hl, by = y - uy * hl;
  return (
    <g key={key}>
      <line x1={-x} y1={-y} x2={bx} y2={by} stroke={col} strokeWidth={w} strokeLinecap="round" />
      <path d={`M${x},${y}L${bx - uy * hw},${by + ux * hw}L${bx + uy * hw},${by - ux * hw}Z`} fill={col} />
    </g>
  );
};

/** size: px box. Compact drops the others and the labels (for pin rows). */
export function SlopeDiagram({ aspect, slope, wind, others = [], size = 150, compact = false }: {
  aspect: number; slope: number; wind: DiagramWind; others?: DiagramWind[]; size?: number; compact?: boolean;
}) {
  const col = slopeText(offUpslope(wind.up, wind.speed, slope));
  const R = 40, len = (w: DiagramWind) => 14 + 24 * Math.min(w.speed, 60) / 60;
  const toward = (w: DiagramWind) => bearingVec(windToward(w.from), len(w));
  const [fx, fy] = bearingVec(aspect, R * 0.75);
  const grad = `sd-${Math.round(aspect)}`;
  return (
    <svg className="slope-diagram" viewBox="-60 -60 120 120" width={size} height={size} role="img" aria-label={slopeCaption(wind.up, wind.cross, wind.speed, slope)}>
      <defs>
        <linearGradient id={grad} gradientUnits="userSpaceOnUse" x1={-fx / 0.75} y1={-fy / 0.75} x2={fx / 0.75} y2={fy / 0.75}>
          <stop offset="0" stopColor="#7a6a52" /><stop offset="1" stopColor="#2a2622" />
        </linearGradient>
      </defs>
      <circle r={R} fill={`url(#${grad})`} stroke="#555" />
      {arrow(fx, fy, "#c08a50", 1.2)}
      {!compact && <text x="0" y="-48" className="sd-n" textAnchor="middle">N</text>}
      {!compact && others.map((o, i) => arrow(toward(o)[0] / 2, toward(o)[1] / 2, "#8a8a8a", 1, i))}
      {arrow(toward(wind)[0] / 2, toward(wind)[1] / 2, col, compact ? 3 : 3.5)}
    </svg>
  );
}

/** Diagram plus its one-line caption, for the detail panel. */
export function SlopeFigure({ aspect, slope, wind, others }: { aspect: number; slope: number; wind: DiagramWind; others: DiagramWind[] }) {
  return (
    <div className="slope-fig">
      <SlopeDiagram aspect={aspect} slope={slope} wind={wind} others={others} />
      <div className="sf-text">
        <b style={{ color: slopeText(offUpslope(wind.up, wind.speed, slope)) }}>{slopeCaption(wind.up, wind.cross, wind.speed, slope)}</b>
        <span>{bftLabel(wind.speed)} · brown arrow points downhill, grey arrows are the other models</span>
      </div>
    </div>
  );
}
