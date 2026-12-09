import { useEffect, useMemo, useRef, useState } from "react";
import { HOUR } from "../lib/data";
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
  const latest = useRef({ t, times, setTime });
  latest.current = { t, times, setTime };

  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      const { t, times, setTime } = latest.current;
      setTime(t >= times[times.length - 1] ? times[0] : t + HOUR);
    }, 700);
    return () => clearInterval(id);
  }, [playing]);

  const t0 = times[0] ?? 0, t1 = times[times.length - 1] ?? 0;
  const span = t1 - t0 || 1;
  const now = thisHour();
  // reckoned at a ~0.1° grid so panning the map doesn't recompute it every frame
  const lat = sun ? Math.round(sun.lat * 10) / 10 : null, lng = sun ? Math.round(sun.lng * 10) / 10 : null;
  const dark = useMemo(() => (lat != null && lng != null && t1 > t0 ? nights(t0, t1, lat, lng) : []), [lat, lng, t0, t1]);
  return (
    <div id="timebar" ref={ref as React.RefObject<HTMLDivElement>}>
      <div className="tb-row">
        <button id="prev" className="icon" title="Previous hour (←)" onClick={() => setTime(t - HOUR)}>‹</button>
        <button id="play" className="icon" title="Play" onClick={() => setPlaying((p) => !p)}>{playing ? "❚❚" : "▶"}</button>
        <button id="next" className="icon" title="Next hour (→)" onClick={() => setTime(t + HOUR)}>›</button>
        <button id="nowBtn" className="text" title="Jump to now" onClick={() => setTime(now)}>Now</button>
        <div className="tb-label"><b id="timeLabel">{Number.isFinite(t) && times.length ? fmtTime(t) : "–"}</b> <span id="status" className={warn ? "warn" : ""}>{status}</span></div>
      </div>
      <input type="range" id="time" min={0} max={Math.max(1, times.length - 1)} step={1} aria-label="Forecast time"
        value={times.length && Number.isFinite(t) ? Math.round((t - t0) / HOUR) : 0}
        onChange={(e) => setTime(t0 + +e.target.value * HOUR)} />
      {/* day (light) and night (dark), sunset to sunrise at the map's centre */}
      <div id="nights" aria-hidden="true" title="Night: sunset to sunrise">
        {dark.map(([a, b]) => <span key={a} style={{ left: `${((a - t0) / span) * 100}%`, width: `${((b - a) / span) * 100}%` }} />)}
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
