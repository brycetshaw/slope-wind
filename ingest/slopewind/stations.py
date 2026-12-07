"""Observed wind from two sets of weather stations:

- the ones Avalanche Canada shows on avalanche.ca/weather/stations (Parks Canada, BC Ministry of
  Transportation & Infrastructure, Kananaskis Country). Source: https://weather.prod.avalanche.ca/stations
  and /stations/{id}/measurements (the JSON the avalanche.ca station map uses; not a documented public
  API, so we keep the load small: one pass every SW_STATIONS_MIN minutes, ~45 requests, 0.5 s apart).
- Environment and Climate Change Canada's own (MSC) automatic stations, e.g. Banff CS, Nakiska
  Ridgetop, Yoho Park. Source: the MSC GeoMet OGC API (api.weather.gc.ca, collection
  swob-realtime, 30 days of SWOB-ML), hourly records only: one request per pass.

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


def _num(v):
    return None if v is None else (round(float(v), 1) if isinstance(v, (int, float)) else None)


def _in_area(s) -> bool:
    w, south, e, n = G.BBOX
    try:
        return south - PAD <= float(s["latitude"]) <= n + PAD and w - PAD <= float(s["longitude"]) <= e + PAD
    except (KeyError, TypeError, ValueError):
        return False


def measurements(http: Http, sid: int, start: datetime, end: datetime) -> list[dict]:
    q = f"fromDate={start:%Y-%m-%dT%H:00:00Z}&toDate={end:%Y-%m-%dT%H:00:00Z}"
    rows = json.loads(http.get(f"{BASE}/{sid}/measurements?{q}"))
    return rows if isinstance(rows, list) else []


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


def eccc_stations(http: Http, start: datetime) -> list[dict]:
    """Hourly MSC observations in the area since start, one record list per station."""
    w, south, e, n = G.BBOX
    q = (f"f=json&bbox={w - PAD},{south - PAD},{e + PAD},{n + PAD}&datetime={start:%Y-%m-%dT%H:00:00Z}/.."
         f"&data_pvdr-value=MSC&_is-minutely_obs-value=false&limit=10000&properties={ECCC_FIELDS}")
    feats = json.loads(http.get(f"{ECCC}?{q}")).get("features") or []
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
    rep, out = {}, []
    # A source that fails this pass keeps its stations from the last good pass.
    for src, fetch in (("avcan", lambda: avcan_stations(http, start, end)),
                       ("eccc", lambda: (eccc_stations(http, start), 0))):
        try:
            got, failed = fetch()
            rep[src] = len(got)
            if failed:
                rep[f"{src}_failed"] = failed
        except (NotAvailable, OSError, ValueError, AttributeError) as e:
            log.warning("%s stations unavailable: %s", src, e)
            got = [s for s in prev if s.get("src", "avcan") == src]
            rep[f"{src}_error"] = str(e)[:200]
        out += got
    if not out:
        return {"error": rep}
    write_json(OUT, {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                     "source": "Avalanche Canada weather stations (avalanche.ca/weather/stations); "
                               "Environment and Climate Change Canada (MSC GeoMet swob-realtime)",
                     "units": {"spd": "km/h", "gust": "km/h", "dir": "deg from", "temp": "C", "hs": "cm"},
                     "stations": out})
    try:  # keep observations past the 7-day window, for verification
        rep["obs_rows"] = verify.record_obs(out)
    except Exception:
        log.exception("verify: storing observations failed")
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"last": time.time()}))
    rep.update(stations=len(out), requests=http.requests - r0, seconds=round(time.time() - t0, 1))
    log.info("stations: %s", rep)
    return rep
