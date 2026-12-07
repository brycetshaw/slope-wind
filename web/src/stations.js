// Observed wind at Avalanche Canada's weather stations (Parks Canada, BC MoTI, Kananaskis Country)
// and Environment Canada's MSC stations (hourly).
// Data: data/stations.json, written by the ingest every 30 min (see ingest/slopewind/stations.py).
//
// Each station is a small square marker (square = measured, round = model) with an arrow
// showing where the wind blows to and the average speed. For times after the last report
// it shows the latest report, faded, with its age.

import { compass } from "./data.js";

const HOUR = 3600e3;

export async function loadStations() {
  const r = await fetch("data/stations.json", { cache: "no-cache" });
  if (!r.ok) throw new Error(`stations ${r.status}`);
  return r.json();
}

/** The report for time t: {i, stale (ms after the report, if t is past the last one)} or null. */
export function obsAt(st, t) {
  const n = st.times.length;
  if (!n) return null;
  let lo = 0, hi = n - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (st.times[m] < t) lo = m + 1; else hi = m; }
  const has = (i) => st.spd[i] != null || st.temp?.[i] != null || st.hs?.[i] != null;
  let best = -1, bd = Infinity;
  for (const i of [lo - 1, lo]) {
    if (i < 0 || i >= n || !has(i)) continue;
    const d = Math.abs(st.times[i] - t);
    if (d < bd) { bd = d; best = i; }
  }
  if (best >= 0 && bd <= 1.5 * HOUR) return { i: best, stale: 0 };
  if (t > st.times[n - 1]) {
    for (let i = n - 1; i >= 0 && i >= n - 12; i--) if (has(i)) return { i, stale: t - st.times[i] };
  }
  return null;
}

/** "17 km/h SW, gust 37": average and gust as separate numbers, not a range. */
export function fmtObsWind(spd, dir, gust) {
  if (spd == null) return null;
  return `${Math.round(spd)} km/h${dir != null ? ` ${compass(dir)}` : ""}${gust != null ? `, gust ${Math.round(gust)}` : ""}`;
}

const NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
}

/** Marker element; call el.update(station, t, bearing). */
export function stationMarkerEl(st, onClick) {
  const root = document.createElement("div");
  root.className = "station-marker";
  root.title = `${st.name} (${st.elev} m) · ${st.network} weather station`;
  const icon = document.createElement("div");
  icon.className = "station-icon";
  const label = document.createElement("div");
  label.className = "station-label";
  root.append(icon, label);
  root.addEventListener("click", (e) => { e.stopPropagation(); onClick(st); });
  root.update = (t, bearing) => {
    const o = obsAt(st, t);
    root.classList.toggle("stale", !!o?.stale);
    root.classList.toggle("none", !o);
    const svg = svgEl("svg", { viewBox: "0 0 36 36", width: 36, height: 36, "aria-hidden": "true" });
    svgEl("rect", { x: 5, y: 5, width: 26, height: 26, rx: 4, fill: "#1b1b1bdd", stroke: "#fff", "stroke-width": 1.5 }, svg);
    label.replaceChildren();
    const nm = document.createElement("b");
    nm.textContent = st.name;
    label.appendChild(nm);
    if (o) {
      const spd = st.spd[o.i], dir = st.dir[o.i], gust = st.gust[o.i];
      if (spd != null && dir != null && spd >= 1) {
        const to = ((dir + 180 - bearing) * Math.PI) / 180;
        const dx = Math.sin(to), dy = -Math.cos(to);
        const L = 9;
        svgEl("line", { x1: 18 - dx * L, y1: 18 - dy * L, x2: 18 + dx * (L - 4), y2: 18 + dy * (L - 4), stroke: "#fff", "stroke-width": 2.5, "stroke-linecap": "round" }, svg);
        const hx = 18 + dx * L, hy = 18 + dy * L, px = -dy, py = dx;
        svgEl("path", { d: `M${hx},${hy} L${hx - dx * 6 + px * 4},${hy - dy * 6 + py * 4} L${hx - dx * 6 - px * 4},${hy - dy * 6 - py * 4} Z`, fill: "#fff" }, svg);
      } else {
        svgEl("circle", { cx: 18, cy: 18, r: 2.5, fill: "#fff" }, svg);
      }
      const line = document.createElement("div");
      const temp = st.temp?.[o.i];
      line.textContent = [
        fmtObsWind(spd, dir, gust),
        temp != null ? `${temp.toFixed(0)} °C` : null,
      ].filter(Boolean).join(" · ") || "no wind or temperature";
      label.appendChild(line);
      if (o.stale) {
        const age = document.createElement("div");
        age.className = "age";
        const h = Math.round(o.stale / HOUR);
        age.textContent = `latest report, ${h < 48 ? `${h} h` : `${Math.round(h / 24)} d`} before this time`;
        label.appendChild(age);
      }
    } else {
      const line = document.createElement("div");
      line.textContent = "no report at this time";
      label.appendChild(line);
    }
    icon.replaceChildren(svg);
  };
  return root;
}

/**
 * Chart series for a station: observed average wind, with gusts for the tooltip.
 * up / cross use the terrain at the station's spot (t: terrain sample or null).
 */
export function stationSeries(st, t, from = -Infinity) {
  const o = { key: "obs", label: "Observed", color: "#e8e8e8", dashed: false,
    times: [], up: [], cross: [], speed: [], from: [], gust: [], temp: [] };
  st.times.forEach((time, i) => {
    const spd = st.spd[i], dir = st.dir[i];
    if (spd == null || dir == null || time < from) return;
    const r = (dir * Math.PI) / 180;
    const u = -spd * Math.sin(r), v = -spd * Math.cos(r);
    o.times.push(time);
    o.speed.push(spd);
    o.from.push(dir);
    o.gust.push(st.gust[i]);
    o.temp.push(st.temp?.[i] ?? null);
    o.up.push(t ? -(u * t.de + v * t.dn) : 0);
    o.cross.push(t ? -u * t.dn + v * t.de : 0);
  });
  o.wtimes = o.times;
  return o;
}
