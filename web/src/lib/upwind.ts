// How steep a slope you can kite up with the wind blowing down it at you, defined once for the kite filter:
// the map's shader (upwindGlsl) uses the same relation. public/how/course.js, a plain file outside the bundle,
// carries a copy; the spec checks it.
//
// Each metre climbed costs lift (weight x sin slope) and air drag (grows with wind squared). What the kite can
// pull is fixed, and at the filter's maximum wind drag uses all of it. So, with v the wind down the slope:
//
//   v >= v0:  sin(steepest) = sin(deg0) * (vmax^2 - v^2) / (vmax^2 - v0^2), and only flats from vmax up
//   v <  v0:  sin(steepest) = sin(slmax) - (sin(slmax) - sin(deg0)) * (v / v0)^2
//
// A curve through two known points (deg0 against v0, flats at vmax), not a full kite model.

/** The default known point: straight up a 15 degree slope against 25 km/h. */
export const UPWIND_DEG = 15, UPWIND_KMH = 25;

/** The relation's inputs, made safe: sin(steepest) at v0 (0 = rule off), v0, vmax, sin(steepest) in no wind. */
export type UpwindLimits = [sin0: number, v0: number, vmax: number, sinMax: number];

/**
 * The limits from the settings: deg0 against v0 km/h, the filter's maximum wind and maximum slope. deg0 = 0 turns
 * the rule off; deg0 above the maximum slope counts as that slope, so the filter's maximum always holds.
 */
export function upwindLimits(deg0: number, v0: number, vmax: number, slmax: number): UpwindLimits {
  const sin = (deg: number) => Math.sin((Math.min(90, Math.max(0, deg)) * Math.PI) / 180);
  return [sin(Math.min(deg0, slmax)), Math.max(0, v0), vmax, sin(slmax)];
}

/**
 * The sine of the steepest slope that passes with v km/h (>= 0) blowing down it; -1 with the rule off. The order of
 * the checks keeps every division safe: v0 = 0 never reaches the last line, v0 >= vmax never the one before.
 */
export function upwindSin(v: number, [sin0, v0, vmax, sinMax]: UpwindLimits): number {
  if (sin0 <= 0) return -1;
  if (v >= vmax) return 0;
  if (v >= v0) return (sin0 * (vmax * vmax - v * v)) / (vmax * vmax - v0 * v0);
  return sinMax - (sinMax - sin0) * (v / v0) * (v / v0);
}

/** The same function for the layer's shader; lim = upwindLimits(). */
export const upwindGlsl = (): string => `float upwindSin(float v, vec4 lim) {
  if (lim.x <= 0.0) return -1.0;
  if (v >= lim.z) return 0.0;
  if (v >= lim.y) return lim.x * (lim.z * lim.z - v * v) / (lim.z * lim.z - lim.y * lim.y);
  return lim.w - (lim.w - lim.x) * (v / lim.y) * (v / lim.y);
}`;
