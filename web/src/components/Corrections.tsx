// The wind corrections as switches, shared by the map panel (under the model) and the point view.
// Both read and write the same settings: height blend and fitted share the wind level (level 2 and
// 3), "700 hPa instead" is level 1, and none ticked is plain 10 m wind (level 0). The map can only
// apply those four levels; WindNinja and gap flow are drawn at pins and stations, and the latest
// reading belongs to a station's forecast view.

import type { FitUse } from "../lib/calib";
import type { SetSettings } from "../hooks/useSettings";
import { short } from "../lib/corrections";
import { gapModels, gapPlace, type GapFile } from "../lib/gap";
import { BLEND, INFO, available, toggle, type CorrId, type Spot } from "../lib/pipeline";
import type { Settings } from "../lib/settings";
import { Info } from "./Info";
import { renderUnits } from "../lib/units";

/** On the fitted level, which correction each model gets here: "HRDPS, GDPS: the fitted station correction; RRFS: plain 10 m wind (no fit yet)". */
export function fitSummary(models: string[], labels: Record<string, string>, fits: Record<string, FitUse>): string {
  const kind = (f: FitUse | undefined) => !f || f.source === "default" ? "plain 10 m wind (no fit yet)"
    : `${f.source === "tuned" ? "your tuned" : "the fitted"} ${f.station ? "station" : "global"} correction${f.wn ? " (with WindNinja)" : ""}`;
  const groups = new Map<string, string[]>();
  for (const m of models) { const k = kind(fits[m]); groups.set(k, [...(groups.get(k) ?? []), short(labels[m] ?? m)]); }
  return [...groups].map(([k, ms]) => `${ms.join(", ")}: ${k}`).join("; ");
}

interface Props {
  s: Settings; set: SetSettings;
  /** "map": the map panel (what the map can apply, the rest marked); "point": the point view. */
  where: "map" | "point";
  spot?: Spot; gap?: GapFile | null; models?: string[]; labels?: Record<string, string>; fits?: Record<string, FitUse> | null;
  /** Map panel: the map model's global fit, and its name. */
  fit?: FitUse | null; modelLabel?: string;
  /** Stations on a model with a passed latest-reading test: the line to show (used, or why not), else undefined. */
  nowNote?: string | null;
}

export function Corrections({ s, set, where, spot = { elev: 0, wn: null, fit: null }, gap = null, models = [], labels = {}, fits = null, fit = null, modelLabel = "", nowNote }: Props) {
  const map = where === "map";
  const free = s.level === 1;
  const box = (id: CorrId, checked: boolean, label: string, extra?: React.ReactNode, note?: string) => (
    <div className={`corr-item${free ? " disabled" : ""}`} key={id}>
      <label title={free ? "The 700 hPa wind is shown as is: switch it off to correct the surface wind" : undefined}>
        <input type="checkbox" checked={checked} disabled={free} onChange={(e) => set(toggle(id, e.target.checked, s.level))} /> {label}
      </label>
      <Info inline={map} info={INFO[id]}>{extra}{note && <p className="info-note">{note}</p>}</Info>
    </div>
  );
  const spotOnly = <span className="corr-scope"> · pins &amp; stations only</span>;
  return (
    <div id={map ? "mapCorr" : "ptCorr"} className="corrs info-host" aria-label={map ? "Wind corrections" : "Corrections, applied to every model"}>
      <div className="corr-head">Corrections <span>{map ? "map: 10 m unless blend, fitted or 700 hPa" : "applied to every model"}</span></div>
      <div className="corr-list">
        {box("height", s.level === 2, !map && !available("height", spot) ? "Height blend (no effect below 1,600 m)" : "Height blend", null,
          !map && s.level === 2 && spot.wn && s.wn ? "Here WindNinja replaces it while WindNinja is on; the map still uses it." : undefined)}
        {box("fit", s.level === 3, "Fitted to stations",
          map ? fit && <p><b>{modelLabel} on the map:</b> {renderUnits(fit.how)}. <i>{renderUnits(fit.about)}.</i></p> : fits && <p>{fitSummary(models, labels, fits)}.</p>)}
        {!map && nowNote !== undefined && (
          <div className="corr-item" key="now">
            <label title="Follows “Fitted to stations”: it corrects that wind"><input type="checkbox" checked={s.level === 3 && !!nowNote && !nowNote.startsWith("Not used")} disabled /> Latest reading</label>
            <Info inline={map} info={INFO.now}>{nowNote && <p className="info-note">{nowNote}</p>}</Info>
            {nowNote && <div className="st-src">{nowNote}</div>}
          </div>
        )}
        {map
          ? <div className={`corr-item${free ? " disabled" : ""}`} key="wn">
              <label title={free ? "The 700 hPa wind is shown as is: switch it off to correct the surface wind" : undefined}><input type="checkbox" checked={s.wn} disabled={free} onChange={(e) => set(toggle("wn", e.target.checked, s.level))} /> WindNinja terrain{spotOnly}</label>
              <Info inline={map} info={INFO.wn} />
            </div>
          : spot.wn && box("wn", s.wn, "WindNinja terrain")}
        {map
          ? <div className="corr-item" key="gap">
              <label><input type="checkbox" checked={s.gap} onChange={(e) => set({ gap: e.target.checked })} /> Gap flow{spotOnly}</label>
              <Info inline={map} info={INFO.gap} />
            </div>
          : gap && (
            <div className="corr-item" key="gap">
              {gapModels(gap).length
                ? <label><input type="checkbox" checked={s.gap} onChange={(e) => set({ gap: e.target.checked })} /> Gap flow ({gapPlace(gap.site)}: {gapModels(gap).map((m) => short(labels[m] ?? m)).join(", ")})</label>
                : <label className="muted"><input type="checkbox" disabled /> Gap flow ({gapPlace(gap.site)}): no model's estimate has passed verification yet</label>}
              <Info inline={map} info={INFO.gap} />
            </div>
          )}
        <div className="corr-item" key="free">
          <label><input type="checkbox" checked={free} onChange={(e) => set(toggle("free", e.target.checked, s.level))} /> 700 hPa instead</label>
          <Info inline={map} info={INFO.free} />
        </div>
      </div>
      {map && s.level === 3 && (
        <p className="hint">{fit && fit.source !== "default" ? `${modelLabel} has a fit: the map shows it.` : `${modelLabel} has no fit yet: the map shows plain 10 m.`} <a href="/skill">Model vs stations →</a></p>
      )}
      {map && s.level === 2 && (
        <p className="hint">10 m on valley floors, 700 hPa on ridges, mixed between {BLEND[0]}–{BLEND[1]} m. It ran 15–35 km/h high at high stations: an upper bound on exposed ridgetops. <a href="/skill">Model vs stations →</a></p>
      )}
      {map && s.level <= 1 && (
        <p className="hint">{s.level === 0 ? "Plain 10 m wind, closest at the stations, sheltered or not. " : ""}A clicked spot shows every model with these corrections.</p>
      )}
    </div>
  );
}
