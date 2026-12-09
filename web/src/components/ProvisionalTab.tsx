import { useState } from "react";
import type { SetSettings } from "../hooks/useSettings";
import { DIRS, SITES, groupSites, matchPin, windText, type Dir, type ProvSite } from "../lib/provisional";
import type { Settings } from "../lib/settings";
import type { Pin } from "../lib/types";

interface Props {
  hidden: boolean;
  s: Settings;
  set: SetSettings;
  pins: Pin[];
  dismissed: ReadonlySet<string>;
  setDismissed: (id: string, on: boolean) => void;
  /** Add the site to the shared pins; resolves false if that failed (the caller says why). */
  onAdd: (site: ProvSite) => Promise<boolean>;
  /** Fly there and open its point view (the pin's, if it was added). */
  onOpen: (site: ProvSite, pin: Pin | null) => void;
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

function SiteRow({ site, pin, wind, busy, onOpen, onAdd, onDismiss }: {
  site: ProvSite; pin: Pin | null; wind: Dir | null; busy: boolean; onOpen: () => void; onAdd: () => void; onDismiss: () => void;
}) {
  return (
    <li className="prov-item" data-id={site.id}>
      <div className="prov-top" tabIndex={0} role="button" title="Show on the map and open the forecast"
        onClick={onOpen} onKeyDown={(e) => { if (e.key === "Enter") onOpen(); }}>
        <span className="pin-name" title={site.name}>{site.name}</span>
        <span className="prov-meta">
          <span className="prov-winds" title="Wind directions it can work for (from)">
            {windText(site).split(" ").map((d) => <span key={d} className={d === wind ? "on" : undefined}>{d}</span>)}
          </span>
          <span>{site.elev_m.toLocaleString("en-CA")} m</span>
        </span>
      </div>
      <p className="prov-why">{site.why}</p>
      <Details site={site} />
      <div className="prov-actions">
        {pin
          ? <span className="prov-added" title={`Pinned as "${pin.name}"`}>Added ✓</span>
          : <button className="text" disabled={busy} onClick={onAdd}>{busy ? "Adding…" : "Add to pins"}</button>}
        {!pin && <button className="text" onClick={onDismiss} title="Hide it from this list and the map (in this browser)">Bad idea</button>}
      </div>
    </li>
  );
}

export function ProvisionalTab({ hidden, s, set, pins, dismissed, setDismissed, onAdd, onOpen }: Props) {
  const [wind, setWind] = useState<Dir | null>(null);
  const [showDismissed, setShowDismissed] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  if (hidden) return <div id="provTab" role="tabpanel" aria-labelledby="tabProv" hidden />;

  const groups = groupSites(SITES, wind, dismissed);
  const shown = groups.reduce((n, g) => n + g.sites.length, 0);
  const gone = SITES.filter((x) => dismissed.has(x.id));
  const add = async (site: ProvSite) => {
    setBusy((b) => new Set(b).add(site.id));
    await onAdd(site);
    setBusy((b) => { const n = new Set(b); n.delete(site.id); return n; });
  };

  return (
    <div id="provTab" role="tabpanel" aria-labelledby="tabProv">
      <label className="row check"><input type="checkbox" id="provShow" checked={s.prov} onChange={(e) => set({ prov: e.target.checked })} /> Show on the map (dashed circles)</label>
      <p className="hint">Researched candidates for kite skiing, not verified kite spots. Check the rules before you go:
        Jasper bans land kiting (frozen lakes in its water-recreation zone may be allowed; confirm with Parks Canada);
        in Banff, Yoho, Kootenay and Glacier ask Parks Canada first.</p>
      <div className="wind-chips" role="group" aria-label="Wind from">
        <span className="hint">Wind from</span>
        {DIRS.map((d) => (
          <button key={d} aria-pressed={wind === d} onClick={() => setWind(wind === d ? null : d)}>{d}</button>
        ))}
      </div>
      <p className="hint">{wind ? `${shown} site${shown === 1 ? "" : "s"} for wind from ${wind}.` : `${shown} sites. Pick a wind to see where it could work.`}</p>
      {groups.map((g) => (
        <section key={g.key}>
          <h3 className="prov-head">{g.title}</h3>
          <ul className="prov-list">
            {g.sites.map((site) => {
              const pin = matchPin(site, pins);
              return (
                <SiteRow key={site.id} site={site} pin={pin} wind={wind} busy={busy.has(site.id)}
                  onOpen={() => onOpen(site, pin)} onAdd={() => add(site)} onDismiss={() => setDismissed(site.id, true)} />
              );
            })}
          </ul>
        </section>
      ))}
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
      <p className="hint">Dismissed sites are remembered in this browser only. Added ones become shared pins, visible to everyone.</p>
    </div>
  );
}
