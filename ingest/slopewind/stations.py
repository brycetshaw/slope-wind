"""Observed wind from two sets of weather stations:

- the ones Avalanche Canada shows on avalanche.ca/weather/stations (Parks Canada, BC Ministry of
  Transportation & Infrastructure, Kananaskis Country). Source: https://weather.prod.avalanche.ca/stations
  and /stations/{id}/measurements (the JSON the avalanche.ca station map uses; not a documented public
  API, so we keep the load small: one pass every SW_STATIONS_MIN minutes, ~45 requests, 0.5 s apart).
- Environment and Climate Change Canada's own (MSC) automatic stations, e.g. Banff CS, Nakiska
  Ridgetop, Yoho Park. Source: the MSC GeoMet OGC API (api.weather.gc.ca, collection
  swob-realtime, 30 days of SWOB-ML), hourly records only: one request per pass.
- Partner networks on the same GeoMet collection: Parks Canada fire-weather stations (PC-NRMB, mostly
  valley floors and passes) and BC Wildfire Service (BC-FOR, e.g. Tabernacle 2440 m). Their wind is
  the 10-minute average at the top of the hour; gust is the hour's maximum. One request each.
- Paragliding stations (Holfuy: Mount 7 at Golden, Swansea at Invermere) through winds.mobi's open
  API (https://winds.mobi, aggregates Holfuy, Pioupiou and others); ~5-minute samples averaged to
  hours here. One listing request plus one per station.

Output: DATA/stations.json, one file the browser loads:
  {updated, source, units, stations: [{id, name, lat, lng, elev, network, src, url?, rain_only?,
                                times: [epoch ms, ascending],
                                spd, gust: [km/h], dir: [deg from], temp: [°C], hs: [cm],
                                pcp: [mm], swe: [mm]}],
   no_wind: [same shape: partner stations with no wind sensor]}
Missing values are null (never 0). The last SW_STATIONS_DAYS days are kept. Every array has one entry per
time (a station carried over from an older pass lacks pcp and swe until its feed answers again).

Precipitation and snow water equivalent (what each station reported; the models are not involved):
- pcp: mm in the hour ending at t, on the hour only (null at :15, :30, :45 of a station that reports every
  15 minutes: those rows repeat the last hour's amount). MSC: pcpn_amt_pst1hr (weighing gauge, all
  precipitation). Avalanche Canada: hourlyPrecip, else the change of the running total totalPrecip over the hour
  (checked on Boulder Creek, where the two agree for 167 of 167 hours; the total is in mm). Partners (PC-NRMB,
  BC-FOR) send rnfl_amt_pst1hr only, rainfall: a tipping bucket that reads little or nothing in snow (Fidelity,
  Dec 2026: 1-2 mm/h of snowfall on Avalanche Canada's gauge, 0 on the partner feed). Small negatives (down
  to -2 mm) are gauge noise and are published as reported, so a sum over a period stays unbiased; sentinels,
  values below -2 or above 100 mm, hourly amounts above 30 mm (a gauge serviced, not weather) and totals that
  are not plausible (0..20000 mm) are null. Values whose SWOB qa_summary is -10 (suppressed: the provider says
  not to use it), -1 (missing) or 0 (error) are null: PC-NRMB sends 0 mm with qa -10 from gauges it has
  suppressed (8 of 16 stations in Dec 2026). SWOB-ML User Guide, qa_summary: -10 suppressed, -1 missing,
  0 error, 10 doubtful, 15 suspect, 20 inconsistent, 100 passed (dd.weather.gc.ca/observations/doc).
- rain_only: true on a station whose pcp is rainfall only, so it under-reads snow. A zero there in
  winter means "no rain", not "no precipitation".
- swe: mm of water in the snowpack, a snow pillow (Avalanche Canada snowWaterEquivalent: 129 mm under
  66 cm of snow at Sunshine, a density of 195 kg/m3). A level, not an hour's amount.
- Left out: Avalanche Canada newSnow (cm; it is the hour's rise of snowHeight, so derivable from hs, not a
  measurement of water) and hourlySnow (never present).
- winds.mobi has no precipitation or SWE: all null.

Partner stations without a wind sensor are kept, in no_wind, never in stations: everything that reads
`stations` (the forecast sampler, archive top-ups, gap sites, verification) then sees the list it saw
before this existed, and nothing in a wind fit, score or check can pick them up. Stations of the other
networks that happen to lack wind were already in `stations` and stay there.
"""

from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timedelta, timezone

from . import grid as G
from . import verify
from .sources import Http, NotAvailable
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

BASE = os.environ.get("SW_STATIONS_URL", "https://weather.prod.avalanche.ca/stations")
EVERY_MIN = float(os.environ.get("SW_STATIONS_MIN", "30"))
DAYS = int(os.environ.get("SW_STATIONS_DAYS", "7"))
OUT = DATA / "stations.json"
STATE = DATA / "state" / "stations.json"
PAD = 0.05  # degrees: include stations just outside the wind area
ECCC = os.environ.get("SW_ECCC_URL", "https://api.weather.gc.ca/collections/swob-realtime/items")
ECCC_FIELDS = ("stn_nam-value,tc_id-value,date_tm-value,avg_wnd_spd_10m_pst1hr,max_wnd_spd_10m_pst1hr,"
               "avg_wnd_dir_10m_pst1hr,air_temp,snw_dpth,avg_snw_dpth_pst5mts,pcpn_amt_pst1hr,pcpn_amt_pst1hr-qa,rnfl_amt_pst1hr,rnfl_amt_pst1hr-qa")
KEEP_UPPER = {"CS", "A", "AUT", "RCS", "CDA", "UBC", "BC", "AB"}
# GeoMet partner providers: (data_pvdr, id prefix, network label)
PARTNERS = (("PC-NRMB", "pc", "Parks Canada fire weather"), ("BC-FOR", "bcws", "BC Wildfire Service"))
WINDSMOBI = os.environ.get("SW_WINDSMOBI_URL", "https://winds.mobi/api/2.3/stations")
SKIP_WINDSMOBI = ("metar-",)  # airports: already in the MSC set
DUP_KM = 0.6  # a station this close to one we already have (same site, other feed) is skipped


def _num(v):
    """A number, or a numeric string (GeoMet sends some values as text, e.g. sensor height "10")."""
    try:
        return None if v is None or isinstance(v, bool) else round(float(v), 1)
    except (TypeError, ValueError):
        return None


def _in_area(s) -> bool:
    w, south, e, n = G.BBOX
    try:
        return south - PAD <= float(s["latitude"]) <= n + PAD and w - PAD <= float(s["longitude"]) <= e + PAD
    except (KeyError, TypeError, ValueError):
        return False


def measurements(http: Http, sid: int, start: datetime, end: datetime) -> list[dict]:
    """Rows between start and end, in 30-day requests (the API refuses ranges past ~31 days)."""
    out = []
    while start < end:
        stop = min(end, start + timedelta(days=30))
        q = f"fromDate={start:%Y-%m-%dT%H:00:00Z}&toDate={stop:%Y-%m-%dT%H:00:00Z}"
        rows = json.loads(http.get(f"{BASE}/{sid}/measurements?{q}"))
        out += rows if isinstance(rows, list) else []
        start = stop
    return out


def series(rows: list[dict]) -> dict:
    by_t = {}
    for r in rows:
        try:
            t = datetime.fromisoformat(r["measurementDateTime"].replace("Z", "+00:00"))
        except (KeyError, ValueError, AttributeError):
            continue
        by_t[int(t.timestamp() * 1000)] = r
    times = sorted(by_t)
    col = lambda k: [_num(by_t[t].get(k)) for t in times]  # noqa: E731
    return {"times": times, "spd": col("windSpeedAvg"), "gust": col("windSpeedGust"),
            "dir": col("windDirAvg"), "temp": col("airTempAvg"), "hs": col("snowHeight"),
            "pcp": avcan_pcp(by_t, times), "swe": col("snowWaterEquivalent")}


HOURLY_MAX_MM = 30.0    # more in one hour (an hourlyPrecip, or a running total's rise) is the gauge, not weather
PCP_NOISE_MM = 2.0      # a weighing gauge reads small negatives (-0.1 to -1.3 mm seen) as noise: kept as reported
TOTAL_MAX_MM = 20000.0  # a running total outside 0..this is a sentinel or a fault


def avcan_pcp(by_t: dict, times: list[int]) -> list:
    """mm in the hour ending at each time, on the hour only (a station reporting every 15 minutes repeats the
    last hour's amount at :15, :30 and :45; summing those rows counts it four times). hourlyPrecip, else the
    change of totalPrecip (a running total in mm) over the full hour, when both totals are plausible (0 to
    TOTAL_MAX_MM, so -99.9 sentinels do not make a 0). Small negatives are gauge noise and stay; more than
    HOURLY_MAX_MM (a gauge serviced: Big Bend, 16 Dec 2026, +95 mm on a dry hour) or a total that fell by more
    than the noise (a reset) is missing."""
    out = []
    def total(t):
        x = _num(by_t.get(t, {}).get("totalPrecip"))
        return x if x is not None and 0 <= x <= TOTAL_MAX_MM else None

    for t in times:
        if t % 3600000:
            out.append(None)
            continue
        v = _num(by_t[t].get("hourlyPrecip"))
        if v is None:
            a, b = total(t), total(t - 3600000)
            v = None if a is None or b is None else round(a - b, 1)
        out.append(v if v is not None and -PCP_NOISE_MM <= v <= HOURLY_MAX_MM else None)
    return out


def qa_ok(p: dict, key: str) -> bool:
    """SWOB-ML qa_summary of `key`: -10 suppressed (the provider says not to use it), -1 missing, 0 error are
    not readings (a suppressed gauge sends 0 with qa -10). Above that, or no flag, the value stands."""
    q = p.get(f"{key}-qa")
    return not (isinstance(q, (int, float)) and not isinstance(q, bool) and q <= 0)


def eccc_name(n: str) -> str:
    """'NAKISKA RIDGETOP' -> 'Nakiska Ridgetop', keeping 'CS', '(AUT)' etc."""
    out = []
    for w in n.split():
        core = w.strip("()")
        out.append(w if core in KEEP_UPPER else w.replace(core, core.capitalize()))
    return " ".join(out)


def geomet_features(http: Http, q: str, page: int = 10000) -> list[dict]:
    """All features of a GeoMet items query, following pages (offset) past the first `page`."""
    out, off = [], 0
    while True:
        got = json.loads(http.get(f"{ECCC}?{q}&limit={page}&offset={off}")).get("features") or []
        out += got
        if len(got) < page or off > 20 * page:
            return out
        off += page


def eccc_stations(http: Http, start: datetime) -> list[dict]:
    """Hourly MSC observations in the area since start, one record list per station."""
    w, south, e, n = G.BBOX
    q = (f"f=json&bbox={w - PAD},{south - PAD},{e + PAD},{n + PAD}&datetime={start:%Y-%m-%dT%H:00:00Z}/.."
         f"&data_pvdr-value=MSC&_is-minutely_obs-value=false&properties={ECCC_FIELDS}")
    feats = geomet_features(http, q)
    by = {}
    for f in feats:
        p, g = f.get("properties") or {}, (f.get("geometry") or {}).get("coordinates") or []
        tc = p.get("tc_id-value")
        if not tc or len(g) < 2:
            continue
        try:
            t = int(datetime.fromisoformat(p["date_tm-value"].replace("Z", "+00:00")).timestamp() * 1000)
        except (KeyError, ValueError, AttributeError):
            continue
        st = by.setdefault(tc, {"name": p.get("stn_nam-value") or tc, "lng": g[0], "lat": g[1],
                                "elev": g[2] if len(g) > 2 else None, "rows": {}})
        st["rows"][t] = p
    out = []
    for tc, st in sorted(by.items()):
        times = sorted(st["rows"])
        col = lambda *ks: [next((_num(st["rows"][t].get(k)) for k in ks if st["rows"][t].get(k) is not None), None)  # noqa: E731
                           for t in times]
        rows = [st["rows"][t] for t in times]
        pcp, rain = [_num(r.get("pcpn_amt_pst1hr")) if qa_ok(r, "pcpn_amt_pst1hr") else None for r in rows], False
        if not any(v is not None for v in pcp):   # no all-weather gauge: rainfall only, if that
            pcp = [_num(r.get("rnfl_amt_pst1hr")) if qa_ok(r, "rnfl_amt_pst1hr") else None for r in rows]
            rain = any(v is not None for v in pcp)
        out.append({"id": f"eccc-{tc}", "name": eccc_name(st["name"]), "lat": round(st["lat"], 5),
                    "lng": round(st["lng"], 5), "elev": None if st["elev"] is None else round(st["elev"]),
                    "network": "Environment Canada", "src": "eccc", **({"rain_only": True} if rain else {}),
                    "url": f"https://weather.gc.ca/past_conditions/index_e.html?station={tc.lower()}",
                    "times": times, "spd": col("avg_wnd_spd_10m_pst1hr"), "gust": col("max_wnd_spd_10m_pst1hr"),
                    "dir": col("avg_wnd_dir_10m_pst1hr"), "temp": col("air_temp"),
                    "hs": [v if v is None or v >= 0 else None for v in col("snw_dpth", "avg_snw_dpth_pst5mts")],
                    "pcp": pcp, "swe": [None] * len(times)})
    return out


def _pick(p: dict, *ks):
    return next((_num(p.get(k)) for k in ks if p.get(k) is not None), None)


def has_wind(s: dict) -> bool:
    return any(v is not None for v in s.get("spd") or [])


def partner_stations(http: Http, start: datetime) -> list[dict]:
    """Parks Canada and BC Wildfire stations from GeoMet (hourly records): those with a wind speed, and
    those with no wind but a temperature or rainfall reading (update() files these apart, see no_wind)."""
    w, south, e, n = G.BBOX
    out = []
    for pvdr, prefix, label in PARTNERS:
        q = (f"f=json&bbox={w - PAD},{south - PAD},{e + PAD},{n + PAD}&datetime={start:%Y-%m-%dT%H:00:00Z}/.."
             f"&data_pvdr-value={pvdr}")
        feats = geomet_features(http, q)
        by = {}
        for f in feats:
            p, g = f.get("properties") or {}, (f.get("geometry") or {}).get("coordinates") or []
            sid = p.get("stn_id-value") or p.get("msc_id-value")
            if not sid or len(g) < 2 or p.get("_is-minutely_obs-value") is True:
                continue
            try:
                t = int(datetime.fromisoformat(p["date_tm-value"].replace("Z", "+00:00")).timestamp() * 1000)
            except (KeyError, ValueError, AttributeError):
                continue
            if t % 3600000:  # hourly records only
                continue
            st = by.setdefault(sid, {"name": p.get("stn_nam-value") or sid, "lng": g[0], "lat": g[1],
                                     "elev": g[2] if len(g) > 2 else None, "rows": {},
                                     "sensor": _num(p.get("wnd_snsr_vert_disp-value"))})
            st["rows"][t] = p
        for sid, st in sorted(by.items()):
            times = sorted(st["rows"])
            rows = [st["rows"][t] for t in times]
            spd = [_pick(r, "avg_wnd_spd_10m_pst1hr", "avg_wnd_spd_10m_pst10mts", "avg_wnd_spd_pst10mts") for r in rows]
            temp = [_pick(r, "air_temp") for r in rows]
            pcp = [_pick(r, "rnfl_amt_pst1hr") if qa_ok(r, "rnfl_amt_pst1hr") else None for r in rows]
            if not any(v is not None for v in spd + temp + pcp):
                continue
            out.append({"id": f"{prefix}-{sid}", "name": eccc_name(st["name"]), "lat": round(st["lat"], 5),
                        "lng": round(st["lng"], 5), "elev": None if st["elev"] is None else round(st["elev"]),
                        "network": label, "src": "geomet", **({"rain_only": True} if any(v is not None for v in pcp) else {}),
                        **({"sensor_m": st["sensor"]} if st["sensor"] else {}),
                        "times": times, "spd": spd,
                        "gust": [_pick(r, "max_wnd_spd_10m_pst1hr", "max_wnd_spd_pst1hr", "max_wnd_gst_spd_10m_pst10mts") for r in rows],
                        "dir": [_pick(r, "avg_wnd_dir_10m_pst1hr", "avg_wnd_dir_10m_pst10mts", "avg_wnd_dir_pst10mts") for r in rows],
                        "temp": temp, "hs": [None] * len(times), "pcp": pcp, "swe": [None] * len(times)})
    return out


def hourly(samples: list[dict]) -> dict:
    """winds.mobi samples ({_id: epoch s, w-avg, w-max, w-dir, temp}) -> hourly series labelled at the
    hour's end (like the other networks): mean speed, max gust, speed-weighted mean direction, last temp."""
    import math
    by: dict[int, list[dict]] = {}
    for r in samples:
        t = r.get("_id")
        if isinstance(t, (int, float)) and r.get("w-avg") is not None:
            by.setdefault(int(math.ceil(t / 3600) * 3600), []).append(r)
    times = sorted(by)
    out = {"times": [], "spd": [], "gust": [], "dir": [], "temp": [], "hs": [], "pcp": [], "swe": []}
    for t in times:
        rs = sorted(by[t], key=lambda r: r["_id"])
        if len(rs) < 3:  # too few samples to call it an hourly mean
            continue
        sp = [float(r["w-avg"]) for r in rs]
        gs = [float(r["w-max"]) for r in rs if r.get("w-max") is not None]
        ue = sum(-s * math.sin(math.radians(r["w-dir"])) for s, r in zip(sp, rs) if r.get("w-dir") is not None)
        vn = sum(-s * math.cos(math.radians(r["w-dir"])) for s, r in zip(sp, rs) if r.get("w-dir") is not None)
        temps = [r["temp"] for r in rs if r.get("temp") is not None]
        out["times"].append(t * 1000)
        out["spd"].append(round(sum(sp) / len(sp), 1))
        out["gust"].append(round(max(gs), 1) if gs else None)
        out["dir"].append(round((math.degrees(math.atan2(-ue, -vn)) + 360) % 360) if (ue or vn) else None)
        out["temp"].append(_num(temps[-1]) if temps else None)
        out["hs"].append(None)
        out["pcp"].append(None)
        out["swe"].append(None)
    return out


def windsmobi_stations(http: Http, days: int) -> tuple[list[dict], int]:
    """Paragliding stations (Holfuy etc.) in the area, from winds.mobi."""
    w, south, e, n = G.BBOX
    q = (f"within-pt1-lat={south - PAD}&within-pt1-lon={w - PAD}&within-pt2-lat={n + PAD}&within-pt2-lon={e + PAD}"
         f"&limit=200")
    listing = json.loads(http.get(f"{WINDSMOBI}/?{q}"))
    out, failed = [], 0
    for s in listing if isinstance(listing, list) else []:
        sid = str(s.get("_id", ""))
        if not sid or sid.startswith(SKIP_WINDSMOBI):
            continue
        try:
            rows = json.loads(http.get(f"{WINDSMOBI}/{sid}/historic/?duration={min(days, 7) * 86400}"
                                       "&keys=w-avg&keys=w-max&keys=w-dir&keys=temp"))
        except (NotAvailable, OSError, ValueError) as ex:
            failed += 1
            log.info("winds.mobi %s: %s", sid, ex)
            continue
        ser = hourly(rows if isinstance(rows, list) else [])
        lng, lat = (s.get("loc") or {}).get("coordinates", [None, None])[:2]
        if not ser["times"] or lat is None:
            continue
        prov = sid.split("-")[0]
        out.append({"id": f"wm-{sid}", "name": s.get("short") or s.get("name") or sid, "lat": lat, "lng": lng,
                    "elev": s.get("alt"), "network": f"{prov.capitalize()} (paragliding)", "src": "windsmobi",
                    "url": s.get("url") or (f"https://holfuy.com/en/weather/{sid.split('-', 1)[1]}" if prov == "holfuy" else None),
                    **ser})
    return out, failed


def _km(a: dict, b: dict) -> float:
    import math
    dy = (a["lat"] - b["lat"]) * 111.2
    dx = (a["lng"] - b["lng"]) * 111.2 * math.cos(math.radians(a["lat"]))
    return math.hypot(dx, dy)


def sane(s: dict) -> dict:
    """Impossible readings (any source) become missing: a mean over 200 km/h or below 0, a gust outside
    0..300, a direction outside 0..360, an hour's precipitation outside -2..100 mm, SWE outside 0..5000 mm.
    Feeds send such values for sensor faults and "no reading" codes (-99, -9999). Precipitation between -2 and
    0 is gauge noise (-0.1 to -1.3 mm on 8 of 12 Avalanche Canada gauges) and is kept as reported."""
    lim = {"spd": (0, 200), "gust": (0, 300), "dir": (0, 360), "pcp": (-PCP_NOISE_MM, 100), "swe": (0, 5000)}
    s = dict(s)   # a copy: the archive keeps the raw values (qc.py needs them as evidence)
    for k, (lo, hi) in lim.items():
        if s.get(k):
            s[k] = [v if v is None or not isinstance(v, (int, float)) or lo <= v <= hi else None for v in s[k]]
    return s


def dedupe(first: list[dict], extra: list[dict]) -> list[dict]:
    """Drop stations in `extra` that sit on a station already in `first` (same site, another feed)."""
    return [s for s in extra if all(_km(s, f) > DUP_KM for f in first)]


def avcan_stations(http: Http, start: datetime, end: datetime) -> tuple[list[dict], int]:
    listing = json.loads(http.get(BASE))
    out, failed = [], 0
    for s in sorted(filter(_in_area, listing), key=lambda s: s["stationId"]):
        try:
            ser = series(measurements(http, s["stationId"], start, end))
        except (NotAvailable, OSError, ValueError) as e:
            failed += 1
            log.info("station %s %s: %s", s["stationId"], s.get("name"), e)
            continue
        if not ser["times"]:
            continue
        out.append({"id": s["stationId"], "name": s.get("name", ""), "lat": s["latitude"], "lng": s["longitude"],
                    "elev": s.get("elevation"), "network": s.get("source", ""), "src": "avcan", **ser})
    return out, failed


def update(http: Http | None = None, force: bool = False) -> dict | None:
    state = read_json(STATE, {})
    if not force and time.time() - state.get("last", 0) < EVERY_MIN * 60:
        return None
    http = http or Http()
    t0, r0 = time.time(), http.requests
    end = datetime.now(timezone.utc) + timedelta(hours=1)
    start = end - timedelta(days=DAYS)
    old = read_json(OUT, {})
    prev, prev_nw = old.get("stations", []), old.get("no_wind", [])
    rep, out, nowind, fresh = {}, [], [], []   # fresh: this pass's raw readings, the only ones recorded in the archive
    # A source that fails this pass keeps its stations from the last good pass.
    for src, fetch in (("avcan", lambda: avcan_stations(http, start, end)),
                       ("eccc", lambda: (eccc_stations(http, start), 0)),
                       ("geomet", lambda: (partner_stations(http, start), 0)),
                       ("windsmobi", lambda: windsmobi_stations(http, DAYS))):
        try:
            got, failed = fetch()
            if failed:
                rep[f"{src}_failed"] = failed
        except (NotAvailable, OSError, ValueError, AttributeError) as e:
            log.warning("%s stations unavailable: %s", src, e)
            out += [sane(s) for s in prev if s.get("src", "avcan") == src]
            nowind += [sane(s) for s in prev_nw if s.get("src") == src]
            rep[f"{src}_error"] = str(e)[:200]
            continue
        if src == "geomet":   # a partner station with no wind is not a wind station: kept apart, see the docstring
            nw = [s for s in got if not has_wind(s)]
            got = [s for s in got if has_wind(s)]
        got = dedupe(out, got) if src in ("geomet", "windsmobi") else got
        if src == "geomet":
            nowind += dedupe(out + got, nw)
            rep["no_wind"] = len(nw)
        rep[src] = len(got)
        fresh += got
        out += [sane(s) for s in got]
    if not out:
        return {"error": rep}
    write_json(OUT, {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                     "source": "Avalanche Canada weather stations (avalanche.ca/weather/stations); "
                               "Environment and Climate Change Canada (MSC GeoMet swob-realtime, incl. Parks Canada and "
                               "BC Wildfire partner stations); Holfuy paragliding stations via winds.mobi",
                     "units": {"spd": "km/h", "gust": "km/h", "dir": "deg from", "temp": "C", "hs": "cm",
                               "pcp": "mm in the hour ending at t", "swe": "mm"},
                     "stations": out, "no_wind": [sane(s) for s in nowind]})
    try:  # keep observations past the 7-day window, for verification
        rep["obs_rows"] = verify.record_obs(fresh)
    except Exception:
        log.exception("verify: storing observations failed")
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"last": time.time()}))
    rep.update(stations=len(out), requests=http.requests - r0, seconds=round(time.time() - t0, 1))
    log.info("stations: %s", rep)
    return rep


def backfill_obs(days: int, http: Http | None = None) -> dict:
    """Store `days` of past observations in the verification archive (not in stations.json): avcan
    serves months back, GeoMet 30 days, winds.mobi 7. Run once when the archive starts, or after
    adding stations."""
    http = http or Http()
    end = datetime.now(timezone.utc) + timedelta(hours=1)
    start = end - timedelta(days=days)
    rep, out = {}, []
    for src, fetch in (("avcan", lambda: avcan_stations(http, start, end)[0]),
                       ("eccc", lambda: eccc_stations(http, max(start, end - timedelta(days=30)))),
                       ("geomet", lambda: partner_stations(http, max(start, end - timedelta(days=30)))),
                       ("windsmobi", lambda: windsmobi_stations(http, 7)[0])):
        try:
            got = fetch()
        except (NotAvailable, OSError, ValueError, AttributeError) as e:
            rep[f"{src}_error"] = str(e)[:200]
            continue
        got = dedupe(out, got) if src in ("geomet", "windsmobi") else got
        got = [s for s in got if src != "geomet" or has_wind(s)]   # no_wind partners are not observations
        rep[src] = len(got)
        out += got
    rep["obs_rows"] = verify.record_obs(out)
    rep["requests"] = http.requests
    return rep


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks for `slopewind selftest`: what each feed's precipitation becomes, and that a partner
    station with no wind never reaches the wind consumers (stations list, observation archive)."""
    import sqlite3
    import tempfile
    import types
    from contextlib import closing
    from pathlib import Path

    H = 3600000
    t0 = int(time.time()) // 3600 * 3600 * 1000 - 40 * H
    iso = lambda k: datetime.fromtimestamp((t0 + k * H) / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731

    # avcan: the hour's amount where given, else the total's change over the hour; a gap, a reset, a jump or no
    # total is missing; a station reporting every 15 minutes gets pcp on the hour only
    isom = lambda m: datetime.fromtimestamp(t0 / 1000 + m * 60, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    rows = [{"measurementDateTime": isom(m), **r} for m, r in
            ((0, {"totalPrecip": 10.0}), (60, {"totalPrecip": 10.5}), (120, {"totalPrecip": 10.5, "hourlyPrecip": 0.2}),
             (240, {"totalPrecip": 11.0}), (300, {"totalPrecip": 2.0}), (360, {"totalPrecip": 2.4}),
             (420, {"totalPrecip": 97.4, "snowWaterEquivalent": 129}),
             (480, {"totalPrecip": -99.9}), (540, {"totalPrecip": -99.9}), (600, {"totalPrecip": -7.0}),
             (660, {"totalPrecip": 12.0}), (720, {"totalPrecip": 12.0}), (780, {"totalPrecip": 11.8}))]
    ser = series(rows)
    quarter = [{"measurementDateTime": isom(m), "hourlyPrecip": v} for m, v in
               ((0, 0.4), (15, 0.4), (30, 0.4), (45, 0.4), (60, 0.0), (75, 0.0), (90, 0.0), (105, 0.0), (120, -0.3),
                (135, -0.3), (180, 50.0), (195, 50.0), (240, -99.9))]
    qs = series(quarter)["pcp"]
    qt = series([{"measurementDateTime": isom(m), "totalPrecip": v} for m, v in
                 ((0, 10.0), (15, 10.2), (30, 10.4), (45, 10.5), (60, 10.6), (75, 10.9), (120, 10.6))])["pcp"]
    # feed values that cannot be: a negative or "no reading" code
    bad = sane({"pcp": [-99.9, -0.3, 0.0, 400.0, 2.4], "swe": [-9999, 130.0, None, 9e9, 5.0], "spd": [3.0]})
    # MSC: the all-weather gauge; a station with only the rainfall reading is marked rain-only
    feats = lambda **p: {"type": "Feature", "geometry": {"coordinates": [-115.5, 51.2, 1500]},  # noqa: E731
                         "properties": {"stn_nam-value": "TEST", "date_tm-value": iso(0), **p}}
    def eccc(props):
        got = []
        for i, p in enumerate(props):
            f = feats(**{"tc_id-value": f"T{i}", **p})
            got.append(f)
        fake = types.SimpleNamespace(requests=0, get=lambda url, **k: json.dumps({"features": got}).encode())
        return {s["id"]: s for s in eccc_stations(fake, datetime.now(timezone.utc))}
    ec = eccc([{"pcpn_amt_pst1hr": 0.6, "rnfl_amt_pst1hr": 0}, {"rnfl_amt_pst1hr": 0.3}, {"air_temp": -5},
                {"pcpn_amt_pst1hr": 0.0, "pcpn_amt_pst1hr-qa": -10}])
    # partners: rainfall only; one with no wind is kept but is not a wind station
    def partners(props):
        got = [feats(**{"stn_id-value": f"P{i}", "_is-minutely_obs-value": False, "date_tm-value": iso(0), **p})
               for i, p in enumerate(props)]
        fake = types.SimpleNamespace(requests=0, get=lambda url, **k: json.dumps({"features": got if "PC-NRMB" in url else []}).encode())
        return {s["id"]: s for s in partner_stations(fake, datetime.now(timezone.utc))}
    pt = partners([{"avg_wnd_spd_pst10mts": 12.0, "rnfl_amt_pst1hr": 0.0, "rnfl_amt_pst1hr-qa": -10},
                   {"air_temp": -3.0, "rnfl_amt_pst1hr": 1.2, "rnfl_amt_pst1hr-qa": 100}, {"foo": 1},
                   {"avg_wnd_spd_pst10mts": 9.0, "rnfl_amt_pst1hr": 0.0, "rnfl_amt_pst1hr-qa": 100}])

    # update(): the no-wind partner goes to no_wind only; the archive and `stations` hold wind stations alone
    from . import verify as V
    mk = lambda sid, lat, spd, src, **x: {"id": sid, "name": sid, "lat": lat, "lng": -115.0, "elev": 1500,  # noqa: E731
                                          "network": "n", "src": src, "times": [t0 + k * H for k in range(3)],
                                          "spd": [spd] * 3, "gust": [None] * 3, "dir": [None] * 3, "temp": [-4.0] * 3,
                                          "hs": [None] * 3, "pcp": [0.3, None, 0.0], "swe": [None] * 3, **x}
    saved = (V.DB, OUT, STATE, avcan_stations, eccc_stations, partner_stations, windsmobi_stations)
    tmp = Path(tempfile.mkdtemp())
    g = globals()
    res, ids, arch, n2, nw2, st2 = {}, {}, set(), {}, [], []
    try:
        V.DB, g["OUT"], g["STATE"] = tmp / "v.sqlite", tmp / "stations.json", tmp / "state.json"
        g["avcan_stations"] = lambda http, start, end: ([mk("a1", 51.0, 10.0, "avcan")], 0)
        g["eccc_stations"] = lambda http, start: []
        g["partner_stations"] = lambda http, start: [mk("pc-w", 51.1, 8.0, "geomet", rain_only=True),
                                                     mk("pc-n", 51.5, None, "geomet", rain_only=True)]
        g["windsmobi_stations"] = lambda http, days: ([mk("wm-w", 51.5, 14.0, "windsmobi")], 0)   # same site as pc-n
        update(http=types.SimpleNamespace(requests=0), force=True)
        res = json.loads(OUT.read_text())
        ids = {"stations": [s["id"] for s in res["stations"]], "no_wind": [s["id"] for s in res["no_wind"]]}
        with closing(sqlite3.connect(V.DB)) as c:
            arch = {r[0] for r in c.execute("SELECT DISTINCT station FROM obs")} | {r[0] for r in c.execute("SELECT id FROM station")}
        def down(http, start):
            raise NotAvailable("down")
        g["partner_stations"] = down   # the partner feed fails next pass: both lists keep what they had
        update(http=types.SimpleNamespace(requests=0), force=True)
        n2 = json.loads(OUT.read_text())
        st2, nw2 = [s["id"] for s in n2["stations"]], [s["id"] for s in n2["no_wind"]]
    finally:
        V.DB, g["OUT"], g["STATE"], g["avcan_stations"], g["eccc_stations"], g["partner_stations"], g["windsmobi_stations"] = saved
    return [
        ("avcan precipitation: hourly amount, else the total's change; a gap, a reset, a jump, a sentinel or no total is missing; "
         "a total of -7 then 12 is not a 19; small negatives are kept; SWE is a level",
         ser["pcp"] == [None, 0.5, 0.2, None, None, 0.4, None, None, None, None, None, 0.0, -0.2]
         and ser["swe"][6] == 129 and len({len(v) for v in ser.values()}) == 1),
        ("a station reporting every 15 minutes: pcp on the hour only, so the day's sum is not counted four times; "
         "-0.3 noise kept, 50 mm in an hour and -99.9 are missing",
         qs == [0.4, None, None, None, 0.0, None, None, None, -0.3, None, None, None, None]
         and qt == [None, None, None, None, 0.6, None, 0.0]),
        ("impossible precipitation and SWE (negative, 'no reading' codes, absurd) are missing; wind is untouched",
         bad == {"pcp": [None, -0.3, 0.0, None, 2.4], "swe": [None, 130.0, None, None, 5.0], "spd": [3.0]}),
        ("MSC: the all-weather gauge is pcp; rainfall alone is pcp and marks the station rain-only; no gauge, or a suppressed one (qa -10), is null, not 0",
         ec["eccc-T0"]["pcp"] == [0.6] and "rain_only" not in ec["eccc-T0"] and ec["eccc-T1"]["pcp"] == [0.3]
         and ec["eccc-T1"].get("rain_only") and ec["eccc-T2"]["pcp"] == [None] and "rain_only" not in ec["eccc-T2"]
         and ec["eccc-T3"]["pcp"] == [None]),
        ("partners: rainfall is pcp on a rain-only station; a zero flagged suppressed (qa -10) is null, not a dry hour; "
         "a station with no wind but a reading is kept; nothing at all is not",
         pt["pc-P3"]["pcp"] == [0.0] and pt["pc-P3"].get("rain_only") and "pc-P1" in pt and not has_wind(pt["pc-P1"])
         and pt["pc-P1"]["pcp"] == [1.2] and "pc-P2" not in pt
         and pt["pc-P0"]["pcp"] == [None] and not pt["pc-P0"].get("rain_only")),
        ("a partner station with no wind is listed in no_wind only: not in stations, the archive or the stations count",
         ids == {"stations": ["a1", "pc-w", "wm-w"], "no_wind": ["pc-n"]} and arch == {"a1", "pc-w", "wm-w"}),
        ("a no-wind partner at the site of a paragliding station does not displace it",
         "wm-w" in ids.get("stations", [])),
        ("when the partner feed fails, stations and no_wind both keep their last entries, arrays still match times",
         st2 == ["a1", "pc-w", "wm-w"] and nw2 == ["pc-n"]
         and all(len(s[k]) == len(s["times"]) for s in n2.get("stations", []) for k in ("spd", "pcp", "swe"))),
        ("published units name pcp and swe", {"pcp", "swe"} <= set(res.get("units", {}))),
    ]
