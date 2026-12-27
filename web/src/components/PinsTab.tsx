import { useEffect, useRef, useState } from "react";
import type { SpotState } from "../hooks/useSpotSeries";
import type { PinsApi } from "../hooks/usePins";
import type { Gusty, Suits, Word } from "../lib/verdict";
import { gustsText, spotVerdict, type SpotVerdict } from "../lib/spotsummary";
import { GustBadge, SUITS } from "./SpotSummary";
import type { SetSettings } from "../hooks/useSettings";
import { SlopeDiagram } from "./SlopeDiagram";
import { compass, facing } from "../lib/data";
import type { CardInfo, WindRange } from "../lib/glyph";
import { weatherText } from "../lib/met";
import type { PinExtras } from "../lib/pins";
import { DIRS, SITES, type Dir, type ProvSite } from "../lib/provisional";
import { pinLabel, pinLetter, type Settings } from "../lib/settings";
import { DIR_DEG, rankAcross, rankSpots, tierOf, type Spot, type Tier } from "../lib/spots";
import type { Terrain } from "../lib/types";
import { Glyph } from "./Glyph";
import { fmtSpeed, unitLabel } from "../lib/units";
import { thisHour } from "../lib/format";

export interface PinView {
  terrain: Terrain | null;
  info: CardInfo;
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
  /** Each spot's series (hooks/useSpotSeries), for the pinned times; `views` has the answer at the selected time. */
  states: ReadonlyMap<string, SpotState>;
  /** The panel is open (not collapsed). */
  shown?: boolean;
}

/** How long the list waits for every spot's series before it orders what it has. */
const LOAD_WAIT_MS = 8000;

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

/** What a pinned-time cell shows: a tier, null (no data for the model then) or undefined (loading). */
type Cell = { tier: Tier; word: Word; suits: Suits; gusty: Gusty | null } | null | undefined;

/** One cell per pinned time: ★ good from a best direction, ✓ good, – not, ? no data; … while loading; ! gusty. */
function PinnedCols({ times, at }: { times: number[]; at: (t: number) => Cell }) {
  return (
    <span className="pt-cols">
      {times.map((t, i) => {
        const k = at(t);
        const what = `${pinLabel(t)}: ${k === undefined ? "loading" : k === null ? "no data" : `${k.word}, ${SUITS[k.suits][1]}${k.gusty ? `, ${k.gusty.toLowerCase()}` : ""}`}`;
        return <span key={t} className={`pt-c${k == null ? (k === null ? " nd" : " ld") : ` g${k.tier}`}`} title={what} aria-label={what}>
          {pinLetter(i)}{k === undefined ? "…" : k === null ? "?" : MARK[k.tier]}{k?.gusty && <b className="pt-gust">!</b>}</span>;
      })}
    </span>
  );
}

function SpotRow({ spot, view, tier, failed, bearing, range, busy, pinned, onOpen, onAdd, onDismiss, onRename, onDelete, onSaveDirs }: {
  spot: Spot; view: PinView | undefined; tier: 0 | 1 | 2; bearing: number; range: WindRange; busy: boolean;
  /** Part of the forecast (or all of it) couldn't be read. */
  failed: boolean;
  pinned: { times: number[]; at: (t: number) => Cell } | null;
  onOpen: () => void; onAdd: () => void; onDismiss: () => void; onRename: () => void; onDelete: () => void;
  onSaveDirs: (patch: PinExtras) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const t = view?.terrain ?? null;
  const info = view?.info;
  const w = info?.wind, a: SpotVerdict | null | undefined = info?.answer;
  const wxt = weatherText(info?.wx);
  return (
    <li tabIndex={0} data-id={spot.id} className={spot.pin ? undefined : "prov"} onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) onOpen(); }}>
      <span className="pin-name"><Rosette spot={spot} from={w ? w.from : null} good={tier < 2} />
        <span className="nm" title={spot.name}>{spot.name}</span>
        {!spot.pin && <span className="tag">provisional</span>}
        {pinned && <PinnedCols {...pinned} />}
      </span>
      <span className="pin-wind">
        {a === undefined ? <span className="pin-wx">{failed ? "couldn’t load" : "loading…"}</span> : !a || !w ? (failed ? "couldn’t load" : t ? "no data" : "outside area") : (
          <>
            <span className={`chip${tier < 2 ? " on" : ""}`}>{a.word}</span>
            <Glyph info={info!} bearing={bearing} range={range} size={34} /><b>{fmtSpeed(a.speed)}</b> {unitLabel()} {compass(a.from)} <span className="pin-wx">{gustsText(a) ?? "gusts not known"}</span><GustBadge v={a} />
            {failed && <span className="pin-wx">data missing</span>}
          </>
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

export function PinsTab({ hidden, api, spots, views, bearing, range, s, set, dismissed, setDismissed, onOpen, onAdd, toast, states, shown = true }: Props) {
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

  // the answer at the selected time (App's views) and at each pinned time, the spot view's (lib/spotsummary)
  const pt = s.pt;
  const answerThen = (p: Spot, t: number): SpotVerdict | null | undefined => {
    const state = states.get(p.id);
    return state === "error" ? null : state && spotVerdict(state.series, p, t);
  };
  const byId = new Map(spots.map((p) => [p.id, p]));
  const windNow = (id: string) => views.get(id)?.info.answer;
  const then = new Map(spots.map((p) => [p.id, new Map(pt.map((t) => [t, answerThen(p, t)]))]));
  const windThen = (id: string, t: number) => then.get(id)?.get(t);
  const across = pt.length > 0;
  let ranked = across ? rankAcross(spots, pt, windThen, windNow)
    : rankSpots(spots, windNow).map((r) => ({ ...r, good: r.tier < 2 ? 1 : 0 }));
  // while series load, rows keep their last place and group (no jumping as files arrive), new spots last: they move once
  // all are in, or once after LOAD_WAIT_MS with what is there. Another time or level is ranked at once, and no row is
  // in a good group without an answer that is good.
  const complete = spots.every((p) => states.get(p.id) !== undefined);
  const waiting = !hidden && shown && !complete;
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!waiting) { setLate(false); return; }
    const id = setTimeout(() => setLate(true), LOAD_WAIT_MS);
    return () => clearTimeout(id);
  }, [waiting]);
  const asked = [s.t, pt.join(), s.level, s.wn].join("|");
  const last = useRef<{ asked: string; ids: string[]; good: ReadonlySet<string> }>({ asked: "", ids: [], good: new Set() });
  const lateRanked = useRef(false);
  if (!complete && asked === last.current.asked && (!late || lateRanked.current)) {
    const { ids, good: was } = last.current;
    const order = [...byId.keys()];
    const at = (id: string) => { const i = ids.indexOf(id); return i < 0 ? ids.length + order.indexOf(id) : i; };
    ranked = ranked.map((r) => ({ ...r, good: was.has(r.spot.id) ? r.good : 0 })).sort((a, b) => at(a.spot.id) - at(b.spot.id));
  } else if (!hidden && shown) { // a closed list has only the drawn pins' series: no order to keep
    lateRanked.current = !complete && late;
    last.current = { asked, ids: ranked.map((r) => r.spot.id), good: new Set(ranked.filter((r) => r.good > 0).map((r) => r.spot.id)) };
  }
  const good = ranked.filter((r) => r.good > 0);
  const others = ranked.filter((r) => r.good === 0);
  const pinnedOf = (spot: Spot) => (across ? {
    times: pt,
    at: (t: number): Cell => {
      const a = windThen(spot.id, t);
      return a && { tier: tierOf(spot, a), word: a.word, suits: a.suits, gusty: a.gusty };
    },
  } : null);
  const failed = (id: string) => { const state = states.get(id); return state === "error" || !!state?.failed; };
  const gone = SITES.filter((x) => dismissed.has(x.id));
  const list = (rs: typeof ranked) => (
    <ul className="spot-list">
      {rs.map(({ spot, tier }) => (
        <SpotRow key={spot.id} spot={spot} tier={tier} failed={failed(spot.id)} view={views.get(spot.id)} bearing={bearing} range={range} busy={busy.has(spot.id)} pinned={pinnedOf(spot)}
          onOpen={() => onOpen(spot)} onAdd={() => add(spot.site!)} onDismiss={() => setDismissed(spot.id, true)}
          onRename={() => rename(spot)} onDelete={() => remove(spot)} onSaveDirs={(patch) => saveDirs(spot, patch)} />
      ))}
    </ul>
  );
  return (
    <div id="pins" role="tabpanel" aria-labelledby="tabPins" hidden={hidden}>
      <p className="hint" id="pinHint" hidden={spots.length > 0}>No spots yet. Click the map, then <b>Pin</b> in the forecast panel to add a place. Wind is for the time selected below.</p>
      <p className="hint warn" id="pinError" hidden={ok}>Couldn't reach the pin server; showing the last list.</p>
      <p className="hint">Words and wind are the middle of all models, as in each spot’s own view. The map colours show the selected model.</p>
      <label className="row check"><input type="checkbox" id="provShow" checked={s.prov} onChange={(e) => set({ prov: e.target.checked })} /> Show provisional sites on the map (dashed circles)</label>
      {across && (
        <p className="pt-head">
          <span>{pt.map((t, i) => <span key={t}>{i > 0 && " · "}<b className="pt-l">{pinLetter(i)}</b> {pinLabel(t)}</span>)}</span>
          <span>★ good, best direction · ✓ good · ! gusty</span>
        </p>
      )}
      {good.length > 0 && <><h3 className="grp g">{across ? "Good at a pinned time" : s.t === thisHour() || !Number.isFinite(s.t) ? "Good now" : `Good at ${pinLabel(s.t)}`} · {good.length}</h3>{list(good)}</>}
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
