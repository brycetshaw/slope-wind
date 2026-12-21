// Row of day chips above the point charts. Touch picking on a chart stays inside the chosen day
// (the day of the selected time); a chip is the only way to change day, and keeps the hour of day.

import { useEffect, useRef } from "react";
import { daysIn, dayStart, fmtDayTick, hoursOfDay } from "../lib/chart";
import { hourOf } from "../lib/format";

export function DayChips({ times, current, onPick }: { times: number[]; current: number; onPick: (t: number) => void }) {
  let lo = Infinity, hi = -Infinity;
  for (const t of times) { if (t < lo) lo = t; if (t > hi) hi = t; }
  const cur = dayStart(current);
  const on = useRef<HTMLButtonElement>(null);
  useEffect(() => { on.current?.scrollIntoView?.({ inline: "nearest", block: "nearest" }); }, [cur]);
  // same hour of day on day d (the first hour after it if that hour was skipped), within the data
  const target = (d: number) => {
    const hs = hoursOfDay(d), h = hourOf(current);
    const t = hs.find((x) => hourOf(x) >= h) ?? hs[hs.length - 1];
    return Math.min(hi, Math.max(lo, t));
  };
  if (!times.length) return null;
  return (
    <div className="day-chips" role="group" aria-label="Day">
      {daysIn(lo, hi).map((d) => (
        <button key={d} ref={d === cur ? on : undefined} type="button" className={d === cur ? "on" : ""} aria-pressed={d === cur}
          onClick={() => onPick(target(d))}>{fmtDayTick(d)}</button>
      ))}
    </div>
  );
}
