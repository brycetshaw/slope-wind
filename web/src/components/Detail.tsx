import { useState } from "react";
import type { SetSettings } from "../hooks/useSettings";
import { CLOUD_PANELS, WEATHER_PANELS, WIND_PANELS } from "../lib/chart";
import { compass, facing } from "../lib/data";
import { signed } from "../lib/format";
import { weatherText } from "../lib/met";
import { LEVEL_NAMES } from "../lib/point";
import { agreementAt, agreementText, gustiness } from "../lib/spread";
import { snowText, type SnowHere } from "../lib/snow";
import { gapAt, gapText, type GapFile } from "../lib/gap";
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
  /** Snow transport here, when the snow view is on. */
  snow?: SnowHere | null;
  /** A WindNinja terrain table exists for this pin or station. */
  wnAvail?: boolean;
  /** Gap-flow file, when this pin or station sits in a valley or basin. */
  gap?: GapFile | null;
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

/** The selected model's gust at time t from its chart series. */
function gustAt(s: ChartSeries | undefined, t: number): { gust: number; gf: number | null } | null {
  if (!s?.gust) return null;
  let best = -1, bd = Infinity;
  s.times.forEach((tt, i) => { const d = Math.abs(tt - t); if (d < bd) { bd = d; best = i; } });
  const g = best >= 0 && bd <= 1.5 * 3600e3 ? s.gust[best] : null;
  return g == null ? null : { gust: g, gf: s.gf?.[best] ?? null };
}

/** Whether the models agree here at time t: a range, never an average. */
function AgreeLine({ series, t }: { series: ChartSeries[] | null; t: number }) {
  const a = series ? agreementAt(series, t) : null;
  const txt = agreementText(a);
  if (!txt) return null;
  return <div id="ptAgree" className={a!.agree ? "agree" : "disagree"}>{txt}</div>;
}

function NowLine({ info, bearing, modelLabel, gust }: { info: GlyphInfo; bearing: number; modelLabel: string; gust: ReturnType<typeof gustAt> }) {
  const w = info.wind;
  if (!w) return <div id="ptNow">No data at this time for the selected model.</div>;
  return (
    <div id="ptNow">
      <Glyph info={info} bearing={bearing} size={40} />
      <b>{Math.round(w.speed)} km/h from {compass(w.from)}{gust && `, gust ${Math.round(gust.gust)}`}</b>
      {gust?.gf != null && gust.gf >= 1.5 && <span className="gusty">{gustiness(gust.gf)} (×{gust.gf.toFixed(1)})</span>}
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

function GapLine({ gap, model, modelLabel, t, model10 }: { gap: GapFile; model: string; modelLabel: string; t: number; model10: number | null }) {
  const g = gapAt(gap, model, t);
  if (!g) return null;
  const [first, ...flags] = gapText(gap, g, model, modelLabel, model10);
  return (
    <div id="ptGap" title="Valley channelling: the model's pressure difference along this valley or basin drives a wind its grid can't resolve (k·√(2Δp/ρ), fitted on HRDPS at Bow Valley and Banff). An indicator; see How it all works.">
      {first}{flags.map((f) => <span key={f} className="gap-flag"> · {f}</span>)}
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

export function Detail({ point, pin, station, info, wx, snow, wnAvail = false, gap = null, bearing, modelLabel, s, set, series, loading, setTime, onClose, onPin }: Props) {
  const gust = gustAt(series?.find((x) => x.key === s.a), Number.isFinite(s.t) ? s.t : Date.now());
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
          <span id="ptInfo"> · {Math.round(t.elev)} m · {flat ? "flat ground" : `${t.slope.toFixed(0)}° ${facing(t)}`} · {wnAvail && s.wn ? "10 m wind, WindNinja terrain-adjusted" : LEVEL_NAMES[s.level]}</span>
        </div>
        <button id="ptClose" className="icon" title="Close" onClick={onClose}>✕</button>
      </header>
      {station && <Observed st={station} t={now} />}
      <NowLine info={info} bearing={bearing} modelLabel={modelLabel} gust={gust} />
      <AgreeLine series={series} t={now} />
      {gap && s.gap && <GapLine gap={gap} model={s.a} modelLabel={modelLabel} t={now} model10={info.wind?.speed ?? null} />}
      <WxLine wx={wx} />
      {snow && <div id="ptSnow" className={snow.reverse ? "reverse" : snow.kind}>{snowText(snow)}</div>}
      {!pin && (
        <form id="pinForm" className="pin-form" onSubmit={submit}>
          <input id="pinName" maxLength={60} placeholder={point.placeholder} aria-label="Pin name" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="text" type="submit" id="pinBtn" disabled={busy}>📍 Pin</button>
        </form>
      )}
      {wnAvail && (
        <label className="row check wn-toggle" title="WindNinja (US Forest Service) reshaped each model's 10 m wind around the terrain here (100 m mesh, 16 directions). No thermal or drainage (katabatic) winds.">
          <input type="checkbox" checked={s.wn} onChange={(e) => set({ wn: e.target.checked })} /> Terrain-adjusted (WindNinja)
        </label>
      )}
      {gap && (
        <label className="row check wn-toggle" title="A wind estimate from the model's pressure difference along this valley or basin (gap flow), for valleys narrower than the model grid.">
          <input type="checkbox" checked={s.gap} onChange={(e) => set({ gap: e.target.checked })} /> Gap-flow estimate
        </label>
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
