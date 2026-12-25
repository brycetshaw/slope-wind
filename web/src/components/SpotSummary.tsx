// What the point view opens on: one word for the wind at the selected time beside the number itself, whether the
// direction suits the spot, how far the models can be trusted, the weather, and the coming days. The rules are
// lib/verdict's; everything behind the numbers is under "More detail" (Detail).

import { useEffect, useMemo, useRef } from "react";
import { useQc, useStations } from "../hooks/queries";
import { beaufort } from "../lib/beaufort";
import { daysIn, dayStart, fmtDayTick, fmtReadoutTime, hoursOfDay } from "../lib/chart";
import { short } from "../lib/corrections";
import { compass } from "../lib/data";
import { thisHour, TZ } from "../lib/format";
import { weatherRange, weatherText } from "../lib/met";
import { pinReference } from "../lib/pins";
import { counting, gustsText, modelValuesAt } from "../lib/spread";
import { MODELS } from "../lib/models";
import { dayCounts, dirsAt, gustWords, judgeDay, peakBeyond, speedBehind } from "../lib/spotsummary";
import { agoLabel, fmtObsWind } from "../lib/stations";
import type { ChartSeries, Pin, PointWx } from "../lib/types";
import { fmtSpeed, unitLabel } from "../lib/units";
import { verdict, type DayVerdict, type Suits, type Verdict } from "../lib/verdict";
import "./spotsummary.css";

const HOUR = 3600e3;
const hourText = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric" });
const nextDay = (d: number) => hoursOfDay(d).at(-1)! + HOUR;

const SUITS: Record<Suits, [mark: string, text: string]> = {
  preferred: ["✓", "preferred direction"],
  acceptable: ["✓", "direction works"],
  not: ["✕", "wrong direction"],
  unknown: ["?", "suitability not known"],
};

/** Where the wind comes from, and whether that suits the spot. */
function Direction({ v }: { v: Verdict }) {
  const [mark, text] = SUITS[v.suits];
  return (
    <div className={`ss-dir ${v.suits}`}>
      {v.hi < 2 ? "Calm" : <>From <b>{compass(v.from)}</b></>} <span><span aria-hidden="true">{mark}</span> {text}</span>
    </div>
  );
}

/** The station that stands for this pin, and what it last read. */
function Reference({ pin }: { pin: Pin }) {
  const stations = useStations(), qc = useQc(), now = Date.now();
  const ref = pinReference(pin, stations?.stations ?? [], qc, now);
  if (!ref) return null;
  const r = ref.reading;
  return (
    <div className="ss-ref">
      Uses <b>{ref.name}</b>, {ref.km < 9.5 ? ref.km.toFixed(ref.km < 0.95 ? 1 : 0) : Math.round(ref.km)} km away.{" "}
      {r ? <>It read {fmtObsWind(r.spd, r.dir, r.gust)} ({agoLabel(r.at, now) === "now" ? "just now" : agoLabel(r.at, now)}){r.suspect && `; sensor suspect: ${r.suspect}`}.</> : "No wind reading from it."}
    </div>
  );
}

/** A day chip's gusts: the verdict's own from force 6, and the day's peak when that has to be said too. */
function ChipGusts({ v }: { v: DayVerdict }) {
  const own = v.gust != null && beaufort(v.gust) >= 6 ? `gusts ${fmtSpeed(v.gust)}` : null, peak = peakBeyond(v);
  if (!peak) return own && <span>{own}</span>;
  return <span>{own ? `${own}, peak ` : "peak gust "}{fmtSpeed(peak.gust)}</span>;
}

function WxLine({ wx, out, labels }: { wx: Record<string, PointWx | null> | null; out: ReadonlySet<string>; labels: Record<string, string> }) {
  const list = wx ? Object.entries(wx).filter((e): e is [string, PointWx] => !!e[1]) : [];
  const counted = list.filter(([m]) => !out.has(m));
  const txt = weatherRange(counted.map(([, w]) => w));
  if (!txt) return <div id="ptWx">No weather data at this time.</div>;
  return (
    <details id="ptWx">
      <summary><b>{txt[0]}</b><span> · {txt.slice(1).join(" · ")}</span> <span className="st-src">({counted.length} models)</span></summary>
      <ul>{list.map(([m, w]) => <li key={m}><b>{short(labels[m] ?? m)}</b> {weatherText(w)?.join(" · ")}{out.has(m) && <span className="st-src"> · not counted this day</span>}</li>)}</ul>
    </details>
  );
}

interface Props {
  lat: number;
  lng: number;
  /** Null at a point that isn't a pin: a provisional site there still has its winds, anywhere else none. */
  pin: Pin | null;
  series: ChartSeries[] | null;
  /** The selected time. */
  t: number;
  setTime: (t: number) => void;
  /** A day chip was tapped: open its daily view. */
  onDay?: (day: number) => void;
  loading: boolean;
  /** The forecast request failed. */
  failed: boolean;
  wx: Record<string, PointWx | null> | null;
  labels: Record<string, string>;
  /** Models without a fit, and what is shown instead. */
  unfitted?: Record<string, string>;
}

export function SpotSummary({ lat, lng, pin, series, t, setTime, onDay, loading, failed, wx, labels, unfitted = {} }: Props) {
  const spot = useMemo(() => ({ lat, lng, ...dirsAt(pin, lat, lng) }), [lat, lng, pin]);
  // today's verdicts are from this hour on, so they are looked at again as it passes
  const hour = thisHour(), today = dayStart(hour), selected = dayStart(t);
  const skip = useMemo(() => dayCounts(series ?? [], spot, hour), [series, spot, hour]);
  const days = useMemo(() => {
    if (!series) return [];
    let end = 0;
    for (const s of series) if (s.key !== "obs" && !s.extra) end = Math.max(end, s.times.at(-1) ?? 0);
    return daysIn(today, end).flatMap((d) => {
      const v = judgeDay(series, spot, d, nextDay(d), hour);
      return v ? [{ d, v, speed: speedBehind(modelValuesAt(counting(series, skip(d)), v.at), v) }] : [];
    });
  }, [series, spot, today, hour, skip]);
  // the selected day, which may be one before the strip starts
  const day = useMemo(() => (series ? judgeDay(series, spot, selected, nextDay(selected), hour) : null), [series, spot, selected, hour]);
  // keep the selected day's chip in sight; only the strip scrolls, not the view someone may be reading further down
  const on = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const chip = on.current, strip = chip?.parentElement;
    if (!chip || !strip) return;
    const c = chip.getBoundingClientRect(), s = strip.getBoundingClientRect();
    strip.scrollLeft += c.left < s.left ? c.left - s.left : Math.max(0, c.right - s.right);
  }, [selected, days.length > 0]);

  const values = series ? modelValuesAt(counting(series, skip(t)), t) : [];
  const v = verdict(values, spot);
  // the stand-ins' first day: raw wind beside corrected wind
  const raw = values.filter((m) => MODELS[m.key]?.standIn && unfitted[m.key]);
  const notes = v ? [v.confidenceText,
    ...raw.map((m) => `${short(labels[m.key] ?? m.label)}: ${unfitted[m.key]}`),
    day?.gustsLost && "Gusts may be missing for part of this day",
    day?.partial && "The forecast covers only part of this day"].filter(Boolean) : [];

  return (
    <div id="ptSummary" style={{ opacity: loading ? 0.5 : 1 }}>
      <div className="ss-when">{fmtReadoutTime(t)}</div>
      {v ? (
        <>
          <div className="ss-main">
            <span className="ss-word">{gustWords(v).long}</span>
            <span className="ss-wind">{fmtSpeed(speedBehind(values, v))} {unitLabel()}, {gustsText(v.gust, values)}</span>
          </div>
          {day?.great && (
            <div className="ss-great">
              <span aria-hidden="true">☀</span> <b>Great day</b>
              {day.start != null && ` ${hourText.format(day.start)} to ${hourText.format(day.end!)}`}
              {day.gustsLost && <span className="ss-warn"> · gusts may be missing</span>}
            </div>
          )}
          <Direction v={v} />
          <div className={`ss-conf ${v.confidence}`}>{notes.join(". ")}</div>
        </>
      ) : <div className="ss-none">{series ? "No model has data at this time." : failed ? "The forecast couldn’t be loaded." : "Loading…"}</div>}
      {pin?.station && <Reference pin={pin} />}
      <WxLine wx={wx} out={skip(t)} labels={labels} />
      {days.length > 0 && (
        <div className="ss-days" role="group" aria-label="Coming days">
          {days.map(({ d, v: dv, speed }) => (
            <button key={d} ref={d === selected ? on : undefined} type="button" className={dv.partial ? "partial" : undefined} aria-pressed={d === selected} onClick={() => { setTime(dv.at); onDay?.(d); }}>
              <span className="ss-wd">{fmtDayTick(d)}</span>
              <b>{gustWords(dv).short}</b>
              <span>{fmtSpeed(speed)} {unitLabel()}</span>
              {dv.hi >= 2 && (
                <span className={dv.suits === "not" ? "ss-from not" : "ss-from"}>
                  {dv.suits === "not" && <span role="img" aria-label="wrong direction">✕ </span>}from {compass(dv.from)}
                </span>
              )}
              {/* from force 6, whatever the word: "Too light 6 km/h" alone would hide gusts of 50 */}
              <ChipGusts v={dv} />
              {dv.great && <span className="ss-sun"><span aria-hidden="true">☀</span> Great</span>}
              {dv.great && dv.gustsLost && <span className="ss-lost">gusts may be missing</span>}
              {dv.partial && <span className="ss-part">part of day</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
