// The daily view of one spot: the day's verdict in the same words as elsewhere (lib/verdict through judgeDay; no rules of its own), then wind, direction, the levels, the models, cloud, temperature and the avalanche
// forecast. Numbers and sentences are lib/dayview's, from the series the point view already has; only the windgram
// (Open-Meteo, when opened) and the avalanche forecast are asked for here.

import type { Missing } from "../hooks/queries";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AVALANCHE_SHOW, AVALANCHE_SITE, fetchAvalanche, forDay, type Forecast, freshFor, issuerTime, nextRead, pastValidDate, watchExpiry, type Para } from "../lib/avalanche";
import { areaPath, axisTicks, daysIn, dayStart, fmtDayTick, hoursOfDay, linePath, niceStep } from "../lib/chart";
import { short } from "../lib/corrections";
import { compass } from "../lib/data";
import {
  aloftSentence, atWhen, clock, cloudModels, cloudOf, cloudSentence, dayRows, directionSentence, gustSentence, judgedRows, levelsSentence, modelPeak, span,
  tempSentences, windSentence, wordBands, type DayRow, type Flow,
} from "../lib/dayview";
import { hourOf, thisHour, TZ } from "../lib/format";
import { counting, modelValuesAt } from "../lib/spread";
import { MODELS } from "../lib/models";
import { dayCounts, dirsAt, gustsText, outlierText, uncountedText, windierText, judgeDay, peakBeyond } from "../lib/spotsummary";
import { nights } from "../lib/sun";
import type { ChartSeries, Pin } from "../lib/types";
import { convert, fmtSpeed, unitLabel } from "../lib/units";
import { expertOnly, GREAT_GUST_UNDER, gustsBlownOut, rideable, skyOf, verdict, VERY_GUSTY_FROM, type DayVerdict, type Suits } from "../lib/verdict";
import { GustBadge } from "./SpotSummary";
import { Windgram } from "./Windgram";
import "./dayview.css";

const HOUR = 3600e3;
/** How far ahead the windgram's Open-Meteo request reaches (lib/windgram). */
const GRAM_HOURS = 72;
const nextDay = (d: number) => hoursOfDay(d).at(-1)! + HOUR;
const titleFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "long", month: "short", day: "numeric" });

const SUITS: Record<Suits, [mark: string, text: string]> = {
  preferred: ["✓", "preferred direction"],
  acceptable: ["✓", "direction works"],
  not: ["✕", "wrong direction"],
  unknown: ["?", "suitability not known"],
};

/** The days that have a forecast, from today on. */
export function forecastDays(series: readonly ChartSeries[] | null, now: number): number[] {
  let end = 0;
  for (const s of series ?? []) if (s.key !== "obs" && !s.extra) end = Math.max(end, s.times.at(-1) ?? 0);
  return end ? daysIn(dayStart(now), end) : [];
}

interface NavProps {
  day: number;
  series: ChartSeries[] | null;
  backLabel: string;
  onBack: () => void;
  onDay: (day: number) => void;
}

/** Back, and the previous and next day; sits in the point view's header. Escape and ← → do the same. */
export function DayNav({ day, series, backLabel, onBack, onDay }: NavProps) {
  const days = forecastDays(series, thisHour());
  const prev = [...days].reverse().find((d) => d < day), next = days.find((d) => d > day);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus({ preventScroll: true }), []);
  const keys = useRef({ prev, next, onBack, onDay });
  keys.current = { prev, next, onBack, onDay };
  useEffect(() => {
    // ahead of the app's own handler, which would close the point view or step the map's time
    const down = (e: KeyboardEvent) => {
      const at = e.target as Element | null;
      // the arrows pan a focused map and move between the outlook's cells; Escape leaves the day from anywhere
      if (e.altKey || e.ctrlKey || e.metaKey || at?.closest?.("input, select, textarea")) return;
      if (e.key !== "Escape" && at?.closest?.("#map, #outlook")) return;
      const k = keys.current, to = e.key === "ArrowLeft" ? k.prev : e.key === "ArrowRight" ? k.next : undefined;
      if (e.key !== "Escape" && e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") k.onBack();
      else if (to != null) k.onDay(to);
    };
    document.addEventListener("keydown", down, true);
    return () => document.removeEventListener("keydown", down, true);
  }, []);
  return (
    <nav className="dv-nav" aria-label="Day">
      <button ref={back} id="dvBack" type="button" className="text" onClick={onBack}>‹ {backLabel}</button>
      <span className="dv-steps">
        <button type="button" className="text" aria-label="Previous day" disabled={prev == null} onClick={() => onDay(prev!)}>‹</button>
        <b>{fmtDayTick(day)}</b>
        <button type="button" className="text" aria-label="Next day" disabled={next == null} onClick={() => onDay(next!)}>›</button>
      </span>
    </nav>
  );
}

// ---------------------------------------------------------------- chart

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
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

interface Line { cls: string; values: (number | null)[] }
interface Area { cls: string; lo: (number | null)[]; hi: (number | null)[] }

const M = { l: 30, t: 8, b: 18 };
/** Room right of the plot for the names of its levels. */
const NAMES = 68;

/** One day against speed: night shaded, ranges as areas, lines, the verdict's word levels and its best stretch. */
function DayChart({ rows, place, lines, areas = [], levels = [], best, now, label, height = 170 }: {
  rows: DayRow[]; place: { lat: number; lng: number }; lines: Line[]; areas?: Area[];
  levels?: { from: number; word: string; cls?: string }[]; best?: [number, number] | null; now: number; label: string; height?: number;
}) {
  const [ref, width] = useWidth();
  const W = width || 340;
  const times = rows.map((r) => r.t), t0 = times[0]!, t1 = times[times.length - 1]! + HOUR;
  const dark = useMemo(() => nights(t0, t1, place.lat, place.lng), [t0, t1, place.lat, place.lng]);
  const all = [...lines.flatMap((l) => l.values), ...areas.flatMap((a) => a.hi), ...levels.map((l) => l.from)].flatMap((v) => (v == null ? [] : [convert(v)]));
  // the same plot width in both charts, so their hours line up
  const right = W - NAMES;
  // room for the Good light level even on a calm day, so a light day looks light
  const raw = Math.max(convert(30), ...all), step = niceStep(raw), top = Math.ceil(raw / step) * step;
  const x = (t: number) => M.l + ((t - t0) / (t1 - t0)) * (right - M.l);
  const y = (v: number) => M.t + (1 - Math.min(1, convert(v) / top)) * (height - M.t - M.b);
  const yRaw = (v: number) => M.t + (1 - v / top) * (height - M.t - M.b);
  const path = (a: Area) => {
    const idx = times.flatMap((_, i) => (a.lo[i] == null || a.hi[i] == null ? [] : [i]));
    return areaPath(idx.map((i) => times[i]!), idx.map((i) => a.lo[i]!), idx.map((i) => a.hi[i]!), x, y, 1);
  };
  const hourStep = W < 420 ? 6 : 3;
  // each name beside its line, moved up where two lines are too close for two names
  let last = Infinity;
  const named = [...levels].sort((a, b) => a.from - b.from).map((l) => ({ ...l, ly: (last = Math.min(y(l.from) + 3, last - 11)) }));
  return (
    <div ref={ref} className="dv-chart">
      <svg width={W} height={height} role="img" aria-label={label}>
        {dark.map(([a, b]) => <rect key={a} className="dv-night" x={x(a)} width={Math.max(0, x(b) - x(a))} y={M.t} height={height - M.t - M.b} />)}
        {best && <rect className="dv-best" x={x(best[0])} width={Math.max(2, x(best[1]) - x(best[0]))} y={M.t} height={height - M.t - M.b} />}
        {axisTicks({ lo: 0, hi: top, step }).map((v) => (
          <g key={v}>
            <line className="dv-grid" x1={M.l} x2={right} y1={yRaw(v)} y2={yRaw(v)} />
            <text className="dv-tick" x={M.l - 4} y={yRaw(v) + 3} textAnchor="end">{v}</text>
          </g>
        ))}
        {areas.map((a) => <path key={a.cls} className={a.cls} d={path(a)} />)}
        {named.map((l) => (
          <g key={l.word} className={l.cls}>
            <line className="dv-level" x1={M.l} x2={right} y1={y(l.from)} y2={y(l.from)} />
            <text className="dv-levelname" x={right + 4} y={l.ly}>{l.word}</text>
          </g>
        ))}
        {lines.map((l) => <path key={l.cls} className={l.cls} d={linePath(times, l.values, x, y, 1)} />)}
        {rows.filter((r) => hourOfTick(r.t, hourStep)).map((r) => (
          <text key={r.t} className="dv-tick" x={x(r.t)} y={height - 5} textAnchor="middle">{clock(r.t)}</text>
        ))}
        {now > t0 && now < t1 && <line className="dv-now" x1={x(now)} x2={x(now)} y1={M.t} y2={height - M.b} />}
      </svg>
    </div>
  );
}

const hourOfTick = (t: number, step: number): boolean => {
  const h = hourOf(t);
  return h > 0 && h % step === 0;
};

// ---------------------------------------------------------------- hour table (direction, levels, cloud)

/** At most eight daylight hours, evenly spaced, so the table fits a phone. */
function columns(rows: DayRow[]): DayRow[] {
  const light = rows.filter((r) => r.light);
  const step = Math.max(1, Math.ceil(light.length / 8));
  return light.filter((_, i) => i % step === 0);
}

const Arrow = ({ from }: { from: number }) => <span className="dv-arrow" aria-hidden="true" style={{ transform: `rotate(${from}deg)` }}>↓</span>;

function HourTable({ cols, caption, lines }: { cols: DayRow[]; caption: string; lines: { name: string; cell: (r: DayRow) => ReactNode }[] }) {
  return (
    <table className="dv-hours">
      <caption>{caption}</caption>
      <thead><tr><td />{cols.map((r) => <th key={r.t} scope="col">{clock(r.t).replace(" ", "")}</th>)}</tr></thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.name}><th scope="row">{l.name}</th>{cols.map((r) => <td key={r.t}>{l.cell(r)}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

const flowCell = (f: Flow | null) => (f == null ? "–" : (
  <>
    {f.speed >= 2 ? <><Arrow from={f.from} />{compass(f.from)}</> : "calm"}
    <small>{fmtSpeed(f.speed)}</small>
  </>
));
const cloudCell = (v: number | null) => (v == null ? "–" : <span className="dv-cloud" style={{ background: `rgba(200, 206, 216, ${(v / 100) * 0.55})` }}>{Math.round(v)}</span>);

// ---------------------------------------------------------------- avalanche
// Self-contained: AvalancheSection and lib/avalanche.ts, nothing else depends on them. AVALANCHE_SHOW picks how much
// is shown. The publisher's words and ratings are shown as given; asked by the browser only, kept in memory for the visit.

const Highlights = ({ text }: { text: Para[] }) => (
  <>
    {text.map((p, i) => (
      <p key={i} className="dv-av-text">
        {p.map((s, j) => (typeof s === "string" ? s : <a key={j} href={s.url} target="_blank" rel="noopener noreferrer">{s.text}</a>))}
      </p>
    ))}
  </>
);

const QUIET = { color: "var(--text-2)", fontWeight: 400 };

export function AvalancheView({ forecast: f, day, now, highlights }: { forecast: Forecast; day: number; now: number; highlights: boolean }) {
  const on = forDay(f, day, now);
  const at = (t: number) => issuerTime(t, f.timezone);
  const when = [f.issued != null && `Issued ${at(f.issued)}`, f.validUntil != null ? `valid until ${at(f.validUntil)}` : "expiry unknown"].filter(Boolean).join(", ");
  const current = on.state !== "expired" && on.state !== "unknown";
  // their words, under whose they are: a bulletin's text is not advice for every day it is shown on
  const text = highlights && current ? [...f.message, ...f.highlights] : [];
  return (
    <>
      {f.region && <p className="dv-av-region">{f.region}</p>}
      {on.state === "rated" && (
        <dl className="dv-ratings">
          {on.ratings.map((r) => (
            <div key={r.band} className={`dv-rating ${r.value}`}><dt>{r.band}</dt><dd style={r.value === "none" ? QUIET : undefined}>{r.text}</dd></div>
          ))}
        </dl>
      )}
      {on.state === "expired" && <p className="dv-av-state">This avalanche forecast has expired. No current rating.</p>}
      {on.state === "unknown" && <p className="dv-av-state">This bulletin doesn’t say when it expires, so no rating is shown as current.</p>}
      {on.state === "ahead" && <p className="dv-av-state">No avalanche forecast this far ahead yet.</p>}
      {on.state === "unrated" && <p className="dv-av-state">No avalanche rating for this date.</p>}
      {on.state === "none-current" && (
        <p className="dv-av-state">No current danger ratings for this region. <a href={f.url} target="_blank" rel="noopener noreferrer">See the forecast</a></p>
      )}
      {/* a special public warning stays for as long as the source gives it */}
      {f.warnings.map((w, i) => (
        <p key={i} className="dv-av-notice">
          <a href={w.url} target="_blank" rel="noopener noreferrer">{w.text}</a>{on.state === "expired" && " (this forecast has expired)"}
        </p>
      ))}
      {f.notices.map((n, i) => <Highlights key={i} text={n} />)}
      {text.length > 0 && (
        <>
          <p className="hint">
            From the bulletin{f.issued != null && ` issued ${at(f.issued)}`}{pastValidDate(f, day) && `, valid until ${at(f.validUntil!)}`}:
          </p>
          <Highlights text={text} />
        </>
      )}
      <p className="hint">
        {when && `${when}. `}Avalanche forecast by {f.issuer || "the issuer named on avalanche.ca"}, via Avalanche Canada.{" "}
        <a href={f.url} target="_blank" rel="noopener noreferrer">Read the full forecast</a>
      </p>
    </>
  );
}

function AvalancheFetched({ lat, lng, day, highlights }: { lat: number; lng: number; day: number; highlights: boolean }) {
  const q = useQuery({
    queryKey: ["avalanche", lat.toFixed(3), lng.toFixed(3)],
    queryFn: () => fetchAvalanche(lat, lng),
    gcTime: HOUR, retry: 1, refetchOnWindowFocus: false,
    networkMode: "always", // offline is a failure to show, with the link, not a wait
    // never kept past the time it is valid until: read again then, if the view is still open
    staleTime: (x) => freshFor(x.state.data, x.state.dataUpdatedAt),
    refetchInterval: (x) => (x.state.data
      ? nextRead(x.state.data, x.state.dataUpdatedAt, x.state.errorUpdatedAt, x.state.errorUpdateCount, Date.now()) : false),
  });
  // expiry is read against the clock at each drawing: draw again when it may have passed
  const [, redraw] = useState(0);
  const until = q.data?.validUntil ?? null;
  useEffect(() => watchExpiry(until, () => redraw((n) => n + 1), document, window), [until]);
  const link = <a href={AVALANCHE_SITE} target="_blank" rel="noopener noreferrer">Check avalanche.ca</a>;
  return q.data ? <AvalancheView forecast={q.data} day={day} now={Date.now()} highlights={highlights} />
    : q.data === null ? <p className="dv-av-state">No avalanche forecast for this place. {link}</p>
      : q.isError ? <p className="dv-av-state">Couldn’t load the avalanche forecast. {link}</p>
        : <p className="hint">Loading from Avalanche Canada… {link}</p>;
}

function AvalancheSection({ lat, lng, day }: { lat: number; lng: number; day: number }) {
  return (
    <section className="dv-av" aria-label="Avalanche forecast">
      <h3>Avalanche forecast</h3>
      {AVALANCHE_SHOW === "link"
        ? <p className="dv-av-state"><a href={AVALANCHE_SITE} target="_blank" rel="noopener noreferrer">Avalanche Canada’s forecast map</a></p>
        : <AvalancheFetched lat={lat} lng={lng} day={day} highlights={AVALANCHE_SHOW === "full"} />}
    </section>
  );
}

// ---------------------------------------------------------------- the view

interface Props {
  lat: number;
  lng: number;
  elev: number;
  pin: Pin | null;
  series: ChartSeries[] | null;
  /** The series are another spot's or being read. */
  loading: boolean;
  failed: boolean;
  /** The open local day's start (ms). */
  day: number;
  setTime: (t: number) => void;
  /** The map's model, for the windgram. */
  model: string;
  labels: Record<string, string>;
  band: [number, number];
  pinned: number[];
  current: number;
  /** Models without a fit, and what is shown instead. */
  unfitted: Record<string, string>;
  /** What of the forecast didn't load. */
  missing?: Missing | null;
}

/** Whether the day has wind someone can ride, so that its best stretch is worth naming. */
const usable = (v: DayVerdict): boolean => (rideable(v.word) || expertOnly(v.word)) && !gustsBlownOut(v.gust, v.word);

function Heading({ v, day, res }: { v: DayVerdict; day: number; res: (t: number) => number }) {
  const [mark, text] = SUITS[v.suits];
  const peak = peakBeyond(v);
  return (
    <>
      <div className="ss-main">
        <span className="ss-word">{v.word}</span>
        <span className="ss-wind">{fmtSpeed(v.speed)} {unitLabel()}, {gustsText(v) ?? "gusts not known"}</span>
        <GustBadge v={v} />
      </div>
      {v.windier && <div className="ss-warn">{windierText(v)}</div>}
      {v.outlier != null && <div className="ss-warn">{outlierText(v)}</div>}
      {peak && <div className="ss-warn">Peak gust {fmtSpeed(peak.gust)} {unitLabel()} {atWhen({ t: peak.at, res: res(peak.at) })}</div>}
      {v.uncountedPeak && <div className="ss-warn">{uncountedText(v)}</div>}
      {v.great && <div className="ss-great"><span aria-hidden="true">☀</span> <b>Great day</b>{v.gustsLost && <span className="ss-warn"> · gusts may be missing</span>}</div>}
      <div className={`ss-dir ${v.suits}`}>
        {v.hi < 2 ? "Calm" : <>From <b>{compass(v.from)}</b></>} <span><span aria-hidden="true">{mark}</span> {text}</span>
      </div>
      {/* a "best" stretch of a day with no rideable wind would read as advice to go */}
      {/* a part of the day is named by its last hour, not by the moment after it */}
      {usable(v) && (
        <div className="dv-bestline">
          {v.start != null
            ? <>Best <b>{span({ t: v.start, res: res(v.start) }, { t: res(v.start) > 1 || res(v.end! - HOUR) > 1 ? v.end! - HOUR : v.end!, res: res(v.end! - HOUR) })}</b>{day === dayStart(thisHour()) && " (from now on)"}</>
            : <>No two good hours in a row; the best is {atWhen({ t: v.at, res: res(v.at) })}</>}
        </div>
      )}
      <div className={`ss-conf ${v.confidence}`}>{[v.confidenceText, v.partial && "The forecast covers only part of this day"].filter(Boolean).join(". ")}</div>
    </>
  );
}

function ModelTable({ series, out, unfitted, rows, spot, at, labels, missing }: {
  series: ChartSeries[]; out: ReadonlySet<string>; unfitted: Record<string, string>; rows: DayRow[]; spot: ReturnType<typeof dirsAt>; at: number; labels: Record<string, string>; missing: Missing | null;
}) {
  const now = modelValuesAt(series, at), counted = modelValuesAt(counting(series, new Set()), at);
  const list = series.filter((s) => s.key !== "obs" && !s.extra && s.speed?.length);
  return (
    <table className="dv-models">
      <thead><tr><th scope="col">Model</th><th scope="col">{atWhen({ t: at, res: rows.find((r) => r.t === at)?.res ?? 1 }).replace(/^./, (c) => c.toUpperCase())}</th><th scope="col">Wind (gust)</th><th scope="col">Day’s peak</th></tr></thead>
      <tbody>
        {list.map((s) => {
          const x = now.find((m) => m.key === s.key);
          const v = x ? verdict(counted.filter((m) => m.key === s.key), spot) : null; // its word, from what of it counts
          const only = !out.has(s.key) && MODELS[s.key]?.gustsShownOnly ? ", not counted" : "";
          const peak = modelPeak(s, rows);
          const none = missing?.gust.includes(s.key) ? "gusts didn’t load" : "no gusts";
          return (
            <tr key={s.key}>
              <th scope="row">{short(labels[s.key] ?? s.label)}{(unfitted[s.key] || out.has(s.key)) && <small>{unfitted[s.key] ?? "not counted this day"}</small>}</th>
              <td>{v ? v.word : "no data"}</td>
              <td>
                {x ? <>{fmtSpeed(x.speed)} {x.speed >= 2 ? compass(x.from) : ""}{v?.suits === "not" && <span className="dv-no" title="wrong direction"> ✕</span>}
                  <small>{x.gust == null ? none : `gust ${fmtSpeed(x.gust)}${only}`}</small></> : "–"}
              </td>
              <td>
                {peak ? <>{fmtSpeed(peak.speed)}{peak.at.res > 1 ? "" : ` at ${clock(peak.at.t)}`}
                  <small>{peak.gust == null ? none : `gust ${fmtSpeed(peak.gust)}${only}`}</small></> : "not reached"}
              </td>
            </tr>
          );
        })}
        {missing?.wind.map((k) => <tr key={k}><th scope="row">{short(labels[k] ?? k)}</th><td colSpan={3}>data missing</td></tr>)}
      </tbody>
    </table>
  );
}

/** The windgram for this day, asked from Open-Meteo only when opened. */
function Levels({ lat, lng, elev, day, model, labels, band, pinned, current, setTime }: Pick<Props, "lat" | "lng" | "elev" | "day" | "model" | "labels" | "band" | "pinned" | "current" | "setTime">) {
  const [open, setOpen] = useState(false);
  const [times, setTimes] = useState<number[]>([]);
  const end = nextDay(day);
  if (day >= thisHour() + GRAM_HOURS * HOUR) return <p className="hint">The height profile (windgram) only reaches 3 days ahead.</p>;
  const reaches = !times.length || times.some((t) => t >= day && t < end);
  return (
    <details className={reaches ? "dv-gram" : "dv-gram off"} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Levels in between and above (windgram)</summary>
      {!reaches && <p className="hint warn">This model’s profile doesn’t reach this day; try another.</p>}
      {reaches && times.length > 0 && times.at(-1)! < end - HOUR && <p className="hint warn">This profile ends at {clock(times.at(-1)!)} on this day.</p>}
      {open && (
        <Windgram lat={lat} lng={lng} elev={elev} model={day > thisHour() + 36 * HOUR ? "gdps" : model} labels={labels} band={band} now={Date.now()}
          current={current >= day && current < end ? current : day + 12 * HOUR} onPick={setTime} onTimes={setTimes} pinned={pinned} />
      )}
    </details>
  );
}

export function DayView({ lat, lng, elev, pin, series, loading, failed, day, setTime, model, labels, band, pinned, current, unfitted, missing = null }: Props) {
  const spot = useMemo(() => ({ lat, lng, ...dirsAt(pin, lat, lng) }), [lat, lng, pin]);
  const hour = thisHour();
  const out = useMemo(() => dayCounts(series ?? [], spot, hour)(day), [series, spot, day, hour]);
  // the models that count today; the table shows the others too
  const counted = useMemo(() => series && counting(series, out), [series, out]);
  const rows = useMemo(() => (counted ? dayRows(counted, spot, day) : []), [counted, spot, day]);
  const standIns = !!series?.some((s) => MODELS[s.key]?.standIn);
  const v = useMemo(() => (series ? judgeDay(series, spot, day, nextDay(day), hour) : null), [series, spot, day, hour]);
  // a new day starts at the top
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => { top.current?.closest("#detail")?.scrollTo?.(0, 0); }, [day]);

  const has = rows.some((r) => r.wind);
  // what is said and tabled covers the hours the verdict does; the charts show the whole day
  const judged = useMemo(() => judgedRows(rows, hour), [rows, hour]);
  const rest = judged.length < rows.length;
  const cols = columns(judged);
  const res = (t: number) => rows.find((r) => r.t === t)?.res ?? 1;
  const lit = judged.filter((r) => r.light);
  const at = v?.at ?? lit[Math.floor(lit.length / 2)]?.t ?? day + 12 * HOUR;
  const best: [number, number] | null = v && v.start != null && usable(v) ? [v.start, v.end!] : null;
  // the words up to a little above the day's strongest wind; the gust line without its name where a word's is in the way
  const windiest = Math.max(20, ...rows.map((r) => r.wind?.hi ?? 0)), words = wordBands().filter((l) => l.from <= windiest + 10);
  const levels = [
    ...words,
    ...(rows.some((r) => r.gust) ? [{ from: VERY_GUSTY_FROM, word: words.some((l) => Math.abs(l.from - VERY_GUSTY_FROM) < 8) ? "" : "Very gusty", cls: "dv-gustlimit" }] : []),
  ];
  const head = v && counted ? { speed: v.speed, from: v.from, at: v.at } : undefined;
  const clouds = cloudModels(counted ?? [], judged);
  const name = (k: string) => short(labels[k] ?? k);
  const vals = (f: (r: DayRow) => number | null | undefined) => rows.map((r) => f(r) ?? null);

  return (
    <div id="dayview" ref={top} style={{ opacity: loading ? 0.5 : 1 }}>
      <h2 className="dv-date">{titleFmt.format(day)}</h2>
      {!series ? <p className="ss-none">{failed ? "The forecast couldn’t be loaded." : "Loading…"}</p>
        : v ? <Heading v={v} day={day} res={res} />
          : <p className="ss-none">{day === dayStart(hour) && has ? "Today’s daylight is over." : "No forecast for this day’s daylight."}</p>}

      {series && has && (
        <>
          <section aria-label="Wind through the day">
            <h3>Wind through the day</h3>
            {rest && <p className="hint">Sentences and tables are from {clock(judged[0]!.t)} on; the charts show the whole day.</p>}
            <p className="dv-say">{windSentence(judged)}</p>
            {/* "no model gives gusts" would be wrong when theirs didn't load */}
            <p className="dv-say">{missing?.gust.length && !judged.some((r) => r.gust) ? "Gusts didn’t load for this day." : gustSentence(judged)}</p>
            <DayChart rows={rows} place={spot} now={Date.now()} label="Wind and gusts through the day, range across models"
              best={best} levels={levels}
              areas={[{ cls: "dv-gustband", lo: vals((r) => r.gust?.lo), hi: vals((r) => r.gust?.hi) }, { cls: "dv-windband", lo: vals((r) => r.wind?.lo), hi: vals((r) => r.wind?.hi) }]}
              lines={[{ cls: "dv-gustline", values: vals((r) => r.gust?.mid) }, { cls: "dv-windline", values: vals((r) => r.wind?.mid) }]} />
            <p className="dv-key"><span><i className="wind" />wind</span><span><i className="gust" />gusts</span><span>shade: {standIns ? "the models counted" : "all models"}, line: middle one</span><span>{unitLabel()}</span>
              {best && <span><i className="best" />best stretch</span>}<span>the words are for the wind; gusts are called gusty from {fmtSpeed(GREAT_GUST_UNDER)}, very gusty from {fmtSpeed(VERY_GUSTY_FROM)} (orange line)</span></p>
          </section>

          <section aria-label="Direction">
            <h3>Direction</h3>
            <p className="dv-say">{directionSentence(judged, head)}</p>
            <p className="dv-say">{levelsSentence(judged)}</p>
            <HourTable cols={cols} caption={`From, and ${unitLabel()}, middle of the models. 10 m: corrected, as in the verdict. 700 mb (about 3,000 m): raw.${cols.some((r) => r.res > 1) ? " Some hours here are filled in between 3 to 6 hour model steps." : ""}`}
              lines={[{ name: "10 m", cell: (r) => flowCell(r.low) }, { name: "700 mb", cell: (r) => flowCell(r.aloft) }]} />
            <Levels lat={lat} lng={lng} elev={elev} day={day} model={model} labels={labels} band={band} pinned={pinned} current={current} setTime={setTime} />
          </section>

          <section aria-label="Ground and aloft">
            <h3>Ground and aloft</h3>
            <p className="dv-say">{aloftSentence(judged)}</p>
            <DayChart rows={rows} place={spot} now={Date.now()} height={130} label="Wind speed at 10 m and 700 mb through the day"
              lines={[{ cls: "dv-aloftline", values: vals((r) => r.aloft?.speed) }, { cls: "dv-windline", values: vals((r) => r.low?.speed) }]} />
            <p className="dv-key"><span><i className="wind" />10 m, corrected</span><span><i className="aloft" />700 mb, raw</span><span>middle model, {unitLabel()}</span></p>
          </section>

          <section aria-label="Models">
            <h3>What the models say</h3>
            {v && <p className="dv-say">{v.confidenceText}.</p>}
            <ModelTable series={series} out={out} unfitted={unfitted} rows={judged} spot={spot} at={at} labels={labels} missing={missing} />
          </section>

          <section aria-label="Cloud">
            <h3>Cloud</h3>
            <p className="dv-say">{cloudSentence(judged, skyOf(series, spot, rest ? hour : day, nextDay(day), hour), clouds, name)}</p>
            <HourTable cols={cols} caption={`Total cloud, %, middle of ${standIns ? "the models counted" : "all models"}`}
              lines={[{ name: "All", cell: (r) => cloudCell(r.cloud.total) }]} />
            {clouds.each.filter((m) => m.layered).map((m) => {
              const s = series.find((x) => x.key === m.key)!;
              return (
                <div key={m.key}>
                  <h4>{name(m.key)} alone, by height</h4>
                  <HourTable cols={cols} caption={`${name(m.key)}’s own cloud, %. Its total averages ${Math.round(m.total)} % in daylight.`}
                    lines={(["total", "high", "mid", "low"] as const).map((k) => ({ name: k[0]!.toUpperCase() + k.slice(1), cell: (r: DayRow) => cloudCell(cloudOf(s, r.t)[k]) }))} />
                </div>
              );
            })}
            {!clouds.each.some((m) => m.layered) && <p className="hint">No model gives low, mid and high cloud for this day.</p>}
          </section>

          <section aria-label="Temperature">
            <h3>Temperature</h3>
            {tempSentences(judged, elev).map((s) => <p key={s} className="dv-say">{s}</p>)}
          </section>
        </>
      )}

      <AvalancheSection lat={lat} lng={lng} day={day} />
    </div>
  );
}
