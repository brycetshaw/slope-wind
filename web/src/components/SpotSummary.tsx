// What the point view opens on: one word for the wind at the selected time beside the number itself, whether the
// direction suits the spot, how far the models can be trusted, the weather, and the coming days. The rules are
// lib/verdict's; everything behind the numbers is under "More detail" (Detail).

import { useMemo } from "react";
import { useQc, useStations } from "../hooks/queries";
import { daysIn, dayStart, fmtDayTick, fmtReadoutTime, hoursOfDay } from "../lib/chart";
import { short } from "../lib/corrections";
import { compass } from "../lib/data";
import { TZ } from "../lib/format";
import { weatherRange, weatherText } from "../lib/met";
import { pinReference } from "../lib/pins";
import { modelValuesAt } from "../lib/spread";
import { mergeSpots } from "../lib/spots";
import { speedBehind } from "../lib/spotsummary";
import { agoLabel, fmtObsWind } from "../lib/stations";
import type { ChartSeries, Pin, PointWx } from "../lib/types";
import { fmtSpeed, unitLabel } from "../lib/units";
import { dayVerdict, verdict, type Suits, type Verdict } from "../lib/verdict";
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

interface Props {
  lat: number;
  lng: number;
  /** Null at a point that isn't a pin: no wind directions are known for it. */
  pin: Pin | null;
  series: ChartSeries[] | null;
  /** The selected time. */
  t: number;
  setTime: (t: number) => void;
  loading: boolean;
  wx: Record<string, PointWx | null> | null;
  labels: Record<string, string>;
}

export function SpotSummary({ lat, lng, pin, series, t, setTime, loading, wx, labels }: Props) {
  // a pin's directions as the spot list has them
  const spot = useMemo(() => {
    const dirs = pin ? mergeSpots([pin])[0]! : { acceptable: [], preferred: [] };
    return { lat, lng, acceptable: dirs.acceptable, preferred: dirs.preferred };
  }, [lat, lng, pin]);
  const today = dayStart(Date.now()), selected = dayStart(t);
  const days = useMemo(() => {
    if (!series) return [];
    let end = 0;
    for (const s of series) if (s.key !== "obs" && !s.extra) end = Math.max(end, s.times.at(-1) ?? 0);
    return daysIn(today, end).flatMap((d) => {
      const v = dayVerdict(series, spot, d, nextDay(d));
      return v ? [{ d, v, speed: speedBehind(modelValuesAt(series, v.at), v) }] : [];
    });
  }, [series, spot, today]);
  // the selected day, which may be one before the strip starts
  const day = useMemo(() => (series ? dayVerdict(series, spot, selected, nextDay(selected)) : null), [series, spot, selected]);

  const values = series ? modelValuesAt(series, t) : [];
  const v = verdict(values, spot);
  const notes = v ? [v.confidenceText,
    day?.gustsLost && "Gusts may be missing for part of this day",
    day?.partial && "The forecast covers only part of this day"].filter(Boolean) : [];

  return (
    <div id="ptSummary" style={{ opacity: loading ? 0.5 : 1 }}>
      <div className="ss-when">{fmtReadoutTime(t)}</div>
      {v ? (
        <>
          <div className="ss-main">
            <span className="ss-word">{v.word}</span>
            <span className="ss-wind">{fmtSpeed(speedBehind(values, v))} {unitLabel()}, {v.gust == null ? "gusts not known" : `gusts ${fmtSpeed(v.gust)}`}</span>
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
      ) : <div className="ss-none">{series ? "No model has data at this time." : "Loading…"}</div>}
      {pin?.station && <Reference pin={pin} />}
      <WxLine wx={wx} labels={labels} />
      {days.length > 0 && (
        <div className="ss-days" role="group" aria-label="Coming days">
          {days.map(({ d, v: dv, speed }) => (
            <button key={d} type="button" className={dv.partial ? "partial" : undefined} aria-pressed={d === selected} onClick={() => setTime(dv.at)}>
              <span className="ss-wd">{fmtDayTick(d)}</span>
              <b>{dv.word}</b>
              <span>{fmtSpeed(speed)} {unitLabel()}</span>
              {/* the word came from the gusts, or may have: show them, or "Blown out 8 km/h" reads as a mistake */}
              {(dv.word === "Strong" || dv.word === "Blown out") && dv.gust != null && <span>gusts {fmtSpeed(dv.gust)}</span>}
              {dv.great && <span className="ss-sun"><span aria-hidden="true">☀</span> Great</span>}
              {dv.partial && <span className="ss-part">part of day</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
