// Key times: the few hours of the day worth stopping at (local time), derived from the hourly list.
import { TZ, hourOf } from "./format";

const HOUR = 3600e3;
/** Local hours of day the timeline stops at. */
export const KEY_HOURS = [2, 9, 12, 16, 20] as const;

const day = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

/**
 * One time per key hour per local day, picked from `times` (hourly, ascending) by local clock.
 * If a clock change skips a key hour (spring forward, 02:00 -> 03:00), the first hour after the gap stands in.
 * Falls back to all of `times` if the range holds no key hour at all.
 */
export function keyTimes(times: readonly number[]): number[] {
  const out: number[] = [];
  for (const t of times) {
    const h = hourOf(t);
    const hit = (KEY_HOURS as readonly number[]).includes(h) ||
      KEY_HOURS.some((k) => h > k && hourOf(t - HOUR) < k && day.format(t - HOUR) === day.format(t));
    if (hit) out.push(t);
  }
  return out.length ? out : [...times];
}

/** The key time after (dir 1) or before (dir -1) t, which need not be a key time itself; t if there is none. */
export function stepKey(keys: readonly number[], t: number, dir: 1 | -1): number {
  if (dir > 0) return keys.find((k) => k > t) ?? t;
  for (let i = keys.length - 1; i >= 0; i--) if (keys[i] < t) return keys[i];
  return t;
}

/** The key time closest to t (the earlier on a tie). */
export function nearestKey(keys: readonly number[], t: number): number {
  let best = keys[0] ?? t;
  for (const k of keys) if (Math.abs(k - t) < Math.abs(best - t)) best = k;
  return best;
}

/**
 * The key time for each of KEY_HOURS on t's local day (null where the data has none), in order.
 * A stand-in for a skipped hour (03:00 for 02:00) fills its slot.
 */
export function dayStops(keys: readonly number[], t: number): (number | null)[] {
  const d = day.format(t);
  const same = keys.filter((k) => day.format(k) === d);
  return KEY_HOURS.map((h, i) => {
    const next = KEY_HOURS[i + 1] ?? 24;
    return same.find((k) => hourOf(k) === h || (hourOf(k) > h && hourOf(k) < next && hourOf(k - HOUR) < h)) ?? null;
  });
}

const dayName = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "short" });
const dayFull = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });

export interface DayJump {
  /** "Sat" */
  label: string;
  /** "Saturday, December 19" */
  full: string;
  /** The time to go to: the same local hour on that day; null if the data has none. */
  t: number | null;
  /** Whether `t` (the selected time) falls on that day. */
  pressed: boolean;
}

/** The same local hour a day after (dir 1) or before (dir -1) t, or null if the data has none (a skipped hour as in dayJumps). */
export const dayStep = (times: readonly number[], t: number, dir: 1 | -1): number | null =>
  (Number.isFinite(t) ? dayJumps(times, t, dir > 0 ? t : dayBefore(dayBefore(t)), 1)[0]!.t : null);

/** Some time on the local day before t's. */
const dayBefore = (t: number): number => t - (hourOf(t) + 2) * HOUR;

/**
 * The next `count` local calendar days after the one holding `now`, each with the time that keeps
 * the clock hour of `t`, whatever day `t` is on and whether or not it is a key time. If a clock
 * change skips that hour on the day, the first hour after the gap stands in.
 */
export function dayJumps(times: readonly number[], t: number, now: number, count = 3): DayJump[] {
  const [y, m, d] = day.format(now).split("-").map(Number);
  const h = Number.isFinite(t) ? hourOf(t) : null;
  const selected = Number.isFinite(t) ? day.format(t) : "";
  return Array.from({ length: count }, (_, i) => {
    const noon = Date.UTC(y, m - 1, d + i + 1, 12);
    const iso = new Date(noon).toISOString().slice(0, 10);
    const same = h == null ? [] : times.filter((x) => day.format(x) === iso);
    const hit = same.find((x) => hourOf(x) === h) ?? same.find((x) => hourOf(x) > h! && hourOf(x - HOUR) < h!);
    return { label: dayName.format(noon), full: dayFull.format(noon), t: hit ?? null, pressed: iso === selected };
  });
}
