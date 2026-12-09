// Stations as dots: x = station elevation, y = a value (the error of a variant there), with a zero
// line, a 24 px hit area per dot and a tooltip. Clicking a dot selects the station.

import { useState } from "react";

export interface Dot { id: string; label: string; x: number; y: number; color: string; open: boolean }

const W = 1000, H = 260, P = { l: 40, r: 10, t: 10, b: 26 };

export function Scatter({ dots, yLabel, onPick, selected }: { dots: Dot[]; yLabel: string; onPick: (id: string) => void; selected: string | null }) {
  const [hover, setHover] = useState<Dot | null>(null);
  if (!dots.length) return null;
  const xs = dots.map((d) => d.x), ys = dots.map((d) => d.y);
  const x0 = Math.floor(Math.min(...xs) / 500) * 500, x1 = Math.ceil(Math.max(...xs) / 500) * 500;
  const ym = Math.max(5, Math.ceil(Math.max(...ys.map(Math.abs)) / 5) * 5);
  const X = (v: number) => P.l + ((v - x0) / (x1 - x0 || 1)) * (W - P.l - P.r);
  const Y = (v: number) => P.t + ((ym - v) / (2 * ym)) * (H - P.t - P.b);
  const yt = [-ym, -ym / 2, 0, ym / 2, ym];
  const xt: number[] = [];
  for (let v = x0; v <= x1; v += 500) xt.push(v);
  return (
    <div className="chart scatter">
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`${yLabel} by station elevation`}>
        {yt.map((v) => (
          <g key={v}>
            <line x1={P.l} x2={W - P.r} y1={Y(v)} y2={Y(v)} className={v === 0 ? "zero" : "grid"} />
            <text x={P.l - 5} y={Y(v) + 4} textAnchor="end" className="tick">{v > 0 ? `+${v}` : v}</text>
          </g>
        ))}
        {xt.map((v) => <text key={v} x={X(v)} y={H - 8} textAnchor="middle" className="tick">{v} m</text>)}
        {dots.map((d) => (
          <g key={d.id} onPointerEnter={() => setHover(d)} onPointerLeave={() => setHover(null)} onClick={() => onPick(d.id)} style={{ cursor: "pointer" }}>
            <circle cx={X(d.x)} cy={Y(d.y)} r={12} fill="transparent" />
            <circle cx={X(d.x)} cy={Y(d.y)} r={d.id === selected ? 6 : 4.5} fill={d.open ? d.color : "none"} stroke={d.id === selected ? "#fff" : d.color}
              strokeWidth={d.id === selected ? 2 : 1.5} />
          </g>
        ))}
      </svg>
      {hover && (
        <div className="tip" style={{ left: `${(X(hover.x) / W) * 100}%`, top: 0 }}>
          <div className="tip-r"><b>{hover.y > 0 ? "+" : ""}{hover.y.toFixed(1)} km/h</b></div>
          <div className="tip-r"><span>{hover.label}, {Math.round(hover.x)} m{hover.open ? "" : " (sheltered)"}</span></div>
        </div>
      )}
    </div>
  );
}
