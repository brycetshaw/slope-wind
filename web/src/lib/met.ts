// Temperature at a slope's real elevation, freezing level, rain vs snow.
//
// The model gives 2 m temperature at its own (smooth) ground height and the
// temperature at 700 hPa (~3000 m). Between those two heights we interpolate
// linearly, which follows the model's own lapse rate, inversions included;
// beyond either end we use a standard 6.5 °C/km.
//
// Rain vs snow uses the temperature at the slope: all snow at or below -0.5 °C,
// all rain at or above +1.5 °C, a mix between. Snow depth uses 10:1 (1 mm of water ~ 1 cm of snow).

import type { MetSeries, PointWx } from "./types";

const LAPSE = 6.5 / 1000; // °C per m
const HOUR = 3600e3;

/** Temperature (°C) at elevation z from the two-point profile. */
export function tempAt(z: number, hgt: number, t2: number, z700: number, t700: number): number {
  const zs = hgt + 2;
  if (z <= zs) return t2 + LAPSE * (zs - z);
  if (z >= z700 || z700 <= zs + 50) return t700 - LAPSE * (z - z700);
  return t2 + ((t700 - t2) * (z - zs)) / (z700 - zs);
}

export interface FreezingLevel {
  z: number;
  /** Freezing at the model ground but above 0 °C higher up. */
  inversion: boolean;
  /** Freezing all the way down, below the model's valley floors. */
  below?: boolean;
}

/** Freezing level (m): the highest height where the profile crosses 0 °C. */
export function freezingLevel(hgt: number, t2: number, z700: number, t700: number): FreezingLevel {
  const zs = hgt + 2;
  if (t700 >= 0) return { z: z700 + t700 / LAPSE, inversion: t2 < 0 };
  if (t2 > 0) return { z: zs + ((z700 - zs) * t2) / (t2 - t700), inversion: false };
  return { z: zs + t2 / LAPSE, inversion: false, below: true };
}

/** Fraction of precipitation falling as snow at temperature t (°C). */
export const snowFraction = (t: number): number => Math.min(1, Math.max(0, (1.5 - t) / 2));

export interface PointWeather {
  times: number[];
  temp: number[];
  fzl: number[];
  inversion: boolean[];
  below: boolean[];
  /** mm/h. */
  rain: number[];
  /** cm/h. */
  snow: number[];
  prate: number[];
  /** Precipitation for the step ending here is missing (not zero). */
  missing: boolean[];
}

/** Per-time weather at a point for one model; elev is the slope's elevation (m). */
export function pointWeather(met: MetSeries, elev: number): PointWeather {
  const out: PointWeather = { times: met.times, temp: [], fzl: [], inversion: [], below: [], rain: [], snow: [], prate: [], missing: [] };
  met.times.forEach((_, i) => {
    const t = tempAt(elev, met.hgt, met.t2[i], met.z700[i], met.t700[i]);
    const f = freezingLevel(met.hgt, met.t2[i], met.z700[i], met.t700[i]);
    const sf = snowFraction(t);
    out.temp.push(t);
    out.fzl.push(f.z);
    out.inversion.push(f.inversion);
    out.below.push(!!f.below);
    out.prate.push(met.prate[i]);
    out.missing.push(met.precipOk?.[i] === false);
    out.rain.push(met.prate[i] * (1 - sf));
    out.snow.push(met.prate[i] * sf); // mm water/h ~ cm snow/h at 10:1
  });
  return out;
}

type Precip = Pick<PointWeather, "times" | "rain" | "snow"> & { missing?: boolean[] };

/**
 * Where the model's steps can be trusted from t0: the end (ms) of the unbroken run of steps starting at t0, or null
 * if t0 itself isn't covered. A step covers (times[i-1], times[i]]. The model must have a time at or before t0; a step
 * is broken if its precipitation is missing or it is a hole. A step longer than an hour is real only as part of the
 * model's own schedule: the run of equal steps it belongs to must not sit between shorter steps on both sides (hourly
 * with hours missing, or 3-hourly with steps missing), so 1 -> 3 -> 6 h schedules and a transition step pass.
 * Known limit: a hole right at the end of the series, after a shorter step, looks like a schedule change.
 */
export function coverEnd(w: { times: number[]; missing?: boolean[] }, t0: number): number | null {
  const { times } = w, n = times.length;
  if (!n || times[0] > t0) return null;
  const step = (i: number) => times[i] - times[i - 1];
  const real = (i: number) => {
    const d = step(i);
    if (d <= HOUR) return true;
    let a = i, b = i;
    while (a > 1 && step(a - 1) === d) a--;
    while (b < n - 1 && step(b + 1) === d) b++;
    const left = a > 1 ? step(a - 1) : Infinity, right = b < n - 1 ? step(b + 1) : Infinity;
    return !(left < d && right < d);
  };
  for (let i = 1; i < n; i++) {
    if (times[i] <= t0) continue;
    if (w.missing?.[i] || !real(i)) return times[i - 1] > t0 ? times[i - 1] : null;
  }
  return times[n - 1];
}

/** Does the model have every step of [t0, t1]? See coverEnd. */
export function covers(w: { times: number[]; missing?: boolean[] }, t0: number, t1: number): boolean {
  const e = coverEnd(w, t0);
  return e != null && e >= t1;
}

/**
 * Totals over [t0, t0 + hours): rain mm and snow cm. Each value is a rate over the
 * model step ending at its time, so a step covers (times[i-1], times[i]]. `covered` is false
 * if the model starts after t0, ends before the window does, or has missing steps inside it:
 * the sum is then partial and must not be shown as a full one.
 */
export function totals(w: Precip, t0: number, hours: number): { rain: number; snow: number; covered: boolean } {
  const t1 = t0 + hours * HOUR, covered = covers(w, t0, t1);
  let rain = 0, snow = 0;
  for (let i = 1; i < w.times.length; i++) {
    // a step over a hole counts only for as long as the shorter step beside it: its rate says nothing of the rest
    const d = w.times[i] - w.times[i - 1];
    const beside = Math.min(d, w.times[i - 1] - (w.times[i - 2] ?? -Infinity), (w.times[i + 1] ?? Infinity) - w.times[i]);
    const from = covered ? w.times[i - 1] : w.times[i] - beside;
    const a = Math.max(from, t0), b = Math.min(w.times[i], t1);
    if (b <= a) continue;
    const h = (b - a) / HOUR;
    rain += w.rain[i] * h;
    snow += w.snow[i] * h;
  }
  return { rain, snow, covered };
}

export type PrecipWindow = ReturnType<typeof totals>;
/** Modelled precipitation around the real current time: the last 24, 48, 72 h and the next 24 h. */
export interface PrecipSummary { past24: PrecipWindow; past48: PrecipWindow; past72: PrecipWindow; next24: PrecipWindow }

export function precipSummary(w: Precip, now: number): PrecipSummary {
  const past = (h: number) => totals(w, now - h * HOUR, h);
  return { past24: past(24), past48: past(48), past72: past(72), next24: totals(w, now, 24) };
}

export const PRECIP_WINDOWS: [keyof PrecipSummary, string][] = [["past24", "last 24 h"], ["past48", "48 h"], ["past72", "72 h"], ["next24", "next 24 h"]];

/** One window across models as a range (never an average); models without full data are left out, and none left reads "not enough data". */
export function windowText(ws: PrecipWindow[]): string {
  const ok = ws.filter((x) => x.covered);
  if (!ok.length) return "not enough data";
  const rng = (xs: number[], f: (x: number) => string) => {
    const lo = Math.min(...xs), hi = Math.max(...xs);
    return f(lo) === f(hi) ? f(lo) : `${f(lo)}–${f(hi)}`;
  };
  const p: string[] = [];
  const sn = ok.map((x) => x.snow), rn = ok.map((x) => x.rain);
  if (Math.max(...sn) >= 0.5) p.push(`${rng(sn, (x) => x.toFixed(x < 10 ? 1 : 0))} cm snow`);
  if (Math.max(...rn) >= 0.5) p.push(`${rng(rn, (x) => x.toFixed(1))} mm rain`);
  return `${p.length ? p.join(", ") : "dry"}${ok.length < ws.length ? ` (${ok.length} of ${ws.length} models)` : ""}`;
}

export interface Accumulation {
  times: number[];
  /** mm water. */
  total: number[];
  rain: number[];
  snow: number[];
}

/**
 * Running precipitation total from t0 on. Starts at 0 at t0 (or the first model time after it);
 * each step's rate covers (times[i-1], times[i]], so the total is exact at each model time.
 * Empty if the model starts after t0; stops at the first missing or missing-hour step.
 */
export function accumulate(w: Precip, t0: number): Accumulation {
  const out: Accumulation = { times: [], total: [], rain: [], snow: [] };
  if (!w.times.length) return out;
  let rain = 0, snow = 0;
  const start = Math.max(t0, w.times[0]);
  if (start > w.times[w.times.length - 1]) return out;
  const end = coverEnd(w, t0);
  if (end == null) return out;
  out.times.push(start); out.total.push(0); out.rain.push(0); out.snow.push(0);
  for (let i = 1; i < w.times.length; i++) {
    if (w.times[i] <= start) continue;
    if (w.times[i] > end) break;
    const h = (w.times[i] - Math.max(w.times[i - 1], start)) / HOUR;
    rain += w.rain[i] * h;
    snow += w.snow[i] * h;
    out.times.push(w.times[i]); out.total.push(rain + snow); out.rain.push(rain); out.snow.push(snow);
  }
  return out;
}

/** Value nearest in time (within maxGap ms), or null. */
export function atTime<T>(times: number[], arr: readonly T[], t: number, maxGap = 3 * HOUR): T | null {
  let best = -1, bd = Infinity;
  for (let i = 0; i < times.length; i++) {
    const d = Math.abs(times[i] - t);
    if (d < bd) { bd = d; best = i; }
  }
  return best >= 0 && bd <= maxGap ? arr[best] ?? null : null;
}

/** Short text lines for weather at a point: [temp, freezing level, (cloud,) next-24 h precipitation]. */
export function weatherText(wx: PointWx | null | undefined): string[] | null {
  if (!wx) return null;
  const fzl = wx.below ? "freezing to the valley floor"
    : `FZL ${Math.round((wx.fzl ?? 0) / 50) * 50} m${wx.inversion ? " (inversion: colder below)" : ""}`;
  const parts = [`${wx.temp.toFixed(0)} °C`, fzl];
  if (wx.cloud != null) {
    const lay = ([["low", wx.clow], ["mid", wx.cmid], ["high", wx.chigh]] as const).filter(([, v]) => v != null);
    parts.push(`cloud ${Math.round(wx.cloud)}%${lay.length ? ` (${lay.map(([k, v]) => `${k} ${Math.round(v!)}`).join(", ")})` : ""}`);
  }
  const p: string[] = [];
  if (wx.snow24 >= 0.5) p.push(`${wx.snow24.toFixed(wx.snow24 < 10 ? 1 : 0)} cm snow`);
  if (wx.rain24 >= 0.5) p.push(`${wx.rain24.toFixed(1)} mm rain`);
  // a sum over part of the window can only say that at least this much fell, never that it was dry
  parts.push(`next 24 h: ${wx.covered ? (p.length ? p.join(", ") : "dry") : p.length ? `at least ${p.join(", ")}` : "not enough data"}`);
  return parts;
}

/** The models' weather as ranges (never an average): "−9 to −6 °C", "FZL 1,200–1,500 m", … */
export function weatherRange(wxs: PointWx[]): string[] | null {
  if (!wxs.length) return null;
  const rng = (xs: number[], f: (x: number) => string, unit: string) => {
    const lo = Math.min(...xs), hi = Math.max(...xs);
    return f(lo) === f(hi) ? `${f(lo)}${unit}` : `${f(lo)} to ${f(hi)}${unit}`;
  };
  const parts = [rng(wxs.map((w) => w.temp), (x) => x.toFixed(0), " °C")];
  const valley = wxs.filter((w) => w.below).length;
  const fz = wxs.filter((w) => !w.below && w.fzl != null).map((w) => w.fzl!);
  if (fz.length) parts.push(`FZL ${rng(fz, (x) => String(Math.round(x / 50) * 50), " m")}${valley ? ` (${valley} model${valley > 1 ? "s" : ""}: to the valley floor)` : ""}`);
  else if (valley) parts.push("freezing to the valley floor");
  const cl = wxs.filter((w) => w.cloud != null).map((w) => w.cloud!);
  if (cl.length) parts.push(`cloud ${rng(cl, (x) => String(Math.round(x)), "%")}`);
  // only models with the whole 24 h: a partial sum must not read as a full one
  const ok = wxs.filter((w) => w.covered);
  const sn = ok.map((w) => w.snow24), rn = ok.map((w) => w.rain24);
  const p: string[] = [];
  if (sn.length && Math.max(...sn) >= 0.5) p.push(`${rng(sn, (x) => x.toFixed(x < 10 ? 1 : 0), " cm snow")}`);
  if (rn.length && Math.max(...rn) >= 0.5) p.push(`${rng(rn, (x) => x.toFixed(1), " mm rain")}`);
  parts.push(`24 h after selected time: ${!ok.length ? "not enough data" : p.length ? p.join(", ") : "dry"}${ok.length && ok.length < wxs.length ? ` (${ok.length} of ${wxs.length} models)` : ""}`);
  return parts;
}
