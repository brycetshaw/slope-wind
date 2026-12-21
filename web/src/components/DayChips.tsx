// Row of day chips above the point charts. Touch picking on a chart stays inside the chosen day
// (the day of the selected time); a chip is the only way to change day, and keeps the hour of day.

import { daysIn, dayStart, fmtDayTick } from "../lib/chart";
import { hourOf } from "../lib/format";

const HOUR = 3600e3;

export function DayChips({ times, current, onPick }: { times: number[]; current: number; onPick: (t: number) => void }) {
  if (!times.length) return null;
  let lo = Infinity, hi = -Infinity;
  for (const t of times) { if (t < lo) lo = t; if (t > hi) hi = t; }
  const cur = dayStart(current);
  return (
    <div className="day-chips" role="group" aria-label="Day">
      {daysIn(lo, hi).map((d) => (
        <button key={d} type="button" className={d === cur ? "on" : ""} aria-pressed={d === cur}
          onClick={() => onPick(Math.min(hi, Math.max(lo, d + hourOf(current) * HOUR)))}>{fmtDayTick(d)}</button>
      ))}
    </div>
  );
}
