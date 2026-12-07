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
const fmtShort = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, weekday: "short", hour: "numeric", minute: "2-digit" });
const hourOf = (t) => +new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(t);
const compass = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((deg % 360) + 360) % 360 / 45) % 8];
const sg = (v) => `${v > 0 ? "+" : ""}${Math.round(v)}`;

function fmtVal(field, v, s, i) {
  switch (field) {
    case "speed": {
      const g = s.gust?.[i];
      return `${Math.round(v)} km/h${s.from?.[i] != null ? ` ${compass(s.from[i])}` : ""}${g != null ? `, gust ${Math.round(g)}` : ""}`;
    }
    case "up": return `up ${sg(v)}`;
    case "cross": return `cross ${sg(v)}`;
    case "temp": return `${v.toFixed(1)} °C`;
    case "precip": {
      if (v < 0.05) return "dry so far";
      const sn = s.psnow?.[i] ?? 0, rn = s.prain?.[i] ?? 0;
      const p = [];
      if (sn >= 0.05) p.push(`${sn.toFixed(sn < 10 ? 1 : 0)} cm snow`);
      if (rn >= 0.05) p.push(`${rn.toFixed(1)} mm rain`);
      return `total ${p.join(" + ")}`;
    }
    case "fzl": return `FZL ${Math.round(v / 10) * 10} m`;
    case "cloud": return `cloud ${Math.round(v)}%`;
    case "clow": return `low ${Math.round(v)}%`;
    case "cmid": return `mid ${Math.round(v)}%`;
    case "chigh": return `high ${Math.round(v)}%`;
    default: return String(Math.round(v));
  }
}

/** Compact value for the fixed readout table (the column header names the field). */
function fmtCell(field, v, s, i) {
  switch (field) {
    case "speed": {
      const g = s.gust?.[i];
      return `${Math.round(v)}${s.from?.[i] != null ? ` ${compass(s.from[i])}` : ""}${g != null ? ` g${Math.round(g)}` : ""}`;
    }
    case "up": case "cross": return sg(v);
    case "temp": return `${v.toFixed(1)}°`;
    case "precip": return v < 0.05 ? "dry" : fmtVal(field, v, s, i).replace(/^total /, "");
    case "fzl": return `${Math.round(v / 10) * 10} m`;
    case "cloud": case "clow": case "cmid": case "chigh": return `${Math.round(v)}%`;
    default: return String(Math.round(v));
  }
}

// Phones and touch screens: no hover tooltip (it jumps around under a finger). A fixed
// table under the legend shows every model's values at the selected time instead, and
// the time is moved by the time slider, or by tapping / dragging sideways on the chart.
export const TOUCH_QUERY = "(max-width: 700px), (hover: none)";

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent?.appendChild(e);
  return e;
}

// range: "zero" = 0..max, "sym" = -lim..lim, "auto" = min..max (padded). times: which time array.
export const WIND_PANELS = [
  { field: "speed", short: "Wind km/h", title: "Total wind, km/h", range: "zero", band: true },
  { field: "up", short: "Up/down", title: "Up / down slope, km/h", range: "sym", top: "uphill", bottom: "downhill", slope: true },
  { field: "cross", short: "Cross", title: "Cross-slope (facing uphill), km/h", range: "sym", top: "from left", bottom: "from right", slope: true },
];
export const WEATHER_PANELS = [
  { field: "temp", short: "Temp", times: "wtimes", title: "Temperature at this elevation, °C", range: "auto", zero: true },
  { field: "precip", short: "Precip from now", times: "ptimes", title: "Precipitation from now, total mm water (≈ cm snow when cold)", range: "zero" },
  { field: "fzl", short: "Freezing lvl", times: "wtimes", title: "Freezing level, m", range: "auto", refKey: "elev", refLabel: "this spot" },
];
export const CLOUD_PANELS = [
  { field: "cloud", short: "Total", times: "ctimes", title: "Total cloud cover, %", range: "pct" },
  { field: "clow", short: "Low", times: "ctimes", title: "Low cloud, %", range: "pct" },
  { field: "cmid", short: "Mid", times: "ctimes", title: "Mid-level cloud, %", range: "pct" },
  { field: "chigh", short: "High", times: "ctimes", title: "High cloud, %", range: "pct" },
];

/**
 * series: [{key, label, color, times: number[], up, cross, speed, from: number[]}]
 * opts: {now, current, onPick, flat, band: [min, max] kite wind range}
 */
export function renderChart(root, series, { now, current, onPick, flat = false, band = null, panels: which = WIND_PANELS, ref = {} }) {
  root.replaceChildren();
  const panels = which.filter((P) => !(flat && P.slope) && series.some((s) => s[P.field]?.length));
  const tk = (s, P) => s[P.times || "times"] || [];
  const all = panels.flatMap((P) => series.flatMap((s) => (s[P.field]?.length ? tk(s, P) : [])));
  if (!all.length) {
    root.textContent = "No model data at this point.";
    return null;
  }
  if (!panels.length) {
    root.textContent = "No data for this view yet.";
    return null;
  }
  const W = root.clientWidth || 360, PH = panels.length === 1 ? 130 : 96, GAP = 18;
  const m = { l: 34, r: 10, t: 4, b: 20 };
  const H = m.t + panels.length * PH + (panels.length - 1) * GAP + m.b;
  const t0 = Math.min(...all), t1 = Math.max(...all);
  const x = (t) => m.l + ((t - t0) / (t1 - t0 || 1)) * (W - m.l - m.r);

  // legend: line keys, text in text colour
  const legend = document.createElement("div");
  legend.className = "legend-row";
  for (const s of series.filter((x) => panels.some((P) => x[P.field]?.length))) {
    const item = document.createElement("span");
    const key = document.createElement("i");
    key.style.background = s.color;
    item.append(key, document.createTextNode(s.label));
    legend.appendChild(item);
  }
  root.appendChild(legend);

  const touch = matchMedia(TOUCH_QUERY).matches;
  const shownSeries = series.filter((s) => panels.some((P) => s[P.field]?.length));

  // fixed readout at the selected time (shown on touch screens, see style.css)
  const ro = document.createElement("table");
  ro.className = "readout";
  const roHead = ro.createTHead().insertRow();
  const roTime = document.createElement("th");
  roTime.className = "ro-time";
  roHead.appendChild(roTime);
  for (const P of panels) {
    const th = document.createElement("th");
    th.textContent = P.short || P.title.split(",")[0];
    roHead.appendChild(th);
  }
  const roBody = ro.createTBody();
  const roCells = shownSeries.map((s) => {
    const r = roBody.insertRow();
    const name = r.insertCell();
    const key = document.createElement("i");
    key.style.background = s.color;
    name.append(key, document.createTextNode(s.label));
    return panels.map(() => r.insertCell());
  });
  root.appendChild(ro);

  const svg = el("svg", { width: W, height: H, class: "chart", role: "img",
    "aria-label": `${panels.map((P) => P.title).join("; ")}, over time by model` }, root);

  panels.forEach((P, pi) => {
    const top = m.t + pi * (PH + GAP);
    const vals = series.flatMap((s) => s[P.field] || []).filter((v) => v != null && Number.isFinite(v));
    const refV = P.refKey ? ref[P.refKey] : null;
    if (refV != null) vals.push(refV);
    let lo, hi, step;
    const nice = (span) => [1, 2, 5, 10, 20, 50, 100, 200, 250, 500, 1000, 2000].find((x) => span / x <= 4) || 5000;
    if (P.range === "pct") {
      lo = 0; hi = 100; step = 50;
    } else if (P.range === "auto") {
      const a = Math.min(...vals, P.zero ? 0 : Infinity), b = Math.max(...vals, P.zero ? 0 : -Infinity);
      step = nice(Math.max(b - a, 1));
      lo = Math.floor(a / step) * step; hi = Math.ceil(b / step) * step;
      if (hi === lo) hi = lo + step;
    } else {
      const raw = Math.max(P.range === "zero" && P.field === "precip" ? 1 : 10, ...vals.map(Math.abs));
      step = nice(raw);
      hi = Math.ceil(raw / step) * step;
      lo = P.range === "sym" ? -hi : 0;
    }
    const y = (v) => top + 12 + ((hi - v) / (hi - lo)) * (PH - 12);
    el("text", { x: m.l, y: top + 8, class: "ptitle" }, svg).textContent = P.title;
    if (P.band && band) {
      const y0 = y(Math.min(band[1], hi)), y1 = y(Math.max(band[0], 0));
      if (y1 > y0) el("rect", { x: m.l, y: y0, width: W - m.l - m.r, height: y1 - y0, class: "band" }, svg);
    }
    for (let v = lo; v <= hi + 1e-9; v += step) {
      const isZero = v === 0 && (P.range === "sym" || P.zero);
      el("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: isZero ? "zero" : "grid" }, svg);
      el("text", { x: m.l - 5, y: y(v) + 3, class: "tick", "text-anchor": "end" }, svg).textContent =
        P.range === "sym" && v > 0 ? `+${v}` : Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : v;
    }
    if (P.top) el("text", { x: W - m.r - 2, y: y(hi) + 10, class: "tick", "text-anchor": "end" }, svg).textContent = P.top;
    if (P.bottom) el("text", { x: W - m.r - 2, y: y(lo) - 4, class: "tick", "text-anchor": "end" }, svg).textContent = P.bottom;
    if (refV != null) {
      el("line", { x1: m.l, x2: W - m.r, y1: y(refV), y2: y(refV), class: "ref" }, svg);
      el("text", { x: W - m.r - 2, y: y(refV) - 3, class: "tick", "text-anchor": "end" }, svg).textContent = `${P.refLabel} ${Math.round(refV)} m`;
    }
    for (const s of series) {
      const vs = s[P.field];
      if (!vs?.length) continue;
      const ts = tk(s, P);
      let d = "", prev = null;
      ts.forEach((t, i) => {
        if (vs[i] == null || !Number.isFinite(vs[i])) { prev = null; d += ""; return; }
        const gap = prev === null || t - prev > (s.key === "obs" ? 3 : 6) * 3600e3;
        if (P.step && !gap) {
          d += `L${x(prev).toFixed(1)},${y(vs[i]).toFixed(1)}L${x(t).toFixed(1)},${y(vs[i]).toFixed(1)}`;
        } else {
          d += `${gap ? "M" : "L"}${x(t).toFixed(1)},${y(vs[i]).toFixed(1)}`;
        }
        prev = t;
      });
      el("path", { d, stroke: s.color, class: s.key === "obs" ? "series obs" : "series" }, svg);
    }
  });
  if (band && panels.some((P) => P.band)) {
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
  const nearest = (ts, t) => {
    let best = -1, bd = Infinity;
    ts.forEach((tt, i) => { const d = Math.abs(tt - t); if (d < bd) { bd = d; best = i; } });
    return bd <= 3 * 3600e3 ? best : -1;
  };
  const cur = el("line", { y1: m.t + 12, y2: yb, class: "current" }, svg);
  const placeCur = (t) => {
    cur.setAttribute("visibility", t >= t0 && t <= t1 ? "visible" : "hidden");
    cur.setAttribute("x1", x(t)); cur.setAttribute("x2", x(t));
    roTime.textContent = fmtShort.format(t).replace(/:00/, "");
    shownSeries.forEach((s, si) => panels.forEach((P, pi) => {
      const vs = s[P.field];
      const i = vs?.length ? nearest(tk(s, P), t) : -1;
      roCells[si][pi].textContent = i < 0 || vs[i] == null ? "–" : fmtCell(P.field, vs[i], s, i);
    }));
  };
  placeCur(current);

  // crosshair + tooltip
  const hair = el("line", { y1: m.t + 12, y2: yb, class: "hair", visibility: "hidden" }, svg);
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.hidden = true;
  root.appendChild(tip);
  const tAt = (clientX) => {
    const px = clientX - svg.getBoundingClientRect().left;
    const t = t0 + ((px - m.l) / (W - m.l - m.r)) * (t1 - t0);
    return Math.round(Math.min(t1, Math.max(t0, t)) / 3600e3) * 3600e3;
  };
  const hit = el("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: "transparent", tabindex: 0 }, svg);
  if (touch) {
    // tap, or drag sideways, to move the selected time; vertical drags still scroll the panel
    let last = null;
    const pick = (e) => { const t = tAt(e.clientX); if (t !== last) { last = t; onPick?.(t); } };
    hit.addEventListener("pointerdown", (e) => { last = null; hit.setPointerCapture(e.pointerId); pick(e); });
    hit.addEventListener("pointermove", (e) => { if (hit.hasPointerCapture(e.pointerId)) pick(e); });
    // table view
    root.appendChild(tableView(series, panels, all, tk));
    return { setCurrent: placeCur };
  }
  const show = (t) => {
    hair.setAttribute("x1", x(t)); hair.setAttribute("x2", x(t));
    hair.setAttribute("visibility", "visible");
    tip.replaceChildren();
    const h = document.createElement("div");
    h.className = "tip-time";
    h.textContent = fmtFull.format(t);
    tip.appendChild(h);
    for (const s of series) {
      const parts = [];
      for (const P of panels) {
        const vs = s[P.field];
        if (!vs?.length) continue;
        const i = nearest(tk(s, P), t);
        if (i < 0 || vs[i] == null) continue;
        parts.push(fmtVal(P.field, vs[i], s, i));
      }
      if (!parts.length) continue;
      const row = document.createElement("div");
      const key = document.createElement("i");
      key.style.background = s.color;
      const lab = document.createElement("span");
      lab.textContent = ` ${s.label}: ${parts.join(" · ")}`;
      row.append(key, lab);
      tip.appendChild(row);
    }
    tip.hidden = false;
    const left = x(t) > W / 2 ? x(t) - tip.offsetWidth - 8 : x(t) + 8;
    tip.style.left = `${Math.max(0, left)}px`;
  };
  hit.addEventListener("pointermove", (e) => show(tAt(e.clientX)));
  hit.addEventListener("pointerleave", () => { hair.setAttribute("visibility", "hidden"); tip.hidden = true; });
  hit.addEventListener("click", (e) => onPick?.(tAt(e.clientX)));
  hit.addEventListener("focus", () => show(current));
  hit.addEventListener("blur", () => { tip.hidden = true; hair.setAttribute("visibility", "hidden"); });

  root.appendChild(tableView(series, panels, all, tk));
  return { setCurrent: placeCur };
}

/** "Table" disclosure listing every hour. */
function tableView(series, panels, all, tk) {
  const det = document.createElement("details");
  const sum = document.createElement("summary");
  sum.textContent = "Table";
  det.appendChild(sum);
  det.addEventListener("toggle", () => {
    if (!det.open || det.querySelector("table")) return;
    const tbl = document.createElement("table");
    const hr = tbl.createTHead().insertRow();
    const cols = ["Time"];
    const shown = series.flatMap((s) => panels.filter((P) => s[P.field]?.length).map((P) => [s, P]));
    for (const [s, P] of shown) cols.push(`${s.label} ${P.title.split(",")[0].toLowerCase()}`);
    for (const h of cols) { const th = document.createElement("th"); th.textContent = h; hr.appendChild(th); }
    const body = tbl.createTBody();
    for (const t of [...new Set(all)].sort((a, b) => a - b)) {
      const r = body.insertRow();
      r.insertCell().textContent = fmtFull.format(t);
      for (const [s, P] of shown) {
        const i = tk(s, P).indexOf(t);
        r.insertCell().textContent = i < 0 || s[P.field][i] == null ? "" : fmtVal(P.field, s[P.field][i], s, i);
      }
    }
    det.appendChild(tbl);
  });
  return det;
}
