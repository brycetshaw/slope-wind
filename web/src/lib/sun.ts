// Day and night for the time axes: the sun's altitude from NOAA's simplified solar position
// (good to about a minute here), and the stretches of a time range when the sun is down.

const RAD = Math.PI / 180;
const DAY = 86400e3;
/** Sunrise/sunset: the sun's centre 0.833° below the horizon (refraction plus its radius). */
export const SUNSET_ALT = -0.833;
/** Civil twilight ends with the sun 6° down. */
export const CIVIL_ALT = -6;

/** The sun's altitude above the horizon, degrees, at time t (ms) and lat/lng (degrees). */
export function sunAltitude(t: number, lat: number, lng: number): number {
  const d = t / DAY + 2440587.5 - 2451545.0; // days since J2000
  const g = (357.529 + 0.98560028 * d) * RAD; // mean anomaly
  const q = 280.459 + 0.98564736 * d; // mean longitude
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD; // ecliptic longitude
  const e = (23.439 - 0.00000036 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24; // hours
  const ha = (gmst * 15 + lng) * RAD - ra; // hour angle
  const la = lat * RAD;
  return Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha)) / RAD;
}

/**
 * The stretches of [t0, t1] with the sun below `alt` degrees, as [start, end] ms pairs. Found on a
 * 10-minute grid, then refined by bisection to the minute.
 */
export function nights(t0: number, t1: number, lat: number, lng: number, alt = SUNSET_ALT): [number, number][] {
  if (!(t1 > t0)) return [];
  const STEP = 10 * 60e3;
  const below = (t: number) => sunAltitude(t, lat, lng) < alt;
  const edge = (a: number, b: number) => { // a and b on either side of the crossing
    const ba = below(a);
    while (b - a > 60e3) { const m = (a + b) / 2; if (below(m) === ba) a = m; else b = m; }
    return Math.round((a + b) / 2);
  };
  const out: [number, number][] = [];
  let start: number | null = below(t0) ? t0 : null;
  let prev = t0;
  for (let t = Math.min(t0 + STEP, t1); ; t = Math.min(t + STEP, t1)) {
    const b = below(t);
    if (b && start == null) start = edge(prev, t);
    else if (!b && start != null) { out.push([start, edge(prev, t)]); start = null; }
    prev = t;
    if (t >= t1) break;
  }
  if (start != null) out.push([start, t1]);
  return out;
}
