// Point detail chart: small multiples sharing one time axis, one line per series (see lib/chart.ts).
// Desktop: hover crosshair + tooltip, click to pick a time (mouse). Touch screens: no tooltip (it jumps
// around under a finger); a fixed table shows every series at the selected time instead, and
// dragging sideways on the chart scrubs the time (a plain tap does nothing).

import type { ReactNode } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  TOUCH_QUERY, WIND_PANELS, allTimes, areaPath, axisTicks, dayTicks, spacedTicks, SCRUB_PX, slideTime, fmtCell, fmtDayTick, fmtReadoutTime, fmtTipTime, fmtVal,
  dotLone, linePath, nearestIndex, noReadings, panelAxis, tolOf, tableRows, tickLabel, valueAt, valuesOf, visiblePanels, timesOf, type Panel, type StationSeries,
} from "../lib/chart";
import { spreadBand } from "../lib/spread";
import { CIVIL_ALT, nights } from "../lib/sun";
import type { ChartSeries } from "../lib/types";
import { uText, unitFactor } from "../lib/units";
import { pinLetter } from "../lib/settings";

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
  /** Kite wind range, shaded on the total-wind panel. */
  band?: [number, number] | null;
  /** Elevation of the spot, drawn on the freezing-level panel. */
  elev?: number;
  /** The spot, for night shading (sunset to sunrise, darker after civil twilight). */
  sun?: { lat: number; lng: number } | null;
  /** Station view: a fixed time span, no legend, readout or table (the view has its own), gaps marked. */
  span?: [number, number] | null;
  /** Pinned times (ms), drawn as labelled A / B / C lines like the time bar's flags. */
  pinned?: number[];
  /** Model rows of the readout table that can be tapped (their series keys), the open one, and what a tap does. */
  pickable?: string[];
  openKey?: string | null;
  onRowPick?: (key: string) => void;
  /** Rendered right under the readout table (the open model's correction steps). */
  belowTable?: ReactNode;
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

/** "HRDPS (2.5km)": the name, then the grid size smaller and muted, all on one line. */
function Label({ text }: { text: string }) {
  const m = /^(.*\S) (\(\d[\d.]*\s?km\))$/.exec(text);
  return m ? <span className="ro-name">{m[1]} <span className="ro-grid">{m[2]}</span></span> : <span className="ro-name">{text}</span>;
}

export function Chart({ series, panels: which = WIND_PANELS, now, current, onPick, band = null, elev, sun = null, span = null, pinned = [], pickable = [], openKey = null, onRowPick, belowTable }: ChartProps) {
  const [root, width] = useWidth<HTMLDivElement>();
  const touch = useMemo(() => typeof matchMedia === "function" && matchMedia(TOUCH_QUERY).matches, []);
  const [hover, setHover] = useState<number | null>(null);
  const [tableOpen, setTableOpen] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const lastPick = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number; t: number } | null>(null);

  const panels = visiblePanels(which, series);
  const all = allTimes(panels, series);
  const shown = series.filter((s) => panels.some((P) => valuesOf(s, P.field)?.length));

  // Readout column widths from the data: the longest cell text (and header) over every model and every time of the view,
  // so the table never reflows as the cursor moves. Depends on series and panels, not on the cursor.
  const cellOf = (s: ChartSeries, P: Panel, t: number): string | null => {
    const txt = valueAt(s, P, t, fmtCell);
    return txt == null ? null : P.field === "precip" ? txt.replace(/ cm snow/g, " cm ❄") : txt;
  };
  const colCh = useMemo(() => {
    const ch: Record<string, number> = {};
    for (const P of panels) {
      let n = uText(P.short || P.title.split(",")[0]).length;
      for (const s of shown) for (const t of all) n = Math.max(n, cellOf(s, P, t)?.length ?? 1);
      ch[P.field] = n + 1;
    }
    ch.time = Math.max(0, ...all.map((t) => fmtReadoutTime(t).length)) + 1;
    return ch;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, which]);

  const W = width || 360, heights = panels.map((P) => P.h ?? (panels.length === 1 ? 130 : 96));
  const H = M.t + heights.reduce((a, b) => a + b, 0) + (panels.length - 1) * GAP + M.b;
  const t0 = span ? span[0] : all.length ? Math.min(...all) : 0, t1 = span ? span[1] : all.length ? Math.max(...all) : 0;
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

  const lineOf = (s: ChartSeries, ts: readonly number[], vs: readonly (number | null)[], y: (v: number) => number, step = false) =>
    "gapH" in s ? dotLone(linePath(ts, vs, x, y, (s as StationSeries).gapH, step)) : linePath(ts, vs, x, y, s.key === "obs" ? 3 : 6, step);
  const tAt = (clientX: number) => {
    const px = clientX - (svgRef.current?.getBoundingClientRect().left ?? 0);
    const t = t0 + ((px - M.l) / (W - M.l - M.r)) * (t1 - t0);
    return Math.round(Math.min(t1, Math.max(t0, t)) / HOUR) * HOUR;
  };
  const pick = (e: PointerEvent) => {
    // touch / pen: station charts jump to the finger; the spot charts slide the cursor by the drag distance, over all days
    const t = span ? tAt(e.clientX) : slideTime(start.current!.t, e.clientX - start.current!.x, W - M.l - M.r, t0, t1);
    if (t !== lastPick.current) { lastPick.current = t; onPick?.(t); }
  };
  const hitHandlers = {
    // mouse: pick on press (and hover on wide windows). Touch / pen: only a deliberate sideways drag
    // (> SCRUB_PX, more horizontal than vertical) moves the time; taps and vertical scrolls do nothing.
    onPointerDown: (e: PointerEvent<SVGRectElement>) => {
      lastPick.current = null;
      if (e.pointerType === "mouse") { if (e.button === 0) onPick?.(tAt(e.clientX)); return; }
      start.current = { x: e.clientX, y: e.clientY, t: current };
    },
    onPointerMove: (e: PointerEvent<SVGRectElement>) => {
      if (e.pointerType === "mouse") { if (!touch) setHover(tAt(e.clientX)); return; }
      const s = start.current;
      if (!s) return;
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
        const dx = Math.abs(e.clientX - s.x), dy = Math.abs(e.clientY - s.y);
        if (dx <= SCRUB_PX || dx <= dy) return;
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      pick(e);
    },
    onPointerUp: () => { start.current = null; },
    onPointerCancel: () => { start.current = null; },
    onPointerLeave: () => { start.current = null; setHover(null); },
    onFocus: () => setHover(current),
    onBlur: () => setHover(null),
  };


  const table = tableOpen ? tableRows(series, panels, all) : null;
  const curIn = current >= t0 && current <= t1;

  return (
    <div ref={root} className="chart-root">
      {/* readout at the selected time: the one table of every model's numbers; a model row opens its correction steps */}
      {!span && <div className="readout-wrap"><table className="readout">
        <thead>
          <tr>
            <th className="ro-time" style={{ minWidth: `${colCh.time}ch` }}>{fmtReadoutTime(current)}</th>
            {panels.map((P) => <th key={P.field} className={`ro-${P.field}`} style={{ minWidth: `${colCh[P.field]}ch` }}>{uText(P.short || P.title.split(",")[0])}</th>)}
          </tr>
        </thead>
        <tbody>
          {shown.map((s) => (
            <tr key={s.key} className={pickable.includes(s.key) ? `pick${openKey === s.key ? " open" : ""}` : undefined}
              onClick={pickable.includes(s.key) ? () => onRowPick?.(s.key) : undefined}
              {...(pickable.includes(s.key) ? {
                tabIndex: 0, "aria-expanded": openKey === s.key,
                onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onRowPick?.(s.key); } },
              } : {})}>
              <td className="ro-label"><Key color={s.color} />{pickable.includes(s.key) && <span className="m-caret">{openKey === s.key ? "▾" : "▸"}</span>}<Label text={s.label} /></td>
              {panels.map((P) => <td key={P.field} className={`ro-${P.field}`} title={P.field === "precip" ? valueAt(s, P, current, fmtCell) ?? undefined : undefined}>{cellOf(s, P, current) ?? "–"}</td>)}
            </tr>
          ))}
        </tbody>
      </table></div>}
      {!span && pickable.length > 0 && !openKey && <div className="st-src">Tap a model to see how its number was made.</div>}
      {!span && belowTable}

      <svg ref={svgRef} width={W} height={H} className="chart" role="img"
        aria-label={`${panels.map((P) => uText(P.title)).join("; ")}, over time${span ? "" : " by model"}`}>
        {span && (
          <defs>
            <pattern id="nodata" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#191919" /><line x1="0" x2="0" y1="0" y2="6" stroke="#555" strokeWidth="2" /></pattern>
          </defs>
        )}
        {/* night: sunset to sunrise, darker between the ends of civil twilight */}
        {night?.map((ns, k) => ns.map(([a, b]) => (
          <rect key={`n${k}-${a}`} x={x(a)} width={Math.max(0, x(b) - x(a))} y={M.t + 12} height={yb - M.t - 12} className={k ? "night dark" : "night"} />
        )))}
        {panels.map((P, pi) => {
          const PH = heights[pi], top = M.t + heights.slice(0, pi).reduce((a, b) => a + b + GAP, 0);
          const refV = P.refKey === "elev" ? elev ?? null : null;
          const isSpeed = P.field === "speed";
          // speeds are km/h inside; the speed axis is laid out (and ticked) in the chosen unit, f converts a value onto it
          const f = isSpeed ? unitFactor() : 1;
          const axis = panelAxis(P, series.flatMap((s) => [...(valuesOf(s, P.field) || []), ...(isSpeed && span ? s.gust || [] : [])].map((v) => v == null ? v : v * f)), refV, 10 * f);
          const spread = isSpeed ? spreadBand(series) : null;
          const { lo, hi } = axis;
          const y = (v: number) => top + 12 + ((hi - v * f) / (hi - lo)) * (PH - 12);
          const bandY = P.band && band ? [y(Math.min(band[1], hi / f)), y(Math.max(band[0], 0))] : null;
          return (
            <g key={P.field}>
              <text x={M.l} y={top + 8} className="ptitle">{uText(P.title)}</text>
              {bandY && bandY[1] > bandY[0] && <rect x={M.l} y={bandY[0]} width={W - M.l - M.r} height={bandY[1] - bandY[0]} className="band" />}
              {axisTicks(axis).map((v) => (
                <g key={v}>
                  <line x1={M.l} x2={W - M.r} y1={y(v / f)} y2={y(v / f)} className={v === 0 && (P.range === "sym" || P.zero) ? "zero" : "grid"} />
                  <text x={M.l - 5} y={y(v / f) + 3} className="tick" textAnchor="end">{tickLabel(P, v)}</text>
                </g>
              ))}
              {span && series.flatMap((s) => noReadings(timesOf(s, P), t0, t1, (s as StationSeries).gapH, P.mark === "bars" ? 1 : 0)).map(([a, b]) => (
                <g key={`x${a}`}>
                  <rect x={x(a)} width={x(b) - x(a)} y={top + 12} height={PH - 12} className="nodata" />
                  {x(b) - x(a) > 62 && <text x={(x(a) + x(b)) / 2} y={top + 12 + (PH - 12) / 2 + 3} className="nodata-label" textAnchor="middle">no readings</text>}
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
              {refV != null && (
                <>
                  <line x1={M.l} x2={W - M.r} y1={y(refV)} y2={y(refV)} className="ref" />
                  <text x={W - M.r - 2} y={y(refV) - 3} className="tick" textAnchor="end">{`${P.refLabel} ${Math.round(refV)} m`}</text>
                </>
              )}
              {spread && spread.times.length > 1 && <path d={areaPath(spread.times, spread.lo, spread.hi, x, y)} className="spread" />}
              {isSpeed && span && series.map((s) => s.gust?.some((g) => g != null) && (
                <path key={`g-${s.key}`} d={lineOf(s, s.times, s.gust, y)} stroke={s.color} className={span ? "series gust solid" : "series gust"} />
              ))}
              {series.map((s) => {
                const vs = valuesOf(s, P.field);
                if (!vs?.length) return null;
                const ts = timesOf(s, P);
                const at = span ? nearestIndex(ts, current, tolOf(s)) : -1;
                const sel = at >= 0 && vs[at] != null && <circle cx={x(ts[at])} cy={y(Math.max(lo / f, vs[at]!))} r={4} className="picked" />;
                if (P.mark) return (
                  <g key={s.key} fill={s.color}>
                    {ts.map((t, i) => vs[i] == null || t <= t0 ? null : P.mark === "dots" ? <circle key={t} cx={x(t)} cy={y(vs[i]!)} r={1.6} />
                      : vs[i]! > 0 && <rect key={t} x={x(t - HOUR)} width={Math.max(1.2, x(t) - x(t - HOUR) - 0.4)} y={y(vs[i]!)} height={y(0) - y(vs[i]!)} className="bar" />)}
                    {sel}
                  </g>
                );
                if (span) return <g key={s.key}><path d={lineOf(s, ts, vs, y, P.step)} stroke={s.color} className="series obs" />{sel}</g>;
                return <path key={s.key} d={lineOf(s, ts, vs, y, P.step)}
                  stroke={s.color} className={s.key === "obs" ? "series obs" : s.dash ? "series extra" : "series"} />;
              })}
            </g>
          );
        })}
        {band && panels.some((P) => P.band) && <text x={W - M.r - 2} y={M.t + 8} className="tick" textAnchor="end">shaded: kite range</text>}

        {/* shared time axis */}
        {spacedTicks(dayTicks(t0, t1), x).map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={M.t + 12} y2={yb} className="grid" />
            <text x={x(t) + 3} y={H - 6} className="tick">{fmtDayTick(t)}</text>
          </g>
        ))}
        {now >= t0 && now <= t1 && <line x1={x(now)} x2={x(now)} y1={M.t + 12} y2={yb} className="now" />}
        <line x1={x(current)} x2={x(current)} y1={M.t + 12} y2={yb} className="current" visibility={curIn ? "visible" : "hidden"} />
        {pinned.map((p, i) => p >= t0 && p <= t1 && (
          <g key={p} className="pin">
            <line x1={x(p)} x2={x(p)} y1={M.t + 12} y2={yb} className="pinline" />
            <text x={x(p)} y={H - 6} className="pinlbl" textAnchor="middle">{pinLetter(i)}</text>
          </g>
        ))}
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

      {!span && <details onToggle={(e) => setTableOpen(e.currentTarget.open)}>
        <summary>Table</summary>
        {table && (
          <table>
            <thead><tr>{table.head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>{table.rows.map((r) => <tr key={r[0]}>{r.map((c, i) => <td key={i}>{c}</td>)}</tr>)}</tbody>
          </table>
        )}
      </details>}
    </div>
  );
}
