// The point view: every model side by side at the selected time, with the same corrections applied
// to all of them (switched on here or in the map panel; they share the settings). Each correction
// has an "i" with what it does, its source and limits; each model's row opens to show, step by
// step, how its number was made. The map's model is only highlighted here, never the only answer.

import { useEffect, useMemo, useRef, useState } from "react";
import type { ErrRange, FitUse } from "../lib/calib";
import type { SetSettings } from "../hooks/useSettings";
import { CLOUD_PANELS, WEATHER_PANELS, WIND_PANELS, allTimes, visiblePanels } from "../lib/chart";
import { correctionSeries, short } from "../lib/corrections";
import { beaufortName } from "../lib/beaufort";
import { compass, facing } from "../lib/data";
import { lookingDownwind, wrap360 } from "../lib/heading";
import { PRECIP_WINDOWS, weatherRange, weatherText, windowText } from "../lib/met";
import { INFO, choiceOf, shownStep, trace, type Spot, type Step } from "../lib/pipeline";
import { uvAt } from "../lib/point";
import { agreementAt, agreementText, modelValuesAt, gustiness, type ModelValue } from "../lib/spread";
import { snowText, type SnowHere } from "../lib/snow";
import { gapAt, gapSeries, gapText, type GapFile } from "../lib/gap";
import type { WnTable } from "../lib/windninja";
import type { Settings } from "../lib/settings";
import { fmtObsWind, latestReportLabel, obsAt } from "../lib/stations";
import type { WindRange } from "../lib/glyph";
import type { ChartSeries, GlyphInfo, Pin, PointWx, Station, Terrain } from "../lib/types";
import { Chart } from "./Chart";
import { Corrections } from "./Corrections";
import { relToSlope } from "../lib/slopediagram";
import { SlopeFigure } from "./SlopeDiagram";
import { Seg } from "./Controls";
import { Glyph } from "./Glyph";
import { Info } from "./Info";
import { useHeightVar } from "./TimeBar";
import { Windgram } from "./Windgram";
import { DayChips } from "./DayChips";
import { renderUnits, fmtSpeed, speedText, unitLabel } from "../lib/units";

export interface DetailPoint {
  lng: number;
  lat: number;
  terrain: Terrain;
  placeholder: string;
}

interface Props {
  point: DetailPoint;
  pin: Pin | null;
  station: Station | null;
  /** Station QC: why this station's reading at the selected time is suspect, if it is (0.31). */
  suspect?: string | null;
  /** The station's wind was decoupled at the selected time: far off the model under a stable layer (0.35). */
  decoupled?: boolean;
  /** Why the station's latest reading isn't used for the latest-reading correction (too old, QC), if it isn't. */
  nowWhy?: string | null;
  /** Snow transport here (map model), when the snow view is on. */
  snow?: SnowHere | null;
  /** WindNinja terrain table for this pin or station, if there is one. */
  /** Each model's WindNinja table at this pin or station. */
  wnTables?: Record<string, WnTable> | null;
  /** Every model's fit here (its station fit at a station, else its global fit). */
  fits?: Record<string, FitUse> | null;
  /** Every model's weather at the selected time. */
  wx?: Record<string, PointWx | null> | null;
  /** "RRFS 3 km · run 08/12 12Z +7 h", per model. */
  runOf: (model: string) => string | null;
  /** Gap-flow file, when this pin or station sits in a valley or basin. */
  gap?: GapFile | null;
  bearing: number;
  /** Turn the map to look along this bearing. */
  lookAlong?: (bearing: number) => void;
  labels: Record<string, string>;
  s: Settings;
  set: SetSettings;
  series: ChartSeries[] | null;
  loading: boolean;
  setTime: (t: number) => void;
  onClose: () => void;
  onPin: (name: string) => Promise<boolean>;
  /** At a station: back to its own readings. */
  onBack?: (() => void) | null;
}

/** Names this place as a shared pin. */
export function PinForm({ placeholder, onPin }: { placeholder: string; onPin: (name: string) => Promise<boolean> }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim() || (placeholder !== "Name this place" ? placeholder : "");
    if (!n) { (e.currentTarget as HTMLFormElement).querySelector("input")?.focus(); return; }
    setBusy(true);
    const ok = await onPin(n);
    setBusy(false);
    if (ok) setName("");
  };
  return (
    <form id="pinForm" className="pin-form" onSubmit={submit}>
      <input id="pinName" maxLength={60} placeholder={placeholder} aria-label="Pin name" value={name} onChange={(e) => setName(e.target.value)} />
      <button className="text" type="submit" id="pinBtn" disabled={busy}>📍 Pin</button>
    </form>
  );
}

const PANELS = { wind: WIND_PANELS, weather: WEATHER_PANELS, cloud: CLOUD_PANELS, gram: WIND_PANELS };
const kmh = (x: number) => fmtSpeed(x);
/** One Beaufort name when the models agree on it, "Gentle–Strong breeze" when they do not. */
function bftRange(speeds: number[]) {
  const lo = beaufortName(Math.min(...speeds)), hi = beaufortName(Math.max(...speeds));
  if (lo === hi) return lo;
  const [a, ...ra] = lo.split(" "), [b, ...rb] = hi.split(" ");
  return ra.join(" ") === rb.join(" ") ? `${a}–${b} ${ra.join(" ")}` : `${lo}–${hi}`;
}

/** Observed wind at a station: what it measured comes first, as the models can be far off in a valley. */
function Observed({ st, t, suspect, decoupled }: { st: Station; t: number; suspect?: string | null; decoupled?: boolean }) {
  const o = obsAt(st, t);
  if (!o || st.spd[o.i] == null) return null;
  const latest = latestReportLabel(st, o, t);
  return (
    <div id="ptObs">
      <b>Observed {fmtObsWind(st.spd[o.i], st.dir[o.i], st.gust[o.i])}</b>
      {latest && <span> · {latest}</span>}
      {suspect && <span className="suspect" title="Left out of the fits and the scores (station QC)"> · sensor suspect ({suspect})</span>}
      {decoupled && !suspect && <span className="decoupled" title="The station read far from its usual correction (10 km/h and twice or half, or 90° off) while a layer between the surface and 700 hPa was isothermal or warmer on top: the surface wind had come loose from the flow above"> · decoupled (stable layer)</span>}
    </div>
  );
}

/** The fitted wind's typical miss on windy hours here (0.31). */
function ErrLine({ err, label }: { err: ErrRange; label: string }) {
  return (
    <div id="ptErr" title={`From ${err.basis}.`}>
      {label} fitted wind, typical miss on windy hours ±{fmtSpeed(err.p50)} {unitLabel()}
      {err.p80 != null && <span> (8 in 10 within ±{fmtSpeed(err.p80)})</span>} · confidence {err.label}
    </div>
  );
}

/** One correction step for a model: before → after, and why it is off. */
function Steps({ steps }: { steps: Step[] }) {
  let prev: Step | null = null;
  return (
    <ol className="steps" aria-label="How this wind was worked out">
      {steps.map((st) => {
        const before = st.off ? null : prev;
        if (!st.off) prev = st;
        // the step is the difference of the two numbers shown, so the three always add up
        const d = before ? +(+fmtSpeed(st.speed) - +fmtSpeed(before.speed)).toFixed(1) : 0, dTxt = `${d > 0 ? "+" : "−"}${Math.abs(d)}`, moved = d !== 0;
        return (
          <li key={st.key} className={st.off ? "off" : ""}>
            <div className="st-row">
              <span className="st-label">{st.label} <Info info={st.info} /></span>
              <span className="st-val">
                {st.off ? <span className="st-from">would give </span> : before && <span className="st-from">{kmh(before.speed)} → </span>}
                <b>{kmh(st.speed)}</b> {compass(st.from)}
                {before && moved && <span className="st-d"> {dTxt}</span>}
              </span>
            </div>
            <div className="st-detail">{st.off && st.off !== "off" ? `Not used: ${renderUnits(st.off)}. ` : st.off ? "Off. " : ""}{renderUnits(st.detail)}</div>
            {st.source && <div className="st-src">Source: {renderUnits(st.source)}</div>}
          </li>
        );
      })}
    </ol>
  );
}

/** A small slope glyph for one model's wind. */
function MiniGlyph({ v, terrain, flat, bearing, range }: { v: ModelValue; terrain: Terrain; flat: boolean; bearing: number; range: WindRange }) {
  const r = (v.from * Math.PI) / 180, u = -v.speed * Math.sin(r), w = -v.speed * Math.cos(r);
  const info: GlyphInfo = {
    slope: terrain.slope, elev: terrain.elev, flat, aspect: (Math.atan2(terrain.de, terrain.dn) * 180) / Math.PI,
    wind: { u, v: w, speed: v.speed, from: v.from, up: v.up ?? 0, cross: v.cross ?? 0 },
  };
  return <Glyph info={info} bearing={bearing} range={range} size={34} />;
}

/** Every model at time t, corrected the same way; a row opens to show how its number was made. */
function Models({ series, t, s, set, spot, wnTables, fits, gap, terrain, flat, bearing, runOf, open, setOpen }: {
  series: ChartSeries[]; t: number; s: Settings; set: SetSettings; spot: Spot; wnTables: Record<string, WnTable> | null; fits: Record<string, FitUse> | null; gap: GapFile | null;
  terrain: Terrain; flat: boolean; bearing: number; runOf: (m: string) => string | null;
  open: string | null; setOpen: (m: string | null) => void;
}) {
  const vals = modelValuesAt(series, t);
  const a = agreementAt(series, t);
  const choice = choiceOf(s.level, s.wn);
  const showGap = !!gap && s.gap;
  if (!vals.length) return <div id="ptModels" className="empty">No model has data at this time.</div>;
  const ups = vals.map((v) => v.up ?? 0);
  return (
    <div id="ptModels" className="info-host">
      <div className={`pt-agree ${a ? (a.agree ? "agree" : "disagree") : ""}`}>
        <span className="pa-range"><b>{kmh(Math.min(...vals.map((v) => v.speed)))}{vals.length > 1 && `–${kmh(Math.max(...vals.map((v) => v.speed)))}`}</b> {unitLabel()} · {bftRange(vals.map((v) => v.speed))}</span>
        <span className="pa-text">{agreementText(a) ?? `${vals.length} model`}{!flat && ` · ${Math.min(...ups) >= 0 ? "uphill" : Math.max(...ups) <= 0 ? "downhill" : "up or down"} on this slope`}</span>
      </div>
      {!flat && (() => {
        const asp = (Math.atan2(terrain.de, terrain.dn) * 180) / Math.PI;
        const dw = (v: ModelValue) => ({ speed: v.speed, from: v.from, ...(v.up == null || v.cross == null ? relToSlope(v.from, v.speed, asp) : { up: v.up, cross: v.cross }) });
        const main = vals.find((v) => v.key === s.a) ?? vals[0]!;
        return <SlopeFigure aspect={asp} slope={terrain.slope} wind={dw(main)} others={vals.filter((v) => v !== main).map(dw)} />;
      })()}
      <table className="models">
        <thead>
          <tr>
            <th className="m-name">Model <Info info={INFO.model} /></th>
            <th />
            <th>{unitLabel()}</th>
            <th>gust</th>
            {showGap && <th title="Gap-flow estimate, a separate number">gap ≈</th>}
          </tr>
        </thead>
        <tbody>
          {vals.map((v) => {
            const isOpen = open === v.key;
            const ser = series.find((x) => x.key === v.key)!;
            const uv = isOpen ? uvAt(ser, t) : null;
            const mspot: Spot = { ...spot, wn: spot.wn && (wnTables?.[v.key] ?? null), fit: fits?.[v.key] ?? null, now: ser.now ?? null, at: t };
            const steps = uv ? trace(uv, mspot, choice, short(v.label), runOf(v.key)) : null;
            const g = showGap ? gapAt(gap, v.key, t) : null;
            const gt = g && gap && isOpen ? gapText(gap, g, v.key, short(v.label), v.speed) : null;
            const gf = ser.gf?.[ser.times.findIndex((tt) => tt >= t)] ?? null;
            return [
              <tr key={v.key} className={`m-row${v.key === s.a ? " sel" : ""}${isOpen ? " open" : ""}`} onClick={() => setOpen(isOpen ? null : v.key)}
                aria-expanded={isOpen} tabIndex={0} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen(isOpen ? null : v.key); } }}>
                <td className="m-name">
                  <span className="m-caret">{isOpen ? "▾" : "▸"}</span>
                  <svg width="12" height="6" aria-hidden><line x1="1" x2="11" y1="3" y2="3" stroke={v.color} strokeWidth="2.5" strokeLinecap="round" /></svg>
                  {" "}{short(v.label)}<span className="m-grid">{v.label.slice(short(v.label).length)}</span>{v.key === s.a && <span className="m-map" title="The model on the map">map</span>}
                </td>
                <td className="m-glyph"><MiniGlyph v={v} terrain={terrain} flat={flat} bearing={bearing} range={[s.smin, s.scale]} /></td>
                <td className="m-val"><b>{kmh(v.speed)}</b> {v.speed >= 2 ? compass(v.from) : ""}</td>
                <td className="m-gust">{v.gust != null ? kmh(v.gust) : "–"}{gf != null && gf >= 1.5 && <span className="gusty" title={`${gustiness(gf)}: gust ÷ mean ${gf.toFixed(1)}`}>!</span>}</td>
                {showGap && <td className="m-gap">{g ? kmh(g.est) : "–"}</td>}
              </tr>,
              isOpen && (
                <tr key={`${v.key}-steps`} className="m-steps">
                  <td colSpan={7}>
                    {steps ? <Steps steps={steps} /> : <div className="st-detail">No raw wind at this time.</div>}
                    {gt && g && (
                      <div className="st-gap">
                        <b>Gap flow ~{kmh(g.est)} {compass(g.frm)}</b> · {gt.detail}
                        {gt.flags.map((f) => <div key={f} className="st-flag">{f}</div>)}
                      </div>
                    )}
                    {v.key !== s.a && <button className="text small" onClick={(e) => { e.stopPropagation(); set({ a: v.key }); }}>Show {short(v.label)} on the map</button>}
                    {steps && shownStep(steps).key === "model" && choice.on.size > 0 && <div className="st-src">None of the switched-on corrections apply here.</div>}
                  </td>
                </tr>
              ),
            ];
          })}
        </tbody>
      </table>
      <div className="st-src">Tap a model to see how its number was made. Gust ! = gusty (gust ≥ 1.5 × mean).</div>
    </div>
  );
}

/** Modelled (not measured) precipitation around the real current time, per window across models. */
function PastPrecip({ series, labels }: { series: ChartSeries[] | null | undefined; labels: Record<string, string> }) {
  const ms = (series ?? []).filter((x) => x.psum);
  if (!ms.length) return null;
  return (
    <details id="ptPast" style={{ fontSize: "12.5px", margin: "2px 0", color: "var(--text-2)" }}>
      <summary style={{ cursor: "pointer" }}>
        <b>Modelled precipitation, from now</b> (not measured)
        {PRECIP_WINDOWS.map(([k, l]) => <div key={k}>{l}: {windowText(ms.map((m) => m.psum![k]))}</div>)}
      </summary>
      <ul style={{ listStyle: "none", margin: "4px 0 0", padding: 0, fontSize: 12 }}>
        {ms.map((m) => (
          <li key={m.key}><b>{short(labels[m.key] ?? m.key)}</b> {PRECIP_WINDOWS.map(([k, l]) => `${l.replace("last ", "")}: ${windowText([m.psum![k]])}`).join(" · ")}</li>
        ))}
      </ul>
    </details>
  );
}

function WxLine({ wx, labels }: { wx: Record<string, PointWx | null> | null; labels: Record<string, string> }) {
  const list = wx ? Object.entries(wx).filter((e): e is [string, PointWx] => !!e[1]) : [];
  const txt = weatherRange(list.map(([, w]) => w));
  if (!txt) return <div id="ptWx">No weather data at this time.</div>;
  return (
    <details id="ptWx">
      <summary><b>{txt[0]}</b><span> · {txt.slice(1).join(" · ")}</span> <span className="st-src">({list.length} models)</span></summary>
      <ul>{list.map(([m, w]) => <li key={m}><b>{short(labels[m] ?? m)}</b> {weatherText(w)?.join(" · ")}</li>)}</ul>
    </details>
  );
}

export function Detail({ point, pin, station, suspect = null, decoupled = false, nowWhy = null, snow, wnTables = null, fits = null, wx = null, runOf, gap = null, bearing, lookAlong, labels, s, set, series, loading, setTime, onClose, onPin, onBack = null }: Props) {
  const header = useHeightVar("--hd-h", 6);
  // opened from the station view's button, which is gone now: the keyboard goes on from the way back
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus({ preventScroll: true }), []);
  const [open, setOpen] = useState<string | null>(null);
  const t = point.terrain;
  const title = pin ? pin.name : station ? `${station.name} station` : `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}`;
  const flat = t.slope < s.flatDeg;
  const now = Number.isFinite(s.t) ? s.t : Date.now();
  const spot: Spot = { elev: t.elev, wn: wnTables?.[s.a] ?? null, fit: null };
  const models = (series ?? []).filter((x) => x.key !== "obs" && !x.extra).map((x) => x.key);
  // the latest-reading correction, in the corrections list: used (which reading) or why not
  const nowUsed = (series ?? []).find((x) => x.now)?.now?.reading, nowRefused = renderUnits(nowWhy ?? (series ?? []).find((x) => x.nowWhy)?.nowWhy ?? "") || null;
  const nowNote = !station || s.level !== 3 || !fits || !Object.values(fits).some((f) => f.nowcast) ? undefined
    : nowRefused ? `Not used now: ${nowRefused}.`
    : nowUsed ? `Used now: ${nowUsed.name} read ${speedText(nowUsed.spd)} at ${new Date(nowUsed.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : "";
  // the chart's "every correction" view: the opened model, else the map's
  const focus = open && models.includes(open) ? open : models.includes(s.a) ? s.a : models[0];
  const sun = useMemo(() => ({ lat: point.lat, lng: point.lng }), [point.lat, point.lng]);
  const [gramTimes, setGramTimes] = useState<number[]>([]);
  const lines = useMemo(() => {
    if (!series) return null;
    const g = (key: string) => (gap && s.gap ? gapSeries(gap, key, short(labels[key] ?? key), "var(--gap-line)") : null);
    if (s.chartView === "wind" && s.lines === "corr" && focus) return correctionSeries(series, focus, t.elev, g(focus)) ?? series;
    const gl = focus ? g(focus) : null;
    return gl ? [...series, gl] : series;
  }, [series, s.chartView, s.lines, focus, gap, s.gap, labels, t.elev]);

  const windFrom = series ? modelValuesAt(series, now).find((v) => v.key === s.a)?.from ?? null : null;

  return (
    <section id="detail" aria-label="Point forecast">
      <header ref={header as React.RefObject<HTMLElement>}>
        <div className="pt-head">
          {onBack && <button id="stBack" ref={back} className="text" onClick={onBack}>‹ Station readings</button>}
          <b id="ptTitle">{title}</b>{" "}
          <span id="ptInfo"> · {Math.round(t.elev)} m · {flat ? "flat ground" : `${t.slope.toFixed(0)}° ${facing(t)}`}</span>
        </div>
        {Math.abs(((bearing + 180) % 360 + 360) % 360 - 180) >= 0.5 && (
          <div id="ptLook">Map: looking {compass(bearing)} ({compass(wrap360(bearing + 180))}-wind view)</div>
        )}
        {lookAlong && windFrom != null && <button className="text" id="ptAlong" onClick={() => lookAlong(lookingDownwind(windFrom))}>Look along wind</button>}
        <button id="ptClose" className="icon" title="Close" onClick={onClose}>✕</button>
      </header>
      {station && <Observed st={station} t={now} suspect={suspect} decoupled={decoupled} />}
      {series && <Models series={series} t={now} s={s} set={set} spot={spot} wnTables={wnTables} fits={fits} gap={gap} terrain={t} flat={flat} bearing={bearing}
        runOf={runOf} open={open} setOpen={setOpen} />}
      {s.level === 3 && fits?.[s.a]?.err && <ErrLine err={fits[s.a].err!} label={short(labels[s.a] ?? s.a)} />}
      <Corrections where="point" s={s} set={set} spot={{ ...spot, fit: fits?.[s.a] ?? null }} gap={gap} models={models} labels={labels} fits={fits} nowNote={nowNote} />
      <WxLine wx={wx} labels={labels} />
      <PastPrecip series={series} labels={labels} />
      {snow && <div id="ptSnow" className={snow.reverse ? "reverse" : snow.kind}>{short(labels[s.a] ?? s.a)}: {snowText(snow)}</div>}
      {!pin && <PinForm placeholder={point.placeholder} onPin={onPin} />}
      <Seg name="chartView" className="seg small" value={s.chartView} onChange={(chartView) => set({ chartView })}
        options={[["wind", "Wind"], ["weather", "Temp, precip & FZL"], ["cloud", "Cloud"], ["gram", "Windgram"]]} />
      {s.chartView === "wind" && focus && (
        <div className="chart-lines">
          <Seg name="lines" className="seg small" value={s.lines} onChange={(lines) => set({ lines })}
            options={[["models", "All models"], ["corr", `${short(labels[focus] ?? focus)}: every correction`]]} />
          {s.lines === "corr" && (
            <p className="hint">One model (open another model's row to switch), every way of reading it{station ? ", against what the station measured" : ""}. At the stations 10 m was closest in sheltered spots; on exposed ridgetops the truth fell between 10 m × WindNinja and the blend.</p>
          )}
        </div>
      )}
      <DayChips current={now} onPick={setTime}
        times={s.chartView === "gram" ? gramTimes : lines ? allTimes(visiblePanels(PANELS[s.chartView], lines), lines) : []} />
      {s.chartView === "gram" && (
        <Windgram lat={point.lat} lng={point.lng} elev={t.elev} model={s.a} labels={labels} band={[s.smin, s.smax]}
          now={Date.now()} current={now} onPick={setTime} onTimes={setGramTimes} />
      )}
      <div id="chart" style={{ opacity: loading ? 0.5 : 1 }}>
        {lines && s.chartView !== "gram" && (
          <Chart series={lines} panels={PANELS[s.chartView]} now={Date.now()} current={now} onPick={setTime}
            band={s.filter ? [s.smin, s.smax] : null} elev={t.elev} sun={sun} />
        )}
      </div>
    </section>
  );
}

