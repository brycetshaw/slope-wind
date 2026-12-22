// A piecewise-linear time axis for the windgram: the stretches in `slow` (night) get `weight` times
// the width per hour of everything else, so short winter days keep most of the plot.

export interface TimeAxis {
  /** Fraction (0..1) of the axis at time t (clamped to the range). */
  pos: (t: number) => number;
  /** The inverse: time at an axis fraction (clamped). */
  time: (u: number) => number;
}

import { dayStart, hoursOfDay } from "./chart";

/** The local calendar day [midnight, next midnight) shown for a cursor at `current`: the day containing it,
 *  or the nearest day with data (first / last) when it lies outside `times`. DST days are 23 or 25 h long. */
export function dayWindow(times: number[], current: number): [number, number] {
  const c = times.length ? Math.min(times[times.length - 1], Math.max(times[0], current)) : current;
  const t0 = dayStart(c);
  return [t0, hoursOfDay(t0).at(-1)! + 3600e3];
}

/** Time at axis fraction u of a window [t0, t1], extended linearly (at the window's mean rate) beyond 0..1,
 *  so a drag that starts in one day can run on into the neighbouring day. */
export function extendedTime(ax: TimeAxis, t0: number, t1: number, u: number): number {
  return u < 0 ? t0 + u * (t1 - t0) : u > 1 ? t1 + (u - 1) * (t1 - t0) : ax.time(u);
}

export function timeAxis(t0: number, t1: number, slow: [number, number][], weight = 0.3): TimeAxis {
  const span = t1 - t0 || 1;
  // breakpoints: times and cumulative weighted length at each
  const ts = [t0], cum = [0];
  const push = (t: number, w: number) => {
    const last = ts[ts.length - 1];
    if (t <= last) return;
    ts.push(t); cum.push(cum[cum.length - 1] + (t - last) * w);
  };
  for (const [a, b] of slow) {
    const s = Math.max(t0, a), e = Math.min(t1, b);
    if (e <= s) continue;
    push(s, 1); push(e, weight);
  }
  push(t1, 1);
  const total = cum[cum.length - 1] || 1;
  const seg = (arr: number[], v: number) => { // last index i with arr[i] <= v, within 0..len-2
    let lo = 0, hi = arr.length - 2;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (arr[m] <= v) lo = m; else hi = m - 1; }
    return lo;
  };
  if (ts.length < 2) return { pos: (t) => Math.min(1, Math.max(0, (t - t0) / span)), time: (u) => t0 + Math.min(1, Math.max(0, u)) * (t1 - t0) };
  return {
    pos: (t) => {
      const c = Math.min(t1, Math.max(t0, t));
      const i = seg(ts, c);
      return (cum[i] + ((c - ts[i]) / (ts[i + 1] - ts[i])) * (cum[i + 1] - cum[i])) / total;
    },
    time: (u) => {
      const v = Math.min(1, Math.max(0, u)) * total;
      const i = seg(cum, v);
      const dc = cum[i + 1] - cum[i];
      return ts[i] + (dc > 0 ? ((v - cum[i]) / dc) * (ts[i + 1] - ts[i]) : 0);
    },
  };
}
