// Point detail chart: one wind quantity (km/h) over time, one line per model.
// mode "up" (up/downhill component), "cross" (cross-slope component) or "speed".
// One y-axis, thin lines, crosshair tooltip listing every model, table view.

const NS = "http://www.w3.org/2000/svg";
const TZ = "America/Edmonton";
const fmtDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const fmtFull = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const hourOf = (t) => +new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(t);

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
}

const compass = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((deg % 360) + 360) % 360 / 45) % 8];

const MODES = {
  up: { field: "up", signed: true, top: "uphill km/h", bottom: "downhill", aria: "Up/downhill wind component" },
  cross: { field: "cross", signed: true, top: "from left km/h", bottom: "from right (facing uphill)", aria: "Cross-slope wind component" },
  speed: { field: "speed", signed: false, top: "wind speed km/h", bottom: "", aria: "Wind speed" },
};

/**
 * series: [{key, label, color, times: number[], up, cross, speed, from: number[]}]
 */
export function renderChart(root, series, { now, current, onPick, mode = "up" }) {
  const M = MODES[mode] || MODES.up;
  root.replaceChildren();
  const all = series.flatMap((s) => s.times);
  if (!all.length) {
    root.textContent = "No model data at this point.";
    return;
  }
  const W = root.clientWidth || 360, H = 190;
  const m = { l: 34, r: 10, t: 8, b: 22 };
  const t0 = Math.min(...all), t1 = Math.max(...all);
  const vals = series.flatMap((s) => s[M.field]);
  const lim = Math.max(10, Math.ceil(Math.max(...vals.map(Math.abs)) / 10) * 10);
  const lo = M.signed ? -lim : 0;
  const x = (t) => m.l + ((t - t0) / (t1 - t0 || 1)) * (W - m.l - m.r);
  const y = (v) => m.t + ((lim - v) / (lim - lo)) * (H - m.t - m.b);

  // legend: line keys, text in text colour
  const legend = document.createElement("div");
  legend.className = "legend-row";
  for (const s of series) {
    const item = document.createElement("span");
    const key = document.createElement("i");
    key.style.background = s.color;
    item.append(key, document.createTextNode(s.label));
    legend.appendChild(item);
  }
  root.appendChild(legend);

  const svg = el("svg", { width: W, height: H, class: "chart", role: "img",
    "aria-label": `${M.aria} over time by model` }, root);

  // grid + y labels
  const step = lim > 40 ? 20 : 10;
  for (let v = lo; v <= lim; v += step) {
    el("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 ? "zero" : "grid" }, svg);
    el("text", { x: m.l - 5, y: y(v) + 3, class: "tick", "text-anchor": "end" }, svg).textContent = v > 0 ? `+${v}` : v;
  }
  el("text", { x: m.l + 4, y: y(lim) + 10, class: "tick" }, svg).textContent = M.top;
  if (M.bottom) el("text", { x: m.l + 4, y: y(lo) - 4, class: "tick" }, svg).textContent = M.bottom;
  // days
  for (let t = Math.ceil(t0 / 3600e3) * 3600e3; t <= t1; t += 3600e3) {
    if (hourOf(t) !== 0) continue;
    el("line", { x1: x(t), x2: x(t), y1: m.t, y2: H - m.b, class: "grid" }, svg);
    el("text", { x: x(t) + 3, y: H - 6, class: "tick" }, svg).textContent = fmtDay.format(t);
  }
  if (now >= t0 && now <= t1) {
    el("line", { x1: x(now), x2: x(now), y1: m.t, y2: H - m.b, class: "now" }, svg);
    el("text", { x: x(now) + 3, y: m.t + 9, class: "tick" }, svg).textContent = "now";
  }
  for (const s of series) {
    let d = "", prev = null;
    s.times.forEach((t, i) => {
      const gap = prev !== null && t - prev > 6 * 3600e3;
      d += `${d && !gap ? "L" : "M"}${x(t).toFixed(1)},${y(s[M.field][i]).toFixed(1)}`;
      prev = t;
    });
    el("path", { d, stroke: s.color, class: "series" }, svg);
  }
  const cur = el("line", { y1: m.t, y2: H - m.b, class: "current" }, svg);
  const placeCur = (t) => {
    const vis = t >= t0 && t <= t1;
    cur.setAttribute("visibility", vis ? "visible" : "hidden");
    cur.setAttribute("x1", x(t)); cur.setAttribute("x2", x(t));
  };
  placeCur(current);

  // crosshair + tooltip
  const hair = el("line", { y1: m.t, y2: H - m.b, class: "hair", visibility: "hidden" }, svg);
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.hidden = true;
  root.appendChild(tip);
  const nearest = (s, t) => {
    let best = -1, bd = Infinity;
    s.times.forEach((tt, i) => { const d = Math.abs(tt - t); if (d < bd) { bd = d; best = i; } });
    return bd <= 3 * 3600e3 ? best : -1;
  };
  const tAt = (px) => {
    const t = t0 + ((px - m.l) / (W - m.l - m.r)) * (t1 - t0);
    return Math.round(Math.min(t1, Math.max(t0, t)) / 3600e3) * 3600e3;
  };
  const hit = el("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: "transparent", tabindex: 0 }, svg);
  const show = (t) => {
    hair.setAttribute("x1", x(t)); hair.setAttribute("x2", x(t));
    hair.setAttribute("visibility", "visible");
    tip.replaceChildren();
    const h = document.createElement("div");
    h.className = "tip-time";
    h.textContent = fmtFull.format(t);
    tip.appendChild(h);
    for (const s of series) {
      const i = nearest(s, t);
      const row = document.createElement("div");
      const key = document.createElement("i");
      key.style.background = s.color;
      const val = document.createElement("b");
      const lab = document.createElement("span");
      if (i < 0) { val.textContent = "–"; lab.textContent = ` ${s.label}`; }
      else {
        const u = s[M.field][i];
        val.textContent = `${M.signed && u > 0 ? "+" : ""}${u.toFixed(0)}`;
        lab.textContent = ` ${s.label} · ${s.speed[i].toFixed(0)} km/h from ${compass(s.from[i])}`
          + ` · up ${s.up[i] > 0 ? "+" : ""}${s.up[i].toFixed(0)} · cross ${s.cross[i] > 0 ? "+" : ""}${s.cross[i].toFixed(0)}`;
      }
      row.append(key, val, lab);
      tip.appendChild(row);
    }
    tip.hidden = false;
    const left = x(t) > W / 2 ? x(t) - tip.offsetWidth - 8 : x(t) + 8;
    tip.style.left = `${Math.max(0, left)}px`;
  };
  hit.addEventListener("pointermove", (e) => show(tAt(e.offsetX)));
  hit.addEventListener("pointerleave", () => { hair.setAttribute("visibility", "hidden"); tip.hidden = true; });
  hit.addEventListener("click", (e) => onPick?.(tAt(e.offsetX)));
  hit.addEventListener("focus", () => show(current));
  hit.addEventListener("blur", () => { tip.hidden = true; hair.setAttribute("visibility", "hidden"); });

  // table view
  const det = document.createElement("details");
  const sum = document.createElement("summary");
  sum.textContent = "Table";
  det.appendChild(sum);
  det.addEventListener("toggle", () => {
    if (!det.open || det.querySelector("table")) return;
    const tbl = document.createElement("table");
    const hr = tbl.createTHead().insertRow();
    for (const h of ["Time", ...series.map((s) => `${s.label} ${M.top.replace(" km/h", "")} km/h`)]) {
      const th = document.createElement("th"); th.textContent = h; hr.appendChild(th);
    }
    const body = tbl.createTBody();
    const times = [...new Set(all)].sort((a, b) => a - b);
    for (const t of times) {
      const r = body.insertRow();
      r.insertCell().textContent = fmtFull.format(t);
      for (const s of series) {
        const i = s.times.indexOf(t);
        r.insertCell().textContent = i < 0 ? "" : s[M.field][i].toFixed(0);
      }
    }
    det.appendChild(tbl);
  });
  root.appendChild(det);
  return { setCurrent: placeCur };
}
