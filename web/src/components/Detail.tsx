// The point view. It opens on a plain summary (SpotSummary); "More detail" shows every model side by side at
// the selected time, with the same corrections applied
// to all of them (switched on here or in the map panel; they share the settings). Each correction
// has an "i" with what it does, its source and limits; each model's row opens to show, step by
// step, how its number was made. The map's model is only highlighted here, never the only answer.

import type { Missing } from "../hooks/queries";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ErrRange, FitUse } from "../lib/calib";
import type { SetSettings } from "../hooks/useSettings";
import { SPOT_PANELS, allTimes, hoursOfDay, visiblePanels } from "../lib/chart";
import { correctionSeries, notBest, short } from "../lib/corrections";
import { beaufortName } from "../lib/beaufort";
import { compass, facing } from "../lib/data";
import { wrap360 } from "../lib/heading";
import { PRECIP_WINDOWS, windowText } from "../lib/met";
import { choiceOf, shownStep, trace, type Spot, type Step } from "../lib/pipeline";
import { uvAt } from "../lib/point";
import { agreementAt, agreementText, modelValuesAt, counting, gustiness, type ModelValue } from "../lib/spread";
import { snowText, type SnowHere } from "../lib/snow";
import { gapAt, gapSeries, gapText, type GapFile } from "../lib/gap";
import type { WnTable } from "../lib/windninja";
import type { Settings } from "../lib/settings";
import { fmtObsWind, latestReportLabel, obsAt } from "../lib/stations";
import type { ChartSeries, Pin, PointWx, Station, Terrain } from "../lib/types";
import { Chart } from "./Chart";
import { CorrectionsButton, CorrectionsModal } from "./CorrectionsModal";
import { useCalib } from "../hooks/queries";
import type { HereCtx } from "../lib/spotcorr";
import { relToSlope } from "../lib/slopediagram";
import { SlopeFigure } from "./SlopeDiagram";
import { Seg } from "./Controls";
import { Info } from "./Info";
import { useHeightVar } from "./TimeBar";
import { Windgram } from "./Windgram";
import { SpotSummary } from "./SpotSummary";
import { DayNav, DayView } from "./DayView";
import { SITES, pinName } from "../lib/provisional";
import { dayCounts, dirsAt, judgeDay } from "../lib/spotsummary";
import { MODELS } from "../lib/models";
import { thisHour, TZ } from "../lib/format";
import { DayChips } from "./DayChips";
import { renderUnits, fmtSpeed, unitLabel } from "../lib/units";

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
  /** This spot, for the corrections dialog. */
  here?: HereCtx | null;
  bearing: number;
  labels: Record<string, string>;
  s: Settings;
  set: SetSettings;
  series: ChartSeries[] | null;
  loading: boolean;
  /** What of the forecast didn't load. */
  missing?: Missing | null;
  /** The data shown is from this time and a newer forecast hasn't loaded; null otherwise. */
  oldSince?: number | null;
  /** The series request failed. */
  failed: boolean;
  setTime: (t: number) => void;
  /** The day whose daily view is open (its local start, ms). */
  day: number | null;
  onDay: (day: number | null) => void;
  /** Where the daily view's back button leads. */
  dayBack: { label: string; go: () => void };
  onClose: () => void;
  /** At a station: back to its own readings. */
  onBack?: (() => void) | null;
}

const kmh = (x: number) => fmtSpeed(x);
/** Whether "More detail" is open: remembered in this browser, not part of a shared link. */
const MORE_KEY = "slopewind.moreDetail";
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

/** The models' agreement at time t and the slope figure. The numbers are in the chart's table. */
function Models({ series, out, t, s, terrain, flat }: { series: ChartSeries[]; out: ReadonlySet<string>; t: number; s: Settings; terrain: Terrain; flat: boolean }) {
  const counted = counting(series, out), vals = modelValuesAt(counted, t);
  const a = agreementAt(counted, t);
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
        const main = modelValuesAt(series, t).find((v) => v.key === s.a) ?? vals[0]!;
        return <SlopeFigure aspect={asp} slope={terrain.slope} wind={dw(main)} others={vals.filter((v) => v.key !== main.key).map(dw)} />;
      })()}
    </div>
  );
}

/** How the opened model's number at time t was made (opened from its row in the chart's table). */
function Trace({ series, t, s, set, spot, wnTables, fits, gap, runOf, open, onClose }: {
  series: ChartSeries[]; t: number; s: Settings; set: SetSettings; spot: Spot; wnTables: Record<string, WnTable> | null; fits: Record<string, FitUse> | null; gap: GapFile | null;
  runOf: (m: string) => string | null; open: string; onClose: () => void;
}) {
  const v = modelValuesAt(series, t).find((x) => x.key === open);
  const ser = series.find((x) => x.key === open);
  if (!v || !ser) return null;
  const choice = choiceOf(s.level, s.wn);
  const uv = uvAt(ser, t);
  const mspot: Spot = { ...spot, wn: spot.wn && (wnTables?.[v.key] ?? null), fit: fits?.[v.key] ?? null, now: ser.now ?? null, at: t };
  const steps = uv ? trace(uv, mspot, choice, short(v.label), runOf(v.key)) : null;
  const g = gap && s.gap ? gapAt(gap, v.key, t) : null;
  const gt = g && gap ? gapText(gap, g, v.key, short(v.label), v.speed) : null;
  const gf = ser.gf?.[ser.times.findIndex((tt) => tt >= t)] ?? null;
  return (
    <div className="m-steps" id="ptSteps">
      <div className="st-src"><b>{short(v.label)}</b>{v.label.slice(short(v.label).length)}: {kmh(v.speed)} {unitLabel()} {v.speed >= 2 ? compass(v.from) : ""}
        {v.gust != null && <> · gust {kmh(v.gust)}</>}{gf != null && gf >= 1.5 && <span className="gusty" title={`${gustiness(gf)}: gust ÷ mean ${gf.toFixed(1)}`}> !</span>}
        {" "}<button className="text small" onClick={onClose}>Hide</button></div>
      {steps ? <Steps steps={steps} /> : <div className="st-detail">No raw wind at this time.</div>}
      {gt && g && (
        <div className="st-gap">
          <b>Gap flow ~{kmh(g.est)} {compass(g.frm)}</b> · {gt.detail}
          {gt.flags.map((f) => <div key={f} className="st-flag">{f}</div>)}
        </div>
      )}
      {v.key !== s.a && <button className="text small" onClick={() => set({ a: v.key })}>Show {short(v.label)} on the map</button>}
      {steps && shownStep(steps).key === "model" && choice.on.size > 0 && <div className="st-src">None of the switched-on corrections apply here.</div>}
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

const clockTime = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", minute: "2-digit" });

export function Detail({ point, pin, station, suspect = null, decoupled = false, nowWhy = null, snow, wnTables = null, fits = null, wx = null, runOf, gap = null, here = null, bearing, labels, s, set, series, loading, failed, missing = null, oldSince = null, setTime, day, onDay, dayBack, onClose, onBack = null }: Props) {
  const header = useHeightVar("--hd-h", 6);
  // opened from the station view's button, which is gone now: the keyboard goes on from the way back
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus({ preventScroll: true }), []);
  const [open, setOpen] = useState<string | null>(null);
  const [more, setMore] = useState(() => { try { return localStorage.getItem(MORE_KEY) === "1"; } catch { return false; } });
  const toggleMore = () => {
    setMore(!more);
    try { localStorage.setItem(MORE_KEY, more ? "0" : "1"); } catch { /* storage blocked: not remembered */ }
  };
  const named = (keys: readonly string[]) => keys.map((k) => short(labels[k] ?? k)).join(", ");
  const lost = missing ? [
    missing.wind.length && `Data missing: ${named(missing.wind)}.`,
    missing.gust.length && `Gusts didn’t load: ${named(missing.gust)}.`,
    missing.other.length && `Weather or cloud didn’t load: ${named(missing.other)}.`,
  ].filter((x): x is string => !!x) : [];
  const t = point.terrain;
  // a provisional site is opened at its own position
  const site = SITES.find((x) => x.lat === point.lat && x.lng === point.lng);
  const title = pin ? pin.name : station ? `${station.name} station` : site ? pinName(site) : `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}`;
  const flat = t.slope < s.flatDeg;
  const now = Number.isFinite(s.t) ? s.t : Date.now();
  const spot: Spot = { elev: t.elev, wn: wnTables?.[s.a] ?? null, fit: null };
  const models = (series ?? []).filter((x) => x.key !== "obs" && !x.extra).map((x) => x.key);
  // the chart's "every correction" view: the opened model, else the map's
  const focus = open && models.includes(open) ? open : models.includes(s.a) ? s.a : models[0];
  const sun = useMemo(() => ({ lat: point.lat, lng: point.lng }), [point.lat, point.lng]);
  const hour = thisHour();
  const unfitted = useMemo(() => Object.fromEntries(Object.entries(s.level === 3 ? fits ?? {} : {})
    .flatMap(([k, f]) => (MODELS[k]?.standIn && f.source === "default" ? [[k, f.blend[2] > 0 ? "no fit yet: fixed blend, not counted" : "no fit yet: raw wind, not counted"]] : []))), [fits, s.level]);
  const skip = useMemo(() => dayCounts(series ?? [], sun, hour), [series, sun, hour]);
  const [gramTimes, setGramTimes] = useState<number[]>([]);
  const lines = useMemo(() => {
    if (!series || !more) return null;
    const g = (key: string) => (gap && s.gap ? gapSeries(gap, key, short(labels[key] ?? key), "var(--gap-line)") : null);
    if (s.chartView === "charts" && s.lines === "corr" && focus) {
      const corr = correctionSeries(series, focus, t.elev, g(focus));
      // wind shows the correction variants; the other panels (and their table columns) keep every model's own data
      if (corr) return [...corr, ...series.filter((m) => m.key !== "obs" && !m.extra).map((m) => ({ ...m, speed: [], gust: undefined }))];
    }
    const gl = focus ? g(focus) : null;
    return gl ? [...series, gl] : series;
  }, [series, more, s.chartView, s.lines, focus, gap, s.gap, labels, t.elev]);

  const refused = renderUnits(nowWhy ?? (series ?? []).find((x) => x.nowWhy)?.nowWhy ?? "") || null;
  const calib = useCalib();
  const [corr, setCorr] = useState(false);

  /** Another day in the daily view: the map goes to that day's best hour, as tapping it does elsewhere. */
  const goDay = (d: number) => {
    onDay(d);
    if (!series) return;
    const v = judgeDay(series, { lat: point.lat, lng: point.lng, ...dirsAt(pin, point.lat, point.lng) }, d, hoursOfDay(d).at(-1)! + 3600e3);
    if (v) setTime(v.at);
  };
  // back from a day: the keyboard returns to that day's chip
  const wasDay = useRef(day);
  useEffect(() => {
    if (wasDay.current != null && day == null) document.querySelector<HTMLElement>(".ss-days button[aria-pressed=true]")?.focus();
    wasDay.current = day;
  }, [day]);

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
        <button id="ptClose" className="icon" title="Close" onClick={onClose}>✕</button>
        {day != null && <DayNav day={day} series={series} backLabel={dayBack.label} onBack={dayBack.go} onDay={goDay} />}
      </header>
      {oldSince != null && <p className="hint">Showing the forecast from {clockTime.format(oldSince).replace(/\./g, "").toLowerCase()}; the newer one hasn’t loaded.</p>}
      {lost.length > 0 && <p className="hint warn">{lost.join(" ")}</p>}
      {day != null ? (
        <DayView lat={point.lat} lng={point.lng} elev={t.elev} pin={pin} series={series} loading={loading} failed={failed} day={day}
          setTime={setTime} model={s.a} labels={labels} band={[s.smin, s.smax]} pinned={s.pt} current={now} missing={missing} unfitted={unfitted} />
      ) : (
      <>
      {station && <Observed st={station} t={now} suspect={suspect} decoupled={decoupled} />}
      <SpotSummary lat={point.lat} lng={point.lng} pin={pin} series={series} t={now} setTime={setTime} onDay={onDay} loading={loading} failed={failed} wx={wx} labels={labels} />
      <button id="ptMore" type="button" className="text" aria-expanded={more} onClick={toggleMore}>{more ? "Less detail ▾" : "More detail ▸"}</button>
      {more && (
        <>
        {station && s.level === 3 && refused && <div id="ptNowWhy" className="st-src">Latest reading not used: {refused}.</div>}
        {series && <Models series={series} out={skip(now)} t={now} s={s} terrain={t} flat={flat} />}
        {s.level === 3 && fits?.[s.a]?.err && <ErrLine err={fits[s.a].err!} label={short(labels[s.a] ?? s.a)} />}
        <PastPrecip series={series} labels={labels} />
        {snow && <div id="ptSnow" className={snow.reverse ? "reverse" : snow.kind}>{short(labels[s.a] ?? s.a)}: {snowText(snow)}</div>}
        <div className="chart-switch">
          <Seg name="chartView" className="seg small" value={s.chartView} onChange={(chartView) => set({ chartView })}
            options={[["charts", "Charts"], ["gram", "Windgram"]]} />
          <CorrectionsButton changed={notBest(s)} onClick={() => setCorr(true)} />
        </div>
        {corr && <CorrectionsModal s={s} set={set} calib={calib} fit={fits?.[s.a] ?? null} modelLabel={short(labels[s.a] ?? s.a)} here={here} onClose={() => setCorr(false)} />}
        {s.chartView === "charts" && focus && (
          <div className="chart-lines">
            <Seg name="lines" className="seg small" value={s.lines} onChange={(lines) => set({ lines })}
              options={[["models", "All models"], ["corr", `${short(labels[focus] ?? focus)}: every correction`]]} />
            {s.lines === "corr" && (
              <p className="hint">One model (open another model's row to switch), every way of reading it{station ? ", against what the station measured" : ""}. At the stations 10 m was closest in sheltered spots; on exposed ridgetops the truth fell between 10 m × WindNinja and the blend.</p>
            )}
          </div>
        )}
        <DayChips current={now} onPick={setTime}
          times={s.chartView === "gram" ? gramTimes : lines ? allTimes(visiblePanels(SPOT_PANELS, lines), lines) : []} />
        {s.chartView === "gram" && (
          <Windgram lat={point.lat} lng={point.lng} elev={t.elev} model={s.a} labels={labels} band={[s.smin, s.smax]}
            now={Date.now()} current={now} onPick={setTime} onTimes={setGramTimes} pinned={s.pt} />
        )}
        <div id="chart" style={{ opacity: loading ? 0.5 : 1 }}>
          {lines && s.chartView !== "gram" && (
            <Chart series={lines} panels={SPOT_PANELS} now={Date.now()} current={now} onPick={setTime}
              band={s.filter ? [s.smin, s.smax] : null} sun={sun} pinned={s.pt} skip={skip} unfitted={unfitted}
              pickable={models} openKey={open} onRowPick={(k) => { setOpen(open === k ? null : k); }}
              belowTable={series && open && models.includes(open) && (
                <Trace series={series} t={now} s={s} set={set} spot={spot} wnTables={wnTables} fits={fits} gap={gap} runOf={runOf} open={open} onClose={() => setOpen(null)} />
              )} />
          )}
        </div>
        </>
      )}
      </>
      )}
    </section>
  );
}

