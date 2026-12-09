import type { FitUse } from "../lib/calib";
import { useState } from "react";
import type { SetSettings } from "../hooks/useSettings";
import { CLOUD_PANELS, WEATHER_PANELS, WIND_PANELS } from "../lib/chart";
import { compass, facing } from "../lib/data";
import { signed } from "../lib/format";
import { weatherText } from "../lib/met";
import { agreementAt, agreementText, modelValuesAt, gustiness } from "../lib/spread";
import { snowText, type SnowHere } from "../lib/snow";
import { gapAt, gapPlace, gapText, type GapFile } from "../lib/gap";
import { shownStep, stepNote, windSteps, type WindStep } from "../lib/steps";
import type { WnTable } from "../lib/windninja";
import type { Settings } from "../lib/settings";
import { fmtObsWind, fmtStale, obsAt } from "../lib/stations";
import type { ChartSeries, GlyphInfo, Pin, PointWx, Station, Terrain } from "../lib/types";
import { Chart } from "./Chart";
import { Seg } from "./Controls";
import { Glyph } from "./Glyph";
import { useHeightVar } from "./TimeBar";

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
  info: GlyphInfo;
  wx: PointWx | null;
  /** Snow transport here, when the snow view is on. */
  snow?: SnowHere | null;
  /** WindNinja terrain table for this pin or station, if there is one. */
  wnTable?: WnTable | null;
  /** The fitted level's recipe here (station fit or global). */
  fit?: FitUse | null;
  /** Every model's fit here (for the per-model list). */
  fits?: Record<string, FitUse> | null;
  /** The selected model's run at this time, in words. */
  run?: string | null;
  /** The selected model's [u10, v10, u700, v700] (m/s) here now. */
  uv?: number[] | null;
  /** Gap-flow file, when this pin or station sits in a valley or basin. */
  gap?: GapFile | null;
  bearing: number;
  modelLabel: string;
  s: Settings;
  set: SetSettings;
  series: ChartSeries[] | null;
  /** The selected model at every level and correction (chart's corrections view). */
  corrSeries?: ChartSeries[] | null;
  loading: boolean;
  setTime: (t: number) => void;
  onClose: () => void;
  onPin: (name: string) => Promise<boolean>;
}

const PANELS = { wind: WIND_PANELS, weather: WEATHER_PANELS, cloud: CLOUD_PANELS };

/** Observed wind at a station: what it measured comes first, as the models can be far off in a valley. */
function Observed({ st, t }: { st: Station; t: number }) {
  const o = obsAt(st, t);
  if (!o || st.spd[o.i] == null) return null;
  return (
    <div id="ptObs">
      <b>Observed {fmtObsWind(st.spd[o.i], st.dir[o.i], st.gust[o.i])}</b>
      {o.stale > 0 && <span> · latest report, {fmtStale(o.stale)} before this time</span>}
    </div>
  );
}

/** The selected model's gust at time t from its chart series. */
function gustAt(s: ChartSeries | undefined, t: number): { gust: number; gf: number | null } | null {
  if (!s?.gust) return null;
  let best = -1, bd = Infinity;
  s.times.forEach((tt, i) => { const d = Math.abs(tt - t); if (d < bd) { bd = d; best = i; } });
  const g = best >= 0 && bd <= 1.5 * 3600e3 ? s.gust[best] : null;
  return g == null ? null : { gust: g, gf: s.gf?.[best] ?? null };
}

/** On the fitted level, which correction each model gets here: "HRDPS, GDPS: this station's fit; RRFS: plain 10 m (no fit yet)". */
function fitSummary(vals: { key: string; label: string }[], fits: Record<string, FitUse>): string {
  const kind = (f: FitUse | undefined) => !f || f.source === "default" ? "plain 10 m wind (no fit yet)"
    : `${f.source === "tuned" ? "your tuned" : "the fitted"} ${f.station ? "station" : "global"} correction${f.wn ? " (with WindNinja)" : ""}`;
  const groups = new Map<string, string[]>();
  for (const v of vals) { const k = kind(fits[v.key]); groups.set(k, [...(groups.get(k) ?? []), v.label.replace(/ \d.*$/, "")]); }
  return [...groups].map(([k, ms]) => `${ms.join(", ")}: ${k}`).join("; ");
}

/**
 * Whether the models agree here at time t (a range, never an average), then each model's wind with
 * its gust in brackets, corrected the same way as the number above. Click one to show that model.
 */
function ModelWinds({ series, t, model, steps, fits, level, onPick }: {
  series: ChartSeries[] | null; t: number; model: string; steps: WindStep[] | null; fits: Record<string, FitUse> | null; level: number; onPick: (m: string) => void;
}) {
  const a = series ? agreementAt(series, t) : null;
  const txt = agreementText(a);
  const vals = series ? modelValuesAt(series, t) : [];
  if (!vals.length) return null;
  const applied = (steps ?? []).filter((st) => st.key !== "model" && st.on !== false).map((st) => st.label.replace(/^Fitted to this station$/, "each model's fit at this station"));
  return (
    <div id="ptModels">
      {txt && <div id="ptAgree" className={a!.agree ? "agree" : "disagree"}>{txt}</div>}
      <ul>
        {vals.map((v) => (
          <li key={v.key} className={v.key === model ? "sel" : ""}>
            <button onClick={() => onPick(v.key)} title={`Show ${v.label}`}>
              <svg width="14" height="6" aria-hidden><line x1="1" x2="13" y1="3" y2="3" stroke={v.color} strokeWidth="2.5" strokeLinecap="round" /></svg>
              <span className="m-name">{v.label}</span>
              <span className="m-val"><b>{Math.round(v.speed)}</b>{v.gust != null && <span className="m-gust"> ({Math.round(v.gust)})</span>} {v.speed >= 2 ? compass(v.from) : ""}</span>
            </button>
          </li>
        ))}
      </ul>
      <div className="st-src">km/h, gust in brackets; {level === 3 && fits ? fitSummary(vals, fits) : `each model ${applied.length ? `with the same corrections: ${applied.join(", ")}` : "as is, no corrections"}`}.</div>
    </div>
  );
}

/** The wind here now, big: the slope glyph, speed and direction, gust, and what it does on this slope. */
function WindCard({ info, bearing, gust }: { info: GlyphInfo; bearing: number; gust: ReturnType<typeof gustAt> }) {
  const w = info.wind;
  if (!w) return <div id="ptNow">No data at this time for the selected model.</div>;
  return (
    <div id="ptNow">
      <Glyph info={info} bearing={bearing} size={104} />
      <div className="pw-main">
        <div className="pw-big"><b>{Math.round(w.speed)}</b> km/h <span>from {compass(w.from)}</span></div>
        {gust && (
          <div className="pw-gust">gust {Math.round(gust.gust)}{gust.gf != null && gust.gf >= 1.5 && <span className="gusty"> · {gustiness(gust.gf)} (×{gust.gf.toFixed(1)})</span>}</div>
        )}
        {!info.flat ? (
          <div className="pw-slope">
            <span className={w.up >= 0 ? "up" : "down"}>{w.up >= 0 ? "↑" : "↓"} {signed(w.up)} {w.up >= 0 ? "uphill" : "downhill"}</span>
            <span>cross {Math.abs(Math.round(w.cross))} from {w.cross >= 0 ? "left" : "right"}</span>
          </div>
        ) : <div className="pw-slope"><span className="flat">flat ground: any direction</span></div>}
      </div>
    </div>
  );
}

const kmh = (x: number) => Math.round(x);

/** How the number above was made: one row per step, each showing what it changed. */
function Steps({ steps, s, set, gap, model, modelLabel, now }: {
  steps: WindStep[]; s: Settings; set: SetSettings; gap: GapFile | null; model: string; modelLabel: string; now: number;
}) {
  const shown = shownStep(steps);
  const g = gap ? gapAt(gap, model, now) : null;
  const gt = g && gap ? gapText(gap, g, model, modelLabel, shown.speed) : null;
  let prev: WindStep | null = null;
  return (
    <ol id="ptSteps" aria-label="How this wind was worked out">
      {steps.map((st) => {
        const before = prev;
        if (st.on !== false) prev = st;
        const d = before ? kmh(st.speed) - kmh(before.speed) : 0;
        const off = st.on === false;
        return (
          <li key={st.key} className={off ? "off" : ""}>
            <div className="st-row">
              {st.toggle === "wn" ? (
                <label className="st-label">
                  <input type="checkbox" checked={s.wn} onChange={(e) => set({ wn: e.target.checked })} /> {st.label}
                </label>
              ) : st.toggle === "fit" ? (
                <label className="st-label">
                  <input type="checkbox" checked={s.level === 3} onChange={(e) => set({ level: e.target.checked ? 3 : 0 })} /> {st.label}
                </label>
              ) : <span className="st-label">{st.label}</span>}
              <span className="st-val">
                {before && <span className="st-from">{kmh(before.speed)} → </span>}
                <b>{kmh(st.speed)}</b> {compass(st.from)}
                {before && Math.abs(d) >= 1 && <span className={d > 0 ? "st-d up" : "st-d down"}> {d > 0 ? "+" : "−"}{Math.abs(d)}</span>}
              </span>
            </div>
            <div className="st-detail">{stepNote(st) || (off ? `off · would give ${kmh(st.speed)}: ` : "")}{st.detail}</div>
            {st.source && <div className="st-src">Source: {st.source}</div>}
          </li>
        );
      })}
      {gap && g && gt && (
        <li className={s.gap ? "gap" : "gap off"}>
          <div className="st-row">
            <label className="st-label" title="Valleys, basins and passes narrower than the model grid channel wind down the model's pressure difference along them: k·√(2Δp/ρ), fitted on HRDPS at Bow Valley and Banff. A separate estimate, not added to the wind above.">
              <input type="checkbox" checked={s.gap} onChange={(e) => set({ gap: e.target.checked })} /> Gap flow ({gapPlace(gap.site)})
            </label>
            <span className="st-val"><b>~{kmh(g.est)}</b> {compass(g.frm)}</span>
          </div>
          <div className="st-detail">{gt.detail} · a separate estimate, dashed on the chart</div>
          <div className="st-src">Source: the model's sea-level pressure along this {gapPlace(gap.site)}, k·√(2Δp/ρ) with k fitted on one week of HRDPS at Bow Valley and Banff</div>
          {s.gap && gt.flags.map((f) => <div key={f} className="st-flag">{f}</div>)}
        </li>
      )}
    </ol>
  );
}

function WxLine({ wx }: { wx: PointWx | null }) {
  const txt = weatherText(wx);
  if (!wx || !txt) return <div id="ptWx">No weather data at this time for the selected model.</div>;
  const kind = wx.snowFrac >= 0.9 ? "snow" : wx.snowFrac <= 0.1 ? "rain" : "mixed";
  return (
    <div id="ptWx">
      <b className={wx.temp <= 0 ? "cold" : "warm"}>{txt[0]}</b>
      <span> · {txt.slice(1).join(" · ")}</span>
      {wx.prate != null && wx.prate >= 0.05 && <span> · now {wx.prate.toFixed(1)} mm/h {kind}</span>}
    </div>
  );
}

export function Detail({ point, pin, station, info, wx, snow, wnTable = null, fit = null, fits = null, run = null, uv = null, gap = null, bearing, modelLabel, s, set, series, corrSeries = null, loading, setTime, onClose, onPin }: Props) {
  const gust = gustAt(series?.find((x) => x.key === s.a), Number.isFinite(s.t) ? s.t : Date.now());
  const header = useHeightVar("--hd-h", 6);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const t = point.terrain;
  const title = pin ? pin.name : station ? `${station.name} station` : `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}`;
  const flat = t.slope < s.flatDeg;
  const now = Number.isFinite(s.t) ? s.t : Date.now();
  const steps = uv ? windSteps(uv, t.elev, s.level, modelLabel, wnTable, s.wn, fit, run) : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim() || (point.placeholder !== "Name this place" ? point.placeholder : "");
    if (!n) { (e.currentTarget as HTMLFormElement).querySelector("input")?.focus(); return; }
    setBusy(true);
    const ok = await onPin(n);
    setBusy(false);
    if (ok) setName("");
  };

  return (
    <section id="detail" aria-label="Point forecast">
      <header ref={header as React.RefObject<HTMLElement>}>
        <div className="pt-head">
          <b id="ptTitle">{title}</b>{" "}
          <span id="ptInfo"> · {Math.round(t.elev)} m · {flat ? "flat ground" : `${t.slope.toFixed(0)}° ${facing(t)}`} · {modelLabel}</span>
        </div>
        <button id="ptClose" className="icon" title="Close" onClick={onClose}>✕</button>
      </header>
      {station && <Observed st={station} t={now} />}
      <WindCard info={info} bearing={bearing} gust={gust} />
      {steps && info.wind && <Steps steps={steps} s={s} set={set} gap={gap} model={s.a} modelLabel={modelLabel} now={now} />}
      <ModelWinds series={series} t={now} model={s.a} steps={steps} fits={fits} level={s.level} onPick={(a) => set({ a })} />
      <WxLine wx={wx} />
      {snow && <div id="ptSnow" className={snow.reverse ? "reverse" : snow.kind}>{snowText(snow)}</div>}
      {!pin && (
        <form id="pinForm" className="pin-form" onSubmit={submit}>
          <input id="pinName" maxLength={60} placeholder={point.placeholder} aria-label="Pin name" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="text" type="submit" id="pinBtn" disabled={busy}>📍 Pin</button>
        </form>
      )}
      <Seg name="chartView" className="seg small" value={s.chartView} onChange={(chartView) => set({ chartView })}
        options={[["wind", "Wind"], ["weather", "Temp, precip & FZL"], ["cloud", "Cloud"]]} />
      {s.chartView === "wind" && corrSeries && (
        <div className="chart-lines">
          <Seg name="lines" className="seg small" value={s.lines} onChange={(lines) => set({ lines })}
            options={[["models", "All models"], ["corr", `${modelLabel}: every correction`]]} />
          {s.lines === "corr" && (
            <p className="hint">One model, every way of reading it{station ? ", against what the station measured" : ""}. At the stations 10 m was closest in sheltered spots; on exposed ridgetops the truth fell between 10 m × WindNinja and the blend.</p>
          )}
        </div>
      )}
      <div id="chart" style={{ opacity: loading ? 0.5 : 1 }}>
        {series && (
          <Chart series={s.chartView === "wind" && s.lines === "corr" && corrSeries ? corrSeries : series} panels={PANELS[s.chartView]} now={Date.now()} current={now} onPick={setTime}
            flat={flat} band={s.filter ? [s.smin, s.smax] : null} elev={t.elev} />
        )}
      </div>
    </section>
  );
}
