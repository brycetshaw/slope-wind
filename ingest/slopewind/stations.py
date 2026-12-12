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
  {updated, source, stations: [{id, name, lat, lng, elev, network, src, url?,
                                times: [epoch ms, ascending],
                                spd, gust: [km/h], dir: [deg from], temp: [°C], hs: [cm]}]}
Missing values are null. The last SW_STATIONS_DAYS days are kept.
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
               "avg_wnd_dir_10m_pst1hr,air_temp,snw_dpth,avg_snw_dpth_pst5mts")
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
            "dir": col("windDirAvg"), "temp": col("airTempAvg"), "hs": col("snowHeight")}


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
        out.append({"id": f"eccc-{tc}", "name": eccc_name(st["name"]), "lat": round(st["lat"], 5),
                    "lng": round(st["lng"], 5), "elev": None if st["elev"] is None else round(st["elev"]),
                    "network": "Environment Canada", "src": "eccc",
                    "url": f"https://weather.gc.ca/past_conditions/index_e.html?station={tc.lower()}",
                    "times": times, "spd": col("avg_wnd_spd_10m_pst1hr"), "gust": col("max_wnd_spd_10m_pst1hr"),
                    "dir": col("avg_wnd_dir_10m_pst1hr"), "temp": col("air_temp"),
                    "hs": [v if v is None or v >= 0 else None for v in col("snw_dpth", "avg_snw_dpth_pst5mts")]})
    return out


def _pick(p: dict, *ks):
    return next((_num(p.get(k)) for k in ks if p.get(k) is not None), None)


def partner_stations(http: Http, start: datetime) -> list[dict]:
    """Parks Canada and BC Wildfire stations from GeoMet (hourly records)."""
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
            if not any(v is not None for v in spd):
                continue
            out.append({"id": f"{prefix}-{sid}", "name": eccc_name(st["name"]), "lat": round(st["lat"], 5),
                        "lng": round(st["lng"], 5), "elev": None if st["elev"] is None else round(st["elev"]),
                        "network": label, "src": "geomet", **({"sensor_m": st["sensor"]} if st["sensor"] else {}),
                        "times": times, "spd": spd,
                        "gust": [_pick(r, "max_wnd_spd_10m_pst1hr", "max_wnd_spd_pst1hr", "max_wnd_gst_spd_10m_pst10mts") for r in rows],
                        "dir": [_pick(r, "avg_wnd_dir_10m_pst1hr", "avg_wnd_dir_10m_pst10mts", "avg_wnd_dir_pst10mts") for r in rows],
                        "temp": [_pick(r, "air_temp") for r in rows],
                        "hs": [None] * len(times)})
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
    out = {"times": [], "spd": [], "gust": [], "dir": [], "temp": [], "hs": []}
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
    0..300, a direction outside 0..360. Feeds send such values for sensor faults and "no reading" codes."""
    lim = {"spd": (0, 200), "gust": (0, 300), "dir": (0, 360)}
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
    prev = read_json(OUT, {}).get("stations", [])
    rep, out, fresh = {}, [], []   # fresh: this pass's raw readings, the only ones recorded in the archive
    # A source that fails this pass keeps its stations from the last good pass.
    for src, fetch in (("avcan", lambda: avcan_stations(http, start, end)),
                       ("eccc", lambda: (eccc_stations(http, start), 0)),
                       ("geomet", lambda: (partner_stations(http, start), 0)),
                       ("windsmobi", lambda: windsmobi_stations(http, DAYS))):
        try:
            got, failed = fetch()
            rep[src] = len(got)
            if failed:
                rep[f"{src}_failed"] = failed
        except (NotAvailable, OSError, ValueError, AttributeError) as e:
            log.warning("%s stations unavailable: %s", src, e)
            out += [sane(s) for s in prev if s.get("src", "avcan") == src]
            rep[f"{src}_error"] = str(e)[:200]
            continue
        got = dedupe(out, got) if src in ("geomet", "windsmobi") else got
        fresh += got
        out += [sane(s) for s in got]
    if not out:
        return {"error": rep}
    write_json(OUT, {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                     "source": "Avalanche Canada weather stations (avalanche.ca/weather/stations); "
                               "Environment and Climate Change Canada (MSC GeoMet swob-realtime, incl. Parks Canada and "
                               "BC Wildfire partner stations); Holfuy paragliding stations via winds.mobi",
                     "units": {"spd": "km/h", "gust": "km/h", "dir": "deg from", "temp": "C", "hs": "cm"},
                     "stations": out})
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
        rep[src] = len(got)
        out += got
    rep["obs_rows"] = verify.record_obs(out)
    rep["requests"] = http.requests
    return rep
