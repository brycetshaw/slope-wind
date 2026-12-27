// The slope cursor: one icon that shows the terrain and the wind together.
//
//   brown pointer on the rim = fall line: points downhill (the aspect), bigger = steeper
//   arrow        = where the wind is blowing, longer = stronger;
//                  coloured like the map (lib/slopecolor.ts): green up the slope or on flat ground,
//                  red across it, blue down it, darker = stronger
//
// Drawn north-up, then turned by the map's bearing so it stays true when the map rotates.
// Geometry here; components/Glyph.tsx draws it.

import { aspectOf, compass } from "./data";
import { weatherText } from "./met";
import { arrowColor, offUpslope } from "./slopecolor";
import { gustsText, type SpotVerdict } from "./spotsummary";
import type { GlyphInfo, PointWx, SlopeWind, Terrain } from "./types";
import { speedText } from "./units";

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

/** The wind speeds where the map's colour starts and is full: the kite filter's minimum and "Full colour at". */
export type WindRange = readonly [min: number, full: number];

/** `range` defaults to the app's default settings. */
export function glyphShapes(info: Pick<CardInfo, "slope" | "flat" | "aspect" | "wind">, mapBearing = 0, range: WindRange = [15, 40]): GlyphShapes {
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
    const color = arrowColor(info.flat ? 0 : offUpslope(w.up, w.speed, info.slope), w.speed, ...range);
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

/** A pin's card, or the marker of an opened point. `answer` is the spot view's (lib/spotsummary spotVerdict, the middle
 * of all models; its wind is `wind`): undefined while loading, null without data. `failed`: the forecast, or part of
 * it, couldn't be read. */
export interface CardInfo extends Omit<GlyphInfo, "wind"> {
  wind: Pick<SlopeWind, "from" | "speed" | "up" | "cross"> | null;
  answer: SpotVerdict | null | undefined;
  failed: boolean;
}

export function cardInfo(t: Terrain | null, flatDeg: number, answer: SpotVerdict | null | undefined, wx: PointWx | null, failed: boolean): CardInfo {
  return {
    slope: t?.slope ?? 0, elev: t?.elev ?? 0, flat: !t || t.slope < flatDeg, aspect: t ? aspectOf(t) : 0, wx, answer, failed,
    wind: answer ? { from: answer.from, speed: answer.speed, up: answer.up ?? 0, cross: answer.cross ?? 0 } : null,
  };
}

/** Text lines for the cursor / pin label. */
export function glyphText(info: CardInfo): string[] {
  const lines: string[] = [];
  const w = info.wind;
  const from = w ? `from ${compass(w.from)} · ` : "";
  const a = info.answer;
  if (!a) lines.push(info.failed ? "couldn’t load" : a === undefined ? "loading…" : "no wind data");
  else {
    lines.push(`${a.word} · ${speedText(a.speed)}`);
    lines.push(`${gustsText(a) ?? "gusts not known"}${a.gusty ? ` · ${a.gusty.toLowerCase()}` : ""}`);
  }
  if (info.flat) {
    lines.push(`${from}flat · ${Math.round(info.elev)} m`);
  } else {
    lines.push(`${from}${Math.round(info.slope)}° ${compass(info.aspect)}-facing`);
  }
  if (a?.split) lines.push(a.split);
  if (a) lines.push(`wind: middle of all models${info.failed ? " · data missing" : ""}`);
  const wx = weatherText(info.wx);
  // NB: with cloud data wx[2] is the cloud line, not the 24 h precipitation (behaviour kept from v0.7.0)
  if (wx) lines.push(`${wx[0]} · ${wx[2].replace("next 24 h: ", "24 h: ")}`);
  return lines;
}
