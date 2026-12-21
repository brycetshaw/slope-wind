import type { Map as MapLibreMap } from "maplibre-gl";
import { fmtTime, thisHour } from "../lib/format";
import { fmtObsWind, fmtStale, obsAt, reports } from "../lib/stations";
import type { Station } from "../lib/types";
import { MapMarker } from "./MapMarker";

/** A gap this long between the selected time and the report is worth saying when browsing the past. */
const UNUSUAL_GAP = 3 * 3600e3;

/**
 * Which report is shown when none is at the selected time. Ahead of now no report can exist, so
 * it only says when the latest one is; in the past it says how far off it is, if that is unusual.
 */
export function latestReportLabel(st: Station, o: { i: number; stale: number }, t: number): string | null {
  if (o.stale <= 0) return null;
  if (t > thisHour()) return `latest report: ${fmtTime(st.times[o.i])}`;
  return o.stale >= UNUSUAL_GAP ? `latest report, ${fmtStale(o.stale)} before this time` : null;
}

/** Square marker (square = measured, round = model) with an arrow where the wind blows to, or the temperature where there is no wind reading. */
export function StationIcon({ st, i, bearing }: { st: Station; i: number | null; bearing: number }) {
  const spd = i == null ? null : st.spd[i], dir = i == null ? null : st.dir[i];
  let mark;
  if (i == null) {
    mark = null;
  } else if (spd != null && dir != null && spd >= 1) {
    const to = ((dir + 180 - bearing) * Math.PI) / 180;
    const dx = Math.sin(to), dy = -Math.cos(to);
    const L = 9;
    const hx = 18 + dx * L, hy = 18 + dy * L, px = -dy, py = dx;
    mark = (
      <>
        <line x1={18 - dx * L} y1={18 - dy * L} x2={18 + dx * (L - 4)} y2={18 + dy * (L - 4)} stroke="#fff" strokeWidth={2.5} strokeLinecap="round" />
        <path d={`M${hx},${hy} L${hx - dx * 6 + px * 4},${hy - dy * 6 + py * 4} L${hx - dx * 6 - px * 4},${hy - dy * 6 - py * 4} Z`} fill="#fff" />
      </>
    );
  } else if (spd == null) {
    // no wind reading must not look like a calm: the temperature instead, else a dash
    const temp = st.temp?.[i];
    mark = <text x={18} y={22} textAnchor="middle" fill="#fff" fontSize={11} fontWeight={600}>{temp != null ? `${Math.round(temp)}°`.replace("-", "−").replace(/^−0/, "0") : "–"}</text>;
  } else {
    mark = <circle cx={18} cy={18} r={2.5} fill="#fff" />;
  }
  return (
    <svg viewBox="0 0 36 36" width={36} height={36} aria-hidden="true">
      <rect x={5} y={5} width={26} height={26} rx={4} fill="#1b1b1bdd" stroke="#fff" strokeWidth={1.5} />
      {mark}
    </svg>
  );
}

interface Props {
  map: MapLibreMap;
  st: Station;
  t: number;
  bearing: number;
  /** Its view is open. */
  open?: boolean;
  onClick: (st: Station) => void;
}

export function StationMarker({ map, st, t, bearing, open = false, onClick }: Props) {
  const o = obsAt(st, t);
  const temp = o ? st.temp?.[o.i] : null;
  const latest = o && latestReportLabel(st, o, t);
  return (
    <MapMarker map={map} lng={st.lng} lat={st.lat} className="station-marker"
      toggles={{ stale: !!o?.stale, none: !o, open }}
      title={`${st.name} (${st.elev} m) · ${st.network} weather station`} onClick={() => onClick(st)}>
      <div className="station-icon"><StationIcon st={st} i={o?.i ?? null} bearing={bearing} /></div>
      <div className="station-label">
        <b>{st.name}</b>
        {o ? (
          <>
            <div>
              {[fmtObsWind(st.spd[o.i], st.dir[o.i], st.gust[o.i]), temp != null ? `${temp.toFixed(0)} °C` : null,
                st.spd[o.i] == null && temp == null && st.pcp?.[o.i] != null ? `${st.pcp[o.i]!.toFixed(1)} mm in the hour` : null]
                .filter(Boolean).join(" · ") || "no wind or temperature"}{reports(st, "spd") === "no" && " · no wind sensor"}
            </div>
            {latest && <div className="age">{latest}</div>}
          </>
        ) : <div>no report at this time</div>}
      </div>
    </MapMarker>
  );
}
