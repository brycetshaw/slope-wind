"""Observed wind from the weather stations Avalanche Canada shows on avalanche.ca/weather/stations
(Parks Canada, BC Ministry of Transportation & Infrastructure, Kananaskis Country networks).

Source: https://weather.prod.avalanche.ca/stations and /stations/{id}/measurements (the JSON
the avalanche.ca station map uses; not a documented public API, so we keep the load small:
one pass every SW_STATIONS_MIN minutes, ~45 requests, 0.5 s apart).

Output: DATA/stations.json, one file the browser loads:
  {updated, source, stations: [{id, name, lat, lng, elev, network,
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
from .sources import Http, NotAvailable
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

BASE = os.environ.get("SW_STATIONS_URL", "https://weather.prod.avalanche.ca/stations")
EVERY_MIN = float(os.environ.get("SW_STATIONS_MIN", "30"))
DAYS = int(os.environ.get("SW_STATIONS_DAYS", "7"))
OUT = DATA / "stations.json"
STATE = DATA / "state" / "stations.json"
PAD = 0.05  # degrees: include stations just outside the wind area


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


def update(http: Http | None = None, force: bool = False) -> dict | None:
    state = read_json(STATE, {})
    if not force and time.time() - state.get("last", 0) < EVERY_MIN * 60:
        return None
    http = http or Http()
    t0, r0 = time.time(), http.requests
    try:
        listing = json.loads(http.get(BASE))
    except (NotAvailable, OSError, ValueError) as e:
        log.warning("station list unavailable: %s", e)
        return {"error": str(e)}
    end = datetime.now(timezone.utc) + timedelta(hours=1)
    start = end - timedelta(days=DAYS)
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
                    "elev": s.get("elevation"), "network": s.get("source", ""), **ser})
    write_json(OUT, {"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                     "source": "Avalanche Canada weather stations (avalanche.ca/weather/stations)",
                     "units": {"spd": "km/h", "gust": "km/h", "dir": "deg from", "temp": "C", "hs": "cm"},
                     "stations": out})
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"last": time.time()}))
    rep = {"stations": len(out), "failed": failed, "requests": http.requests - r0,
           "seconds": round(time.time() - t0, 1)}
    log.info("stations: %s", rep)
    return rep
