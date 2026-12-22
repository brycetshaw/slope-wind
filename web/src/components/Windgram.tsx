// Windgram: height against time above the spot for one model, from Open-Meteo (see lib/windgram.ts).
// Cells are coloured by wind speed (gold = the kite range) or by cloud; arrows show where the wind
// blows (wind barbs, Beaufort-coloured; the sky row shows total cloud, cells are shaded by their own cloud); the dashed line is 0 °C. Same time interactions as the chart: hover and click on desktop,
// drag sideways to scrub on touch screens (a plain tap does nothing). The readout lists every level at the hovered or selected time.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { TOUCH_QUERY, SCRUB_PX, fmtReadoutTime, hoursOfDay } from "../lib/chart";
import { compass } from "../lib/data";
import { short } from "../lib/corrections";
import { dirVec } from "../lib/glyph";
import { barbPath } from "../lib/barbs";
import { BEAUFORT_COLOR, beaufort } from "../lib/beaufort";
import { fmtSpeed, speedText, unitLabel } from "../lib/units";
import { CIVIL_ALT, SUNSET_ALT, nights, sunAltitude } from "../lib/sun";
import {
  OM_MODELS, TOP, cloudColor, column, freezingAt, gramModel, indexAt, overRed, parseProfile, profileUrl, speedColor,
  type Cell, type Windgram as Gram,
} from "../lib/windgram";
import { pinLetter } from "../lib/settings";
import { TZ } from "../lib/format";
import { dayWindow, extendedTime, timeAxis, type TimeAxis } from "../lib/timeaxis";
import { Seg } from "./Controls";

const HOUR = 3600e3;
const M = { l: 40, r: 8, t: 28, b: 20 };
const H = 300;
/** Width per hour of night (sun more than 6° down) relative to day and twilight. */
const NIGHT_W = 0.28;

interface Props {
  lat: number;
  lng: number;
  /** The spot's elevation (m): the windgram starts here. */
  elev: number;
  /** The map's model: shown first if Open-Meteo has it. */
  model: string;
  labels: Record<string, string>;
  band: [number, number];
  /** Told the profile's times once loaded (for the day chips). */
  onTimes?: (ts: number[]) => void;
  now: number;
  current: number;
  onPick?: (t: number) => void;
  /** Pinned times (ms): a lettered line each (A, B, C), matching the time bar flags. */
  pinned?: number[];
}

const clockFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", minute: "2-digit", hour12: false });
const fmtClock = (t: number) => clockFmt.format(t);
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" });
const fmtDayLabel = (t: number) => dayFmt.format(t).replace(",", "");

async function fetchProfile(model: string, lat: number, lng: number): Promise<Gram> {
  const r = await fetch(profileUrl(model, lat, lng));
  if (!r.ok) throw new Error(`Open-Meteo ${r.status}`);
  return parseProfile(await r.json());
}

type SkyKind = "sun" | "moon" | "part" | "cloud" | "over";
const skyKind = (c: number): SkyKind => (c < 15 ? "sun" : c < 45 ? "part" : c < 85 ? "cloud" : "over");
const SKY_LABEL: Record<SkyKind, string> = { sun: "clear", moon: "clear night", part: "part cloud", cloud: "cloudy", over: "overcast" };
const CLOUD = "M-6,3.5a3,3 0 0 1 1.2,-5.7a4,4 0 0 1 7.6,-0.8a3,3 0 0 1 1.7,6.5Z";
const MOON = "M2,-5.2A5.2,5.2 0 1 0 5.2,2A4.2,4.2 0 0 1 2,-5.2Z";

function SkyIcon({ kind, x, y, night }: { kind: SkyKind; x: number; y: number; night?: boolean }) {
  const sun = (r: number) => (
    <g stroke="#f5c542" strokeWidth={1.2}>
      <circle r={r} fill="#f5c542" />
      {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => <line key={a} x1={0} y1={-r - 1.6} x2={0} y2={-r - 3.2} transform={`rotate(${a})`} />)}
    </g>
  );
  return (
    <g transform={`translate(${x},${y})`} className="sky-icon">
      {kind === "sun" && sun(3.2)}
      {kind === "moon" && <path d={MOON} fill="#dfe6f2" stroke="#9aa6bd" strokeWidth={0.8} />}
      {kind === "part" && <><g transform="translate(-2.5,-2.5) scale(.8)">{night ? <path d={MOON} transform="scale(.7)" fill="#dfe6f2" stroke="#9aa6bd" strokeWidth={0.8} /> : sun(3)}</g><path d={CLOUD} transform="translate(2,2.5) scale(.85)" fill="#d6dae0" stroke="#7d8591" strokeWidth={0.8} /></>}
      {kind === "cloud" && <path d={CLOUD} transform="scale(1.1)" fill="#d6dae0" stroke="#7d8591" strokeWidth={0.8} />}
      {kind === "over" && <><path d={CLOUD} transform="translate(1.5,-2) scale(.9)" fill="#8d95a0" stroke="#5d6570" strokeWidth={0.8} /><path d={CLOUD} transform="translate(-1,2.5) scale(1)" fill="#aab1ba" stroke="#5d6570" strokeWidth={0.8} /></>}
    </g>
  );
}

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

const fmtCellRow = (c: Cell): string =>
  [`${speedText(c.speed)}${c.from != null ? ` ${compass(c.from)}` : ""}`,
    c.temp != null ? `${c.temp.toFixed(0)} °C` : null,
    c.rh != null ? `RH ${Math.round(c.rh)}%` : null,
    c.cloud != null ? `cloud ${Math.round(c.cloud)}%` : null].filter(Boolean).join(" · ");

export function Windgram({ lat, lng, elev, model, labels, band, now, current, onPick, onTimes, pinned = [] }: Props) {
  const [pickModel, setModel] = useState<string | null>(null);
  const m = pickModel ?? gramModel(model);
  const [shade, setShade] = useState<"wind" | "cloud">("cloud");
  const [root, width] = useWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement>(null);
  const lastPick = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  /** Relative slide: the pointer x and cursor time where the drag began, with the axis of the day it began in
   *  (kept for the whole drag, so crossing midnight, which re-windows the plot, doesn't disturb the maths). */
  const drag = useRef<{ x: number; t: number; ax: TimeAxis; t0: number; t1: number; pw: number } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const touch = useMemo(() => typeof matchMedia === "function" && matchMedia(TOUCH_QUERY).matches, []);
  const q = useQuery({
    queryKey: ["windgram", m, lat.toFixed(3), lng.toFixed(3)],
    queryFn: () => fetchProfile(m, lat, lng),
    staleTime: 15 * 60e3,
    retry: 1,
  });
  const g = q.data;
  useEffect(() => { if (g) onTimes?.(g.times); }, [g]);
  const floor = Math.max(0, Math.floor(elev));
  const W = width || 360;
  // the plot shows one local day: the one the cursor is on (or the nearest with data)
  const [t0, t1] = useMemo(() => (g ? dayWindow(g.times, current) : [0, 1] as [number, number]), [g, current]);
  const vis = (t: number) => t >= t0 && t < t1;
  const lo = Math.max(0, floor - 100);
  const y = (z: number) => M.t + ((TOP - z) / (TOP - lo)) * (H - M.t - M.b);
  const cols = useMemo(() => (g ? g.times.map((_, i) => column(g, i, floor)) : []), [g, floor]);
  const fz = useMemo(() => (g ? g.times.map((_, i) => freezingAt(g, i, floor)) : []), [g, floor]);
  const night = useMemo(() => (g && t1 > t0 ? [nights(t0, t1, lat, lng), nights(t0, t1, lat, lng, CIVIL_ALT)] : null), [g, t0, t1, lat, lng]);

  // time axis: full night (beyond civil twilight) is squeezed so daytime gets the plot
  const ax = useMemo(() => timeAxis(t0, t1, night ? night[1] : [], NIGHT_W), [night, t0, t1]);
  const PW = W - M.l - M.r;
  const x = (t: number) => M.l + ax.pos(t) * PW;
  const tOfX = (px: number) => ax.time((px - M.l) / PW);
  // column edges halfway to the neighbouring times (ECMWF and GDPS go 3-hourly further out)
  const edge = (i: number, side: -1 | 1): number => {
    const ts = g!.times, j = i + side;
    if (j >= 0 && j < ts.length) return vis(ts[j]) ? (x(ts[i]) + x(ts[j])) / 2 : side < 0 ? M.l : W - M.r;
    // no neighbour (start / end of the data): half a time step, the rest of the day stays empty
    const o = i - side, half = o >= 0 && o < ts.length ? Math.abs(x(ts[i]) - x(ts[o])) / 2 : 6;
    return Math.min(W - M.r, Math.max(M.l, x(ts[i]) + side * half));
  };

  // sunrise / sunset instants (the edges of the night stretches inside the range)
  const sunTimes = useMemo(() => (night ? night[0].flatMap(([a, b]) => [
    ...(a > t0 ? [{ t: a, rise: false }] : []), ...(b < t1 ? [{ t: b, rise: true }] : []),
  ]).sort((p, q) => p.t - q.t) : []), [night, t0, t1]);
  // labels: a night's sunset and sunrise share one label (one line if the gap is wide, else two lines),
  // centred on the gap; any label that would overlap the previous one is dropped
  const sunLabels = useMemo(() => {
    const CH = 5.2, PAD = 3;
    const groups: { ts: { t: number; rise: boolean }[] }[] = [];
    for (const e of sunTimes) {
      const lastG = groups[groups.length - 1];
      if (!e.rise || !lastG || lastG.ts.length !== 1 || lastG.ts[0].rise) groups.push({ ts: [e] });
      else lastG.ts.push(e);
    }
    const out: { key: number; cx: number; lines: string[] }[] = [];
    let right = -1e9;
    for (const { ts } of groups) {
      const txt = ts.map(({ t, rise }) => `${rise ? "↑" : "↓"}${fmtClock(t)}`);
      const xs = ts.map(({ t }) => x(t));
      const mid = (xs[0] + xs[xs.length - 1]) / 2;
      const one = txt.join(" ");
      const lines = ts.length === 2 && (xs[1] - xs[0]) >= one.length * CH + 6 ? [one] : txt;
      const w = Math.max(...lines.map((l) => l.length)) * CH;
      const cx = Math.min(W - M.r - w / 2, Math.max(M.l + w / 2, mid));
      if (cx - w / 2 < right + PAD) continue;
      right = cx + w / 2;
      out.push({ key: ts[0].t, cx, lines });
    }
    return out;
  }, [sunTimes, W, ax]);

  /** The data time nearest t (never undefined: a time outside the data snaps to its first / last). */
  const nearest = (t: number) => {
    const ts = g!.times;
    return ts.reduce((b, v) => (Math.abs(v - t) < Math.abs(b - t) ? v : b), ts[0]);
  };
  const tAt = (clientX: number) => {
    const px = clientX - (svgRef.current?.getBoundingClientRect().left ?? 0);
    return g ? nearest(tOfX(px)) : tOfX(px);
  };
  const pick = (e: PointerEvent) => {
    // touch / pen: move the cursor by the drag distance (not to the finger), across all days
    const d = drag.current;
    if (!d || !g) return;
    // the start time's axis position plus the finger's travel, mapped back through the axis of the day the
    // drag began in (extended linearly past its edges, so the drag runs on into the next / previous day)
    const raw = extendedTime(d.ax, d.t0, d.t1, d.ax.pos(d.t) + (e.clientX - d.x) / d.pw);
    const t = nearest(raw);
    if (t !== lastPick.current) { lastPick.current = t; onPick?.(t); }
  };
  const hit = {
    // mouse: pick on press (and hover on wide windows). Touch / pen: only a deliberate sideways drag
    // (> SCRUB_PX, more horizontal than vertical) moves the time; taps and vertical scrolls do nothing.
    onPointerDown: (e: PointerEvent<SVGRectElement>) => {
      lastPick.current = null;
      drag.current = null;
      if (e.pointerType === "mouse") { if (e.button === 0) onPick?.(tAt(e.clientX)); return; }
      start.current = { x: e.clientX, y: e.clientY };
    },
    onPointerMove: (e: PointerEvent<SVGRectElement>) => {
      if (e.pointerType === "mouse") { if (!touch) setHover(tAt(e.clientX)); return; }
      const s = start.current;
      if (!s) return;
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
        const dx = Math.abs(e.clientX - s.x), dy = Math.abs(e.clientY - s.y);
        if (dx <= SCRUB_PX || dx <= dy) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, t: g ? nearest(current) : current, ax, t0, t1, pw: PW };
      }
      pick(e);
    },
    onPointerUp: () => { start.current = null; drag.current = null; },
    onPointerCancel: () => { start.current = null; drag.current = null; },
    onPointerLeave: () => { start.current = null; setHover(null); },
  };

  const shownT = hover ?? current;
  const ri = g ? indexAt(g, shownT) : -1;
  const zTicks = [1000, 2000, 3000, 4000, 5000].filter((z) => z > lo + 150 && z <= TOP);
  const fzPath = fz.map((v, i) => (typeof v === "number" && g && vis(g.times[i]) ? `${i && typeof fz[i - 1] === "number" && vis(g.times[i - 1]) ? "L" : "M"}${x(g.times[i]).toFixed(1)},${y(v).toFixed(1)}` : "")).join("");
  const models = Object.keys(OM_MODELS).filter((k) => labels[k]);
  // arrows on columns at least 22 px apart
  const arrowAt = new Set<number>();
  g?.times.reduce((last, t, i) => (vis(t) && x(t) - last >= 22 ? (arrowAt.add(i), x(t)) : last), M.l - 14);
  // hour labels along the bottom (every 3 h, thinned so they keep 30 px apart)
  const hourTicks: number[] = [];
  for (const t of g ? hoursOfDay(t0) : []) {
    const h = Number(fmtClock(t).slice(0, 2));
    if (h && h % 3 === 0 && (!hourTicks.length || x(t) - x(hourTicks[hourTicks.length - 1]) >= 30)) hourTicks.push(t);
  }

  return (
    <div ref={root} className="chart-root windgram">
      <div className="chart-lines">
        <Seg name="gramModel" className="seg small" value={m} onChange={setModel}
          options={models.map((k) => [k, short(labels[k])] as [string, string])} />
        <Seg name="gramShade" className="seg small" value={shade} onChange={setShade}
          options={[["cloud", "Colour: cloud"], ["wind", "Colour: wind"]]} />
      </div>
      {model !== m && !pickModel && <p className="hint">{labels[model] ?? model} has no height profile; showing {labels[m] ?? m}.</p>}
      {q.isPending && <p className="hint">Loading the profile from Open-Meteo…</p>}
      {q.isError && <p className="hint warn">Couldn't load the profile ({(q.error as Error).message}).</p>}
      {g && g.times.length > 1 && (
        <>
          <div className="gram-daylabel">{fmtDayLabel(t0)}</div>
          <svg ref={svgRef} width={W} height={H} className="chart" role="img" overflow="hidden"
            aria-label={`Windgram: ${labels[m] ?? m} wind by height above this spot, over time`}>
            {cols.map((cs, i) => {
              if (!vis(g.times[i])) return null;
              const x0 = edge(i, -1), x1 = edge(i, 1);
              return cs.map((c) => (
                <rect key={`${i}-${c.level.hpa}`} x={x0} width={Math.max(0, x1 - x0) + 0.5} y={y(c.hi)} height={Math.max(0, y(c.lo) - y(c.hi)) + 0.5}
                  fill={shade === "wind" ? speedColor(c.speed, band) : cloudColor(c.cloud ?? 0)} />
              ));
            })}
            {g.times.map((t, i) => {
              const c = g.total[i];
              if (!vis(t) || !arrowAt.has(i) || c == null) return null;
              const dark = sunAltitude(t, lat, lng) < SUNSET_ALT;
              const kind = dark && c < 15 ? "moon" : skyKind(c);
              return (
                <g key={`k${i}`}><title>{`Total cover ${Math.round(c)}% (${SKY_LABEL[kind]})`}</title><SkyIcon kind={kind} night={dark} x={x(t)} y={M.t / 2 - 1} /></g>
              );
            })}
            {night?.map((ns, k) => ns.map(([a, b]) => (
              <rect key={`n${k}-${a}`} x={x(a)} width={Math.max(0, x(b) - x(a))} y={M.t} height={y(lo) - M.t} className={k ? "gram-night dark" : "gram-night"} />
            )))}
            {/* day band along the top of the grid: gold by day, navy by night, mid-blue in twilight */}
            {night && (
              <g className="gram-band">
                <rect x={M.l} y={M.t - 6} width={W - M.l - M.r} height={5} className="gram-day-band" />
                {night[0].map(([a, b]) => <rect key={`bn${a}`} x={x(a)} width={Math.max(0, x(b) - x(a))} y={M.t - 6} height={5} className="gram-night-band" />)}
                {night[1].map(([a, b]) => <rect key={`bc${a}`} x={x(a)} width={Math.max(0, x(b) - x(a))} y={M.t - 6} height={5} className="gram-dark-band" />)}
                {sunTimes.map(({ t }) => (
                  <g key={`s${t}`}>
                    <line x1={x(t)} x2={x(t)} y1={M.t - 6} y2={y(lo)} className="gram-sunline" />
                  </g>
                ))}
              </g>
            )}
            {/* ground under the spot */}
            <rect x={M.l} width={W - M.l - M.r} y={y(floor)} height={Math.max(0, y(lo) - y(floor))} className="gram-ground" />
            {zTicks.map((z) => (
              <g key={z}>
                <line x1={M.l} x2={W - M.r} y1={y(z)} y2={y(z)} className="grid gram-grid" />
                <text x={M.l - 4} y={y(z) + 3} className="tick" textAnchor="end">{z / 1000} km</text>
              </g>
            ))}
            <text x={M.l - 4} y={y(floor) + 3} className="tick" textAnchor="end">{floor}</text>
            {cols.map((cs, i) => (!arrowAt.has(i) ? null : cs.map((c) => {
              if (c.from == null || y(c.lo) - y(c.hi) < 7) return null;
              const [dx, dy] = dirVec(c.from); // the staff points to where the wind comes from
              const cx = x(g.times[i]), cy = y(c.z > c.lo && c.z < c.hi ? c.z : (c.lo + c.hi) / 2);
              // keep the staff within this level's own band (vertical part of the staff, plus its feathers)
              const room = Math.abs(dy) > 0.3 ? (Math.min(cy - y(c.hi), y(c.lo) - cy) - 1) / Math.abs(dy) : 13;
              const d = barbPath(c.speed, dx, dy, Math.max(5, Math.min(13, room)));
              return (
                <g key={`a${i}-${c.level.hpa}`} transform={`translate(${cx.toFixed(1)},${cy.toFixed(1)})`} strokeLinejoin="round" strokeLinecap="round">
                  <path d={d} fill="none" stroke="#000" strokeOpacity={0.55} strokeWidth={3.2} />
                  <path d={d} fill={BEAUFORT_COLOR[beaufort(c.speed)]} stroke={BEAUFORT_COLOR[beaufort(c.speed)]} strokeWidth={1.4} />
                </g>
              );
            })))}
            {sunLabels.map(({ key, cx, lines }) => (
              <text key={`st${key}`} x={cx} textAnchor="middle" className="gram-suntxt">
                {lines.map((l, k) => <tspan key={k} x={cx} y={M.t + 9 + k * 10}>{l}</tspan>)}
              </text>
            ))}
            {fzPath && <path d={fzPath} className="gram-fz" />}
            {hourTicks.map((t) => (
              <g key={t}>
                <line x1={x(t)} x2={x(t)} y1={M.t} y2={y(lo)} className="grid gram-day" />
                <text x={x(t)} y={H - 6} className="tick" textAnchor="middle">{fmtClock(t)}</text>
              </g>
            ))}
            {pinned.map((t, i) => t >= t0 && t < t1 && (
              <g key={`p${i}`} className="gram-pin">
                <line x1={x(t)} x2={x(t)} y1={M.t} y2={y(lo)} />
                <rect x={x(t) - 5} y={y(lo) - 13} width={10} height={12} rx={2} />
                <text x={x(t)} y={y(lo) - 4} textAnchor="middle">{pinLetter(i)}</text>
              </g>
            ))}
            {now >= t0 && now < t1 && <line x1={x(now)} x2={x(now)} y1={M.t} y2={y(lo)} className="now" />}
            {current >= t0 && current < t1 && <line x1={x(current)} x2={x(current)} y1={M.t} y2={y(lo)} className="current" />}
            {!touch && hover != null && <line x1={x(hover)} x2={x(hover)} y1={M.t} y2={y(lo)} className="hair" />}
            <rect x={M.l} y={0} width={W - M.l - M.r} height={H} fill="transparent" {...hit} />
          </svg>
          <div className="legend-row gram-key">
            {shade === "wind" ? (
              <>
                <span><i style={{ background: speedColor(band[0] / 2, band) }} />under {fmtSpeed(band[0])}</span>
                <span><i style={{ background: speedColor((band[0] + band[1]) / 2, band) }} />kite range {fmtSpeed(band[0])}–{fmtSpeed(band[1])} {unitLabel()}</span>
                <span><i style={{ background: speedColor(band[1] + 12, band) }} />over {fmtSpeed(band[1])}</span>
                <span><i style={{ background: speedColor(overRed(band[1]) + 10, band) }} />over {fmtSpeed(overRed(band[1]))}</span>
              </>
            ) : (
              <span><i style={{ background: "linear-gradient(90deg, #20242b, #c8ccd2)" }} />clear → overcast</span>
            )}
            <span><i className="gram-fz-key" />0 °C</span>
          </div>
          <div className="legend-row gram-key gram-key2">
            <span>Sky row, total cover:</span>
            {(["sun", "moon", "part", "cloud", "over"] as const).map((k) => (
              <span key={k}><svg width={18} height={14} viewBox="-9 -7 18 14" className="gram-key-ico"><SkyIcon kind={k} x={0} y={0} /></svg>{SKY_LABEL[k]}</span>
            ))}
            <span>
              <svg width={22} height={14} viewBox="-3 -7 22 14" className="gram-key-ico">
                <path d={barbPath(15 * 1.852, 1, 0, 13)} fill="none" stroke="#000" strokeOpacity={0.55} strokeWidth={3.2} transform="translate(2,0)" />
                <path d={barbPath(15 * 1.852, 1, 0, 13)} fill="none" stroke={BEAUFORT_COLOR[4]} strokeWidth={1.4} transform="translate(2,0)" />
              </svg>
              barb: wind from this side; half 5 kt, full 10, pennant 50; colour = Beaufort
            </span>
          </div>
          {ri >= 0 && (
            <table className="gram-readout">
              <thead><tr><th>{fmtReadoutTime(g.times[ri])}</th><th>Height</th><th>Wind, temp, humidity, cloud</th></tr></thead>
              <tbody>
                {[...cols[ri]].reverse().map((c) => (
                  <tr key={c.level.hpa}><td>{c.level.hpa} hPa</td><td>{Math.round(c.z / 10) * 10} m</td><td>{fmtCellRow(c)}</td></tr>
                ))}
                <tr><td colSpan={3}>{(() => {
                  const v = fz[ri];
                  return v === "below" ? "Freezing at this spot" : v === "above" ? `Above freezing to ${TOP / 1000} km` : v == null ? "" : `0 °C at ${Math.round(v / 10) * 10} m`;
                })()}</td></tr>
              </tbody>
            </table>
          )}
          <p className="hint">
            Raw {labels[m] ?? m} on pressure levels above this spot ({floor} m), no corrections. Weather data by{" "}
            <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo.com</a> (CC BY 4.0).
          </p>
        </>
      )}
    </div>
  );
}
