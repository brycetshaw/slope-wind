// Point detail chart: small multiples sharing one time axis, one line per series (see lib/chart.ts).
// Desktop: hover crosshair + tooltip, click to pick a time. Touch screens: no tooltip (it jumps
// around under a finger); a fixed table shows every series at the selected time instead, and
// tapping / dragging sideways on the chart moves the time.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  TOUCH_QUERY, WIND_PANELS, allTimes, areaPath, axisTicks, dayTicks, fmtCell, fmtDayTick, fmtReadoutTime, fmtTipTime, fmtVal,
  linePath, panelAxis, tableRows, tickLabel, valueAt, valuesOf, visiblePanels, timesOf, type Panel,
} from "../lib/chart";
import { spreadBand } from "../lib/spread";
import { CIVIL_ALT, nights } from "../lib/sun";
import type { ChartSeries } from "../lib/types";

const HOUR = 3600e3;
const M = { l: 34, r: 10, t: 4, b: 20 };
const GAP = 18;

export interface ChartProps {
  series: ChartSeries[];
  panels?: Panel[];
  /** Now and the selected time (ms). */
  now: number;
  current: number;
  onPick?: (t: number) => void;
  /** Flat ground: only total wind. */
  flat?: boolean;
  /** Kite wind range, shaded on the total-wind panel. */
  band?: [number, number] | null;
  /** Elevation of the spot, drawn on the freezing-level panel. */
  elev?: number;
  /** The spot, for night shading (sunset to sunrise, darker after civil twilight). */
  sun?: { lat: number; lng: number } | null;
}

/** Width of an element, kept up to date. */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const Key = ({ color }: { color: string }) => <i style={{ background: color }} />;

export function Chart({ series, panels: which = WIND_PANELS, now, current, onPick, flat = false, band = null, elev, sun = null }: ChartProps) {
  const [root, width] = useWidth<HTMLDivElement>();
  const touch = useMemo(() => typeof matchMedia === "function" && matchMedia(TOUCH_QUERY).matches, []);
  const [hover, setHover] = useState<number | null>(null);
  const [tableOpen, setTableOpen] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const lastPick = useRef<number | null>(null);

  const panels = visiblePanels(which, series, flat);
  const all = allTimes(panels, series);
  const shown = series.filter((s) => panels.some((P) => valuesOf(s, P.field)?.length));

  const W = width || 360, PH = panels.length === 1 ? 130 : 96;
  const H = M.t + panels.length * PH + (panels.length - 1) * GAP + M.b;
  const t0 = all.length ? Math.min(...all) : 0, t1 = all.length ? Math.max(...all) : 0;
  const x = (t: number) => M.l + ((t - t0) / (t1 - t0 || 1)) * (W - M.l - M.r);
  const yb = H - M.b;
  // models with weather but no precipitation total: their data starts too late or is missing at the start of the 48 h
  const skipped = series.filter((s) => s.key !== "obs" && !s.extra && s.wtimes?.length && !s.precip?.length).map((s) => s.label);
  const night = useMemo(() => (sun && t1 > t0 ? [nights(t0, t1, sun.lat, sun.lng), nights(t0, t1, sun.lat, sun.lng, CIVIL_ALT)] : null),
    [sun?.lat, sun?.lng, t0, t1]);

  // keep the tooltip beside the crosshair, on whichever side has room
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!tip || hover == null) return;
    const left = x(hover) > W / 2 ? x(hover) - tip.offsetWidth - 8 : x(hover) + 8;
    tip.style.left = `${Math.max(0, left)}px`;
  });
  useEffect(() => setHover(null), [series]);

  if (!all.length) return <div ref={root} className="chart-root">No model data at this point.</div>;

  const tAt = (clientX: number) => {
    const px = clientX - (svgRef.current?.getBoundingClientRect().left ?? 0);
    const t = t0 + ((px - M.l) / (W - M.l - M.r)) * (t1 - t0);
    return Math.round(Math.min(t1, Math.max(t0, t)) / HOUR) * HOUR;
  };
  const pick = (e: PointerEvent) => {
    const t = tAt(e.clientX);
    if (t !== lastPick.current) { lastPick.current = t; onPick?.(t); }
  };
  const hitHandlers = touch ? {
    // tap, or drag sideways, to move the selected time; vertical drags still scroll the panel
    onPointerDown: (e: PointerEvent<SVGRectElement>) => { lastPick.current = null; e.currentTarget.setPointerCapture(e.pointerId); pick(e); },
    onPointerMove: (e: PointerEvent<SVGRectElement>) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) pick(e); },
  } : {
    onPointerMove: (e: PointerEvent) => setHover(tAt(e.clientX)),
    onPointerLeave: () => setHover(null),
    onClick: (e: React.MouseEvent) => onPick?.(tAt(e.clientX)),
    onFocus: () => setHover(current),
    onBlur: () => setHover(null),
  };

  const table = tableOpen ? tableRows(series, panels, all) : null;
  const curIn = current >= t0 && current <= t1;

  return (
    <div ref={root} className="chart-root">
      <div className="legend-row">
        {shown.map((s) => <span key={s.key}><Key color={s.color} />{s.label}</span>)}
      </div>

      {/* fixed readout at the selected time (shown on touch screens, see style.css) */}
      <table className="readout">
        <thead>
          <tr>
            <th className="ro-time">{fmtReadoutTime(current)}</th>
            {panels.map((P) => <th key={P.field}>{P.short || P.title.split(",")[0]}</th>)}
          </tr>
        </thead>
        <tbody>
          {shown.map((s) => (
            <tr key={s.key}>
              <td><Key color={s.color} />{s.label}</td>
              {panels.map((P) => <td key={P.field}>{valueAt(s, P, current, fmtCell) ?? "–"}</td>)}
            </tr>
          ))}
        </tbody>
      </table>

      <svg ref={svgRef} width={W} height={H} className="chart" role="img"
        aria-label={`${panels.map((P) => P.title).join("; ")}, over time by model`}>
        {/* night: sunset to sunrise, darker between the ends of civil twilight */}
        {night?.map((ns, k) => ns.map(([a, b]) => (
          <rect key={`n${k}-${a}`} x={x(a)} width={Math.max(0, x(b) - x(a))} y={M.t + 12} height={yb - M.t - 12} className={k ? "night dark" : "night"} />
        )))}
        {panels.map((P, pi) => {
          const top = M.t + pi * (PH + GAP);
          const refV = P.refKey === "elev" ? elev ?? null : null;
          const isSpeed = P.field === "speed";
          const axis = panelAxis(P, series.flatMap((s) => [...(valuesOf(s, P.field) || []), ...(isSpeed ? s.gust || [] : [])]), refV);
          const spread = isSpeed ? spreadBand(series) : null;
          const { lo, hi } = axis;
          const y = (v: number) => top + 12 + ((hi - v) / (hi - lo)) * (PH - 12);
          const bandY = P.band && band ? [y(Math.min(band[1], hi)), y(Math.max(band[0], 0))] : null;
          return (
            <g key={P.field}>
              <text x={M.l} y={top + 8} className="ptitle">{P.title}</text>
              {bandY && bandY[1] > bandY[0] && <rect x={M.l} y={bandY[0]} width={W - M.l - M.r} height={bandY[1] - bandY[0]} className="band" />}
              {axisTicks(axis).map((v) => (
                <g key={v}>
                  <line x1={M.l} x2={W - M.r} y1={y(v)} y2={y(v)} className={v === 0 && (P.range === "sym" || P.zero) ? "zero" : "grid"} />
                  <text x={M.l - 5} y={y(v) + 3} className="tick" textAnchor="end">{tickLabel(P, v)}</text>
                </g>
              ))}
              {P.field === "precip" && now > t0 && now < t1 && (
                <>
                  <text x={x(now) - 3} y={top + 22} className="tick" textAnchor="end">modelled past</text>
                  <text x={x(now) + 3} y={top + 22} className="tick">now · forecast</text>
                </>
              )}
              {P.field === "precip" && !series.some((s) => s.precip?.length) && (
                <text x={(M.l + W - M.r) / 2} y={top + 12 + (PH - 12) / 2} className="tick" textAnchor="middle">not enough data</text>
              )}
              {P.top && <text x={W - M.r - 2} y={y(hi) + 10} className="tick" textAnchor="end">{P.top}</text>}
              {P.bottom && <text x={W - M.r - 2} y={y(lo) - 4} className="tick" textAnchor="end">{P.bottom}</text>}
              {refV != null && (
                <>
                  <line x1={M.l} x2={W - M.r} y1={y(refV)} y2={y(refV)} className="ref" />
                  <text x={W - M.r - 2} y={y(refV) - 3} className="tick" textAnchor="end">{`${P.refLabel} ${Math.round(refV)} m`}</text>
                </>
              )}
              {spread && spread.times.length > 1 && <path d={areaPath(spread.times, spread.lo, spread.hi, x, y)} className="spread" />}
              {isSpeed && series.map((s) => s.gust?.some((g) => g != null) && (
                <path key={`g-${s.key}`} d={linePath(s.times, s.gust, x, y, s.key === "obs" ? 3 : 6)} stroke={s.color} className="series gust" />
              ))}
              {series.map((s) => {
                const vs = valuesOf(s, P.field);
                if (!vs?.length) return null;
                return <path key={s.key} d={linePath(timesOf(s, P), vs, x, y, s.key === "obs" ? 3 : 6, P.step)}
                  stroke={s.color} className={s.key === "obs" ? "series obs" : s.dash ? "series extra" : "series"} />;
              })}
            </g>
          );
        })}
        {band && panels.some((P) => P.band) && <text x={W - M.r - 2} y={M.t + 8} className="tick" textAnchor="end">shaded: kite range</text>}

        {/* shared time axis */}
        {dayTicks(t0, t1).map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={M.t + 12} y2={yb} className="grid" />
            <text x={x(t) + 3} y={H - 6} className="tick">{fmtDayTick(t)}</text>
          </g>
        ))}
        {now >= t0 && now <= t1 && <line x1={x(now)} x2={x(now)} y1={M.t + 12} y2={yb} className="now" />}
        <line x1={x(current)} x2={x(current)} y1={M.t + 12} y2={yb} className="current" visibility={curIn ? "visible" : "hidden"} />
        {!touch && <line x1={x(hover ?? t0)} x2={x(hover ?? t0)} y1={M.t + 12} y2={yb} className="hair" visibility={hover == null ? "hidden" : "visible"} />}
        <rect x={M.l} y={0} width={W - M.l - M.r} height={H} fill="transparent" tabIndex={0} {...hitHandlers} />
      </svg>

      {!touch && hover != null && (
        <div className="tip" ref={tipRef}>
          <div className="tip-time">{fmtTipTime(hover)}</div>
          {series.map((s) => {
            const parts = panels.map((P) => valueAt(s, P, hover, fmtVal)).filter((v): v is string => v != null);
            return parts.length ? <div key={s.key}><Key color={s.color} /><span> {s.label}: {parts.join(" · ")}</span></div> : null;
          })}
        </div>
      )}

      {panels.some((P) => P.field === "precip") && skipped.length > 0 && (
        <div className="st-src">No total for {skipped.join(", ")}: its data starts after the 48 h mark or has missing steps there.</div>
      )}

      <details onToggle={(e) => setTableOpen(e.currentTarget.open)}>
        <summary>Table</summary>
        {table && (
          <table>
            <thead><tr>{table.head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>{table.rows.map((r) => <tr key={r[0]}>{r.map((c, i) => <td key={i}>{c}</td>)}</tr>)}</tbody>
          </table>
        )}
      </details>
    </div>
  );
}
