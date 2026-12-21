import type { PinsApi } from "../hooks/usePins";
import { bftLabel } from "../lib/slopediagram";
import { SlopeDiagram } from "./SlopeDiagram";
import { compass, facing } from "../lib/data";
import { signed } from "../lib/format";
import type { WindRange } from "../lib/glyph";
import { weatherText } from "../lib/met";
import { offUpslope, slopeText } from "../lib/slopecolor";
import type { GlyphInfo, Pin, Terrain } from "../lib/types";
import { Glyph } from "./Glyph";

export interface PinView {
  terrain: Terrain | null;
  info: GlyphInfo;
}

interface Props {
  hidden: boolean;
  api: PinsApi;
  views: Map<string, PinView>;
  bearing: number;
  range: WindRange;
  onOpen: (p: Pin) => void;
  toast: (msg: string) => void;
}

function PinRow({ p, view, bearing, range, onOpen, onRename, onDelete }: {
  p: Pin; view: PinView | undefined; bearing: number; range: WindRange; onOpen: () => void; onRename: () => void; onDelete: () => void;
}) {
  const t = view?.terrain ?? null;
  const info = view?.info;
  const w = info?.wind;
  const wxt = weatherText(info?.wx);
  return (
    <li tabIndex={0} data-id={p.id} onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter") onOpen(); }}>
      <span className="pin-name">{p.name}</span>
      <span className="pin-wind">
        {!view ? "–" : !w ? (t ? "no data" : "outside area") : (
          <><Glyph info={info!} bearing={bearing} range={range} size={34} /><b>{Math.round(w.speed)}</b> km/h {compass(w.from)} <span className="bft">· {bftLabel(w.speed)}</span></>
        )}
      </span>
      <div className="pin-sub">
        {w && !info!.flat && (
          <>
            <span style={{ color: slopeText(offUpslope(w.up, w.speed, info!.slope)) }}>{w.up >= 0 ? "↑" : "↓"} {signed(w.up)} {w.up >= 0 ? "uphill" : "downhill"}</span>
            <SlopeDiagram aspect={(Math.atan2(t!.de, t!.dn) * 180) / Math.PI} slope={info!.slope} wind={w} size={22} compact />
          </>
        )}
        {!view ? <span>… m · …°</span> : t && <span>{Math.round(t.elev)} m · {info!.flat ? "flat ground" : `${Math.round(t.slope)}° ${facing(t)}`}</span>}
        {wxt && <span className="pin-wx">{wxt.join(" · ")}</span>}
        <span className="pin-tools">
          <button title="Rename (for everyone)" onClick={(e) => { e.stopPropagation(); onRename(); }}>✎</button>
          <button title="Delete (for everyone)" onClick={(e) => { e.stopPropagation(); onDelete(); }}>✕</button>
        </span>
      </div>
    </li>
  );
}

export function PinsTab({ hidden, api, views, bearing, range, onOpen, toast }: Props) {
  const { pins, ok, local, uploading } = api;
  const rename = async (p: Pin) => {
    const n = prompt("Rename this pin for everyone", p.name);
    if (!n || !n.trim() || n.trim() === p.name) return;
    try { await api.rename(p, n); } catch (err) { toast((err as Error).message); }
  };
  const remove = async (p: Pin) => {
    if (!confirm(`Delete "${p.name}" from the shared list? Everyone will lose it.`)) return;
    try { await api.remove(p); } catch (err) { toast((err as Error).message); }
  };
  return (
    <div id="pins" role="tabpanel" aria-labelledby="tabPins" hidden={hidden}>
      <p className="hint" id="pinHint" hidden={pins.length > 0}>No pins yet. Click the map, then <b>Pin</b> in the forecast panel to add a place. Wind is for the time and model selected below.</p>
      <p className="hint warn" id="pinError" hidden={ok}>Couldn't reach the pin server; showing the last list.</p>
      <ul id="pinList">
        {pins.map((p) => (
          <PinRow key={p.id} p={p} view={views.get(p.id)} bearing={bearing} range={range}
            onOpen={() => onOpen(p)} onRename={() => rename(p)} onDelete={() => remove(p)} />
        ))}
      </ul>
      <div className="local-pins" id="localPins" hidden={local.length === 0}>
        <p><span id="localCount">{local.length} pin{local.length === 1 ? " is" : "s are"}</span> saved only in this browser (from before pins were shared).</p>
        <div className="pin-actions">
          <button id="uploadLocal" className="text" disabled={uploading} onClick={api.uploadLocal}>Add to the shared list</button>
          <button id="discardLocal" className="text" onClick={() => { if (confirm("Forget the pins saved only in this browser?")) api.discardLocal(); }}>Forget them</button>
        </div>
      </div>
      <p className="hint">Pins are shared: everyone using this map sees the same list, and anyone can add, rename or delete them.</p>
    </div>
  );
}
