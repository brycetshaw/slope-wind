import type { FitUse } from "../lib/calib";
import { useState } from "react";
import type { SetSettings } from "../hooks/useSettings";
import { fmtTime } from "../lib/format";
import { BLEND } from "../lib/pipeline";
import { SNOW_MIN_SLOPE } from "../lib/snow";
import type { Settings } from "../lib/settings";
import type { Manifest } from "../lib/types";
import { Legend } from "./Legend";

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
function NumField({ id, value, onChange, ...rest }: {
  id: string; value: number; onChange: (v: number) => void; min: number; max: number; step: number; "aria-label": string;
}) {
  const [text, setText] = useState(String(value));
  return (
    <input type="number" id={id} value={text} {...rest}
      onChange={(e) => { setText(e.target.value); if (e.target.value !== "") onChange(+e.target.value); }} />
  );
}

function ModelSelect({ id, label, value, manifest, disabled, onChange }: {
  id: string; label: string; value: string; manifest: Manifest | null; disabled?: boolean; onChange: (v: string) => void;
}) {
  return (
    <select id={id} aria-label={label} value={manifest ? value : ""} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {manifest && Object.entries(manifest.models).map(([k, m]) => (
        <option key={k} value={k}>{m.keys.length ? m.label : `${m.label} (no data yet)`}</option>
      ))}
    </select>
  );
}

export function Controls({ s, set, manifest, hidden, fit = null }: { s: Settings; set: SetSettings; manifest: Manifest | null; hidden: boolean; fit?: FitUse | null }) {
  return (
    <div id="controls" role="tabpanel" aria-labelledby="tabMap" hidden={hidden}>
      <p className="lede">Model wind blowing <b className="up">up</b> or <b className="down">down</b> each slope, or <b className="xl">across</b> it; <b className="fl">flat ground</b> by total wind. Click the map for a forecast at that spot.</p>

      <fieldset>
        <legend>Model</legend>
        <ModelSelect id="modelA" label="Model" value={s.a} manifest={manifest} onChange={(a) => set({ a })} />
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
        <legend>Wind level</legend>
        <Seg name="level" value={s.level} onChange={(level) => set({ level })} options={[[0, "10 m"], [1, "700 hPa"], [2, "Blend"], [3, "Fitted"]]} />
        <p className="hint">The model above is what the map draws. A clicked spot shows every model, with these corrections applied to all of them (plus WindNinja and gap flow at pins and stations).</p>
        {s.level === 3
          ? <p className="hint">Fitted: the 10 m wind blended toward 700 hPa and scaled, as fitted to the open weather stations (at a station, its own fit).
              Still a model, not the wind at your spot. <a href="/skill">Model vs stations, and tuning →</a>
              {fit && <><br /><b>{manifest?.models[s.a]?.label ?? s.a} on the map:</b> {fit.how}. <i>{fit.about}.</i></>}</p>
          : <p className="hint">10 m is closest at the stations, sheltered or not. Blend: 10 m on valley floors, 700 hPa (~3000 m) on ridges, mixed between {BLEND[0]}–{BLEND[1]} m; it ran 15–35 km/h high at high stations, so read it as an upper bound on exposed ridgetops. <a href="/skill">Model vs stations →</a></p>}
      </fieldset>

      <fieldset>
        <legend><label><input type="checkbox" id="filter" checked={s.filter} disabled={s.compare === "diff"} onChange={(e) => set({ filter: e.target.checked })} /> Kite filter</label></legend>
        <div className="range2">
          <span>Wind</span>
          <NumField id="smin" min={0} max={150} step={1} aria-label="Minimum wind km/h" value={s.smin} onChange={(smin) => set({ smin })} />
          <span>–</span>
          <NumField id="smax" min={0} max={150} step={1} aria-label="Maximum wind km/h" value={s.smax} onChange={(smax) => set({ smax })} />
          <span>km/h</span>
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
        <p className="hint">Slopes outside these limits are washed out. Flat ground (lakes, meadows) kites in any direction, so it only needs the wind range.</p>
      </fieldset>

      <fieldset>
        <legend>Base map</legend>
        <Seg name="base" value={s.base} onChange={(base) => set({ base })} options={[["light", "Light"], ["topo", "Topo"], ["satellite", "Satellite"]]} />
        <div className="row">3D terrain</div>
        <Seg name="relief" className="seg small" value={s.relief} onChange={(relief) => set({ relief })}
          options={[["auto", "When tilted"], ["on", "Always"], ["off", "Off"]]} />
        <label className="row check"><input type="checkbox" id="labels" checked={s.labels} onChange={(e) => set({ labels: e.target.checked })} /> Peaks, huts &amp; trails on top</label>
        <label className="row">Opacity <input type="range" id="opacity" min={0.2} max={1} step={0.05} value={s.opacity} onChange={(e) => set({ opacity: +e.target.value })} /></label>
        <label className="row">Full colour at <input type="range" id="scale" min={10} max={80} step={5} value={s.scale} onChange={(e) => set({ scale: +e.target.value })} /> <output id="scaleOut">±{s.scale} km/h</output></label>
      </fieldset>

      <Legend s={s} manifest={manifest} />

      <p className="credits">
        Weather: <a href="https://eccc-msc.github.io/open-data/" target="_blank" rel="noopener">ECCC MSC open data</a> (HRDPS, RDPS, GDPS),{" "}
        <a href="https://www.nco.ncep.noaa.gov/pmb/products/rrfs/" target="_blank" rel="noopener">NOAA</a> (RRFS),{" "}
        ECMWF IFS: Copyright © ECMWF, <a href="https://www.ecmwf.int/en/forecasts/datasets/open-data" target="_blank" rel="noopener">ECMWF open data</a>,{" "}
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
      <p className="how"><a href="/how/">How it all works</a></p>
      <p className="updated" id="updated">{manifest ? `Data updated ${fmtTime(Date.parse(manifest.updated))}` : ""}</p>
    </div>
  );
}
