// The station view: only what the station itself has reported. Nothing from the models is loaded or shown
// here; "Model forecast here" opens the model view (Detail) for the same station.

import { Component, Fragment, memo, useEffect, useMemo, useRef } from "react";
import { STATION_GROUPS, gapHours, fmtReadoutTime, stationReadings, valuesOf } from "../lib/chart";
import { compass } from "../lib/data";
import { TZ, fmtTime } from "../lib/format";
import { fmtSpeed, uText, unitLabel, type Unit } from "../lib/units";
import type { Settings } from "../lib/settings";
import { OBS_WINDOWS, OLD_AFTER, agoLabel, dailyNewSnow, fmtObsWind, depthChange, fmtSince, lastWith, newSnow, notReported, precipWindow, reports, rowAt, snowDepth, windowEnd, type ObsField } from "../lib/stations";
import type { Pin, Station } from "../lib/types";
import { Chart } from "./Chart";
import { useHeightVar } from "./TimeBar";
import "./stations.css";

const HOUR = 3600e3;
/** A feed this far behind has probably stopped. */
const QUIET = OLD_AFTER;

interface Props {
  st: Station;
  pin: Pin | null;
  /** Station QC: why the reading at a time is suspect, or null. */
  suspectAt: (t: number) => string | null;
  s: Settings;
  /** The selected time. */
  t: number;
  setTime: (t: number) => void;
  /** Opens the model view for this station; null while the forecast data isn't there. */
  onForecast: (() => void) | null;
  /** The model view is being opened. */
  opening: boolean;
  /** Back from the model view: the keyboard goes on from the button that opened it. */
  returned: boolean;
  onClose: () => void;
}

const day = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "long", month: "short", day: "numeric" });
const clock = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
const wd = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short" });
const num = (v: number, d = 1) => v.toFixed(d).replace(/^-(0\.?0*)$/, "$1").replace("-", "−");
const signedCm = (v: number) => `${Math.round(v) > 0 ? "+" : ""}${num(v, 0)} cm`;

/** Where the readings can be checked: the station's own page, else its feed. */
function sourceOf(st: Station): { href: string; label: string } | null {
  if (st.url) return { href: st.url, label: "source" };
  if (st.src === "avcan") return { href: "https://avalanche.ca/weather/stations", label: "source: Avalanche Canada" };
  if (st.src === "geomet") return { href: "https://api.weather.gc.ca/collections/swob-realtime", label: "source: MSC GeoMet" };
  if (st.src === "windsmobi") return { href: "https://winds.mobi", label: "source: winds.mobi" };
  return null;
}

/**
 * Keeps what is being read where it is when the view renders again: a refresh adds rows at the top of the
 * table, and the header can gain a line. (Safari has no scroll anchoring of its own, so it is done here for all.)
 */
class KeepPlace extends Component<{ children: React.ReactNode }> {
  getSnapshotBeforeUpdate(): { el: Element; top: number } | null {
    const box = document.getElementById("detail"), head = box?.querySelector("header");
    if (!box?.scrollTop || !head) return null;
    const r = head.getBoundingClientRect(); // below the table's own sticky headings
    const el = document.elementFromPoint(r.left + r.width / 2, r.bottom + 60)?.closest(".sd-table tbody tr, #detail > *");
    return el && box.contains(el) && el !== head ? { el, top: el.getBoundingClientRect().top } : null;
  }
  componentDidUpdate(_p: unknown, _s: unknown, at: { el: Element; top: number } | null) {
    if (!at?.el.isConnected) return;
    const d = at.el.getBoundingClientRect().top - at.top;
    if (Math.abs(d) >= 1) document.getElementById("detail")!.scrollTop += d;
  }
  render() { return this.props.children; }
}

/** One sensor's newest value; its own time too, when it is behind the station's newest row. */
function Tile({ st, f, label, newest, now, children }: { st: Station; f: ObsField; label: string; newest: number; now: number; children: (i: number) => React.ReactNode }) {
  const i = lastWith(st, [f]);
  if (i < 0) return null;
  const behind = newest - st.times[i] > 1.5 * HOUR, old = now - st.times[i] >= OLD_AFTER;
  return (
    <div className={`sd-tile${behind ? " old" : ""}${old ? " st-old" : ""}`}>
      <span className="k">{label}</span>
      <span className="v">{children(i)}</span>
      {(behind || old) && <span className="sd-warn">{fmtSince(now - st.times[i])}</span>}
    </div>
  );
}

function Latest({ st, now, suspectAt }: { st: Station; now: number; suspectAt: Props["suspectAt"] }) {
  const last = lastWith(st);
  if (last < 0) return <p className="sd-latest sd-warn">No readings in the last 7 days.</p>;
  const at = st.times[last], quiet = now - at >= QUIET;
  const wind = lastWith(st, ["spd"]), why = wind >= 0 ? suspectAt(st.times[wind]) : null;
  return (
    <div className="sd-latest">
      <div className="sd-when">
        {quiet ? <><b className="sd-warn">No readings since {fmtTime(at)}</b> ({fmtSince(now - at)}). The last ones:</>
          : <><b>Latest reading {fmtSince(now - at)}</b> · {fmtTime(at)}</>}
      </div>
      <div className="sd-tiles">
        <Tile st={st} f="spd" label="Wind" newest={at} now={now}>{(i) => (
          <><b>{fmtSpeed(st.spd[i]!)}</b> {unitLabel()}{st.dir[i] != null && ` ${compass(st.dir[i]!)}`}{st.gust[i] != null && <small> gust {fmtSpeed(st.gust[i]!)}</small>}</>
        )}</Tile>
        <Tile st={st} f="temp" label="Temperature" newest={at} now={now}>{(i) => <><b>{num(st.temp![i]!)}</b> °C</>}</Tile>
        <Tile st={st} f="pcp" label={`${st.rain_only ? "Rain" : "Precip"}, hour to ${clock.format(st.times[Math.max(0, lastWith(st, ["pcp"]))])}`} newest={at} now={now}>{(i) => <><b>{num(st.pcp![i]!)}</b> mm</>}</Tile>
        <Tile st={st} f="hs" label="Snow depth" newest={at} now={now}>{(i) => <><b>{num(snowDepth(st.hs![i]!), 0)}</b> cm</>}</Tile>
        <Tile st={st} f="swe" label="Snow water (SWE)" newest={at} now={now}>{(i) => <><b>{num(st.swe![i]!, 0)}</b> mm</>}</Tile>
      </div>
      {why && <div className="sd-warn" title="Left out of the fits and the scores (station QC)">Wind sensor suspect ({why})</div>}
    </div>
  );
}

/** What isn't there, in words, so an empty chart or column is never a puzzle. */
function Missing({ st }: { st: Station }) {
  const none = notReported(st), noPcp = reports(st, "pcp"), unknown = noPcp === "unknown" || reports(st, "swe") === "unknown";
  if (!none && !unknown) return null;
  return (
    <p className="sd-missing">
      {none && <><b>Does not report:</b> {none} (nothing in the last 7 days).{noPcp === "no" && " No precipitation data doesn't mean it was dry."}</>}
      {unknown && " Precipitation and SWE haven't been collected from this station yet."}
    </p>
  );
}

/** Measured precipitation and snow-depth change up to now, each with the hours it rests on. */
function Totals({ st, now }: { st: Station; now: number }) {
  const pcp = reports(st, "pcp") === "yes", hs = reports(st, "hs") === "yes";
  if (!pcp && !hs) return null;
  const ws = OBS_WINDOWS.map((h) => precipWindow(st, h, now));
  // the windows run up to the newest reading: say so when that isn't this hour's
  const until = (f: ObsField) => { const end = windowEnd(st, f, now); return end < Math.floor(now / HOUR) * HOUR && <small>up to {clock.format(end)}</small>; };
  return (
    <section className="sd-totals">
      <table aria-label="Measured precipitation and snow-depth change">
        <thead><tr><th>Measured</th>{OBS_WINDOWS.map((h) => <th key={h}>{h === 168 ? "7 days" : `${h} h`}</th>)}</tr></thead>
        <tbody>
          {pcp && (
            <tr>
              <th>{st.rain_only ? "Rain" : "Precip"}{until("pcp")}</th>
              {ws.map((w) => (
                <td key={w.hours}>
                  {w.mm == null ? <b className="sd-warn">no data</b> : w.complete ? <b>{num(w.mm)} mm</b> : <b className="sd-warn">incomplete</b>}
                  {w.mm != null && !w.complete && <small>{num(w.mm)} mm in</small>}
                  <small>{w.n} of {w.hours} h</small>
                </td>
              ))}
            </tr>
          )}
          {hs && (
            <tr>
              <th>Net change{until("hs")}<small>snow depth</small></th>
              {OBS_WINDOWS.map((h) => {
                const d = depthChange(st, h, now);
                return <td key={h}>{d == null ? <small>no data</small> : d === "jump" ? <small>sensor jump</small> : <b>{signedCm(d)}</b>}</td>;
              })}
            </tr>
          )}
          {hs && (
            <tr>
              <th>New snow<small>settling allowed for</small></th>
              {OBS_WINDOWS.map((h) => {
                const n = newSnow(st, h, now);
                return <td key={h}>{n == null ? <small>no data</small> : <b>{n < 0.5 ? "0 cm" : `+${num(n, 0)} cm`}</b>}</td>;
              })}
            </tr>
          )}
        </tbody>
      </table>
      {hs && <p className="hint">Net change: between the medians of the three or more readings nearest each end, so one wild reading doesn't count. New snow: the rises in the depth, wild readings dropped and rises of 1.5 cm or less ignored as jitter, so snow that has since settled still counts.</p>}
      {pcp && st.rain_only && <p className="hint warn">This gauge measures rain and under-reads snow. A 0 in freezing weather doesn't mean it was dry.</p>}
    </section>
  );
}

/** New snow per 24 h period over the week (estimator as in the table), in cm, under the depth chart. */
function NewSnowBars({ st, now }: { st: Station; now: number }) {
  const days = useMemo(() => dailyNewSnow(st, now), [st, now]);
  if (reports(st, "hs") !== "yes") return null;
  const max = Math.max(5, ...days.map((d) => d.cm ?? 0)), W = 100 / days.length;
  return (
    <figure className="sd-bars">
      <figcaption>New snow per day, cm (today so far)</figcaption>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={`New snow per day: ${days.map((d) => `${wd.format(d.start)} ${d.cm == null ? "no data" : `${Math.round(d.cm)} cm`}`).join(", ")}`}>
        {days.map((d, k) => d.cm != null && d.cm >= 0.5 && <rect key={d.end} x={k * W + W * 0.12} width={W * 0.76} y={36 - (d.cm / max) * 34} height={(d.cm / max) * 34}><title>{`${wd.format(d.start)}${d.end === now ? " so far" : ""}: +${Math.round(d.cm)} cm`}</title></rect>)}
      </svg>
      <div className="sd-bar-labels">{days.map((d) => <span key={d.end}>{d.cm == null ? "–" : d.cm < 0.5 ? "0" : `+${Math.round(d.cm)}`}<small>{wd.format(d.start)}</small></span>)}</div>
    </figure>
  );
}

/** Every chart for which the station has readings, over the days kept. */
const Charts = memo(function Charts({ st, hour, t, setTime, band }: { st: Station; hour: number; t: number; setTime: (t: number) => void; band: string | null; u: Unit }) {
  const end = Math.max(hour, st.times[st.times.length - 1] ?? 0), start = end - 168 * HOUR;
  const series = useMemo(() => [stationReadings({ ...st, hs: st.hs?.map((v) => (v == null ? v : snowDepth(v))) }, start)], [st, start]);
  const sun = useMemo(() => ({ lat: st.lat, lng: st.lng }), [st]);
  return (
    <div id="chart">
      {STATION_GROUPS.map((g) => g.panels.some((P) => valuesOf(series[0], P.field)?.length) && (
        <Chart key={g.title} series={series} panels={g.panels} span={[start, end]} now={hour} current={t} onPick={setTime}
          band={g.title === "Wind" && band ? (band.split(",").map(Number) as [number, number]) : null} sun={sun} />
      ))}
    </div>
  );
});

const COLS: { f: ObsField; head: string; unit: string; fmt: (v: number) => string }[] = [
  { f: "spd", head: "Wind", unit: "km/h", fmt: (v) => fmtSpeed(v) },
  { f: "gust", head: "Gust", unit: "km/h", fmt: (v) => fmtSpeed(v) },
  { f: "dir", head: "From", unit: "°", fmt: (v) => `${compass(v)} ${Math.round(v)}` },
  { f: "temp", head: "Temp", unit: "°C", fmt: (v) => num(v) },
  { f: "pcp", head: "Precip", unit: "mm/h", fmt: (v) => num(v) },
  { f: "hs", head: "Snow", unit: "cm", fmt: (v) => num(v) },
  { f: "swe", head: "SWE", unit: "mm", fmt: (v) => num(v, 0) },
];

/** One day's rows; only the day with the selected row renders again when the time moves. */
const Day = memo(function Day({ st, label, rows, sel, has, gapH, suspectAt, u }: {
  u: Unit; st: Station; label: string; rows: number[]; sel: number; has: boolean[]; gapH: number; suspectAt: Props["suspectAt"];
}) {
  return (
    <tbody data-unit={u}>
      <tr className="sd-day"><th colSpan={8} scope="rowgroup">{label}</th></tr>
      {rows.map((i) => {
        const why = st.spd[i] != null ? suspectAt(st.times[i]) : null;
        const gap = (st.times[i + 1] - st.times[i]) / HOUR; // to the next newer row
        return (
          <Fragment key={st.times[i]}>
          {gap > gapH && <tr className="sd-gap"><td colSpan={8}>nothing sent for {Math.round(gap)} h</td></tr>}
          <tr className={i === sel ? "sel" : undefined} aria-current={i === sel ? "time" : undefined}>
            <th scope="row">{clock.format(st.times[i])}</th>
            {COLS.map(({ f, fmt }, c) => {
              const raw = st[f]?.[i], v = f === "hs" && raw != null ? snowDepth(raw) : raw;
              return has[c] ? <td key={f} className={why && c < 3 ? "sd-warn" : undefined} title={why && c < 3 ? `Sensor suspect: ${why}` : undefined}>{v != null ? fmt(v) : f === "pcp" && st.times[i] % HOUR ? "" : "–"}</td>
                : <td key={f} className="nr" />;
            })}
          </tr>
          </Fragment>
        );
      })}
    </tbody>
  );
});

/** Every row the station sent, newest first. */
const Readings = memo(function Readings({ st, t, sel, suspectAt, u }: { st: Station; t: number; sel: number; suspectAt: Props["suspectAt"]; u: Unit }) {
  const table = useRef<HTMLTableElement>(null);
  const days = useMemo(() => {
    const out: { label: string; rows: number[] }[] = [];
    for (let i = st.times.length - 1; i >= 0; i--) {
      const label = day.format(st.times[i]);
      if (out[out.length - 1]?.label !== label) out.push({ label, rows: [] });
      out[out.length - 1].rows.push(i);
    }
    return out;
  }, [st]);
  const gapH = useMemo(() => gapHours(st), [st]);
  const has = useMemo(() => COLS.map(({ f }) => reports(st, f) === "yes"), [st]);
  // while the table is being read, bring the row of a newly picked time into view; leave the page alone further
  // up, and when only the data changed (so this depends on the time, never on the row)
  useEffect(() => {
    const el = table.current, box = el?.closest("#detail");
    if (!el || !box || el.getBoundingClientRect().top > box.getBoundingClientRect().top + box.clientHeight * 0.4) return;
    el.querySelector("tr.sel")?.scrollIntoView({ block: "center" });
  }, [t]);
  return (
    <section className="sd-table">
      <h3 id="sdRows">Every reading <span>{st.times.length} rows, newest first · “–” = no value sent{has[4] ? "; precipitation is for the hour ending at the time, on the hour only" : ""}</span></h3>
      <table ref={table} aria-labelledby="sdRows">
        <thead>
          <tr>
            <th scope="col">Time</th>
            {COLS.map(({ f, head, unit }, c) => <th key={f} scope="col" className={has[c] ? undefined : "nr"}>{f === "pcp" && st.rain_only ? "Rain" : head}<small>{has[c] ? uText(unit) : reports(st, f) === "unknown" ? "not collected" : "not reported"}</small></th>)}
          </tr>
        </thead>
        {days.map((d) => <Day key={d.label} u={u} st={st} label={d.label} rows={d.rows} has={has} gapH={gapH} suspectAt={suspectAt} sel={d.rows.includes(sel) ? sel : -1} />)}
      </table>
    </section>
  );
});

/** The reading at the selected time, kept in the header so it stays in view: one line, "time · how long ago". */
function Selected({ st, t, i, now }: { st: Station; t: number; i: number; now: number }) {
  const ago = (at: number) => agoLabel(at, now);
  if (i < 0) {
    const last = lastWith(st);
    return <div className="sd-sel"><b>No reading at {fmtReadoutTime(t)}</b>{last >= 0 && <span> · last report {fmtReadoutTime(st.times[last])} · {ago(st.times[last])}</span>}</div>;
  }
  const v = (f: ObsField) => st[f]?.[i] ?? null;
  const spd = v("spd"), gust = v("gust"), dir = v("dir"), temp = v("temp"), pcp = v("pcp"), hs = v("hs"), swe = v("swe");
  const bits = [
    spd != null && fmtObsWind(spd, dir, gust),
    temp != null && `${num(temp)} °C`, pcp != null && `${num(pcp)} mm${st.rain_only ? " rain" : ""}`, hs != null && `${num(snowDepth(hs), 0)} cm snow`, swe != null && `SWE ${num(swe, 0)} mm`,
  ].filter(Boolean);
  return <div className="sd-sel"><b>{fmtReadoutTime(st.times[i])} · {ago(st.times[i])}</b> <span>{bits.join(" · ")}</span></div>;
}

export function StationDetail({ st, pin, suspectAt, s, t, setTime, onForecast, opening, returned, onClose }: Props) {
  const header = useHeightVar("--hd-h");
  const now = Date.now(), hour = Math.floor(now / HOUR) * HOUR;
  const sel = useMemo(() => rowAt(st, t), [st, t]);
  const src = sourceOf(st);
  const forecast = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (returned) forecast.current?.focus({ preventScroll: true }); }, []);
  return (
    <section id="detail" className="station-view" aria-label="Station readings">
      <KeepPlace>
      <header ref={header as React.RefObject<HTMLElement>}>
        <div className="pt-head">
          <b id="ptTitle">{st.name}</b>{" "}
          <span id="ptInfo">{st.elev != null && `· ${st.elev} m`}</span>
          <Selected st={st} t={t} i={sel} now={now} />
        </div>
        <button id="ptClose" className="icon" title="Close" onClick={onClose}>✕</button>
      </header>
      <div className="sd-src">{st.network}{src && <> · <a href={src.href} target="_blank" rel="noopener">{src.label}</a></>}</div>
      <Latest st={st} now={now} suspectAt={suspectAt} />
      <Missing st={st} />
      <button id="stForecast" ref={forecast} className="text" disabled={!onForecast} aria-busy={opening} onClick={() => { if (!opening) onForecast?.(); }}>{opening ? "Opening…" : "Model forecast here ›"}</button>
      <Totals st={st} now={now} />
      <Charts u={s.units} st={st} hour={hour} t={t} setTime={setTime} band={s.filter ? `${s.smin},${s.smax}` : null} />
      <NewSnowBars st={st} now={now} />
      {pin && <p className="hint">Pinned as “{pin.name}”.</p>}
      <Readings u={s.units} st={st} t={t} sel={sel} suspectAt={suspectAt} />
      </KeepPlace>
    </section>
  );
}
