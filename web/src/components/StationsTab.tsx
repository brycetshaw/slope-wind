import { useState } from "react";
import { compass } from "../lib/data";
import { fmtTime } from "../lib/format";
import { depthChange24, fmtSince, latestReportLabel, newSnow, obsAt, valuesLabel } from "../lib/stations";
import type { Station, StationsFile } from "../lib/types";

interface Props {
  hidden: boolean;
  data: StationsFile | null;
  t: number;
  /** Map centre, for sorting nearest first. */
  center: { lng: number; lat: number } | null;
  onOpen: (st: Station) => void;
}

/** Stations listed before "Show all". */
const LIST_MAX = 50;

/** Approximate km between a station and a point. */
const distKm = (st: Station, c: { lng: number; lat: number }) =>
  Math.hypot((st.lat - c.lat) * 111, (st.lng - c.lng) * 111 * Math.cos((c.lat * Math.PI) / 180));

function StationRow({ st, t, onOpen }: { st: Station; t: number; onOpen: () => void }) {
  const o = obsAt(st, t);
  const i = o?.i ?? -1;
  const latest = o && latestReportLabel(st, o, t);
  const bits: string[] = [];
  if (o) {
    const temp = st.temp?.[i], hs = st.hs?.[i];
    if (temp != null) bits.push(`${temp.toFixed(1)} °C`);
    if (hs != null) bits.push(`snow ${Math.round(hs)} cm`);
    if (temp == null && st.spd[i] == null && st.pcp?.[i] != null) bits.push(`${st.pcp[i]!.toFixed(1)} mm in the hour`);
    const d24 = depthChange24(st, t);
    const n24 = newSnow(st, 24, t >= Math.floor(Date.now() / 3600e3) * 3600e3 ? Date.now() : t);
    const net = d24 != null && Math.abs(d24) >= 1 ? `${d24 > 0 ? "+" : ""}${Math.round(d24)} net` : null;
    const nw = n24 != null && n24 >= 1 ? `+${Math.round(n24)} new` : null;
    if (net || nw) bits.push(`${[nw, net].filter(Boolean).join(" · ")} (cm, 24 h)`);
  }
  // No wind value of any kind in the whole window: the station has no anemometer (temperature or snow only).
  const noSensor = st.spd.length > 0 && [st.spd, st.gust, st.dir].every((a) => !a || a.every((v) => v == null));
  const spd = o ? st.spd[i] : null, dir = o ? st.dir[i] : null, gust = o ? st.gust[i] : null;
  return (
    <li tabIndex={0} onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter") onOpen(); }}>
      <span className="pin-name">{st.name}</span>
      {noSensor ? <span className="pin-wind muted">no wind sensor</span>
        : !o ? <span className="pin-wind">no report</span>
        : spd != null
          ? <span className="pin-wind"><b>{Math.round(spd)}</b> km/h{dir != null ? ` ${compass(dir)}` : ""}{gust != null ? `, gust ${Math.round(gust)}` : ""}</span>
          : <span className="pin-wind muted">no valid wind reading</span>}
      <div className="pin-sub">
        {o && <span>{bits.join(" · ")}</span>}
        {latest && <span className="age">{latest}</span>}
        <span>
          {st.elev} m · {st.network}
          {st.url && <> · <a href={st.url} target="_blank" rel="noopener" onClick={(e) => e.stopPropagation()}>source</a></>}
        </span>
      </div>
    </li>
  );
}

export function StationsTab({ hidden, data, t, center, onOpen }: Props) {
  const [filter, setFilter] = useState("");
  const [all, setAll] = useState(false);
  const q = filter.trim().toLowerCase();
  const list = hidden || !data ? [] : data.stations
    .filter((st) => !q || `${st.name} ${st.network}`.toLowerCase().includes(q))
    .sort((a, b) => (center ? distKm(a, center) - distKm(b, center) : 0));
  // BC + Alberta has ~400: the nearest LIST_MAX unless asked (or filtered)
  const shown = all || q ? list : list.slice(0, LIST_MAX);
  const now = Date.now(), ahead = t > Math.floor(now / 3600e3) * 3600e3;
  // which time the numbers are for, and how long ago that was; ahead of now, the newest report there is
  const newest = ahead && data ? Math.max(0, ...data.stations.map((st) => st.times[st.times.length - 1] ?? 0)) : 0;
  const valuesFor = !data ? null : ahead ? (newest ? valuesLabel(newest, t, now) : null) : `Values for ${fmtTime(t)} · ${Math.abs(now - t) < 5 * 60e3 ? "now" : fmtSince(now - t)}`;
  return (
    <div id="stationsTab" role="tabpanel" aria-labelledby="tabStations" hidden={hidden}>
      <input id="stationFilter" type="search" placeholder="Filter stations" aria-label="Filter stations" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <p className="hint" id="stationHint">
        {!data ? "Loading stations…"
          : `${list.length} stations, nearest to the map centre first${shown.length < list.length ? ` (${shown.length} shown)` : ""}. Observations for the selected time; updated ${fmtTime(Date.parse(data.updated)).replace(/\.$/, "")}.`}
      </p>
      {valuesFor && <p className="sd-values" id="stationValues">{valuesFor}</p>}
      <ul id="stationList" className="pin-list">
        {shown.map((st) => <StationRow key={st.id} st={st} t={t} onOpen={() => onOpen(st)} />)}
      </ul>
      {shown.length < list.length && (
        <button type="button" className="more" onClick={() => setAll(true)}>Show all {list.length} stations</button>
      )}
      <p className="hint">Measured by Parks Canada, BC Ministry of Transportation &amp; Infrastructure and Kananaskis Country, via{" "}
        <a href="https://avalanche.ca/weather/stations" target="_blank" rel="noopener">Avalanche Canada</a>, and by{" "}
        <a href="https://weather.gc.ca/" target="_blank" rel="noopener">Environment Canada</a> (hourly). Wind is average and gust.</p>
    </div>
  );
}
