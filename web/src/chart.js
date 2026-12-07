// Point detail chart: small multiples sharing one time axis, one line per model.
//   Total wind (km/h) · Up (+) / down (−) slope · Cross-slope (+ from your left facing uphill)
// One y-axis per panel, thin lines, one crosshair across all panels, a tooltip with
// every model's values, and a table view. On flat ground only the total is shown.

const NS = "http://www.w3.org/2000/svg";
const TZ = "America/Edmonton";
const fmtDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", day: "numeric" });
const fmtFull = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const hourOf = (t) => +new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(t);
const compass = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((deg % 360) + 360) % 360 / 45) % 8];
const sg = (v) => `${v > 0 ? "+" : ""}${Math.round(v)}`;

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
}

const PANELS = [
  { field: "speed", title: "Total wind", signed: false, top: "", bottom: "" },
  { field: "up", title: "Up / down slope", signed: true, top: "uphill", bottom: "downhill" },
  { field: "cross", title: "Cross-slope (facing uphill)", signed: true, top: "from left", bottom: "from right" },
];

/**
 * series: [{key, label, color, times: number[], up, cross, speed, from: number[]}]
 * opts: {now, current, onPick, flat, band: [min, max] kite wind range}
 */
export function renderChart(root, series, { now, current, onPick, flat = false, band = null }) {
  root.replaceChildren();
  const all = series.flatMap((s) => s.times);
  if (!all.length) {
    root.textContent = "No model data at this point.";
    return null;
  }
  const panels = flat ? PANELS.slice(0, 1) : PANELS;
  const W = root.clientWidth || 360, PH = flat ? 130 : 96, GAP = 18;
  const m = { l: 34, r: 10, t: 4, b: 20 };
  const H = m.t + panels.length * PH + (panels.length - 1) * GAP + m.b;
  const t0 = Math.min(...all), t1 = Math.max(...all);
  const x = (t) => m.l + ((t - t0) / (t1 - t0 || 1)) * (W - m.l - m.r);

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
    "aria-label": `Total, up/down-slope and cross-slope wind over time by model` }, root);

  panels.forEach((P, pi) => {
    const top = m.t + pi * (PH + GAP);
    const vals = series.flatMap((s) => s[P.field]);
    const raw = Math.max(10, ...vals.map(Math.abs));
    const step = raw > 80 ? 50 : raw > 40 ? 20 : 10;
    const lim = Math.ceil(raw / step) * step;
    const lo = P.signed ? -lim : 0;
    const y = (v) => top + 12 + ((lim - v) / (lim - lo)) * (PH - 12);
    el("text", { x: m.l, y: top + 8, class: "ptitle" }, svg).textContent = `${P.title}, km/h`;
    if (P.field === "speed" && band) {
      const y0 = y(Math.min(band[1], lim)), y1 = y(Math.max(band[0], 0));
      if (y1 > y0) el("rect", { x: m.l, y: y0, width: W - m.l - m.r, height: y1 - y0, class: "band" }, svg);
    }
    for (let v = lo; v <= lim; v += step) {
      el("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 && P.signed ? "zero" : "grid" }, svg);
      el("text", { x: m.l - 5, y: y(v) + 3, class: "tick", "text-anchor": "end" }, svg).textContent = P.signed && v > 0 ? `+${v}` : v;
    }
    if (P.top) el("text", { x: W - m.r - 2, y: y(lim) + 10, class: "tick", "text-anchor": "end" }, svg).textContent = P.top;
    if (P.bottom) el("text", { x: W - m.r - 2, y: y(lo) - 4, class: "tick", "text-anchor": "end" }, svg).textContent = P.bottom;
    for (const s of series) {
      let d = "", prev = null;
      s.times.forEach((t, i) => {
        const gap = prev !== null && t - prev > (s.key === "obs" ? 3 : 6) * 3600e3;
        d += `${d && !gap ? "L" : "M"}${x(t).toFixed(1)},${y(s[P.field][i]).toFixed(1)}`;
        prev = t;
      });
      el("path", { d, stroke: s.color, class: s.key === "obs" ? "series obs" : "series" }, svg);
    }
  });
  if (band && panels.length) {
    el("text", { x: W - m.r - 2, y: m.t + 8, class: "tick", "text-anchor": "end" }, svg).textContent = "shaded: kite range";
  }

  // shared time axis
  const yb = H - m.b;
  for (let t = Math.ceil(t0 / 3600e3) * 3600e3; t <= t1; t += 3600e3) {
    if (hourOf(t) !== 0) continue;
    el("line", { x1: x(t), x2: x(t), y1: m.t + 12, y2: yb, class: "grid" }, svg);
    el("text", { x: x(t) + 3, y: H - 6, class: "tick" }, svg).textContent = fmtDay.format(t);
  }
  if (now >= t0 && now <= t1) el("line", { x1: x(now), x2: x(now), y1: m.t + 12, y2: yb, class: "now" }, svg);
  const cur = el("line", { y1: m.t + 12, y2: yb, class: "current" }, svg);
  const placeCur = (t) => {
    cur.setAttribute("visibility", t >= t0 && t <= t1 ? "visible" : "hidden");
    cur.setAttribute("x1", x(t)); cur.setAttribute("x2", x(t));
  };
  placeCur(current);

  // crosshair + tooltip
  const hair = el("line", { y1: m.t + 12, y2: yb, class: "hair", visibility: "hidden" }, svg);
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
        const g = s.gust?.[i];
        val.textContent = `${Math.round(s.speed[i])}${g != null ? `–${Math.round(g)}` : ""} ${compass(s.from[i])}`;
        lab.textContent = flat ? ` ${s.label}` : ` ${s.label} · up ${sg(s.up[i])} · cross ${sg(s.cross[i])}`;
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
    const cols = ["Time"];
    for (const s of series) {
      cols.push(`${s.label} km/h`, `${s.label} from`);
      if (!flat) cols.push(`${s.label} up`, `${s.label} cross`);
    }
    for (const h of cols) { const th = document.createElement("th"); th.textContent = h; hr.appendChild(th); }
    const body = tbl.createTBody();
    for (const t of [...new Set(all)].sort((a, b) => a - b)) {
      const r = body.insertRow();
      r.insertCell().textContent = fmtFull.format(t);
      for (const s of series) {
        const i = s.times.indexOf(t);
        const cells = i < 0 ? (flat ? ["", ""] : ["", "", "", ""])
          : [Math.round(s.speed[i]), compass(s.from[i]), ...(flat ? [] : [sg(s.up[i]), sg(s.cross[i])])];
        for (const c of cells) r.insertCell().textContent = c;
      }
    }
    det.appendChild(tbl);
  });
  root.appendChild(det);
  return { setCurrent: placeCur };
}
