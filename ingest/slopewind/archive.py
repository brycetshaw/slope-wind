"""Model history at the stations from Open-Meteo's historical-forecast archive, for verification.

Our own archive (verify.fc) only starts when a run is ingested, and only for the stations we had
then. Open-Meteo keeps the first hours of every run of HRDPS, RDPS, GDPS and ECMWF IFS since 2022
(https://open-meteo.com/en/docs/historical-forecast-api), with the 700 hPa wind, so the calibration
can start from weeks of data instead of days and a new station gets a history at once.

Differences from our own samples, so the two are kept apart (table fc_arch, src "archive"):
- they are short leads (roughly 0-6 h after each run), i.e. close to the model's analysis, so they
  flatter the model a little against our 0-48 h forecasts;
- Open-Meteo takes the nearest grid cell (elevation=nan: no elevation-based cell choice), we
  interpolate bilinearly on our regridded wind grid.
RRFS isn't in the archive.

Open-Meteo is free for non-commercial use (CC BY 4.0, credited in the app). One request per model
covers up to BATCH stations; a backfill of 35 days is ~4 requests per 100 stations, the daily top-up the same.
"""

from __future__ import annotations

import json
import logging
import math
import os
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone

from . import verify
from .sources import Http, NotAvailable
from .store import DATA, read_json

log = logging.getLogger(__name__)

URL = os.environ.get("SW_ARCHIVE_URL", "https://historical-forecast-api.open-meteo.com/v1/forecast")
OM_MODELS = {"hrdps": "gem_hrdps_continental", "rdps": "gem_regional", "gdps": "gem_global", "ecmwf": "ecmwf_ifs025"}
EVERY_H = float(os.environ.get("SW_ARCHIVE_EVERY_H", "24"))
TOPUP_DAYS = 4
STATE = DATA / "state" / "archive.json"
VARS = ("wind_speed_10m,wind_direction_10m,wind_speed_700hPa,wind_direction_700hPa,wind_gusts_10m,"
        # 0.24: stability between the ground and 700 hPa, and convective energy
        "temperature_2m,temperature_700hPa,geopotential_height_700hPa,cape")


def _uv(spd, frm):
    """Speed (m/s) and direction it blows from (deg) -> u, v (m/s toward east, north)."""
    if spd is None or frm is None:
        return None, None
    r = math.radians(frm)
    return -spd * math.sin(r), -spd * math.cos(r)


# Stations per request: the URL carries every position, and Open-Meteo answers 414 past ~8 KB
# (BC + Alberta has ~400 stations; 100 make a ~2.4 KB URL).
BATCH = 100


def fetch(http: Http, model: str, stations: list[dict], start: datetime, end: datetime) -> list[tuple]:
    """fc_arch rows (model, t, station, u10, v10, u7, v7, gust, t2, t7, z7, cape) for every station and
    hour in [start, end], BATCH stations per request."""
    rows = []
    for i in range(0, len(stations), BATCH):
        rows += _fetch(http, model, stations[i:i + BATCH], start, end)
    return rows


def _fetch(http: Http, model: str, stations: list[dict], start: datetime, end: datetime) -> list[tuple]:
    lats = ",".join("%.4f" % s["lat"] for s in stations)
    lngs = ",".join("%.4f" % s["lng"] for s in stations)
    q = (f"latitude={lats}&longitude={lngs}&elevation={','.join(['nan'] * len(stations))}"
         f"&start_date={start:%Y-%m-%d}&end_date={end:%Y-%m-%d}&hourly={VARS}"
         f"&models={OM_MODELS[model]}&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT")
    d = json.loads(http.get(f"{URL}?{q}"))
    locs = d if isinstance(d, list) else [d]
    now = time.time()
    rows = []
    for s, loc in zip(stations, locs):
        h = loc.get("hourly") or {}
        for i, t in enumerate(h.get("time") or []):
            if t > now:
                break
            u10, v10 = _uv(h["wind_speed_10m"][i], h["wind_direction_10m"][i])
            u7, v7 = _uv(h["wind_speed_700hPa"][i], h["wind_direction_700hPa"][i])
            if u10 is None or u7 is None:
                continue
            g, t2, t7, z7, cape = (h.get(k, [None] * (i + 1))[i] for k in
                                   ("wind_gusts_10m", "temperature_2m", "temperature_700hPa",
                                    "geopotential_height_700hPa", "cape"))
            rows.append((model, int(t), str(s["id"]), round(u10, 2), round(v10, 2), round(u7, 2), round(v7, 2),
                         None if g is None else round(g, 2), t2, t7, z7, cape))
    return rows


def update(days: float | None = None, http: Http | None = None, force: bool = False) -> dict | None:
    """Fill fc_arch for the last `days` (default: a daily top-up of the last few days)."""
    state = read_json(STATE, {})
    if days is None and not force and time.time() - state.get("last", 0) < EVERY_H * 3600:
        return None
    stations = read_json(DATA / "stations.json", {}).get("stations") or []
    if not stations:
        return None
    http = http or Http()
    end = datetime.now(timezone.utc)
    start = end - timedelta(days=days or TOPUP_DAYS)
    rep = {}
    with closing(verify.connect()) as c:
        for model in OM_MODELS:
            try:
                rows = fetch(http, model, stations, start, end)
            except (NotAvailable, OSError, ValueError, KeyError) as e:
                log.warning("archive %s: %s", model, e)
                rep[f"{model}_error"] = str(e)[:200]
                continue
            with c:
                c.executemany("INSERT OR REPLACE INTO fc_arch(model, t, station, u10, v10, u7, v7, gust, t2, t7, z7, cape)"
                              " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
            rep[model] = len(rows)
    rep["requests"] = http.requests
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"last": time.time()}))
    log.info("archive: %s", rep)
    return rep
