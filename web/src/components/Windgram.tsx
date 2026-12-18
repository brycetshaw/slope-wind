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
  CLEAR_UNDER, CLOUD_STEPS, OM_MODELS, TOP, arrowLen, cloudBox, cloudColor, cloudKind, cloudLayers, cloudLean, cloudLook, cloudSlots, column,
  freezingAt, gramModel, hasCloud, iconY, indexAt, inkOn, overRed, parseProfile, profileUrl, speedColor, summarise,
  type CloudKind,
  type Cell, type Windgram as Gram,
} from "../lib/windgram";
import { Seg } from "./Controls";

const HOUR = 3600e3;
const M = { l: 40, r: 8, t: 6, b: 20 };
const H = 300;
/** Pixels between wind arrows (28 keeps two 120 km/h arrows, 13 px each way, from touching; 22 would not). */
const GAP = 28;

/** One cloud, white with a dark outline so it reads on every cell colour: puffy when calm; squashed and
 *  leaning downwind (`dir` = +1 east, -1 west) as the wind rises; a low torn cloud with wisps trailing
 *  downwind; then a flat shredded one with long ragged wisps. */
function CloudIcon({ x, y, k, kind, lean, dir, opacity }: { x: number; y: number; k: number; kind: CloudKind; lean: number; dir: number; opacity: number }) {
  const sy = kind === "stretched" ? 0.8 - 0.25 * lean : 1;
  const skew = kind === "stretched" ? -dir * (8 + 27 * lean) : 0;
  const flip = kind === "torn" || kind === "shredded" ? dir : 1;
  const tf = `translate(${x.toFixed(1)},${y.toFixed(1)}) skewX(${skew.toFixed(0)}) scale(${(k * flip).toFixed(2)},${(k * sy).toFixed(2)})`;
  const draw = (pass: "o" | "f") => (
    <g className={`gram-cloud-${pass}`}>
      {kind === "torn" ? (
        <g transform="translate(-1.5,0)">
          <rect x={-11} y={-2} width={15} height={5.5} rx={2.75} /><circle cx={-6} cy={-3.2} r={4.8} /><circle cx={-1} cy={-3} r={3.8} />
          <g className="w" strokeLinecap="round" strokeDasharray="7 3"><path d="M3.5,0.3L13,-0.5" /><path d="M2,3.8L9,4.4" /></g>
        </g>
      ) : kind === "shredded" ? (
        <g transform="translate(-1,-0.5)">
          <rect x={-12} y={-1} width={9} height={4.5} rx={2.2} /><circle cx={-8.5} cy={-2} r={3.4} /><circle cx={-4.5} cy={-2.8} r={3} />
          <g className="w" strokeLinecap="round">
            <path d="M-3,0.2L13,-0.8" strokeDasharray="8 3 4 3" /><path d="M-3,2.8L10,3.4" strokeDasharray="5 3 3 3" /><path d="M-5,5.8L5,6.2" strokeDasharray="4 3 2 3" />
          </g>
        </g>
      ) : (
        <g transform="translate(0,1)">
          <circle cx={-7} cy={1} r={5.5} /><circle cx={-1} cy={-3} r={7.5} /><circle cx={7} cy={0} r={5.5} />
          <rect x={-12} y={0} width={24} height={6.5} rx={3.2} />
        </g>
      )}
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
  // arrows on columns at least GAP px apart, the first and last clear of the plot's edges
  const arrowList: number[] = [];
  g?.times.reduce((last, t, i) => (x(t) - last >= GAP && x(t) <= W - M.r - GAP / 2 ? (arrowList.push(i), x(t)) : last), M.l);
  const arrowAt = new Set(arrowList);
  const gotCloud = g ? hasCloud(g) : true;
  const cloudGaps = useMemo(() => cols.some((cs) => cs.some((c) => c.cloud == null)), [cols]);
  // cloud icons: one per slice between arrows (the first and last slices too), standing for the hours in it,
  // centred on them and at the height of the cloud (see cloudSlots, cloudLayers, iconY)
  const icons = useMemo(() => {
    if (!g || shade !== "both" || !gotCloud) return [];
    const pxPerM = (H - M.t - M.b) / (TOP - lo);
    const xs = g.times.map(x);
    return cloudSlots(xs, arrowList, M.l, W - M.r).flatMap((sl) => cloudLayers(summarise(sl.cols.map((i) => cols[i])), pxPerM).flatMap((L) => {
      const look = cloudLook(L.cover);
      if (!look) return [];
      const kind = cloudKind(L.speed), lean = cloudLean(L.speed), bx = cloudBox(kind, lean);
      const top = y(L.hi), bot = y(L.lo);
      const k = Math.min(((GAP - 4) / 26) * look.size, (bot - top - 6) / (2 * bx.hh), (sl.w - 2) / (2 * bx.hw));
      if (k < 0.3) return [];
      const dir = L.from == null ? 1 : Math.sign(dirVec(L.from + 180)[0]) || 1;
      return [{ x: sl.x, y: iconY(y(L.z), top, bot, bx.hh * k), k, kind, lean, dir, opacity: look.opacity, hw: bx.hw * k, hh: bx.hh * k, key: `c${sl.x.toFixed(0)}-${L.lo.toFixed(0)}` }];
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g, cols, shade, gotCloud, W, lo]);
  // arrows: where the cell's own height puts them, moved up or down inside the cell, then shortened, if an icon is in the way
  const arrows = g ? cols.flatMap((cs, i) => (!arrowAt.has(i) ? [] : cs.flatMap((c) => {
    if (c.from == null || y(c.lo) - y(c.hi) < 7) return [];
    const [dx, dy] = dirVec(c.from + 180);
    const cellPx = y(c.lo) - y(c.hi), cx = x(g.times[i]);
    // longer along the screen's horizontal; a steep arrow is limited by the cell's height as before
    let L = Math.min(arrowLen(c.speed, GAP / 2 - 1), Math.abs(dy) > 0.01 ? Math.max(9, cellPx / 2) / Math.abs(dy) : Infinity);
    const mid = y(c.z > c.lo && c.z < c.hi ? c.z : (c.lo + c.hi) / 2), pref = shade === "both" ? y(c.lo + (c.hi - c.lo) * 0.3) : mid;
    const hits = (cy: number, len: number) => icons.some((ic) =>
      Math.abs(cx - ic.x) < ic.hw + Math.abs(dx) * len + 5 && Math.abs(cy - ic.y) < ic.hh + Math.abs(dy) * len + 4);
    const cands = [pref];
    for (let d = 2; d <= cellPx / 2 - 2; d += 2) cands.push(pref - d, pref + d);
    let cy = pref;
    for (let tries = 0; tries < 8; tries++, L = Math.max(4, L * 0.85)) {
      const ok = cands.find((v) => v - Math.abs(dy) * L >= y(c.hi) - 2 && v + Math.abs(dy) * L <= y(c.lo) + 2 && !hits(v, L));
      if (ok != null) { cy = ok; break; }
    }
    return [{ key: `a${i}-${c.level.hpa}`, cx, cy, dx, dy, L, speed: c.speed }];
  }))) : [];
  const hoursPer = g && t1 > t0 ? Math.max(1, Math.round((GAP * (t1 - t0)) / HOUR / (W - M.l - M.r))) : 0;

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
            <defs>
              <pattern id="gram-nodata" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="6" height="6" fill="#23262c" /><rect width="2" height="6" fill="#59606b" />
              </pattern>
            </defs>
            {cols.map((cs, i) => {
              const x0 = edge(i, -1), x1 = edge(i, 1);
              return cs.map((c) => (
                <rect key={`${i}-${c.level.hpa}`} x={x0} width={Math.max(0, x1 - x0) + 0.5} y={y(c.hi)} height={Math.max(0, y(c.lo) - y(c.hi)) + 0.5}
                  fill={shade !== "cloud" ? speedColor(c.speed, band) : c.cloud == null ? "url(#gram-nodata)" : cloudColor(c.cloud)} />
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
            {icons.map((ic) => <CloudIcon key={ic.key} x={ic.x} y={ic.y} k={ic.k} kind={ic.kind} lean={ic.lean} dir={ic.dir} opacity={ic.opacity} />)}
            {arrows.map((a) => {
              const ink = shade !== "cloud" ? inkOn(a.speed, band) : "#efefef";
              const halo = ink === "#efefef" ? "rgba(10,12,16,.55)" : "rgba(255,255,255,.45)";
              const hx = a.cx + a.dx * a.L, hy = a.cy + a.dy * a.L, tx = a.cx - a.dx * a.L, ty = a.cy - a.dy * a.L;
              return (
                <g key={a.key} fill="none" strokeLinecap="round" strokeLinejoin="round">
                  {[[halo, 3.2], [ink, 1.3]].map(([col, sw]) => (
                    <g key={col as string} stroke={col as string} strokeWidth={sw as number}>
                      <line x1={tx} y1={ty} x2={hx} y2={hy} />
                      <path d={`M${hx - a.dx * 4 + a.dy * 3},${hy - a.dy * 4 - a.dx * 3}L${hx},${hy}L${hx - a.dx * 4 - a.dy * 3},${hy - a.dy * 4 + a.dx * 3}`} />
                    </g>
                  ))}
                </g>
              );
            })}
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
              </>
            ) : (
              <span><i style={{ background: "linear-gradient(90deg, #20242b, #c8ccd2)" }} />clear → overcast</span>
            )}
            {shade !== "wind" && cloudGaps && (
              <span><i className="gram-nodata-key" />{gotCloud ? "some cloud data missing" : "no cloud data from this model"} (not the same as clear): {shade === "both" ? "no icon there" : "hatched"}</span>
            )}
            {shade === "both" && gotCloud && (
              <span className="gram-key-cloud">
                {([["puffy", `under ${CLOUD_STEPS.stretched}`], ["stretched", `${CLOUD_STEPS.stretched}–${CLOUD_STEPS.torn}`], ["torn", `${CLOUD_STEPS.torn}–${CLOUD_STEPS.shredded}`], ["shredded", `${CLOUD_STEPS.shredded}+`]] as [CloudKind, string][]).map(([kd, lbl]) => (
                  <b key={kd}><svg width={30} height={16} aria-hidden><CloudIcon x={15} y={8} k={0.62} kind={kd} lean={kd === "stretched" ? 0.6 : 0} dir={1} opacity={1} /></svg>{lbl}</b>
                ))}
                <em>km/h, the wind at that height, leaning downwind. Bigger and more solid = more cloud cover (none under {CLEAR_UNDER}%). Each icon covers about {hoursPer} h and leans toward the cloudiest hour.</em>
              </span>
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
