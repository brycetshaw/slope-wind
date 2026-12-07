// Temperature at a slope's real elevation, freezing level, rain vs snow.
//
// The model gives 2 m temperature at its own (smooth) ground height and the
// temperature at 700 hPa (~3000 m). Between those two heights we interpolate
// linearly, which follows the model's own lapse rate, inversions included;
// beyond either end we use a standard 6.5 °C/km.
//
// Rain vs snow uses the temperature at the slope: all snow at or below -0.5 °C,
// all rain at or above +1.5 °C, a mix between. Snow depth uses 10:1 (1 mm of water ~ 1 cm of snow).

const LAPSE = 6.5 / 1000; // °C per m

/** Temperature (°C) at elevation z from the two-point profile. */
export function tempAt(z, hgt, t2, z700, t700) {
  const zs = hgt + 2;
  if (z <= zs) return t2 + LAPSE * (zs - z);
  if (z >= z700 || z700 <= zs + 50) return t700 - LAPSE * (z - z700);
  return t2 + ((t700 - t2) * (z - zs)) / (z700 - zs);
}

/**
 * Freezing level (m): the highest height where the profile crosses 0 °C.
 * {z, inversion}: inversion = freezing at the model ground but above 0 °C higher up.
 */
export function freezingLevel(hgt, t2, z700, t700) {
  const zs = hgt + 2;
  if (t700 >= 0) return { z: z700 + t700 / LAPSE, inversion: t2 < 0 };
  if (t2 > 0) return { z: zs + ((z700 - zs) * t2) / (t2 - t700), inversion: false };
  return { z: zs + t2 / LAPSE, inversion: false, below: true }; // below the model's valley floors
}

/** Fraction of precipitation falling as snow at temperature t (°C). */
export const snowFraction = (t) => Math.min(1, Math.max(0, (1.5 - t) / 2));

/**
 * Per-time weather at a point for one model.
 * met: from metSeriesAt; elev: the slope's elevation (m).
 * Returns {times, temp, fzl, inversion, rain (mm/h), snow (cm/h)}.
 */
export function pointWeather(met, elev) {
  const out = { times: met.times, temp: [], fzl: [], inversion: [], below: [], rain: [], snow: [], prate: [] };
  met.times.forEach((_, i) => {
    const t = tempAt(elev, met.hgt, met.t2[i], met.z700[i], met.t700[i]);
    const f = freezingLevel(met.hgt, met.t2[i], met.z700[i], met.t700[i]);
    const sf = snowFraction(t);
    out.temp.push(t);
    out.fzl.push(f.z);
    out.inversion.push(f.inversion);
    out.below.push(!!f.below);
    out.prate.push(met.prate[i]);
    out.rain.push(met.prate[i] * (1 - sf));
    out.snow.push(met.prate[i] * sf); // mm water/h ~ cm snow/h at 10:1
  });
  return out;
}

/**
 * Totals over [t0, t0 + hours): rain mm and snow cm. Each value is a rate over the
 * model step ending at its time, so a step covers (times[i-1], times[i]].
 */
export function totals(w, t0, hours) {
  const t1 = t0 + hours * 3600e3;
  let rain = 0, snow = 0;
  for (let i = 1; i < w.times.length; i++) {
    const a = Math.max(w.times[i - 1], t0), b = Math.min(w.times[i], t1);
    if (b <= a) continue;
    const h = (b - a) / 3600e3;
    rain += w.rain[i] * h;
    snow += w.snow[i] * h;
  }
  return { rain, snow, covered: w.times.length > 0 && w.times[w.times.length - 1] >= t1 };
}

/**
 * Running precipitation total from t0 on: {times, total (mm water), rain (mm), snow (cm)}.
 * Starts at 0 at t0 (or the first model time after it); each step's rate covers
 * (times[i-1], times[i]], so the total is exact at each model time and linear between.
 */
export function accumulate(w, t0) {
  const out = { times: [], total: [], rain: [], snow: [] };
  if (!w.times.length) return out;
  let rain = 0, snow = 0;
  const start = Math.max(t0, w.times[0]);
  if (start > w.times[w.times.length - 1]) return out;
  out.times.push(start); out.total.push(0); out.rain.push(0); out.snow.push(0);
  for (let i = 1; i < w.times.length; i++) {
    if (w.times[i] <= start) continue;
    const h = (w.times[i] - Math.max(w.times[i - 1], start)) / 3600e3;
    rain += w.rain[i] * h;
    snow += w.snow[i] * h;
    out.times.push(w.times[i]); out.total.push(rain + snow); out.rain.push(rain); out.snow.push(snow);
  }
  return out;
}

/** Value nearest in time (within maxGap ms), or null. */
export function atTime(times, arr, t, maxGap = 3 * 3600e3) {
  let best = -1, bd = Infinity;
  for (let i = 0; i < times.length; i++) {
    const d = Math.abs(times[i] - t);
    if (d < bd) { bd = d; best = i; }
  }
  return best >= 0 && bd <= maxGap ? arr[best] : null;
}

/** Short text lines for weather at a point: [temp, freezing level, next-24 h precipitation]. */
export function weatherText(wx) {
  if (!wx) return null;
  const fzl = wx.below ? "freezing to the valley floor"
    : `FZL ${Math.round(wx.fzl / 50) * 50} m${wx.inversion ? " (inversion: colder below)" : ""}`;
  const parts = [`${wx.temp.toFixed(0)} °C`, fzl];
  if (wx.cloud != null) {
    const lay = [["low", wx.clow], ["mid", wx.cmid], ["high", wx.chigh]].filter(([, v]) => v != null);
    parts.push(`cloud ${Math.round(wx.cloud)}%${lay.length ? ` (${lay.map(([k, v]) => `${k} ${Math.round(v)}`).join(", ")})` : ""}`);
  }
  const p = [];
  if (wx.snow24 >= 0.5) p.push(`${wx.snow24.toFixed(wx.snow24 < 10 ? 1 : 0)} cm snow`);
  if (wx.rain24 >= 0.5) p.push(`${wx.rain24.toFixed(1)} mm rain`);
  parts.push(`next 24 h: ${p.length ? p.join(", ") : "dry"}${wx.covered ? "" : " (forecast ends sooner)"}`);
  return parts;
}

