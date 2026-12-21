// Windgram: height against time above the spot for one model, from Open-Meteo (see lib/windgram.ts).
// Cells are coloured by wind speed (gold = the kite range) or by cloud; arrows show where the wind
// blows (wind barbs, Beaufort-coloured; a sky row and layer shading show cloud); the dashed line is 0 °C. Same time interactions as the chart: hover and click on desktop,
// drag sideways to scrub on touch screens (a plain tap does nothing). The readout lists every level at the hovered or selected time.

import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { TOUCH_QUERY, dayTicks, spacedTicks, SCRUB_PX, fmtDayTick, fmtReadoutTime } from "../lib/chart";
import { compass } from "../lib/data";
import { short } from "../lib/corrections";
import { dirVec } from "../lib/glyph";
import { barbPath } from "../lib/barbs";
import { BEAUFORT_COLOR, beaufort } from "../lib/beaufort";
import { CIVIL_ALT, nights } from "../lib/sun";
import {
  OM_MODELS, TOP, cloudColor, column, freezingAt, gramModel, indexAt, overRed, parseProfile, profileUrl, speedColor,
  type Cell, type Windgram as Gram,
} from "../lib/windgram";
import { Seg } from "./Controls";

const HOUR = 3600e3;
const M = { l: 40, r: 8, t: 28, b: 20 };
const H = 300;

interface Props {
  lat: number;
  lng: number;
  /** The spot's elevation (m): the windgram starts here. */
  elev: number;
  /** The map's model: shown first if Open-Meteo has it. */
  model: string;
  labels: Record<string, string>;
  band: [number, number];
  now: number;
  current: number;
  onPick?: (t: number) => void;
}

async function fetchProfile(model: string, lat: number, lng: number): Promise<Gram> {
  const r = await fetch(profileUrl(model, lat, lng));
  if (!r.ok) throw new Error(`Open-Meteo ${r.status}`);
  return parseProfile(await r.json());
}

/** Open-Meteo's total / low / mid / high cloud cover (%) for the same model, by hour. */
interface Sky { times: number[]; total: (number | null)[]; low: (number | null)[]; mid: (number | null)[]; high: (number | null)[] }
async function fetchSky(model: string, lat: number, lng: number): Promise<Sky> {
  const q = new URLSearchParams({
    latitude: lat.toFixed(4), longitude: lng.toFixed(4), hourly: "cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high",
    models: OM_MODELS[gramModel(model)], timeformat: "unixtime", past_hours: "6", forecast_hours: "72",
  });
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`);
  if (!r.ok) throw new Error(`Open-Meteo ${r.status}`);
  const h = (await r.json()).hourly ?? {};
  return { times: (h.time ?? []).map((t: number) => t * 1000), total: h.cloud_cover ?? [], low: h.cloud_cover_low ?? [], mid: h.cloud_cover_mid ?? [], high: h.cloud_cover_high ?? [] };
}

/** Schematic layer heights (m ASL) squeezed into the chart's axis: low, mid and high cloud. */
const LAYERS = [["low", 0, 2000], ["mid", 2000, 4000], ["high", 4000, TOP]] as const;
type SkyKind = "sun" | "part" | "cloud" | "over";
const skyKind = (c: number): SkyKind => (c < 15 ? "sun" : c < 45 ? "part" : c < 85 ? "cloud" : "over");
const SKY_LABEL: Record<SkyKind, string> = { sun: "clear", part: "part cloud", cloud: "cloudy", over: "overcast" };
const CLOUD = "M-6,3.5a3,3 0 0 1 1.2,-5.7a4,4 0 0 1 7.6,-0.8a3,3 0 0 1 1.7,6.5Z";

function SkyIcon({ kind, x, y }: { kind: SkyKind; x: number; y: number }) {
  const sun = (r: number) => (
    <g stroke="#f5c542" strokeWidth={1.2}>
      <circle r={r} fill="#f5c542" />
      {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => <line key={a} x1={0} y1={-r - 1.6} x2={0} y2={-r - 3.2} transform={`rotate(${a})`} />)}
    </g>
  );
  return (
    <g transform={`translate(${x},${y})`} className="sky-icon">
      {kind === "sun" && sun(3.2)}
      {kind === "part" && <><g transform="translate(-2.5,-2.5) scale(.8)">{sun(3)}</g><path d={CLOUD} transform="translate(2,2.5) scale(.85)" fill="#d6dae0" stroke="#7d8591" strokeWidth={0.8} /></>}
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
  [`${Math.round(c.speed)} km/h${c.from != null ? ` ${compass(c.from)}` : ""}`,
    c.temp != null ? `${c.temp.toFixed(0)} °C` : null,
    c.rh != null ? `RH ${Math.round(c.rh)}%` : null,
    c.cloud != null ? `cloud ${Math.round(c.cloud)}%` : null].filter(Boolean).join(" · ");

export function Windgram({ lat, lng, elev, model, labels, band, now, current, onPick }: Props) {
  const [pickModel, setModel] = useState<string | null>(null);
  const m = pickModel ?? gramModel(model);
  const [shade, setShade] = useState<"wind" | "cloud">("wind");
  const [root, width] = useWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement>(null);
  const lastPick = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const touch = useMemo(() => typeof matchMedia === "function" && matchMedia(TOUCH_QUERY).matches, []);
  const q = useQuery({
    queryKey: ["windgram", m, lat.toFixed(3), lng.toFixed(3)],
    queryFn: () => fetchProfile(m, lat, lng),
    staleTime: 15 * 60e3,
    retry: 1,
  });
  const g = q.data;
  const skyQ = useQuery({
    queryKey: ["windgram-sky", m, lat.toFixed(3), lng.toFixed(3)],
    queryFn: () => fetchSky(m, lat, lng),
    staleTime: 15 * 60e3,
    retry: 1,
  });
  // cloud cover by windgram column (null where the model has none: then there is no sky row)
  const sky = useMemo(() => {
    const k = skyQ.data;
    if (!g || !k) return null;
    const at = new Map(k.times.map((t, i) => [t, i]));
    const cols = g.times.map((t) => {
      const i = at.get(t);
      return i == null ? null : { total: k.total[i] ?? null, low: k.low[i] ?? null, mid: k.mid[i] ?? null, high: k.high[i] ?? null };
    });
    return cols.some((c) => c && c.total != null) ? cols : null;
  }, [g, skyQ.data]);

  const floor = Math.max(0, Math.floor(elev));
  const W = width || 360;
  const t0 = g?.times[0] ?? 0, t1 = g?.times[g.times.length - 1] ?? 1;
  const x = (t: number) => M.l + ((t - t0) / (t1 - t0 || 1)) * (W - M.l - M.r);
  // column edges halfway to the neighbouring times (ECMWF and GDPS go 3-hourly further out)
  const edge = (i: number, side: -1 | 1): number => {
    const ts = g!.times, j = i + side;
    return j < 0 || j >= ts.length ? (side < 0 ? M.l : W - M.r) : (x(ts[i]) + x(ts[j])) / 2;
  };
  const lo = Math.max(0, floor - 100);
  const y = (z: number) => M.t + ((TOP - z) / (TOP - lo)) * (H - M.t - M.b);
  const cols = useMemo(() => (g ? g.times.map((_, i) => column(g, i, floor)) : []), [g, floor]);
  const fz = useMemo(() => (g ? g.times.map((_, i) => freezingAt(g, i, floor)) : []), [g, floor]);
  const night = useMemo(() => (g && t1 > t0 ? [nights(t0, t1, lat, lng), nights(t0, t1, lat, lng, CIVIL_ALT)] : null), [g, t0, t1, lat, lng]);

  const tAt = (clientX: number) => {
    const px = clientX - (svgRef.current?.getBoundingClientRect().left ?? 0);
    const t = t0 + ((px - M.l) / (W - M.l - M.r)) * (t1 - t0);
    return Math.round(Math.min(t1, Math.max(t0, t)) / HOUR) * HOUR;
  };
  const pick = (e: PointerEvent) => {
    const t = tAt(e.clientX);
    if (t !== lastPick.current) { lastPick.current = t; onPick?.(t); }
  };
  const hit = {
    // mouse: pick on press (and hover on wide windows). Touch / pen: only a deliberate sideways drag
    // (> SCRUB_PX, more horizontal than vertical) moves the time; taps and vertical scrolls do nothing.
    onPointerDown: (e: PointerEvent<SVGRectElement>) => {
      lastPick.current = null;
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
      }
      pick(e);
    },
    onPointerUp: () => { start.current = null; },
    onPointerCancel: () => { start.current = null; },
    onPointerLeave: () => { start.current = null; setHover(null); },
  };

  const shownT = hover ?? current;
  const ri = g ? indexAt(g, shownT) : -1;
  const zTicks = [1000, 2000, 3000, 4000, 5000].filter((z) => z > lo + 150 && z <= TOP);
  const fzPath = fz.map((v, i) => (typeof v === "number" && g ? `${i && typeof fz[i - 1] === "number" ? "L" : "M"}${x(g.times[i]).toFixed(1)},${y(v).toFixed(1)}` : "")).join("");
  const models = Object.keys(OM_MODELS).filter((k) => labels[k]);
  // arrows on columns at least 22 px apart
  const arrowAt = new Set<number>();
  g?.times.reduce((last, t, i) => (x(t) - last >= 22 ? (arrowAt.add(i), x(t)) : last), M.l - 14);

  return (
    <div ref={root} className="chart-root windgram">
      <div className="chart-lines">
        <Seg name="gramModel" className="seg small" value={m} onChange={setModel}
          options={models.map((k) => [k, short(labels[k])] as [string, string])} />
        <Seg name="gramShade" className="seg small" value={shade} onChange={setShade}
          options={[["wind", "Colour: wind"], ["cloud", "Colour: cloud"]]} />
      </div>
      {model !== m && !pickModel && <p className="hint">{labels[model] ?? model} has no height profile; showing {labels[m] ?? m}.</p>}
      {q.isPending && <p className="hint">Loading the profile from Open-Meteo…</p>}
      {q.isError && <p className="hint warn">Couldn't load the profile ({(q.error as Error).message}).</p>}
      {g && g.times.length > 1 && (
        <>
          <svg ref={svgRef} width={W} height={H} className="chart" role="img" overflow="hidden"
            aria-label={`Windgram: ${labels[m] ?? m} wind by height above this spot, over time`}>
            {cols.map((cs, i) => {
              const x0 = edge(i, -1), x1 = edge(i, 1);
              return cs.map((c) => (
                <rect key={`${i}-${c.level.hpa}`} x={x0} width={Math.max(0, x1 - x0) + 0.5} y={y(c.hi)} height={Math.max(0, y(c.lo) - y(c.hi)) + 0.5}
                  fill={shade === "wind" ? speedColor(c.speed, band) : cloudColor(c.cloud ?? 0)} />
              ));
            })}
            {sky && g.times.map((_, i) => LAYERS.map(([k, a, b]) => {
              const c = sky[i]?.[k];
              const x0 = edge(i, -1), x1 = edge(i, 1), top = y(Math.min(b, TOP)), bot = y(Math.max(a, lo));
              return c == null || c < 5 || bot <= top ? null : (
                <rect key={`s${i}-${k}`} x={x0} width={Math.max(0, x1 - x0) + 0.5} y={top} height={bot - top} fill="#fff" opacity={(c / 100) * 0.2} className="gram-sky-shade" />
              );
            }))}
            {sky && g.times.map((_, i) => {
              const c = sky[i]?.total;
              return !arrowAt.has(i) || c == null ? null : (
                <g key={`k${i}`}><title>{`${Math.round(c)}% cloud (${SKY_LABEL[skyKind(c)]})`}</title><SkyIcon kind={skyKind(c)} x={x(g.times[i])} y={M.t / 2 - 1} /></g>
              );
            })}
            {night?.map((ns, k) => ns.map(([a, b]) => (
              <rect key={`n${k}-${a}`} x={x(a)} width={Math.max(0, x(b) - x(a))} y={M.t} height={y(lo) - M.t} className={k ? "night dark" : "night"} />
            )))}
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
              const d = barbPath(c.speed, dx, dy, 13);
              return (
                <g key={`a${i}-${c.level.hpa}`} transform={`translate(${cx.toFixed(1)},${cy.toFixed(1)})`} strokeLinejoin="round" strokeLinecap="round">
                  <path d={d} fill="none" stroke="#000" strokeOpacity={0.55} strokeWidth={3.2} />
                  <path d={d} fill={BEAUFORT_COLOR[beaufort(c.speed)]} stroke={BEAUFORT_COLOR[beaufort(c.speed)]} strokeWidth={1.4} />
                </g>
              );
            })))}
            {fzPath && <path d={fzPath} className="gram-fz" />}
            {spacedTicks(dayTicks(t0, t1), x).map((t) => (
              <g key={t}>
                <line x1={x(t)} x2={x(t)} y1={M.t} y2={y(lo)} className="grid gram-day" />
                <text x={x(t) + 3} y={H - 6} className="tick">{fmtDayTick(t)}</text>
              </g>
            ))}
            {now >= t0 && now <= t1 && <line x1={x(now)} x2={x(now)} y1={M.t} y2={y(lo)} className="now" />}
            {current >= t0 && current <= t1 && <line x1={x(current)} x2={x(current)} y1={M.t} y2={y(lo)} className="current" />}
            {!touch && hover != null && <line x1={x(hover)} x2={x(hover)} y1={M.t} y2={y(lo)} className="hair" />}
            <rect x={M.l} y={0} width={W - M.l - M.r} height={H} fill="transparent" {...hit} />
          </svg>
          <div className="legend-row gram-key">
            {shade === "wind" ? (
              <>
                <span><i style={{ background: speedColor(band[0] / 2, band) }} />under {band[0]}</span>
                <span><i style={{ background: speedColor((band[0] + band[1]) / 2, band) }} />kite range {band[0]}–{band[1]} km/h</span>
                <span><i style={{ background: speedColor(band[1] + 12, band) }} />over {band[1]}</span>
                <span><i style={{ background: speedColor(overRed(band[1]) + 10, band) }} />over {overRed(band[1])}</span>
              </>
            ) : (
              <span><i style={{ background: "linear-gradient(90deg, #20242b, #c8ccd2)" }} />clear → overcast</span>
            )}
            <span><i className="gram-fz-key" />0 °C</span>
          </div>
          <div className="legend-row gram-key gram-key2">
            {sky && (["sun", "part", "cloud", "over"] as const).map((k) => (
              <span key={k}><svg width={18} height={14} viewBox="-9 -7 18 14" className="gram-key-ico"><SkyIcon kind={k} x={0} y={0} /></svg>{SKY_LABEL[k]}</span>
            ))}
            {sky && <span>white wash = low / mid / high cloud layers</span>}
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
