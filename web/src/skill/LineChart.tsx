// A small SVG line chart: time on x, one y axis, 2px lines, a crosshair that snaps to the nearest
// time with every series' value in the tooltip, and a legend that mirrors the lines.

import { useEffect, useMemo, useRef, useState } from "react";
import { dayStart } from "../lib/chart";
import { fmtDate, fmtTime } from "../lib/format";

export interface Line {
  key: string;
  label: string;
  color: string;
  /** [time ms, value | null] ascending */
  pts: [number, number | null][];
  /** Drawn a little heavier (the observations). */
  strong?: boolean;
  dashed?: boolean;
}

interface Props {
  lines: Line[];
  unit: string;
  height?: number;
  /** Time format for the axis: hours or days. */
  span?: "hours" | "days";
  yMin?: number;
}

const PAD = { l: 38, r: 10, t: 18, b: 22 };

function niceStep(range: number, target: number): number {
  const raw = range / target, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}


export function LineChart({ lines, unit, height = 220, span = "hours", yMin = 0 }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const g = useMemo(() => {
    const ts = new Set<number>();
    let x0 = Infinity, x1 = -Infinity, y1 = yMin + 1;
    for (const l of lines) for (const [t, v] of l.pts) {
      ts.add(t);
      if (t < x0) x0 = t;
      if (t > x1) x1 = t;
      if (v != null && v > y1) y1 = v;
    }
    const step = niceStep(y1 - yMin, 4);
    y1 = Math.ceil(y1 / step) * step;
    return { times: [...ts].sort((a, b) => a - b), x0, x1: x1 > x0 ? x1 : x0 + 1, y1, step };
  }, [lines, yMin]);

  const iw = Math.max(50, w - PAD.l - PAD.r), ih = height - PAD.t - PAD.b;
  const X = (t: number) => PAD.l + ((t - g.x0) / (g.x1 - g.x0)) * iw;
  const Y = (v: number) => PAD.t + ih - ((v - yMin) / (g.y1 - yMin)) * ih;

  const paths = lines.map((l) => {
    let d = "", pen = false, prev = -Infinity;
    const gap = span === "days" ? 1.5 * 86400e3 : 3 * 3600e3; // break the line over missing data
    for (const [t, v] of l.pts) {
      if (v == null || t - prev > gap) pen = false;
      if (v != null) { d += `${pen ? "L" : "M"}${X(t).toFixed(1)},${Y(v).toFixed(1)}`; pen = true; prev = t; }
    }
    return d;
  });

  const yTicks: number[] = [];
  for (let v = yMin; v <= g.y1 + 1e-9; v += g.step) yTicks.push(v);
  const days = Math.max(1, Math.round((g.x1 - g.x0) / 86400e3));
  const every = Math.max(1, Math.ceil(days / Math.max(2, Math.floor(iw / 70))));
  const xTicks: number[] = [];
  // the Rockies' midnights; 26 h on from one is in the next day, clock changes included
  const next = (t: number) => dayStart(t + 26 * 3600e3);
  // without a single point there is no time to format, and no tick
  if (g.times.length) for (let t = next(dayStart(g.x0)), i = 0; t <= g.x1; t = next(t), i++) if (i % every === 0) xTicks.push(t);

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    if (!g.times.length) return;
    const r = (e.currentTarget as SVGRectElement).getBoundingClientRect();
    const t = g.x0 + ((e.clientX - r.left) / r.width) * (g.x1 - g.x0);
    let lo = 0, hi = g.times.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (g.times[m] < t) lo = m + 1; else hi = m; }
    const best = lo > 0 && Math.abs(g.times[lo - 1] - t) < Math.abs(g.times[lo] - t) ? lo - 1 : lo;
    setHover(g.times[best]);
  };
  const valueAt = (l: Line, t: number) => l.pts.find((p) => p[0] === t)?.[1] ?? null;

  return (
    <div className="chart" ref={wrap}>
      <ul className="legend">
        {lines.map((l) => (
          <li key={l.key}><svg width="18" height="8" aria-hidden><line x1="1" x2="17" y1="4" y2="4" stroke={l.color} strokeWidth={l.strong ? 3 : 2} strokeDasharray={l.dashed ? "4 3" : undefined} strokeLinecap="round" /></svg>{l.label}</li>
        ))}
      </ul>
      <svg width={w} height={height} role="img" aria-label={`Chart: ${lines.map((l) => l.label).join(", ")}`}>
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={PAD.l + iw} y1={Y(v)} y2={Y(v)} className="grid" />
            <text x={PAD.l - 5} y={Y(v) + 4} textAnchor="end" className="tick">{v}</text>
          </g>
        ))}
        <text x={4} y={10} className="tick">{unit}</text>
        {xTicks.map((t) => <text key={t} x={X(t)} y={height - 6} textAnchor="middle" className="tick">{fmtDate(t)}</text>)}
        {lines.map((l, i) => (
          <path key={l.key} d={paths[i]} fill="none" stroke={l.color} strokeWidth={l.strong ? 2.5 : 2}
            strokeDasharray={l.dashed ? "5 4" : undefined} strokeLinejoin="round" strokeLinecap="round" />
        ))}
        {hover != null && <line x1={X(hover)} x2={X(hover)} y1={PAD.t} y2={PAD.t + ih} className="cross" />}
        <rect x={PAD.l} y={PAD.t} width={iw} height={ih} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
      </svg>
      {hover != null && (
        <div className="tip" style={{ left: Math.min(X(hover) + 12, w - 190), top: PAD.t }}>
          <div className="tip-h">{span === "days" ? fmtDate(hover) : fmtTime(hover)}</div>
          {lines.map((l) => {
            const v = valueAt(l, hover);
            return (
              <div key={l.key} className="tip-r">
                <svg width="14" height="6" aria-hidden><line x1="1" x2="13" y1="3" y2="3" stroke={l.color} strokeWidth="2" /></svg>
                <b>{v == null ? "–" : Math.round(v)}</b> <span>{l.label}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
