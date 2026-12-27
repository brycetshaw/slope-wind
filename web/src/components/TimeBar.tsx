import { useEffect, useMemo, useRef, useState } from "react";
import { HOUR } from "../lib/data";
import { dayJumps, dayStep, dayStops, keyTimes, nearestKey, stepKey } from "../lib/keytimes";
import { fmtTick, fmtTime, hourOf, thisHour } from "../lib/format";
import { nights } from "../lib/sun";
import { MAX_PINNED, pinLabel, pinLetter, pinTime } from "../lib/settings";

interface Props {
  times: number[];
  t: number;
  setTime: (t: number) => void;
  status: string;
  warn: boolean;
  /** The stations tab is open: observations stop at now, so the days ahead are off. */
  observed?: boolean;
  /** Where to reckon sunrise and sunset (the map's centre). */
  sun?: { lat: number; lng: number } | null;
  /** Pinned times to compare spots across (Settings.pt), and how to change them. */
  pinned?: number[];
  setPinned?: (pt: number[]) => void;
  /** Look for newer data now (lib/refresh), and whether that is under way. */
  refreshing: boolean;
  onRefresh: () => void;
}

/** Sets a CSS variable on <html> to an element's height, so other panels can stay clear of it. */
export function useHeightVar(name: string, extra = 0) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => document.documentElement.style.setProperty(name, `${Math.ceil(el.offsetHeight + extra)}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, [name, extra]);
  return ref;
}

const STOP_LABELS = ["2am", "9am", "12pm", "4pm", "8pm"];

export function TimeBar({ times, t, setTime, status, warn, observed = false, sun = null, pinned = [], setPinned, refreshing, onRefresh }: Props) {
  const [playing, setPlaying] = useState(false);
  const ref = useHeightVar("--tb-h");
  const keys = useMemo(() => keyTimes(times), [times]);
  const latest = useRef({ t, keys, setTime });
  latest.current = { t, keys, setTime };
  const [width, setWidth] = useState(0);
  const ticksRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ticksRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.offsetWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      const { t, keys, setTime } = latest.current;
      const n = stepKey(keys, t, 1);
      setTime(n === t ? keys[0] : n);
    }, 1600);
    return () => clearInterval(id);
  }, [playing]);

  // pinned times older than the first available time have expired: drop them
  useEffect(() => {
    if (setPinned && times.length && pinned.some((p) => p < times[0])) setPinned(pinned.filter((p) => p >= times[0]));
  }, [times, pinned, setPinned]);

  const t0 = times[0] ?? 0, t1 = times[times.length - 1] ?? 0;
  const span = t1 - t0 || 1;
  const now = thisHour();
  // reckoned at a ~0.1° grid so panning the map doesn't recompute it every frame
  const lat = sun ? Math.round(sun.lat * 10) / 10 : null, lng = sun ? Math.round(sun.lng * 10) / 10 : null;
  // day labels: every nth midnight, so they stay ~46 px apart whatever the width
  const midnights = times.filter((x) => hourOf(x) === 0);
  const perDay = (width * 24 * HOUR) / span;
  const every = Math.max(1, Math.ceil(46 / Math.max(perDay, 1)));
  // today's label wins over its neighbours; the others keep about 46 px apart
  const today = midnights.filter((m) => m <= now).pop();
  const shown = new Set(midnights.filter((m, i) => i % every === 0 && (today == null || m === today || Math.abs(m - today) / HOUR / 24 * perDay >= 46)));
  if (today != null) shown.add(today);
  const stops = Number.isFinite(t) ? dayStops(keys, t) : [];
  const jumps = dayJumps(times, t, now);
  const back = dayStep(times, t, -1), ahead = dayStep(times, t, 1);
  const noAhead = ahead == null || (observed && ahead > now);
  const dark = useMemo(() => (lat != null && lng != null && t1 > t0 ? nights(t0, t1, lat, lng) : []), [lat, lng, t0, t1]);
  return (
    <div id="timebar" ref={ref as React.RefObject<HTMLDivElement>}>
      <div className="tb-row">
        <button id="prev" className="icon" title="Previous key time (←)" aria-label="Previous key time" onClick={() => setTime(stepKey(keys, t, -1))}>‹</button>
        <button id="play" className="icon" title="Play" onClick={() => setPlaying((p) => !p)}>{playing ? "❚❚" : "▶"}</button>
        <button id="next" className="icon" title="Next key time (→)" aria-label="Next key time" onClick={() => setTime(stepKey(keys, t, 1))}>›</button>
        <button id="nowBtn" className="text" title="Jump to now" onClick={() => setTime(now)}>Now</button>
        <span className="tb-days" role="group" aria-label="Days">
          <button id="prevDay" className="text" title="Previous day, same hour" aria-label="Previous day" disabled={back == null}
            onClick={() => back != null && setTime(back)}>−1d</button>
          {jumps.map((j) => (
            <button key={j.label} className="text" title={j.full} aria-label={j.full} disabled={j.t == null || observed} aria-pressed={j.pressed}
              onClick={() => j.t != null && !observed && setTime(j.t)}>{j.label}</button>
          ))}
          <button id="nextDay" className="text" title="Next day, same hour" aria-label="Next day" disabled={noAhead}
            onClick={() => !noAhead && setTime(ahead)}>+1d</button>
        </span>
        {setPinned && (
          <button id="pinTime" className="text" aria-label="Pin this time" disabled={!Number.isFinite(t) || !times.length || pinned.includes(t) || observed}
            title={pinned.includes(t) ? "This time is pinned" : pinned.length >= MAX_PINNED ? `Pin this time (replaces ${pinLetter(0)}, the oldest)` : "Pin this time to compare spots across pinned times"}
            onClick={() => setPinned(pinTime(pinned, t))}>📌</button>
        )}
        <div className="tb-label"><b id="timeLabel">{Number.isFinite(t) && times.length ? fmtTime(t) : "–"}</b> <span id="status" className={warn ? "warn" : ""}>{status}</span></div>
        <button id="refresh" className="icon" title="Check for new forecasts and station readings" aria-label="Check for new data" aria-busy={refreshing} aria-disabled={refreshing}
          onClick={onRefresh}><span aria-hidden="true">↻</span></button>
      </div>
      <input type="range" id="time" min={t0} max={Math.max(t0 + HOUR, t1)} step={HOUR} aria-label="Forecast time"
        value={times.length && Number.isFinite(t) ? t : t0}
        aria-valuetext={times.length && Number.isFinite(t) ? fmtTime(t) : undefined}
        onChange={(e) => setTime(nearestKey(keys, +e.target.value))}
        onKeyDown={(e) => {
          const dir = e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "PageDown" ? -1 : e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "PageUp" ? 1 : 0;
          if (dir) { e.preventDefault(); setTime(stepKey(keys, t, dir)); }
        }} />
      {/* day (light) and night (dark), sunset to sunrise at the map's centre */}
      <div id="nights" aria-hidden="true" title="Night: sunset to sunrise">
        {dark.map(([a, b]) => <span key={a} style={{ left: `${((a - t0) / span) * 100}%`, width: `${((b - a) / span) * 100}%` }} />)}
      </div>
      <div id="ticks" ref={ticksRef} aria-hidden="true">
        {width > 0 && midnights.map((x) => shown.has(x) && (
          <span key={x} style={{ left: `${((x - t0) / span) * 100}%` }}>{fmtTick(x)}</span>
        ))}
        {times.length > 0 && pinned.map((p, i) => p >= t0 && p <= t1 && (
          <span key={p} className={`pt-flag${p === t ? " on" : ""}`} style={{ left: `${((p - t0) / span) * 100}%` }}>{pinLetter(i)}</span>
        ))}
        {times.length > 0 && now >= t0 && now <= t1 && <span className="now" style={{ left: `${((now - t0) / span) * 100}%` }}>▲</span>}
      </div>
      {setPinned && pinned.length > 0 && (
        <div id="pinnedTimes" role="group" aria-label="Pinned times">
          {pinned.map((p, i) => (
            <span key={p} className="pt-chip" aria-current={p === t ? "true" : undefined}>
              <button className="pt-go" title={`Go to ${fmtTime(p)}`} onClick={() => setTime(p)}><b>{pinLetter(i)}</b> {pinLabel(p)}</button>
              <button className="pt-x" title={`Unpin ${pinLabel(p)}`} aria-label={`Unpin ${pinLabel(p)}`} onClick={() => setPinned(pinned.filter((x) => x !== p))}>✗</button>
            </span>
          ))}
        </div>
      )}
      {stops.some((k) => k != null) && (
        <div id="stops" role="group" aria-label="Times of day">
          {stops.map((k, i) => (
            <button key={i} className="text" disabled={k == null} aria-pressed={k != null && k === t} onClick={() => k != null && setTime(k)}>{STOP_LABELS[i]}</button>
          ))}
        </div>
      )}
    </div>
  );
}
