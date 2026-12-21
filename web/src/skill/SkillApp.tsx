// /skill: how the models' wind compares with the weather stations, over the archive, and the
// tuning that the map's "Fitted" wind level uses. Kept off the map page on purpose (it is busy).

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { DEFAULT_FIT, NO_FIT, emptyTune, loadCalib, loadTune, saveTune, type Candidate, type CalibFile, type Fit, type Score, type StationFit, type Tune } from "../lib/calib";
import { MODEL_COLORS } from "../lib/point";
import {
  OBS_COLOR, VARIANTS, dailyMae, fitStation, globalMix, loadPairs, mixSpeed, speeds, stationMix, stationPairs, stats,
  type Filter, type Mix, type PairsFile, type Source, type StationPairs, type Variant,
} from "../lib/skill";
import { loadWindNinja, wnTableFor, type WnFile, type WnTable } from "../lib/windninja";
import { LineChart, type Line } from "./LineChart";
import { Scatter } from "./Scatter";

const MODEL_LABEL: Record<string, string> = { hrdps: "HRDPS 2.5 km", rrfs: "RRFS 3 km", rdps: "RDPS 10 km", gdps: "GDPS 15 km", ecmwf: "ECMWF 25 km" };
const VCOLOR = Object.fromEntries(VARIANTS.map((v) => [v.key, v.color])) as Record<Variant, string>;
const r1 = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : "–");
const sgn = (v: number) => (Number.isFinite(v) ? `${v > 0 ? "+" : ""}${v.toFixed(1)}` : "–");

function useTune(): [Tune, (t: Tune) => void] {
  const [t, setT] = useState(loadTune);
  useEffect(() => {
    const on = () => setT(loadTune());
    addEventListener("storage", on);
    return () => removeEventListener("storage", on);
  }, []);
  return [t, (n: Tune) => { setT(n); saveTune(n); }];
}

/** How each variant mixes the wind at a station. */
function mixer(calib: CalibFile | null, tune: Tune, model: string, wn: WnFile | null) {
  const cm = calib?.models[model];
  const glob: Fit = cm?.global.ready ? cm.global : NO_FIT;
  const table = (sid: string): WnTable | null => {
    return wnTableFor(wn, null, sid, model);
  };
  const fitted = (sp: StationPairs): Mix => {
    const st = cm?.stations[sp.id];
    return st?.ready ? stationMix(st, table(sp.id)) : globalMix(glob, sp.elev);
  };
  return (v: Variant, sp: StationPairs): Mix => {
    switch (v) {
      case "10m": return { w: 0, scale: 1 };
      case "wn": return { w: 0, scale: 1, wn: table(sp.id) };
      case "700": return { w: 1, scale: 1 };
      case "blend": return globalMix(DEFAULT_FIT, sp.elev);
      case "fitted": return fitted(sp);
      case "tuned": {
        const ts = tune.stations[sp.id]?.[model];
        if (ts) return stationMix(ts, table(sp.id));
        const tg = tune.global[model];
        return tg ? globalMix(tg, sp.elev) : fitted(sp);
      }
    }
  };
}

const CAND: { key: Candidate; label: string; note: string }[] = [
  { key: "fit", label: "Fitted", note: "the global fit, made without the hours it is scored on" },
  { key: "10m", label: "10 m", note: "the model's plain 10 m wind" },
  { key: "blend", label: "Fixed blend", note: "1600–2600 m, the app's guess before calibration" },
  { key: "phys", label: "Physics", note: "no tuning: the 700 hPa share is how far the spot rises from the model's ground toward 700 hPa (~3000 m)" },
];

/** Out-of-sample scores of the fit and its opponents (0.31). */
function Scores({ calib, model }: { calib: CalibFile; model: string }) {
  const g = calib.models[model].global, sc = g.score!, w = calib.windy_kmh ?? 20, k = calib.kite_kmh ?? [10, 60];
  const best = (col: "hidden_weeks" | "hidden_stations", f: keyof Score, hi = false) => {
    const v = CAND.map((c) => sc[col][c.key][f]).filter((x): x is number => x != null);
    return v.length ? (hi ? Math.max(...v) : Math.min(...v)) : null;
  };
  const cell = (col: "hidden_weeks" | "hidden_stations", c: Candidate, f: keyof Score) => {
    const v = sc[col][c][f], b = best(col, f, f === "kite");
    return <td className={v != null && v === b ? "best" : ""}>{v == null ? "–" : f === "kite" ? `${Math.round(v * 100)}%` : r1(v)}</td>;
  };
  const name = sc.opponent === "10m" ? "the plain 10 m wind" : "the fixed blend";
  return (
    <>
      <h3>Out of sample, {MODEL_LABEL[model] ?? model}</h3>
      <p className="muted small">Each candidate scored where it wasn't fitted. <b>Hidden weeks</b>: each block of whole weeks predicted by a fit made without it (open stations). <b>Hidden stations</b>: each quarter of the stations predicted by a fit made without them, so it says how good the map is where there is no station. Windy = {w} km/h or more observed or forecast; kiteable = {k[0]}–{k[1]} km/h, scored as the share of hours where "kiteable or not" came out right.</p>
      <div className="scroll">
        <table className="board">
          <thead>
            <tr><th rowSpan={2}>Candidate</th><th colSpan={3}>Hidden weeks</th><th colSpan={3}>Hidden stations</th></tr>
            <tr><th>windy</th><th>all hours</th><th>kiteable right</th><th>windy</th><th>all hours</th><th>kiteable right</th></tr>
          </thead>
          <tbody>
            {CAND.map((c) => (
              <tr key={c.key} title={c.note}>
                <td>{c.label}{c.key === sc.opponent ? <span className="tag">opponent</span> : null}</td>
                {cell("hidden_weeks", c.key, "windy")}{cell("hidden_weeks", c.key, "all")}{cell("hidden_weeks", c.key, "kite")}
                {cell("hidden_stations", c.key, "windy")}{cell("hidden_stations", c.key, "all")}{cell("hidden_stations", c.key, "kite")}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="small">
        {g.ready ? `The global fit is in use: it beats ${name} on windy hours by more than ${calib.margin ?? 0.3} km/h without losing more than that on all hours.`
          : `Not in use: it needs ${calib.min_global_h} h and to beat ${name} on windy hours by ${calib.margin ?? 0.3} km/h without losing more than that on all hours. The map shows ${name} instead.`}
        {sc.phys_beats_fit ? " The physics baseline beats the fit on windy hours: a sign the fit's shape (a share rising with elevation) is the wrong one. The map can't draw the physics baseline yet." : ""}
        {calib.qc ? ` Station QC left out ${Object.values(calib.qc.hours).reduce((a, b) => a + b, 0).toLocaleString()} suspect hours at ${calib.qc.stations} stations (${Object.entries(calib.qc.hours).map(([r, h]) => `${r}: ${h} h`).join(", ")}).` : ""}
      </p>
    </>
  );
}

export function SkillApp() {
  const calibQ = useQuery({ queryKey: ["calib"], queryFn: loadCalib, staleTime: 10 * 60e3 });
  const pairsQ = useQuery({ queryKey: ["pairs"], queryFn: loadPairs, staleTime: 10 * 60e3 });
  const wnQ = useQuery({ queryKey: ["wn"], queryFn: loadWindNinja, staleTime: 10 * 60e3 });
  const calib = calibQ.data ?? null, pairs = pairsQ.data ?? null, wn = wnQ.data ?? null;
  const [tune, setTune] = useTune();
  const [model, setModel] = useState("hrdps");
  const [days, setDays] = useState(30);
  const [source, setSource] = useState<Source>("all");
  const [scope, setScope] = useState<"open" | "all">("open");
  const [windy, setWindy] = useState(false);
  const [histVar, setHistVar] = useState<Variant>("fitted");
  const [sel, setSel] = useState<string | null>(null);
  const [sort, setSort] = useState<{ k: string; dir: 1 | -1 }>({ k: "elev", dir: -1 });

  if (calibQ.isError || pairsQ.isError) return <main className="skill"><p>Could not load the verification data.</p></main>;
  if (!pairs || calibQ.isLoading) return <main className="skill"><p className="muted">Loading the verification archive…</p></main>;
  if (!calib) return <main className="skill"><p>No calibration yet: the ingest writes it after its first pass with station data.</p></main>;
  return <Loaded {...{ calib, pairs, wn, tune, setTune, model, setModel, days, setDays, source, setSource, scope, setScope, windy, setWindy, histVar, setHistVar, sel, setSel, sort, setSort }} />;
}

interface LoadedProps {
  calib: CalibFile; pairs: PairsFile; wn: WnFile | null; tune: Tune; setTune: (t: Tune) => void;
  model: string; setModel: (m: string) => void; days: number; setDays: (d: number) => void;
  source: Source; setSource: (s: Source) => void; scope: "open" | "all"; setScope: (s: "open" | "all") => void;
  windy: boolean; setWindy: (b: boolean) => void; histVar: Variant; setHistVar: (v: Variant) => void;
  sel: string | null; setSel: (s: string | null) => void; sort: { k: string; dir: 1 | -1 }; setSort: (s: { k: string; dir: 1 | -1 }) => void;
}

function Loaded(p: LoadedProps) {
  const { calib, pairs, wn, tune, setTune, model, days, source, scope, windy, sel } = p;
  const models = Object.keys(pairs.models).sort((a, b) => Object.keys(MODEL_LABEL).indexOf(a) - Object.keys(MODEL_LABEL).indexOf(b));
  const filter: Filter = { days, source, minObs: windy ? calib.windy_kmh ?? 20 : 0 };
  const isOpen = (m: string, sid: string) => {
    const st = calib.models[m]?.stations[sid];
    return st ? !!st.open : (pairs.obs[sid]?.spd.reduce((a, b) => a + b, 0) ?? 0) / (pairs.obs[sid]?.spd.length || 1) >= 7;
  };
  // every model's pairs under the filters, and the stations in scope
  const byModel = useMemo(() => Object.fromEntries(models.map((m) => [m, stationPairs(pairs, m, filter)
    .filter((sp) => scope === "all" || isOpen(m, sp.id))])), [pairs, days, source, windy, scope, calib]);  // eslint-disable-line react-hooks/exhaustive-deps

  // scoreboard: mean over stations of each station's MAE (each station counts once)
  const board = useMemo(() => models.map((m) => {
    const mix = mixer(calib, tune, m, wn);
    const row: Record<string, number> = {};
    for (const v of VARIANTS) {
      const maes = byModel[m].map((sp) => stats(speeds(sp, mix(v.key, sp)), sp.obs)).filter((s) => s.n >= 6);
      row[v.key] = maes.length ? maes.reduce((a, s) => a + s.mae, 0) / maes.length : NaN;
      row[`${v.key}_bias`] = maes.length ? maes.reduce((a, s) => a + s.bias, 0) / maes.length : NaN;
    }
    row.n = byModel[m].reduce((a, sp) => a + sp.t.length, 0);
    row.st = byModel[m].length;
    return { m, row };
  }), [byModel, calib, tune, wn]);  // eslint-disable-line react-hooks/exhaustive-deps

  const mix = mixer(calib, tune, model, wn);
  const sps = byModel[model] ?? [];
  const cm = calib.models[model];

  const history: Line[] = useMemo(() => models.map((m) => {
    const mx = mixer(calib, tune, m, wn);
    return { key: m, label: MODEL_LABEL[m] ?? m, color: MODEL_COLORS[m] ?? "#9887ef", pts: dailyMae(byModel[m], (sp) => mx(p.histVar, sp)).map(([d, v]) => [d + 43200e3, v] as [number, number | null]) };
  }).filter((l) => l.pts.length), [byModel, p.histVar, calib, tune, wn]);  // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => sps.map((sp) => {
    const st = cm?.stations[sp.id];
    const r: Record<string, number | string | boolean | null> = {
      id: sp.id, name: pairs.stations[sp.id]?.name ?? sp.id, net: pairs.stations[sp.id]?.network ?? "", elev: sp.elev, n: sp.t.length,
      obs: sp.obs.reduce((a, b) => a + b, 0) / sp.obs.length, open: isOpen(model, sp.id),
      w: st?.w ?? null, scale: st?.scale ?? null, weight: st?.weight ?? null, ready: !!st?.ready, wn: !!st?.wn,
      speed: st?.speed ?? null, b: st?.b ?? null, turn: !!st?.turn,
      isTuned: !!tune.stations[sp.id]?.[model],
    };
    for (const v of VARIANTS) {
      const s = stats(speeds(sp, mix(v.key, sp)), sp.obs);
      r[v.key] = s.mae; r[`${v.key}_bias`] = s.bias;
    }
    return r;
  }), [sps, cm, tune, wn]);  // eslint-disable-line react-hooks/exhaustive-deps
  const sorted = [...rows].sort((a, b) => {
    const x = a[p.sort.k], y = b[p.sort.k];
    return (typeof x === "string" ? String(x).localeCompare(String(y)) : (Number(x) || 0) - (Number(y) || 0)) * p.sort.dir;
  });
  const th = (k: string, label: string, title?: string) => (
    <th key={k} onClick={() => p.setSort({ k, dir: p.sort.k === k ? (-p.sort.dir as 1 | -1) : (k === "name" ? 1 : -1) })} title={title}
      aria-sort={p.sort.k === k ? (p.sort.dir > 0 ? "ascending" : "descending") : "none"} className="sortable">{label}{p.sort.k === k ? (p.sort.dir > 0 ? " ▲" : " ▼") : ""}</th>
  );

  const selSp = sps.find((sp) => sp.id === sel) ?? null;
  const src = calib.sources[model];

  return (
    <main className="skill">
      <header>
        <div>
          <h1>Model vs stations</h1>
          <p className="muted">How each model's wind compares with what the weather stations measured, and the corrections fitted from that. The map's <b>Fitted</b> wind level uses them.</p>
        </div>
        <span><a href="/skill/snow/" className="back">Snowfall vs pillows</a> · <a href="/" className="back">← Map</a></span>
      </header>

      <section className="filters" aria-label="Filters">
        <label>Model <select value={model} onChange={(e) => { p.setModel(e.target.value); }}>
          {models.map((m) => <option key={m} value={m}>{MODEL_LABEL[m] ?? m}</option>)}</select></label>
        <label>Window <select value={days} onChange={(e) => p.setDays(+e.target.value)}>
          {[3, 7, 14, 30].map((d) => <option key={d} value={d}>last {d} days</option>)}</select></label>
        <label>Forecasts <select value={source} onChange={(e) => p.setSource(e.target.value as Source)}>
          <option value="all">all</option><option value="own">our runs only (0–24 h)</option><option value="archive">archive only</option></select></label>
        <label>Stations <select value={scope} onChange={(e) => p.setScope(e.target.value as "open" | "all")}>
          <option value="open">{calib.open_share != null ? `open (≥ ${Math.round(calib.open_share * 100)}% of hours at ${calib.windy_kmh ?? 20} km/h+)` : `open (mean ≥ ${calib.open_kmh ?? 7} km/h)`}</option><option value="all">all, incl. sheltered</option></select></label>
        <label className="check"><input type="checkbox" checked={windy} onChange={(e) => p.setWindy(e.target.checked)} /> windy hours only (observed ≥ {calib.windy_kmh ?? 20} km/h)</label>
      </section>

      <p className="muted small">
        Data: {Object.keys(pairs.stations).length} stations, last {pairs.days} days, one forecast per model and observed hour.
        {src ? ` ${model.toUpperCase()}: ${src.own.toLocaleString()} hours from our own runs (since Dec 7, 2026), ${src.archive.toLocaleString()} from Open-Meteo's archive of the model's first hours after each run.` : ""}
        {" "}The archive is close to the model's analysis, so it flatters the model a little next to our 0–24 h forecasts. Calibration {calib.generated.replace("T", " ").slice(0, 16)} UTC.
      </p>

      <section>
        <h2>Error by model</h2>
        <p className="muted small">Mean absolute error of the wind speed, km/h, averaged over stations (each station counts once). Lower is better; bias (forecast − observed) in brackets.</p>
        <div className="scroll">
          <table className="board">
            <thead><tr><th>Model</th><th>Stations</th><th>Hours</th>{VARIANTS.map((v) => <th key={v.key}><Key color={v.color} />{v.label}</th>)}</tr></thead>
            <tbody>
              {board.map(({ m, row }) => {
                const best = Math.min(...VARIANTS.map((v) => row[v.key]).filter(Number.isFinite));
                return (
                  <tr key={m} className={m === model ? "sel" : ""} onClick={() => p.setModel(m)}>
                    <td><Key color={MODEL_COLORS[m] ?? "#999"} />{MODEL_LABEL[m] ?? m}</td><td>{row.st}</td><td>{row.n.toLocaleString()}</td>
                    {VARIANTS.map((v) => (
                      <td key={v.key} className={row[v.key] === best ? "best" : ""}>{r1(row[v.key])} <span className="muted">({sgn(row[`${v.key}_bias`])})</span>{row[v.key] === best ? <span className="tag">best</span> : null}</td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {cm?.global.score ? <Scores calib={calib} model={model} /> : cm?.global.mae && (
          <p className="small">
            Out of sample (each block of whole weeks scored by a fit made without it), open stations: {model.toUpperCase()} blend {r1(cm.global.mae.cv_raw)} → fitted {r1(cm.global.mae.cv_cal)} km/h;
            windy hours {r1(cm.global.mae.raw_windy)} → {r1(cm.global.mae.cal_windy)}. {cm.global.ready ? "The global fit is in use." : `Not in use yet (needs ${calib.min_global_h} h and an out-of-sample gain).`}
          </p>
        )}
      </section>

      <section>
        <h2>Daily error over time</h2>
        <div className="row">
          <label>Wind <select value={p.histVar} onChange={(e) => p.setHistVar(e.target.value as Variant)}>
            {VARIANTS.map((v) => <option key={v.key} value={v.key}>{v.label}</option>)}</select></label>
          <span className="muted small">mean absolute error per day, all stations in scope</span>
        </div>
        <LineChart lines={history} unit="km/h" span="days" height={200} />
      </section>

      <GlobalTune {...{ calib, model, tune, setTune, sps, mix }} />

      <section>
        <h2>Error by station elevation</h2>
        <p className="muted small">Bias (forecast − observed, km/h) of the wind chosen above at each station: filled dots are open stations, rings sheltered. Click one to open it.</p>
        <Scatter selected={sel} onPick={p.setSel} yLabel="Bias" dots={rows.map((r) => ({
          id: String(r.id), label: String(r.name), x: Number(r.elev), y: Number(r[`${p.histVar}_bias`]), open: !!r.open,
          color: VARIANTS.find((v) => v.key === p.histVar)!.color,
        })).filter((d) => Number.isFinite(d.y))} />
      </section>

      <section>
        <h2>Stations · {MODEL_LABEL[model] ?? model}</h2>
        <p className="muted small">MAE km/h. "Own fit" is the station's 700 hPa share and scale, pulled toward the global fit while data is short; "used" where it beats the global fit out of sample by at least {calib.margin ?? 0.3} km/h. Click a row for its chart and tuning.</p>
        <div className="scroll">
          <table className="stations">
            <thead><tr>
              {th("name", "Station")}{th("elev", "Elev")}{th("n", "Hours")}{th("obs", "Obs mean")}
              {VARIANTS.map((v) => th(v.key, v.label))}{th("w", "Own fit", "700 hPa share × scale; WN = on WindNinja's 10 m wind; ^b = power law; arrow = speed by direction; turn = direction corrected")}
            </tr></thead>
            <tbody>
              {sorted.map((r) => {
                const best = Math.min(...VARIANTS.map((v) => Number(r[v.key])).filter(Number.isFinite));
                return (
                  <tr key={String(r.id)} className={r.id === sel ? "sel" : ""} onClick={() => p.setSel(r.id === sel ? null : String(r.id))}>
                    <td><b>{String(r.name)}</b><div className="muted small">{String(r.net)}{r.open ? "" : " · sheltered"}{r.isTuned ? " · tuned" : ""}</div></td>
                    <td>{Math.round(Number(r.elev))} m</td><td>{String(r.n)}</td><td>{r1(Number(r.obs))}</td>
                    {VARIANTS.map((v) => <td key={v.key} className={Number(r[v.key]) === best ? "best" : ""}>{r1(Number(r[v.key]))}</td>)}
                    <td className="small">{r.w == null ? "–" : `${Math.round(Number(r.w) * 100)}% ×${Number(r.scale).toFixed(2)}${r.wn ? " WN" : ""}${r.speed === "pow" && r.b != null ? ` ^${Number(r.b).toFixed(2)}` : ""}${r.speed === "arrow" ? " arrow" : ""}`}{r.ready ? <span className="tag">used</span> : null}{r.turn ? <span className="tag" title="direction turned by this station's own fit">turn</span> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {selSp && <StationDetail {...{ sp: selSp, calib, model, tune, setTune, mix, wn, name: pairs.stations[selSp.id]?.name ?? selSp.id, close: () => p.setSel(null) }} />}

      <footer className="muted small">
        Observations: Avalanche Canada stations (Parks Canada, BC MoTI, Kananaskis Country), Environment and Climate Change Canada incl. Parks Canada and BC Wildfire partner stations (GeoMet), Holfuy via winds.mobi.
        Model archive: <a href="https://open-meteo.com/">Open-Meteo</a> historical forecasts (CC BY 4.0). Method: ingest/slopewind/calib.py. Tuning is kept in this browser only.
      </footer>
    </main>
  );
}

function Key({ color }: { color: string }) {
  return <svg width="14" height="8" className="key" aria-hidden><line x1="1" x2="13" y1="4" y2="4" stroke={color} strokeWidth="2.5" strokeLinecap="round" /></svg>;
}

function Slider({ label, value, min, max, step, fmt, onChange }: { label: string; value: number; min: number; max: number; step: number; fmt: (v: number) => string; onChange: (v: number) => void }) {
  return (
    <label className="slider">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(+e.target.value)} />
      <output>{fmt(value)}</output>
    </label>
  );
}

/** The 700 hPa share against elevation for the default, fitted and tuned global rules. */
function WCurve({ fits }: { fits: { f: Fit; color: string; label: string; dashed?: boolean }[] }) {
  const W = 300, H = 120, P = { l: 38, r: 6, t: 8, b: 18 };
  const X = (e: number) => P.l + ((e - 500) / 3000) * (W - P.l - P.r), Y = (w: number) => P.t + (1 - w) * (H - P.t - P.b);
  const path = (f: Fit) => {
    let d = "";
    for (let e = 500; e <= 3500; e += 50) {
      const k = Math.min(1, Math.max(0, (e - f.lo) / Math.max(1, f.hi - f.lo)));
      d += `${d ? "L" : "M"}${X(e).toFixed(1)},${Y(f.wmax * k * k * (3 - 2 * k)).toFixed(1)}`;
    }
    return d;
  };
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: 360 }} role="img" aria-label="700 hPa share by elevation">
      {[0, 0.5, 1].map((v) => <g key={v}><line x1={P.l} x2={W - P.r} y1={Y(v)} y2={Y(v)} className="grid" /><text x={P.l - 4} y={Y(v) + 4} textAnchor="end" className="tick">{v * 100}%</text></g>)}
      {[1000, 2000, 3000].map((e) => <text key={e} x={X(e)} y={H - 4} textAnchor="middle" className="tick">{e} m</text>)}
      {fits.map((f) => <path key={f.label} d={path(f.f)} fill="none" stroke={f.color} strokeWidth="2" strokeDasharray={f.dashed ? "5 4" : undefined} />)}
    </svg>
  );
}

function GlobalTune({ calib, model, tune, setTune, sps, mix }: { calib: CalibFile; model: string; tune: Tune; setTune: (t: Tune) => void; sps: StationPairs[]; mix: ReturnType<typeof mixer> }) {
  const cm = calib.models[model];
  const fitted: Fit = cm?.global ?? DEFAULT_FIT;
  const cur = tune.global[model] ?? fitted;
  const set = (patch: Partial<Fit>) => setTune({ ...tune, global: { ...tune.global, [model]: { ...cur, ...patch } } });
  const maeOf = (f: Fit) => {
    const s = sps.map((sp) => stats(speeds(sp, globalMix(f, sp.elev)), sp.obs)).filter((x) => x.n >= 6);
    return s.length ? s.reduce((a, x) => a + x.mae, 0) / s.length : NaN;
  };
  const tunedMae = sps.length ? sps.map((sp) => stats(speeds(sp, mix("tuned", sp)), sp.obs)).filter((x) => x.n >= 6) : [];
  return (
    <section className="tune">
      <h2>Tune · {MODEL_LABEL[model] ?? model}, everywhere</h2>
      <p className="muted small">The map's Fitted wind away from stations: wind = scale × (10 m wind blended toward the 700 hPa wind), with the 700 hPa share rising from <i>from</i> to <i>to</i> elevation up to <i>max share</i>.
        Errors below are for the stations in scope, with this rule everywhere (no station fits).</p>
      <div className="tune-grid">
        <div>
          <Slider label="from" value={cur.lo} min={0} max={3500} step={50} fmt={(v) => `${v} m`} onChange={(lo) => set({ lo, hi: Math.max(lo + 100, cur.hi) })} />
          <Slider label="to" value={cur.hi} min={200} max={4500} step={50} fmt={(v) => `${v} m`} onChange={(hi) => set({ hi, lo: Math.min(hi - 100, cur.lo) })} />
          <Slider label="max share" value={cur.wmax} min={0} max={1} step={0.05} fmt={(v) => `${Math.round(v * 100)}%`} onChange={(wmax) => set({ wmax })} />
          <Slider label="scale" value={cur.scale} min={0.3} max={2.5} step={0.01} fmt={(v) => `×${v.toFixed(2)}`} onChange={(scale) => set({ scale })} />
          <div className="row">
            <button onClick={() => { const g = { ...tune.global }; delete g[model]; setTune({ ...tune, global: g }); }}>Use fitted</button>
            <button onClick={() => set({ ...DEFAULT_FIT })}>App default</button>
            <button onClick={() => setTune(emptyTune())} title="Forget all tuning in this browser">Clear all</button>
          </div>
        </div>
        <div>
          <WCurve fits={[
            { f: DEFAULT_FIT, color: VCOLOR.blend, label: "default", dashed: true },
            { f: fitted, color: VCOLOR.fitted, label: "fitted" },
            ...(tune.global[model] ? [{ f: cur, color: VCOLOR.tuned, label: "tuned" }] : []),
          ]} />
          <table className="mini">
            <tbody>
              <tr><td><Key color={VCOLOR.blend} />App default blend</td><td>{r1(maeOf(DEFAULT_FIT))}</td></tr>
              <tr><td><Key color={VCOLOR.fitted} />Fitted {cm?.global.ready ? "" : "(not in use yet)"}: {Math.round(fitted.lo)}–{Math.round(fitted.hi)} m, max {Math.round(fitted.wmax * 100)}%, ×{fitted.scale.toFixed(2)}</td><td>{r1(maeOf(fitted))}</td></tr>
              {tune.global[model] && <tr><td><Key color={VCOLOR.tuned} />Yours</td><td>{r1(maeOf(cur))}</td></tr>}
              {tunedMae.length > 0 && <tr><td>Yours incl. station tuning/fits</td><td>{r1(tunedMae.reduce((a, x) => a + x.mae, 0) / tunedMae.length)}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
      <label className="check onmap">
        <input type="checkbox" checked={tune.on} onChange={(e) => setTune({ ...tune, on: e.target.checked })} />
        Use my tuning on the map (this browser only; otherwise the map uses the fitted values once they're ready)
      </label>
    </section>
  );
}

function StationDetail({ sp, calib, model, tune, setTune, mix, wn, name, close }: {
  sp: StationPairs; calib: CalibFile; model: string; tune: Tune; setTune: (t: Tune) => void; mix: ReturnType<typeof mixer>; wn: WnFile | null; name: string; close: () => void;
}) {
  const st = calib.models[model]?.stations[sp.id];
  const t0 = wn?.sites[`st:${sp.id}`]?.table;
  const table = t0 && Object.keys(t0).length >= 16 ? t0 : null;
  const own = tune.stations[sp.id]?.[model];
  const cur: StationFit = own ?? (st ? { w: st.w, scale: st.scale, wn: st.wn, ...(st.speed === "pow" ? { b: st.b } : {}), ...(st.speed === "arrow" ? { arrow: true, z: st.z } : {}) } : { w: 0, scale: 1 });
  const set = (f: StationFit) => setTune({ ...tune, stations: { ...tune.stations, [sp.id]: { ...tune.stations[sp.id], [model]: f } } });
  const clear = () => {
    const s = { ...tune.stations, [sp.id]: { ...tune.stations[sp.id] } };
    delete s[sp.id][model];
    setTune({ ...tune, stations: s });
  };
  const lines: Line[] = [
    { key: "obs", label: "Observed", color: OBS_COLOR, strong: true, pts: sp.t.map((t, i) => [t, sp.obs[i]]) },
    ...VARIANTS.map((v) => {
      const m = mix(v.key, sp);
      return { key: v.key, label: v.label, color: v.color, pts: sp.t.map((t, i) => [t, mixSpeed(sp.uv[i], m)] as [number, number]) };
    }),
  ];
  const mine = stats(speeds(sp, stationMix(cur, table)), sp.obs);
  return (
    <section className="detail">
      <div className="row between">
        <h2>{name} · {Math.round(sp.elev)} m · {MODEL_LABEL[model] ?? model}</h2>
        <button onClick={close} aria-label="Close station">✕</button>
      </div>
      {st && (
        <p className="small">
          Fitted here on {st.n} h: {Math.round(st.w_fit * 100)}% of the 700 hPa wind ×{st.scale_fit.toFixed(2)}{st.wn ? " on WindNinja's 10 m wind" : ""};
          used as {Math.round(st.w * 100)}% ×{st.scale.toFixed(2)} after pulling toward the global fit ({Math.round(st.weight * 100)}% own).
          Out of sample: global {r1(st.mae.cv_global)} vs station fit {r1(st.mae.cv_station)} km/h → {st.ready ? "station fit in use" : `not used (needs an out-of-sample gain of at least ${calib.margin ?? 0.3} km/h and ${calib.min_station_h} h of data)`}.
        </p>
      )}
      {st && (st.speed === "pow" || st.speed === "arrow" || st.dir) && (
        <p className="small">
          {st.speed === "pow" && st.b != null && <>Speed: this station's power law, ×{st.scale.toFixed(2)} at 25 km/h growing as speed^{st.b.toFixed(2)} (hidden weeks, windy hours: {r1(st.mae.cv_station_windy)} → {r1(st.mae.cv_pow_windy)} km/h). </>}
          {st.speed === "arrow" && <>Speed: this station's arrow fit, which stretches the wind by its direction (hidden weeks, windy hours: {r1(st.mae.cv_station_windy)} → {r1(st.mae.cv_arrow_windy)} km/h). </>}
          {st.dir && <>Direction, hours of 15 km/h or more on hidden weeks: median error {r1(st.dir.model)}° as the model has it, {r1(st.dir.turned)}° turned ({st.dir.n} h) → {st.turn ? "turn in use" : "not turned (needs 3° better and 24 hours)"}.</>}
        </p>
      )}
      <LineChart lines={lines} unit="km/h" height={240} />
      <div className="tune-grid">
        <div>
          <h3>Tune this station</h3>
          <Slider label="700 hPa share" value={cur.w} min={0} max={1} step={0.02} fmt={(v) => `${Math.round(v * 100)}%`} onChange={(w) => set({ ...cur, w })} />
          <Slider label="scale" value={cur.scale} min={0.15} max={3} step={0.01} fmt={(v) => `×${v.toFixed(2)}`} onChange={(scale) => set({ ...cur, scale })} />
          {table && <label className="check"><input type="checkbox" checked={!!cur.wn} onChange={(e) => set({ ...cur, wn: e.target.checked })} /> on WindNinja's terrain-adjusted 10 m wind</label>}
          <div className="row">
            <button onClick={() => { const f = fitStation(sp, cur.wn ? table : null); set({ w: f.w, scale: f.scale, wn: f.wn }); }}>Fit to this window</button>
            <button onClick={clear} disabled={!own}>Clear</button>
          </div>
        </div>
        <div className="small">
          <p>With these settings: MAE <b>{r1(mine.mae)}</b> km/h, bias {sgn(mine.bias)}, over {mine.n} h{own ? "" : " (showing the fitted values; move a slider to tune)"}.</p>
          <p className="muted">"Fit to this window" fits only the hours shown, so a short window overfits. The ingest's fit uses everything it has and checks itself out of sample.</p>
        </div>
      </div>
    </section>
  );
}
