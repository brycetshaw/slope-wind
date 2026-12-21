// Beaufort dot rail for map pins: 10 dots on an arc under the glyph ring (mockup 4C).
// Dots 1..n are solid where n = the Beaufort number of the forecast speed (10+ = all solid).

import { BEAUFORT_COLOR, beaufort } from "./beaufort";

export const RAIL_DOTS = 10;
/** Compass angles of the first and last dot: lower-left round the bottom to lower-right. */
const FROM = 238, TO = 122;

export interface RailDot { x: number; y: number; on: boolean }

/** Dot centres on a circle of `radius` around (cx, cy), left to right along the bottom. */
export function railDots(force: number, cx: number, cy: number, radius: number): RailDot[] {
  return Array.from({ length: RAIL_DOTS }, (_, i) => {
    const a = ((FROM - i * ((FROM - TO) / (RAIL_DOTS - 1))) * Math.PI) / 180;
    return { x: cx + Math.sin(a) * radius, y: cy - Math.cos(a) * radius, on: i < force };
  });
}

/** Colour of the solid dots for a speed in km/h. */
export const railColor = (kmh: number): string => BEAUFORT_COLOR[Math.min(beaufort(kmh), 12)]!;
