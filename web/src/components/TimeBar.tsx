import { useEffect, useMemo, useRef, useState } from "react";
import { HOUR } from "../lib/data";
import { keyTimes, nearestKey, stepKey } from "../lib/keytimes";
import { fmtTick, fmtTime, hourOf, thisHour } from "../lib/format";
import { nights } from "../lib/sun";

interface Props {
  times: number[];
  t: number;
  setTime: (t: number) => void;
  status: string;
  warn: boolean;
  /** Where to reckon sunrise and sunset (the map's centre). */
  sun?: { lat: number; lng: number } | null;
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

export function TimeBar({ times, t, setTime, status, warn, sun = null }: Props) {
  const [playing, setPlaying] = useState(false);
  const ref = useHeightVar("--tb-h");
  const keys = useMemo(() => keyTimes(times), [times]);
  const latest = useRef({ t, keys, setTime });
  latest.current = { t, keys, setTime };
  const [width, setWidth] = useState(0);
  const stopsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = stopsRef.current;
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

  const t0 = times[0] ?? 0, t1 = times[times.length - 1] ?? 0;
  const span = t1 - t0 || 1;
  const now = thisHour();
  // reckoned at a ~0.1° grid so panning the map doesn't recompute it every frame
  const lat = sun ? Math.round(sun.lat * 10) / 10 : null, lng = sun ? Math.round(sun.lng * 10) / 10 : null;
  const x = (v: number) => `${((v - t0) / span) * 100}%`;
  // label a stop only if it clears the previous label by ~38 px
  const labelled = new Set<number>();
  let lastPx = -Infinity;
  for (const k of keys) {
    const px = ((k - t0) / span) * width;
    if (px - lastPx >= 38) { labelled.add(k); lastPx = px; }
  }
  const dark = useMemo(() => (lat != null && lng != null && t1 > t0 ? nights(t0, t1, lat, lng) : []), [lat, lng, t0, t1]);
  return (
    <div id="timebar" ref={ref as React.RefObject<HTMLDivElement>}>
      <div className="tb-row">
        <button id="prev" className="icon" title="Previous key time (←)" aria-label="Previous key time" onClick={() => setTime(stepKey(keys, t, -1))}>‹</button>
        <button id="play" className="icon" title="Play" onClick={() => setPlaying((p) => !p)}>{playing ? "❚❚" : "▶"}</button>
        <button id="next" className="icon" title="Next key time (→)" aria-label="Next key time" onClick={() => setTime(stepKey(keys, t, 1))}>›</button>
        <button id="nowBtn" className="text" title="Jump to now" onClick={() => setTime(now)}>Now</button>
        <div className="tb-label"><b id="timeLabel">{Number.isFinite(t) && times.length ? fmtTime(t) : "–"}</b> <span id="status" className={warn ? "warn" : ""}>{status}</span></div>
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
      <div id="stops" ref={stopsRef} aria-hidden="true">
        {keys.length < times.length && keys.map((k) => (
          <span key={k} style={{ left: x(k) }}>{labelled.has(k) ? String(hourOf(k)).padStart(2, "0") : ""}</span>
        ))}
      </div>
      <div id="ticks" aria-hidden="true">
        {times.filter((x) => hourOf(x) === 0).map((x) => (
          <span key={x} style={{ left: `${((x - t0) / span) * 100}%` }}>{fmtTick(x)}</span>
        ))}
        {times.length > 0 && now >= t0 && now <= t1 && <span className="now" style={{ left: `${((now - t0) / span) * 100}%` }}>▲</span>}
      </div>
    </div>
  );
}
