import type { HereCtx } from "../lib/spotcorr";
import type { FitUse } from "../lib/calib";
import { AUTO } from "../lib/bestmodel";
import { useState } from "react";
import type { SetSettings } from "../hooks/useSettings";
import { fmtTime } from "../lib/format";
import { SNOW_MIN_SLOPE } from "../lib/snow";
import type { Settings } from "../lib/settings";
import type { Manifest } from "../lib/types";
import { CorrectionsButton, CorrectionsModal } from "./CorrectionsModal";
import { useCalib } from "../hooks/queries";
import { notBest } from "../lib/corrections";
import { slopeText } from "../lib/slopecolor";
import { Legend } from "./Legend";
import { UNITS, UNIT_LABEL, type Unit, fmtSpeed, fromInput, toInput, unitFactor, unitLabel } from "../lib/units";

/** A segmented radio group. */
function Seg<T extends string | number>({ name, value, options, onChange, className = "seg", disabled }: {
  name: string; value: T; options: [T, string][]; onChange: (v: T) => void; className?: string; disabled?: boolean;
}) {
  return (
    <div className={className} role="radiogroup" id={name}>
      {options.map(([v, label]) => (
        <label key={String(v)}>
          <input type="radio" name={name} value={String(v)} checked={v === value} disabled={disabled} onChange={() => onChange(v)} />{label}
        </label>
      ))}
    </div>
  );
}
export { Seg };

/** Number input that keeps what's typed and only reports numbers (an empty box is ignored). */
function NumField({ id, value, onChange, speed, ...rest }: {
  id: string; value: number; onChange: (v: number) => void; min: number; max: number; step: number; "aria-label": string;
  /** A wind speed: stored in km/h, shown and typed in the chosen unit. Key it by the unit so it reads the new one. */
  speed?: boolean;
}) {
  const [text, setText] = useState(speed ? toInput(value) : String(value));
  const f = speed ? unitFactor() : 1;
  return (
    <input type="number" id={id} value={text} {...rest} min={rest.min * f} max={speed ? +(rest.max * f).toFixed(1) : rest.max} step={speed && f < 0.5 ? 0.1 : rest.step}
      onChange={(e) => { setText(e.target.value); if (e.target.value !== "") onChange(speed ? fromInput(+e.target.value) : +e.target.value); }} />
  );
}

function ModelSelect({ id, label, value, manifest, auto, disabled, onChange }: {
  /** The model AUTO gives now: offers "Best available". */
  auto?: string;
  id: string; label: string; value: string; manifest: Manifest | null; disabled?: boolean; onChange: (v: string) => void;
}) {
  return (
    <select id={id} aria-label={label} value={manifest ? value : ""} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {manifest && auto != null && <option value={AUTO}>Best available{auto && ` (now ${auto})`}</option>}
      {manifest && Object.entries(manifest.models).map(([k, m]) => (
        <option key={k} value={k}>{m.keys.length ? m.label : `${m.label} (no data yet)`}</option>
      ))}
    </select>
  );
}

export function Controls({ s, picked, set, manifest, hidden, fit = null, here = null, onAddPin }: {
  /** s.a is the model shown now; `picked` the one asked for, or AUTO. */
  s: Settings; picked: string; set: SetSettings; manifest: Manifest | null; hidden: boolean; fit?: FitUse | null; /** The open spot, for the corrections dialog. */ here?: HereCtx | null; onAddPin: () => void }) {
  const [corr, setCorr] = useState(false);
  const calib = useCalib();
  const modelLabel = manifest?.models[s.a]?.label ?? s.a;
  return (
    <div id="controls" role="tabpanel" aria-labelledby="tabMap" hidden={hidden}>
      <p className="lede">Model wind against each slope{s.comp === 0 && s.compare !== "diff" && <>: <b style={{ color: slopeText(0) }}>green</b> blows up it (or over flat ground), <b style={{ color: slopeText(90) }}>red</b> across it, <b style={{ color: slopeText(180) }}>blue</b> down it. The stronger the wind, the more solid and darker the colour</>}. Click the map for a forecast at that spot.</p>

      <fieldset>
        <legend>Model</legend>
        <div className="row" style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <ModelSelect id="modelA" label="Model" value={picked} manifest={manifest} auto={picked === AUTO ? modelLabel : ""} onChange={(a) => set({ a })} />
          <CorrectionsButton changed={notBest(s)} onClick={() => setCorr(true)} />
        </div>
        {picked !== AUTO && picked !== s.a && <p className="hint" id="standIn">{manifest?.models[picked]?.label ?? picked} has no data at this time, so this shows {modelLabel}, the best one that does.</p>}
        {corr && <CorrectionsModal s={s} set={set} calib={calib} fit={fit} modelLabel={modelLabel} here={here} onClose={() => setCorr(false)} />}
      </fieldset>

      <fieldset>
        <legend>Show</legend>
        <Seg name="comp" value={s.comp} onChange={(comp) => set({ comp })} options={[[0, "Up / down slope"], [1, "Cross-slope"], [2, "Snow transport"]]} />
        {s.comp === 2 && (
          <p className="hint">Where the selected model's wind moved snow over the 24 h before the selected time, on slopes of {SNOW_MIN_SLOPE}° and up:
            loading on lee slopes, cross-loading, scouring on windward ones. Yellow stripes: reverse loading (loaded now, scoured the week before).
            Snow supply comes from the model's recent snowfall at ~2200 m. An indicator only, not an avalanche forecast:
            check <a href="https://avalanche.ca/forecasts" target="_blank" rel="noopener">avalanche.ca</a>.</p>
        )}
        <label className="row check"><input type="checkbox" id="arrows" checked={s.arrows} onChange={(e) => set({ arrows: e.target.checked })} /> Wind arrows</label>
        <label className="row check"><input type="checkbox" id="stripes" checked={s.stripes} onChange={(e) => set({ stripes: e.target.checked })} /> Wind stripes (where the kite filter passes)</label>
        <label className="row check"><input type="checkbox" id="stations" checked={s.stations} onChange={(e) => set({ stations: e.target.checked })} /> Weather stations (observed wind)</label>
        <label className="row check"><input type="checkbox" id="prov" checked={s.prov} onChange={(e) => set({ prov: e.target.checked })} /> Provisional pins (candidate sites)</label>
      </fieldset>

      <fieldset>
        <legend>Compare</legend>
        <Seg name="compare" value={s.compare} disabled={s.comp === 2} onChange={(compare) => set({ compare })} options={[["off", "Off"], ["swipe", "Swipe"], ["diff", "A − B"]]} />
        <ModelSelect id="modelB" label="Compare with model" value={s.b} manifest={manifest} disabled={s.compare === "off"} onChange={(b) => set({ b })} />
      </fieldset>

      <fieldset>
        <legend><label><input type="checkbox" id="filter" checked={s.filter} disabled={s.compare === "diff"} onChange={(e) => set({ filter: e.target.checked })} /> Kite filter</label></legend>
        <div className="range2">
          <span>Wind</span>
          <NumField key={`smin${s.units}`} speed id="smin" min={0} max={150} step={1} aria-label={`Minimum wind ${unitLabel()}`} value={s.smin} onChange={(smin) => set({ smin })} />
          <span>–</span>
          <NumField key={`smax${s.units}`} speed id="smax" min={0} max={150} step={1} aria-label={`Maximum wind ${unitLabel()}`} value={s.smax} onChange={(smax) => set({ smax })} />
          <span>{unitLabel()}</span>
        </div>
        <div className="range2">
          <span>Slope</span>
          <NumField id="slmin" min={0} max={90} step={1} aria-label="Minimum slope degrees" value={s.slmin} onChange={(slmin) => set({ slmin })} />
          <span>–</span>
          <NumField id="slmax" min={0} max={90} step={1} aria-label="Maximum slope degrees" value={s.slmax} onChange={(slmax) => set({ slmax })} />
          <span>°</span>
        </div>
        <div className="range2">
          <span>Flat ground below</span>
          <NumField id="flatdeg" min={0} max={15} step={1} aria-label="Flat ground threshold degrees" value={s.flatDeg} onChange={(flatDeg) => set({ flatDeg })} />
          <span>°</span>
        </div>
        <div className="range2">
          <span>Off upslope ≤</span>
          <NumField id="maxoff" min={0} max={180} step={5} aria-label="Maximum angle off straight upslope" value={s.maxOff} onChange={(maxOff) => set({ maxOff })} />
          <span>°</span>
        </div>
        <div className="range2 tight">
          <span>Upwind: up to</span>
          <NumField id="updeg" min={0} max={90} step={1} aria-label="Upwind: steepest slope degrees, 0 turns it off" value={s.upDeg} onChange={(upDeg) => set({ upDeg })} />
          <span>° against</span>
          <NumField key={`upkmh${s.units}`} speed id="upkmh" min={0} max={150} step={1} aria-label={`Upwind: against this wind ${unitLabel()}`} value={s.upKmh} onChange={(upKmh) => set({ upKmh })} />
          <span>{unitLabel()}</span>
        </div>
        <p className="hint">Terrain outside these limits is washed out in pale grey. In the up/down view, wind below the minimum just fades to nearly clear, with the filter on or off. Flat ground (lakes, meadows) kites in any direction, so it only needs the wind range.</p>
        <p className="hint">Upwind adds slopes you can kite with the wind blowing down them: steeper in light wind, only flats at the maximum wind. 0° turns it off. While it's on, up-slope and cross winds pass on any slope up to the maximum, so the minimum slope and “Off upslope” change little.</p>
      </fieldset>

      <fieldset>
        <legend>Base map</legend>
        <Seg name="base" value={s.base} onChange={(base) => set({ base })} options={[["light", "Light"], ["topo", "Topo"], ["satellite", "Satellite"]]} />
        <div className="row">3D terrain</div>
        <Seg name="relief" className="seg small" value={s.relief} onChange={(relief) => set({ relief })}
          options={[["auto", "When tilted"], ["on", "Always"], ["off", "Off"]]} />
        <label className="row check"><input type="checkbox" id="labels" checked={s.labels} onChange={(e) => set({ labels: e.target.checked })} /> Peaks, huts &amp; trails on top</label>
        <label className="row">Opacity <input type="range" id="opacity" min={0.2} max={1} step={0.05} value={s.opacity} onChange={(e) => set({ opacity: +e.target.value })} /></label>
        <label className="row">Full colour at <input type="range" id="scale" min={10} max={80} step={5} value={s.scale} onChange={(e) => set({ scale: +e.target.value })} /> <output id="scaleOut">{s.comp === 0 && s.compare !== "diff" ? "" : "±"}{fmtSpeed(s.scale)} {unitLabel()}</output></label>
      </fieldset>

      <Legend s={s} manifest={manifest} />

      <p className="credits">
        Weather: <a href="https://eccc-msc.github.io/open-data/" target="_blank" rel="noopener">ECCC MSC open data</a> (HRDPS, RDPS, GDPS),{" "}
        <a href="https://www.nco.ncep.noaa.gov/pmb/products/rrfs/" target="_blank" rel="noopener">NOAA</a> (RRFS{manifest?.models.gfs && <>, <a href="https://registry.opendata.aws/noaa-gfs-bdp-pds/" target="_blank" rel="noopener">GFS</a></>}),{" "}
        ECMWF IFS{manifest?.models.aifs && " and AIFS"}: Copyright © ECMWF, <a href="https://www.ecmwf.int/en/forecasts/datasets/open-data" target="_blank" rel="noopener">ECMWF open data</a>,{" "}
        <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a> (regridded).
        Stations: <a href="https://avalanche.ca/weather/stations" target="_blank" rel="noopener">Avalanche Canada</a>{" "}
        (Parks Canada, BC MoTI, Kananaskis Country),{" "}
        <a href="https://weather.gc.ca/" target="_blank" rel="noopener">Environment Canada</a>.
        Terrain: <a href="https://open.canada.ca/data/en/dataset/18752265-bda3-498c-a4ba-9dfe68cb98da" target="_blank" rel="noopener">NRCan MRDEM</a>,
        Open Government Licence – Canada.
        Thanks to <a href="https://github.com/AndrewLoeppky" target="_blank" rel="noopener">Andrew Leopold</a>.
        <br /><b>Model output, not observations, and not an avalanche forecast.</b>{" "}
        Check <a href="https://avalanche.ca/forecasts" target="_blank" rel="noopener">avalanche.ca</a> before you go.
      </p>
      <div className="how">
        <a href="/how/">How it all works</a>
        <Seg name="units" className="seg small" value={s.units} onChange={(units) => set({ units })} options={UNITS.map((u) => [u, UNIT_LABEL[u]] as [Unit, string])} />
      </div>
      <button type="button" id="addPinBtn" className="addpin-btn" onClick={onAddPin}>Add pin</button>
      <p className="updated" id="updated">{manifest ? `Data updated ${fmtTime(Date.parse(manifest.updated))}` : ""}</p>
    </div>
  );
}
