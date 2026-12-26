import { useCallback, useRef, useState } from "react";
import { usePinnedWinds } from "../hooks/usePinnedWinds";
import { useListGusts } from "../hooks/useSpotSeries";
import type { WindCtx } from "../lib/point";
import type { PinsApi } from "../hooks/usePins";
import { gustyOf, type Gusty } from "../lib/verdict";
import { GustBadge } from "./SpotSummary";
import type { SetSettings } from "../hooks/useSettings";
import { bftLabel } from "../lib/slopediagram";
import { SlopeDiagram } from "./SlopeDiagram";
import { compass, facing } from "../lib/data";
import type { WindRange } from "../lib/glyph";
import { weatherText } from "../lib/met";
import type { PinExtras } from "../lib/pins";
import { DIRS, SITES, type Dir, type ProvSite } from "../lib/provisional";
import { pinLabel, pinLetter, type Settings } from "../lib/settings";
import { DIR_DEG, rankAcross, rankSpots, tierOf, type Spot, type Tier, type WindNow } from "../lib/spots";
import type { GlyphInfo, Terrain } from "../lib/types";
import { Glyph } from "./Glyph";
import { fmtSpeed, unitLabel } from "../lib/units";
import { fmtTime } from "../lib/format";

export interface PinView {
  terrain: Terrain | null;
  info: GlyphInfo;
}

interface Props {
  hidden: boolean;
  api: PinsApi;
  /** Pins and provisional sites in one list (lib/spots mergeSpots). */
  spots: Spot[];
  views: Map<string, PinView>;
  bearing: number;
  range: WindRange;
  s: Settings;
  set: SetSettings;
  dismissed: ReadonlySet<string>;
  setDismissed: (id: string, on: boolean) => void;
  onOpen: (spot: Spot) => void;
  /** Add the site to the shared pins; resolves false if that failed (the caller says why). */
  onAdd: (site: ProvSite) => Promise<boolean>;
  toast: (msg: string) => void;
  /** How the list reads the wind (App's), so the pinned times read it the same way. */
  ctx?: WindCtx | null;
  /** The model to read at a time (lib/bestmodel). */
  modelOf: (t: number) => string;
  /** The panel is open (not collapsed): pinned-time winds are only fetched then. */
  shown?: boolean;
}

const host = (url: string) => {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
};

function Details({ site }: { site: ProvSite }) {
  return (
    <details className="prov-details" onClick={(e) => e.stopPropagation()}>
      <summary>Details</summary>
      <dl>
        <dt>Aspects</dt><dd>{site.aspects}</dd>
        <dt>Terrain</dt><dd>{site.terrain}</dd>
        <dt>Access</dt><dd>{site.access}</dd>
        {site.hut && <><dt>Hut</dt><dd>{site.hut}</dd></>}
        <dt>Cautions</dt><dd className="prov-caution">{site.cautions}</dd>
        {site.reports === false && <><dt>Reports</dt><dd>No kiting reports found: picked from the terrain.</dd></>}
        {site.sources.length > 0 && (
          <><dt>Sources</dt><dd>{site.sources.map((u, i) => (
            <span key={u}>{i > 0 && " · "}<a href={u} target="_blank" rel="noopener">{host(u)}</a></span>
          ))}</dd></>
        )}
      </dl>
    </details>
  );
}

/** Compass badge: the 8 directions, those it works in lit, the really good ones brighter; a needle for the wind now. */
function Rosette({ spot, from, good }: { spot: Spot; from: number | null; good: boolean }) {
  const c = 17;
  const pt = (deg: number, r: number) => [c + r * Math.sin((deg * Math.PI) / 180), c - r * Math.cos((deg * Math.PI) / 180)];
  return (
    <svg className={`rosette${good ? " good" : ""}`} width="34" height="34" viewBox="0 0 34 34" role="img"
      aria-label={`Works for wind from ${spot.acceptable.join(" ") || "no listed direction"}${spot.preferred.length ? `; best from ${spot.preferred.join(" ")}` : ""}`}>
      <circle cx={c} cy={c} r="16" className="ring" />
      {DIRS.map((d) => {
        const [x, y] = pt(DIR_DEG[d], 11.5);
        const k = spot.preferred.includes(d) ? "p" : spot.acceptable.includes(d) ? "a" : "";
        return <circle key={d} cx={x} cy={y} r="3.2" className={`dot ${k}`} />;
      })}
      {from !== null && (() => { const [x, y] = pt(from, 15); return <line x1={c} y1={c} x2={x} y2={y} className="needle" />; })()}
    </svg>
  );
}

function DirEditor({ spot, onSave, onClose }: { spot: Spot; onSave: (patch: PinExtras) => void; onClose: () => void }) {
  // click cycles a direction: not listed, works, really good
  const [acc, setAcc] = useState<Dir[]>(spot.acceptable.filter((d) => !spot.preferred.includes(d)));
  const [pref, setPref] = useState<Dir[]>(spot.preferred);
  const [desc, setDesc] = useState(spot.description);
  const [touched, setTouched] = useState(false);
  const cycle = (d: Dir) => {
    setTouched(true);
    if (pref.includes(d)) setPref(pref.filter((x) => x !== d));
    else if (acc.includes(d)) { setAcc(acc.filter((x) => x !== d)); setPref([...pref, d]); }
    else setAcc([...acc, d]);
  };
  return (
    <div className="dir-editor" onClick={(e) => e.stopPropagation()}>
      <p className="hint">Wind from: tap once for works, twice for really good, three times to clear.</p>
      <div className="chips8">
        {DIRS.map((d) => <button key={d} className={pref.includes(d) ? "p" : acc.includes(d) ? "a" : ""} onClick={() => cycle(d)}>{d}</button>)}
      </div>
      <textarea className="dir-desc" rows={2} maxLength={500} placeholder="A few words about the spot (optional)" value={desc} onChange={(e) => setDesc(e.target.value)} />
      <div className="pin-actions">
        <button className="text" onClick={() => onSave({
          description: desc, // directions only when changed here, so ones borrowed from a nearby site aren't saved
          ...(touched ? { acceptable: DIRS.filter((d) => acc.includes(d) || pref.includes(d)), preferred: DIRS.filter((d) => pref.includes(d)) } : {}),
        })}>Save for everyone</button>
        {spot.pin?.acceptable != null && spot.site && <button className="text" title="Forget the saved directions; use the nearest listed site's" onClick={() => onSave({ acceptable: null, preferred: null })}>Use nearby site's directions</button>}
        <button className="text" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

const MARK = ["★", "✓", "–"] as const;
const WORD = ["great", "good", "not kiteable"] as const;

/** What a pinned-time cell shows: a tier, null (no data for the model then) or undefined (loading). */
type Cell = { tier: Tier; gusty: Gusty | null } | null | undefined;

/** One cell per pinned time: ★ great, ✓ good, – not, ? no data; … while loading; ! gusty. */
function PinnedCols({ times, at, model, loading }: { times: number[]; at: (t: number) => Cell; model: (t: number) => string; loading: boolean }) {
  return (
    <span className={`pt-cols${loading ? " loading" : ""}`}>
      {times.map((t, i) => {
        const k = at(t);
        const what = k === undefined ? `${pinLabel(t)}: loading` : k === null ? `no data for ${model(t)} at ${fmtTime(t)}` : `${pinLabel(t)}: ${WORD[k.tier]}${k.gusty ? `, ${k.gusty.toLowerCase()}` : ""} (${model(t)})`;
        return <span key={t} className={`pt-c${k == null ? (k === null ? " nd" : " ld") : ` g${k.tier}`}`} title={what} aria-label={what}>
          {pinLetter(i)}{k === undefined ? "…" : k === null ? "?" : MARK[k.tier]}{k?.gusty && <b className="pt-gust">!</b>}</span>;
      })}
    </span>
  );
}

function SpotRow({ spot, view, tier, gust, bearing, range, busy, pinned, onOpen, onAdd, onDismiss, onRename, onDelete, onSaveDirs }: {
  spot: Spot; view: PinView | undefined; tier: 0 | 1 | 2; bearing: number; range: WindRange; busy: boolean;
  /** Undefined: gusts not asked for (the wind alone rules the spot out); "wait": on their way; null: unknown. */
  gust: number | "wait" | null | undefined;
  pinned: { times: number[]; at: (t: number) => Cell; model: (t: number) => string; loading: boolean } | null;
  onOpen: () => void; onAdd: () => void; onDismiss: () => void; onRename: () => void; onDelete: () => void;
  onSaveDirs: (patch: PinExtras) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const t = view?.terrain ?? null;
  const info = view?.info;
  const w = info?.wind;
  const wxt = weatherText(info?.wx);
  const best = tier === 0; // preferred direction, without gusts or wind too big for great (lib/spots tierOf)
  return (
    <li tabIndex={0} data-id={spot.id} className={spot.pin ? undefined : "prov"} onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) onOpen(); }}>
      <span className="pin-name"><Rosette spot={spot} from={w ? w.from : null} good={tier < 2} />
        <span className="nm" title={spot.name}>{spot.name}</span>
        {!spot.pin && <span className="tag">provisional</span>}
        {pinned && <PinnedCols {...pinned} />}
      </span>
      <span className="pin-wind">
        {tier < 2 && <span className="chip on">{best ? "Great" : "Good"}</span>}
        {!view ? "–" : !w ? (t ? "no data" : "outside area") : (
          <><Glyph info={info!} bearing={bearing} range={range} size={34} /><b>{fmtSpeed(w.speed)}</b> {unitLabel()} {compass(w.from)} <span className="bft">· {bftLabel(w.speed)}</span> {gust !== undefined && <span className="pin-wx">{gust === "wait" ? "gust …" : gust === null ? "gusts unknown" : `gust ${fmtSpeed(gust)}`}</span>}{typeof gust === "number" && <GustBadge v={{ gusty: gustyOf(w.speed, gust) }} />}</>
        )}
      </span>
      <div className="pin-sub">
        {w && !info!.flat && <SlopeDiagram aspect={(Math.atan2(t!.de, t!.dn) * 180) / Math.PI} slope={info!.slope} wind={w} size={22} compact bearing={bearing} />}
        {!view ? <span>… m · …°</span> : t && <span>{Math.round(t.elev)} m · {info!.flat ? "flat ground" : `${Math.round(t.slope)}° ${facing(t)}`}</span>}
        {wxt && <span className="pin-wx">{wxt.join(" · ")}</span>}
        {spot.pin && (
          <span className="pin-tools">
            <button title="Edit the wind directions and description" onClick={(e) => { e.stopPropagation(); setEditing((v) => !v); }}>⌖</button>
            <button title="Rename (for everyone)" onClick={(e) => { e.stopPropagation(); onRename(); }}>✎</button>
            <button title="Delete (for everyone)" onClick={(e) => { e.stopPropagation(); onDelete(); }}>✕</button>
          </span>
        )}
      </div>
      {spot.description && <p className="prov-why spot-desc">{spot.description}</p>}
      {editing && spot.pin && <DirEditor spot={spot} onClose={() => setEditing(false)} onSave={(patch) => onSaveDirs(patch).then(() => setEditing(false), () => undefined)} />}
      {spot.site && !spot.pin && (
        <div onClick={(e) => e.stopPropagation()}>
          <Details site={spot.site} />
          <div className="prov-actions">
            <button className="text" disabled={busy} onClick={onAdd}>{busy ? "Adding…" : "Add to pins"}</button>
            <button className="text" onClick={onDismiss} title="Hide it from this list and the map (in this browser)">Bad idea</button>
          </div>
        </div>
      )}
    </li>
  );
}

export function PinsTab({ hidden, api, spots, views, bearing, range, s, set, dismissed, setDismissed, onOpen, onAdd, toast, ctx = null, modelOf, shown = true }: Props) {
  const { ok, local, uploading } = api;
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [showDismissed, setShowDismissed] = useState(false);
  const rename = async (p: Spot) => {
    const n = prompt("Rename this pin for everyone", p.name);
    if (!n || !n.trim() || n.trim() === p.name) return;
    try { await api.rename(p.pin!, n); } catch (err) { toast((err as Error).message); }
  };
  const remove = async (p: Spot) => {
    if (!confirm(`Delete "${p.name}" from the shared list? Everyone will lose it.`)) return;
    try { await api.remove(p.pin!); } catch (err) { toast((err as Error).message); }
  };
  const saveDirs = async (p: Spot, patch: PinExtras) => {
    try { await api.edit(p.pin!, patch); } catch (err) { toast((err as Error).message); throw err; }
  };
  const add = async (site: ProvSite) => {
    setBusy((b) => new Set(b).add(site.id));
    await onAdd(site);
    setBusy((b) => { const n = new Set(b); n.delete(site.id); return n; });
  };

  // pinned times: wind at each spot then (hooks/usePinnedWinds), ranked by how many of them are kiteable
  const pt = s.pt;
  const terrainOf = useCallback((id: string) => views.get(id)?.terrain, [views]);
  const { winds: pinnedWind, loading } = usePinnedWinds(ctx, modelOf, pt, spots, terrainOf, !hidden && shown && pt.length > 0);
  // gusts, so that a gusty spot says so and isn't called great; unknown until they are all in (hooks/useSpotSeries useListGusts)
  const meanNow = (id: string) => views.get(id)?.info.wind;
  const gustable = spots.filter((p) => [meanNow(p.id), ...pt.map((t) => pinnedWind.get(p.id)?.get(t))].some((w) => w && tierOf(p, w) < 2));
  const gusts = useListGusts(ctx?.manifest ?? null, ctx?.choice, gustable, terrainOf, !hidden && shown);
  const gustAt = gusts.at;
  const gusted = (w: WindNow, id: string, t: number): WindNow => ({ from: w.from, speed: w.speed, gust: gustAt(id, t) });
  const windNow = (id: string) => { const w = meanNow(id); return w && gusted(w, id, s.t); };
  const windThen = (id: string, t: number) => { const w = pinnedWind.get(id)?.get(t); return w && gusted(w, id, t); };
  const across = pt.length > 0;
  let ranked = across ? rankAcross(spots, pt, windThen, windNow)
    : rankSpots(spots, windNow).map((r) => ({ ...r, good: r.tier < 2 ? 1 : 0 }));
  // while pinned winds (and then their gusts) load, rows keep their last place and group (no jumping); new spots go last
  const last = useRef<{ ids: string[]; good: ReadonlySet<string> } | null>(null);
  if (across && (loading || gusts.holding) && last.current) {
    const { ids, good: was } = last.current;
    const at = (id: string) => { const i = ids.indexOf(id); return i < 0 ? ids.length : i; };
    ranked = ranked.map((r) => ({ ...r, good: was.has(r.spot.id) ? 1 : 0 })).sort((a, b) => at(a.spot.id) - at(b.spot.id));
  } else {
    last.current = { ids: ranked.map((r) => r.spot.id), good: new Set(ranked.filter((r) => r.good > 0).map((r) => r.spot.id)) };
  }
  const good = ranked.filter((r) => r.good > 0);
  const others = ranked.filter((r) => r.good === 0);
  const model = (t: number) => ctx?.manifest?.models[modelOf(t)]?.label || modelOf(t);
  const pinnedOf = (spot: Spot) => (across ? {
    times: pt, model, loading,
    at: (t: number): Cell => {
      const row = pinnedWind.get(spot.id);
      if (!row?.has(t)) return undefined;
      const w = windThen(spot.id, t);
      return w ? { tier: tierOf(spot, w), gusty: gustyOf(w.speed, w.gust) } : null;
    },
  } : null);
  const gustOf = (id: string) => (!gusts.asked || !gustable.some((p) => p.id === id) ? undefined : gusts.pending(id) ? "wait" : gustAt(id, s.t));
  const gone = SITES.filter((x) => dismissed.has(x.id));
  const list = (rs: typeof ranked) => (
    <ul className="spot-list">
      {rs.map(({ spot, tier }) => (
        <SpotRow key={spot.id} spot={spot} tier={tier} gust={gustOf(spot.id)} view={views.get(spot.id)} bearing={bearing} range={range} busy={busy.has(spot.id)} pinned={pinnedOf(spot)}
          onOpen={() => onOpen(spot)} onAdd={() => add(spot.site!)} onDismiss={() => setDismissed(spot.id, true)}
          onRename={() => rename(spot)} onDelete={() => remove(spot)} onSaveDirs={(patch) => saveDirs(spot, patch)} />
      ))}
    </ul>
  );
  return (
    <div id="pins" role="tabpanel" aria-labelledby="tabPins" hidden={hidden}>
      <p className="hint" id="pinHint" hidden={spots.length > 0}>No spots yet. Click the map, then <b>Pin</b> in the forecast panel to add a place. Wind is for the time and model selected below.</p>
      <p className="hint warn" id="pinError" hidden={ok}>Couldn't reach the pin server; showing the last list.</p>
      <label className="row check"><input type="checkbox" id="provShow" checked={s.prov} onChange={(e) => set({ prov: e.target.checked })} /> Show provisional sites on the map (dashed circles)</label>
      {across && (
        <p className="pt-head">
          <span>{pt.map((t, i) => <span key={t}>{i > 0 && " · "}<b className="pt-l">{pinLetter(i)}</b> {pinLabel(t)}</span>)}</span>
          <span>★ great · ✓ good · ! gusty</span>
        </p>
      )}
      {good.length > 0 && <><h3 className="grp g">{across ? "Good at a pinned time" : "Good now"} · {good.length}</h3>{list(good)}</>}
      {others.length > 0 && <>{good.length > 0 && <h3 className="grp">Others</h3>}{list(others)}</>}
      {gone.length > 0 && (
        <div className="prov-dismissed">
          <button className="text" aria-expanded={showDismissed} onClick={() => setShowDismissed((v) => !v)}>
            {showDismissed ? "Hide dismissed" : `Show ${gone.length} dismissed`}
          </button>
          {showDismissed && (
            <ul className="prov-list">
              {gone.map((site) => (
                <li key={site.id} className="prov-item gone">
                  <span className="pin-name" title={site.name}>{site.name}</span>
                  <button className="text" onClick={() => setDismissed(site.id, false)}>Undo</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="local-pins" id="localPins" hidden={local.length === 0}>
        <p><span id="localCount">{local.length} pin{local.length === 1 ? " is" : "s are"}</span> saved only in this browser (from before pins were shared).</p>
        <div className="pin-actions">
          <button id="uploadLocal" className="text" disabled={uploading} onClick={api.uploadLocal}>Add to the shared list</button>
          <button id="discardLocal" className="text" onClick={() => { if (confirm("Forget the pins saved only in this browser?")) api.discardLocal(); }}>Forget them</button>
        </div>
      </div>
      <p className="hint">Pins are shared: everyone using this map sees the same list, and anyone can add, rename or delete them. Provisional sites are researched candidates, not verified kite spots: check the rules before you go (Jasper bans land kiting; in Banff, Yoho, Kootenay and Glacier ask Parks Canada first). Dismissed ones are remembered in this browser only.</p>
    </div>
  );
}
