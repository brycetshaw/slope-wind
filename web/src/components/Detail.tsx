import { useState } from "react";
import type { SetSettings } from "../hooks/useSettings";
import { CLOUD_PANELS, WEATHER_PANELS, WIND_PANELS } from "../lib/chart";
import { compass, facing } from "../lib/data";
import { signed } from "../lib/format";
import { weatherText } from "../lib/met";
import { LEVEL_NAMES } from "../lib/point";
import type { Settings } from "../lib/settings";
import { fmtObsWind, fmtStale, obsAt } from "../lib/stations";
import type { ChartSeries, GlyphInfo, Pin, PointWx, Station, Terrain } from "../lib/types";
import { Chart } from "./Chart";
import { Seg } from "./Controls";
import { Glyph } from "./Glyph";
import { useHeightVar } from "./TimeBar";

export interface DetailPoint {
  lng: number;
  lat: number;
  terrain: Terrain;
  placeholder: string;
}

interface Props {
  point: DetailPoint;
  pin: Pin | null;
  station: Station | null;
  info: GlyphInfo;
  wx: PointWx | null;
  bearing: number;
  modelLabel: string;
  s: Settings;
  set: SetSettings;
  series: ChartSeries[] | null;
  loading: boolean;
  setTime: (t: number) => void;
  onClose: () => void;
  onPin: (name: string) => Promise<boolean>;
}

const PANELS = { wind: WIND_PANELS, weather: WEATHER_PANELS, cloud: CLOUD_PANELS };

/** Observed wind at a station: what it measured comes first, as the models can be far off in a valley. */
function Observed({ st, t }: { st: Station; t: number }) {
  const o = obsAt(st, t);
  if (!o || st.spd[o.i] == null) return null;
  return (
    <div id="ptObs">
      <b>Observed {fmtObsWind(st.spd[o.i], st.dir[o.i], st.gust[o.i])}</b>
      {o.stale > 0 && <span> · latest report, {fmtStale(o.stale)} before this time</span>}
    </div>
  );
}

function NowLine({ info, bearing, modelLabel }: { info: GlyphInfo; bearing: number; modelLabel: string }) {
  const w = info.wind;
  if (!w) return <div id="ptNow">No data at this time for the selected model.</div>;
  return (
    <div id="ptNow">
      <Glyph info={info} bearing={bearing} size={40} />
      <b>{Math.round(w.speed)} km/h from {compass(w.from)}</b>
      {!info.flat ? (
        <>
          <span className={w.up >= 0 ? "up" : "down"}>{signed(w.up)} {w.up >= 0 ? "uphill" : "downhill"}</span>
          <span>cross {Math.abs(Math.round(w.cross))} from {w.cross >= 0 ? "left" : "right"}</span>
        </>
      ) : <span className="flat">flat ground: any direction</span>}
      <span style={{ color: "var(--text-2)" }}>{modelLabel} forecast</span>
    </div>
  );
}

function WxLine({ wx }: { wx: PointWx | null }) {
  const txt = weatherText(wx);
  if (!wx || !txt) return <div id="ptWx">No weather data at this time for the selected model.</div>;
  const kind = wx.snowFrac >= 0.9 ? "snow" : wx.snowFrac <= 0.1 ? "rain" : "mixed";
  return (
    <div id="ptWx">
      <b className={wx.temp <= 0 ? "cold" : "warm"}>{txt[0]}</b>
      <span> · {txt.slice(1).join(" · ")}</span>
      {wx.prate != null && wx.prate >= 0.05 && <span> · now {wx.prate.toFixed(1)} mm/h {kind}</span>}
    </div>
  );
}

export function Detail({ point, pin, station, info, wx, bearing, modelLabel, s, set, series, loading, setTime, onClose, onPin }: Props) {
  const header = useHeightVar("--hd-h", 6);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const t = point.terrain;
  const title = pin ? pin.name : station ? `${station.name} station` : `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}`;
  const flat = t.slope < s.flatDeg;
  const now = Number.isFinite(s.t) ? s.t : Date.now();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim() || (point.placeholder !== "Name this place" ? point.placeholder : "");
    if (!n) { (e.currentTarget as HTMLFormElement).querySelector("input")?.focus(); return; }
    setBusy(true);
    const ok = await onPin(n);
    setBusy(false);
    if (ok) setName("");
  };

  return (
    <section id="detail" aria-label="Point forecast">
      <header ref={header as React.RefObject<HTMLElement>}>
        <div className="pt-head">
          <b id="ptTitle">{title}</b>{" "}
          <span id="ptInfo"> · {Math.round(t.elev)} m · {flat ? "flat ground" : `${t.slope.toFixed(0)}° ${facing(t)}`} · {LEVEL_NAMES[s.level]}</span>
        </div>
        <button id="ptClose" className="icon" title="Close" onClick={onClose}>✕</button>
      </header>
      {station && <Observed st={station} t={now} />}
      <NowLine info={info} bearing={bearing} modelLabel={modelLabel} />
      <WxLine wx={wx} />
      {!pin && (
        <form id="pinForm" className="pin-form" onSubmit={submit}>
          <input id="pinName" maxLength={60} placeholder={point.placeholder} aria-label="Pin name" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="text" type="submit" id="pinBtn" disabled={busy}>📍 Pin</button>
        </form>
      )}
      <Seg name="chartView" className="seg small" value={s.chartView} onChange={(chartView) => set({ chartView })}
        options={[["wind", "Wind"], ["weather", "Temp, precip & FZL"], ["cloud", "Cloud"]]} />
      <div id="chart" style={{ opacity: loading ? 0.5 : 1 }}>
        {series && (
          <Chart series={series} panels={PANELS[s.chartView]} now={Date.now()} current={now} onPick={setTime}
            flat={flat} band={s.filter ? [s.smin, s.smax] : null} elev={t.elev} />
        )}
      </div>
    </section>
  );
}
