// The slope cursor: one icon that shows the terrain and the wind together.
//
//   brown pointer on the rim = fall line: points downhill (the aspect), bigger = steeper
//   arrow        = where the wind is blowing, longer = stronger;
//                  red if it blows up the slope, blue if down, gold on flat ground
//
// Drawn north-up, then turned by the map's bearing so it stays true when the map rotates.
// Geometry here; components/Glyph.tsx draws it.

import { compass } from "./data";
import { weatherText } from "./met";
import type { GlyphInfo } from "./types";

export const GLYPH_SIZE = 72;
const C = GLYPH_SIZE / 2;
/** Ring radius. */
export const RING = 22;

/** Pin arrow length: 10 to 28 px over 0-60 km/h, then on to 36 px at 120 (head tip reaches the ring), flat above. */
export const arrowLen = (speed: number): number =>
  speed <= 60 ? 10 + (18 * speed) / 60 : 28 + (8 * (Math.min(speed, 120) - 60)) / 60;

/** Screen unit vector for a compass direction (y down). */
export const dirVec = (deg: number): [number, number] => [Math.sin((deg * Math.PI) / 180), -Math.cos((deg * Math.PI) / 180)];

export interface GlyphShapes {
  north: { x1: number; y1: number; x2: number; y2: number };
  /** Fall-line pointer path, or null on flat ground. */
  fall: string | null;
  arrow: { line: { x1: number; y1: number; x2: number; y2: number }; head: string; color: string } | null;
}

export const UP_COLOR = "#d73027";
export const DOWN_COLOR = "#2166c4";
export const FLAT_COLOR = "#e0a400";

export function glyphShapes(info: GlyphInfo, mapBearing = 0): GlyphShapes {
  const [nx, ny] = dirVec(-mapBearing);
  const north = { x1: C + nx * (RING - 4), y1: C + ny * (RING - 4), x2: C + nx * RING, y2: C + ny * RING };
  let fall: string | null = null;
  if (!info.flat) {
    // fall-line pointer on the rim, aimed downhill; bigger = steeper
    const [dx, dy] = dirVec(info.aspect - mapBearing);
    const k = Math.min(info.slope, 45) / 45;
    const out = RING + 5 + 8 * k, half = 5 + 4 * k;
    const px = -dy, py = dx;
    fall = `M${C + dx * out},${C + dy * out} L${C + dx * (RING - 3) + px * half},${C + dy * (RING - 3) + py * half} `
      + `L${C + dx * (RING - 3) - px * half},${C + dy * (RING - 3) - py * half} Z`;
  }
  let arrow: GlyphShapes["arrow"] = null;
  const w = info.wind;
  if (w && w.speed > 0.5) {
    const [dx, dy] = dirVec((w.from + 180) % 360 - mapBearing);
    const len = arrowLen(w.speed);
    const color = info.flat ? FLAT_COLOR : w.up >= 0 ? UP_COLOR : DOWN_COLOR;
    const hx = C + (dx * len) / 2 + dx * 4, hy = C + (dy * len) / 2 + dy * 4;
    const px = -dy, py = dx;
    arrow = {
      line: { x1: C - (dx * len) / 2, y1: C - (dy * len) / 2, x2: hx - dx * 6, y2: hy - dy * 6 },
      head: `M${hx},${hy} L${hx - dx * 10 + px * 6},${hy - dy * 10 + py * 6} L${hx - dx * 10 - px * 6},${hy - dy * 10 - py * 6} Z`,
      color,
    };
  }
  return { north, fall, arrow };
}

/** Text lines for the cursor / pin label. */
export function glyphText(info: GlyphInfo): string[] {
  const lines: string[] = [];
  const w = info.wind;
  lines.push(w ? `${Math.round(w.speed)} km/h from ${compass(w.from)}` : "no wind data");
  if (info.flat) {
    lines.push(`flat ground · ${Math.round(info.elev)} m`);
  } else {
    const parts = [`${Math.round(info.slope)}° ${compass(info.aspect)}-facing`];
    if (w) {
      parts.push(`${w.up >= 0 ? "↑+" : "↓−"}${Math.abs(Math.round(w.up))}`);
      parts.push(`⇄${Math.abs(Math.round(w.cross))} ${w.cross >= 0 ? "L" : "R"}`);
    }
    lines.push(parts.join(" · "));
  }
  const wx = weatherText(info.wx);
  // NB: with cloud data wx[2] is the cloud line, not the 24 h precipitation (behaviour kept from v0.7.0)
  if (wx) lines.push(`${wx[0]} · ${wx[2].replace("next 24 h: ", "24 h: ")}`);
  return lines;
}
