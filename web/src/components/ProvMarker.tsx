import type { Map as MapLibreMap } from "maplibre-gl";
import { windText, type ProvSite } from "../lib/provisional";
import { MapMarker } from "./MapMarker";

/** A provisional (candidate) site: a dashed hollow circle, its name from STATION_LABEL_ZOOM up. */
export function ProvMarker({ map, site, onClick }: { map: MapLibreMap; site: ProvSite; onClick: (site: ProvSite) => void }) {
  return (
    <MapMarker map={map} lng={site.lng} lat={site.lat} className="prov-marker"
      title={`${site.name} (${site.elev_m} m) · provisional, wind from ${windText(site)}`} onClick={() => onClick(site)}>
      <svg viewBox="0 0 24 24" width={24} height={24} aria-hidden="true">
        <circle cx={12} cy={12} r={8} fill="#1b1b1b55" stroke="#1b1b1b" strokeWidth={4.5} />
        <circle cx={12} cy={12} r={8} fill="none" stroke="#e0b3ff" strokeWidth={2.5} strokeDasharray="4.2 2.1" />
      </svg>
      <div className="prov-label">{site.pin ?? site.name}</div>
    </MapMarker>
  );
}
