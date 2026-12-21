// Geometry and wording for the slope diagram: a plan view, north up, of the slope's fall line and the wind on it.

import { beaufort, beaufortName } from "./beaufort";
import { offUpslope } from "./slopecolor";

/** Screen offset (x right, y down; north up) of a step of length len heading towards a compass bearing. */
export function bearingVec(bearing: number, len: number): [number, number] {
  const r = (bearing * Math.PI) / 180;
  return [Math.sin(r) * len, -Math.cos(r) * len];
}

/** Where the wind blows to (it is reported by where it comes from). */
export const windToward = (from: number): number => (from + 180) % 360;

/** "Fresh breeze (5)". */
export const bftLabel = (kmh: number): string => `${beaufortName(kmh)} (${beaufort(kmh)})`;

/** One plain line for how the wind meets the slope, e.g. "Wind blowing up the slope". */
export function slopeCaption(up: number, cross: number, speed: number, slope: number): string {
  if (speed < 1) return "Calm";
  const off = offUpslope(up, speed, slope);
  if (off <= 30) return "Wind blowing up the slope";
  if (off >= 150) return "Wind blowing down the slope";
  const side = cross >= 0 ? "left" : "right";
  if (off < 60) return `Wind blowing up and across the slope, from your ${side}`;
  if (off > 120) return `Wind blowing down and across the slope, from your ${side}`;
  return `Wind blowing across the slope, from your ${side}`;
}

/** Uphill and cross parts of a wind (from, km/h) on a slope facing `aspect` (downhill bearing). + cross = from your left facing uphill. */
export function relToSlope(from: number, speed: number, aspect: number): { up: number; cross: number } {
  const r = ((from - aspect) * Math.PI) / 180;
  return { up: speed * Math.cos(r), cross: speed * Math.sin(r) };
}
