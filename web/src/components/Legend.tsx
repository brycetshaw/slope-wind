import { legendModel } from "../lib/legend";
import type { Settings } from "../lib/settings";
import type { Manifest } from "../lib/types";

export function Legend({ s, manifest }: { s: Settings; manifest: Manifest | null }) {
  const L = legendModel(s, manifest);
  return (
    <div id="legend" aria-live="polite">
      <div className="ramp" style={{ background: L.ramp }} />
      <div className="ramp-labels">{L.labels.map((n) => <span key={n}>{n}</span>)}</div>
      {L.fade && (
        <>
          <div className="ramp fade"><i style={{ background: L.fade.ramp }} /></div>
          <div className="ramp-labels fade"><span>0</span>{L.fade.min && <span className="min" style={{ left: `${L.fade.min.at * 100}%` }}>{L.fade.min.label}</span>}<span>{L.fade.full}</span></div>
          <div className="ramp-what">{L.fade.text}</div>
        </>
      )}
      <div className="legend-note">
        {L.notes.map((n) => (
          <span key={n.text}>
            {n.swatch && <i className="swatch" style={{ background: n.swatch, opacity: n.opacity, width: n.wide ? "22px" : undefined }} />}
            {n.text}
          </span>
        ))}
      </div>
    </div>
  );
}
