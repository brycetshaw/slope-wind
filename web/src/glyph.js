// The slope cursor: one icon that shows the terrain and the wind together.
//
//   brown wedge  = fall line: points downhill (the aspect), longer = steeper
//   arrow        = where the wind is blowing, longer = stronger;
//                  red if it blows up the slope, blue if down, gold on flat ground
//
// Drawn north-up, then turned by the map's bearing so it stays true when the map rotates.

import { compass } from "./data.js";

const NS = "http://www.w3.org/2000/svg";
const S = 72, C = S / 2;

function el(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
}

const dir = (deg) => [Math.sin((deg * Math.PI) / 180), -Math.cos((deg * Math.PI) / 180)];

/**
 * info: {slope, aspect (deg, downhill), flat (bool), wind: {speed, from, up, cross} | null}
 * mapBearing: map rotation in degrees.
 */
export function glyphSvg(info, mapBearing = 0, size = S) {
  const svg = el("svg", { viewBox: `0 0 ${S} ${S}`, width: size, height: size, class: "glyph", "aria-hidden": "true" });
  el("circle", { cx: C, cy: C, r: 26, fill: "rgba(255,255,255,.82)", stroke: "#1b1b1b", "stroke-width": 1.5 }, svg);
  // north tick
  const [nx, ny] = dir(-mapBearing);
  el("line", { x1: C + nx * 22, y1: C + ny * 22, x2: C + nx * 26, y2: C + ny * 26, stroke: "#1b1b1b", "stroke-width": 2 }, svg);

  if (!info.flat) {
    // fall-line wedge, apex downhill
    const [dx, dy] = dir(info.aspect - mapBearing);
    const len = 9 + 15 * Math.min(info.slope, 45) / 45;
    const px = -dy, py = dx; // perpendicular
    el("path", {
      d: `M${C + dx * len},${C + dy * len} L${C + px * 6},${C + py * 6} L${C - px * 6},${C - py * 6} Z`,
      fill: "#7a4a22", stroke: "#fff", "stroke-width": 1, "stroke-linejoin": "round",
    }, svg);
  } else {
    el("circle", { cx: C, cy: C, r: 5, fill: "#7a4a22", stroke: "#fff", "stroke-width": 1 }, svg);
  }

  const w = info.wind;
  if (w && w.speed > 0.5) {
    const to = (w.from + 180) % 360;
    const [dx, dy] = dir(to - mapBearing);
    const len = 10 + 22 * Math.min(w.speed, 60) / 60;
    const color = info.flat ? "#e0a400" : w.up >= 0 ? "#d73027" : "#2166c4";
    const hx = C + dx * len / 2 + dx * 4, hy = C + dy * len / 2 + dy * 4;
    const tx = C - dx * len / 2, ty = C - dy * len / 2;
    const px = -dy, py = dx;
    el("line", { x1: tx, y1: ty, x2: hx - dx * 6, y2: hy - dy * 6, stroke: "#fff", "stroke-width": 6.5, "stroke-linecap": "round" }, svg);
    el("line", { x1: tx, y1: ty, x2: hx - dx * 6, y2: hy - dy * 6, stroke: color, "stroke-width": 3.5, "stroke-linecap": "round" }, svg);
    el("path", {
      d: `M${hx},${hy} L${hx - dx * 10 + px * 6},${hy - dy * 10 + py * 6} L${hx - dx * 10 - px * 6},${hy - dy * 10 - py * 6} Z`,
      fill: color, stroke: "#fff", "stroke-width": 1.2, "stroke-linejoin": "round",
    }, svg);
  }
  return svg;
}

/** Text lines for the cursor / pin label. */
export function glyphText(info) {
  const lines = [];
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
  return lines;
}

/** A map-marker element: glyph centred on the point, label underneath. */
export function glyphMarkerEl(className, title) {
  const root = document.createElement("div");
  root.className = `glyph-marker ${className}`;
  const icon = document.createElement("div");
  icon.className = "glyph-icon";
  const label = document.createElement("div");
  label.className = "glyph-label";
  root.append(icon, label);
  root.update = (info, bearing, name) => {
    icon.replaceChildren(glyphSvg(info, bearing));
    label.replaceChildren();
    if (name ?? title) {
      const b = document.createElement("b");
      b.textContent = name ?? title;
      label.appendChild(b);
    }
    for (const line of glyphText(info)) {
      const d = document.createElement("div");
      d.textContent = line;
      label.appendChild(d);
    }
  };
  return root;
}
