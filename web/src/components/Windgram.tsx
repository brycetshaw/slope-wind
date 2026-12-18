// Windgram: height against time above the spot for one model, from Open-Meteo (see lib/windgram.ts).
// Cells are coloured by wind speed (gold = the kite range) or by cloud; cloud icons sit over the wind
// colours at the height of each cloud layer (size and opacity from cover, shape from wind); arrows
// show where the wind blows; the dashed line is 0 °C. Same time interactions as the chart: hover and click on desktop,
// tap or drag on touch screens. The readout lists every level at the hovered or selected time.

import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { TOUCH_QUERY, dayTicks, fmtDayTick, fmtReadoutTime } from "../lib/chart";
import { compass } from "../lib/data";
import { dirVec } from "../lib/glyph";
import { CIVIL_ALT, nights } from "../lib/sun";
import {
  CLEAR_UNDER, CLOUD_STEPS, OM_MODELS, TOP, arrowLen, cloudColor, cloudKind, cloudLayers, cloudLean, cloudLook, column, freezingAt, gramModel,
  hasCloud, indexAt, inkOn, overRed, parseProfile, profileUrl, speedColor, summarise,
  type Cell, type Windgram as Gram,
} from "../lib/windgram";
import { Seg } from "./Controls";

const HOUR = 3600e3;
const M = { l: 40, r: 8, t: 6, b: 20 };
const H = 300;
/** Pixels between wind arrows; cloud icons sit halfway between them. */
const GAP = 28;

/** One cloud: puffy when calm, squashed and leaning downwind (`dir` = +1 east, -1 west) as the wind
 *  rises, flat torn streaks when strong. White with a dark outline so it reads on every cell colour. */
function CloudIcon({ x, y, k, kind, lean, dir, opacity }: { x: number; y: number; k: number; kind: string; lean: number; dir: number; opacity: number }) {
  const sy = kind === "puffy" ? 1 : 0.8 - 0.25 * lean;
  const tf = `translate(${x.toFixed(1)},${y.toFixed(1)}) skewX(${kind === "stretched" ? (-dir * (8 + 27 * lean)).toFixed(0) : 0}) scale(${k.toFixed(2)},${(k * sy).toFixed(2)})`;
  const lines: [number, number, number][] = [[-5.5, 11, 2 * dir], [0, 12, -1 * dir], [5.5, 8, 3 * dir]];
  const draw = (pass: "o" | "f") => kind === "streaks" ? (
    <g className={`gram-cloud-${pass}`} strokeDasharray="13 3 6 3" strokeLinecap="round">
      {lines.map(([dy, half, sh], i) => <line key={i} x1={sh - half} x2={sh + half} y1={dy} y2={dy} />)}
    </g>
  ) : (
    <g className={`gram-cloud-${pass}`}>
      <circle cx={-7} cy={1} r={5.5} /><circle cx={-1} cy={-3} r={7.5} /><circle cx={7} cy={0} r={5.5} />
      <rect x={-12} y={0} width={24} height={6.5} rx={3.2} />
    </g>
  );
  return <g className="gram-cloud" transform={tf} opacity={opacity}>{draw("o")}{draw("f")}</g>;
}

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
  const [shade, setShade] = useState<"both" | "wind" | "cloud">("both");
  const [root, width] = useWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement>(null);
  const lastPick = useRef<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const touch = useMemo(() => typeof matchMedia === "function" && matchMedia(TOUCH_QUERY).matches, []);
  const q = useQuery({
    queryKey: ["windgram", m, lat.toFixed(3), lng.toFixed(3)],
    queryFn: () => fetchProfile(m, lat, lng),
    staleTime: 15 * 60e3,
    retry: 1,
  });
  const g = q.data;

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
  const hit = touch ? {
    onPointerDown: (e: PointerEvent<SVGRectElement>) => { lastPick.current = null; e.currentTarget.setPointerCapture(e.pointerId); pick(e); },
    onPointerMove: (e: PointerEvent<SVGRectElement>) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) pick(e); },
  } : {
    onPointerMove: (e: PointerEvent) => setHover(tAt(e.clientX)),
    onPointerLeave: () => setHover(null),
    onClick: (e: React.MouseEvent) => onPick?.(tAt(e.clientX)),
  };

  const shownT = hover ?? current;
  const ri = g ? indexAt(g, shownT) : -1;
  const zTicks = [1000, 2000, 3000, 4000, 5000].filter((z) => z > lo + 150 && z <= TOP);
  const fzPath = fz.map((v, i) => (typeof v === "number" && g ? `${i && typeof fz[i - 1] === "number" ? "L" : "M"}${x(g.times[i]).toFixed(1)},${y(v).toFixed(1)}` : "")).join("");
  const models = Object.keys(OM_MODELS).filter((k) => labels[k]);
  // arrows on columns at least GAP px apart
  const arrowList: number[] = [];
  g?.times.reduce((last, t, i) => (x(t) - last >= GAP ? (arrowList.push(i), x(t)) : last), M.l - GAP / 2);
  const arrowAt = new Set(arrowList);
  const gotCloud = g ? hasCloud(g) : true;
  // cloud icons halfway between arrows, each standing for the hours between them
  const clouds = useMemo(() => {
    if (!g || shade !== "both" || !gotCloud) return [];
    const pxPerM = (H - M.t - M.b) / (TOP - lo);
    const xs = g.times.map(x);
    const out: { x: number; layers: ReturnType<typeof cloudLayers> }[] = [];
    for (let a = 0; a + 1 < arrowList.length; a++) {
      const from = arrowList[a], to = arrowList[a + 1];
      out.push({ x: (xs[from] + xs[to]) / 2, layers: cloudLayers(summarise(cols.slice(from + 1, to + 1)), pxPerM) });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g, cols, shade, gotCloud, W, lo]);

  return (
    <div ref={root} className="chart-root windgram">
      <div className="chart-lines">
        <Seg name="gramModel" className="seg small" value={m} onChange={setModel}
          options={models.map((k) => [k, labels[k].replace(/ \d.*$/, "")] as [string, string])} />
        <Seg name="gramShade" className="seg small" value={shade} onChange={setShade}
          options={[["both", "Wind + cloud"], ["wind", "Wind"], ["cloud", "Cloud"]]} />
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
                  fill={shade !== "cloud" ? speedColor(c.speed, band) : c.cloud == null ? "#2b2b2b" : cloudColor(c.cloud)} />
              ));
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
            {clouds.map((cl) => cl.layers.map((L) => {
              const look = cloudLook(L.cover);
              if (!look) return null;
              const py = y(L.lo) - y(L.hi);
              const k = Math.min(((GAP - 4) / 26) * look.size, py / 19);
              if (k < 0.3) return null;
              // in the top of its layer, the arrows sit lower (below)
              const cy = Math.min(y(L.z), y(L.hi) + 8.5 * k + 1);
              const dir = L.from == null ? 1 : Math.sign(dirVec(L.from + 180)[0]) || 1;
              return <CloudIcon key={`c${cl.x}-${L.lo}`} x={cl.x} y={cy} k={k} kind={cloudKind(L.speed)} lean={cloudLean(L.speed)} dir={dir} opacity={look.opacity} />;
            }))}
            {cols.map((cs, i) => (!arrowAt.has(i) ? null : cs.map((c) => {
              if (c.from == null || y(c.lo) - y(c.hi) < 7) return null;
              const [dx, dy] = dirVec(c.from + 180);
              const cellPx = y(c.lo) - y(c.hi);
              const L = Math.min(arrowLen(c.speed, GAP / 2 - 1), Math.max(9, cellPx / 2)), cx = x(g.times[i]), cy = y(shade === "both" ? c.lo + (c.hi - c.lo) * 0.3 : c.z > c.lo && c.z < c.hi ? c.z : (c.lo + c.hi) / 2);
              const ink = shade !== "cloud" ? inkOn(c.speed, band) : "#efefef";
              const halo = ink === "#efefef" ? "rgba(10,12,16,.55)" : "rgba(255,255,255,.45)";
              const hx = cx + dx * L, hy = cy + dy * L;
              return (
                <g key={`a${i}-${c.level.hpa}`} fill="none" strokeLinecap="round" strokeLinejoin="round">
                  {[[halo, 3.2], [ink, 1.3]].map(([col, sw]) => (
                    <g key={col as string} stroke={col as string} strokeWidth={sw as number}>
                      <line x1={cx - dx * L} y1={cy - dy * L} x2={hx} y2={hy} />
                      <path d={`M${hx - dx * 4 + dy * 3},${hy - dy * 4 - dx * 3}L${hx},${hy}L${hx - dx * 4 - dy * 3},${hy - dy * 4 + dx * 3}`} />
                    </g>
                  ))}
                </g>
              );
            })))}
            {fzPath && <path d={fzPath} className="gram-fz" />}
            {dayTicks(t0, t1).map((t) => (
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
            {shade !== "cloud" ? (
              <>
                <span><i style={{ background: speedColor(band[0] / 2, band) }} />under {band[0]}</span>
                <span><i style={{ background: speedColor((band[0] + band[1]) / 2, band) }} />kite range {band[0]}–{band[1]} km/h</span>
                <span><i style={{ background: speedColor(band[1] + 12, band) }} />over {band[1]}</span>
                <span><i style={{ background: speedColor(overRed(band[1]) + 10, band) }} />over {overRed(band[1])}</span>
                {shade === "both" && (gotCloud ? (
                  <span className="gram-key-cloud">
                    <svg width={22} height={14} aria-hidden><CloudIcon x={11} y={8} k={0.6} kind="puffy" lean={0} dir={1} opacity={1} /></svg>
                    cloud: bigger and more solid = more cover (none under {CLEAR_UNDER}%); puffy under {CLOUD_STEPS.stretched} km/h, leaning
                    {" "}{CLOUD_STEPS.stretched}–{CLOUD_STEPS.streaks}, flat streaks over {CLOUD_STEPS.streaks} (wind at that height)
                  </span>
                ) : <span>no cloud data from this model: none drawn</span>)}
              </>
            ) : (
              <span><i style={{ background: "linear-gradient(90deg, #20242b, #c8ccd2)" }} />clear → overcast</span>
            )}
            <span><i className="gram-fz-key" />0 °C</span>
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
