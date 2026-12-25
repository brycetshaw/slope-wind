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
- GFS's 10 m wind there is from the model's own 13 km grid, ours from the 0.25 degree files.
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

from . import qc, verify
from .sources import ENABLED, Http, NotAvailable
from .store import DATA, read_json

log = logging.getLogger(__name__)

URL = os.environ.get("SW_ARCHIVE_URL", "https://historical-forecast-api.open-meteo.com/v1/forecast")
OM_MODELS = {"hrdps": "gem_hrdps_continental", "rdps": "gem_regional", "gdps": "gem_global", "ecmwf": "ecmwf_ifs025",
             "aifs": "ecmwf_aifs025_single", "gfs": "gfs_global"}
EVERY_H = float(os.environ.get("SW_ARCHIVE_EVERY_H", "24"))
TOPUP_DAYS = 4
HISTORY_DAYS = 35  # for a model with no history yet, so its fit needn't wait for weeks of our own runs
RETRY_H = 1.0  # after a failure
# Weighted calls an hour, of the 5,000 that Open-Meteo allows (snowverify and the browser share them). Four models
# at 405 stations take 3,240 with their profiles.
CALLS_PER_HOUR = float(os.environ.get("SW_ARCHIVE_CALLS_PER_HOUR", "4000"))
STATE = DATA / "state" / "archive.json"
VARS = ("wind_speed_10m,wind_direction_10m,wind_speed_700hPa,wind_direction_700hPa,wind_gusts_10m,"
        # 0.24: stability between the ground and 700 hPa, and convective energy
        "temperature_2m,temperature_700hPa,geopotential_height_700hPa,cape")
# 0.35: temperature at the pressure levels between the ground and 700 hPa, for decouple.py (is there an
# isothermal or inverted layer?). A request of its own so each stays at <= 10 variables (Open-Meteo counts
# a call with more as several). ECMWF has no 950, 900, 800 or 750 hPa on Open-Meteo. Levels below the
# model's ground come back extrapolated; decouple.py drops them by height.
# Fetched from the forecast API's past days (up to 92), the same stitched runs as the archive: it answered
# while the archive host hung on 11 Dec 2026, and a top-up there is one request per batch either way.
PROF = os.environ.get("SW_ARCHIVE_PROF", "1") != "0"
PROF_URL = os.environ.get("SW_PROF_URL", "https://api.open-meteo.com/v1/forecast")
PROF_LEVELS = {m: verify.PROF_LEVELS for m in OM_MODELS if m not in qc.NO_VOTE} | {"ecmwf": (1000, 925, 850)}  # only decouple.py wants them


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


def fetch_prof(http: Http, model: str, stations: list[dict], start: datetime, end: datetime) -> list[tuple]:
    """(tp<level>..., model, t, station) rows to UPDATE fc_arch with, BATCH stations per request."""
    levs = PROF_LEVELS[model]
    rows = []
    for i in range(0, len(stations), BATCH):
        sub = stations[i:i + BATCH]
        q = (f"latitude={','.join('%.4f' % s['lat'] for s in sub)}&longitude={','.join('%.4f' % s['lng'] for s in sub)}"
             f"&elevation={','.join(['nan'] * len(sub))}&past_days={min(92, math.ceil((end - start).total_seconds() / 86400) + 1)}"
             f"&forecast_days=0&hourly={','.join(f'temperature_{p}hPa' for p in levs)}&models={OM_MODELS[model]}"
             f"&timeformat=unixtime&timezone=GMT")
        d = json.loads(http.get(f"{PROF_URL}?{q}"))
        now = time.time()
        for s, loc in zip(sub, d if isinstance(d, list) else [d]):
            h = loc.get("hourly") or {}
            for j, t in enumerate(h.get("time") or []):
                if t > now:
                    break
                v = {p: (h.get(f"temperature_{p}hPa") or [None] * (j + 1))[j] for p in levs}
                if any(x is not None for x in v.values()):
                    rows.append((*(v.get(p) for p in verify.PROF_LEVELS), model, int(t), str(s["id"])))
    return rows


def update_prof(c, http: Http, model: str, stations: list[dict], start: datetime, end: datetime) -> int:
    rows = fetch_prof(http, model, stations, start, end)
    with c:
        c.executemany(f"UPDATE fc_arch SET {', '.join(f'tp{p} = ?' for p in verify.PROF_LEVELS)}"
                      " WHERE model = ? AND t = ? AND station = ?", rows)
    return len(rows)


def proffill(days: float, models: list[str], open_only: bool = True) -> dict:
    """Profile temperatures for the last `days` on rows fc_arch already has (no re-fetch of the rest).
    open_only: just the open stations in calib.json (45 days of all ~400 stations x 4 models is ~6,400 of
    Open-Meteo's 10,000 free calls a day; the daily top-up fills in the rest)."""
    stations = read_json(DATA / "stations.json", {}).get("stations") or []
    if open_only:
        cal = read_json(DATA / "verify" / "calib.json", {})
        op = {sid for m in (cal.get("models") or {}).values() for sid, st in (m.get("stations") or {}).items() if st.get("open")}
        stations = [s for s in stations if str(s["id"]) in op]
    http, rep = Http(), {}
    end = datetime.now(timezone.utc)
    start = end - timedelta(days=days)
    with closing(verify.connect()) as c:
        for model in models:
            try:
                rep[model] = update_prof(c, http, model, stations, start, end)
            except (NotAvailable, OSError, ValueError, KeyError) as e:
                rep[f"{model}_error"] = str(e)[:200]
    rep["requests"] = http.requests
    return rep


def _weight(n: int, days: int, variables: int) -> float:
    """Open-Meteo's weighted calls for n positions (snowverify.weight)."""
    return n * max(1.0, days / 14) * max(1.0, variables / 10)


def _open(stations: list[dict]) -> list[dict]:
    """The stations the fits are made on; all of them before the first calibration."""
    cal = read_json(DATA / "verify" / "calib.json", {})
    op = {sid for m in (cal.get("models") or {}).values() for sid, st in (m.get("stations") or {}).items() if st.get("open")}
    return [s for s in stations if str(s["id"]) in op] or stations


def update(days: float | None = None, http: Http | None = None, force: bool = False,
           prof: tuple | None = None) -> dict | None:
    """Fill fc_arch for the last `days` (default: a daily top-up of the last few days). prof: models whose
    profile temperatures to fetch too (None: every model that has them).

    The top-up is per model: a day after its last, an hour after a failure. A model with no history yet gets
    HISTORY_DAYS at the open stations first. One that would take the last hour over CALLS_PER_HOUR waits for a
    later pass."""
    state, now = read_json(STATE, {}), time.time()
    due_at = state.get("next") or {}
    calls = [c for c in state.get("calls", []) if c[0] > now - 3600]
    everyone = read_json(DATA / "stations.json", {}).get("stations") or []
    if not everyone:
        return None
    end = datetime.now(timezone.utc)
    rep: dict = {}
    with closing(verify.connect()) as c:
        for model in (k for k in OM_MODELS if k in ENABLED):
            new = days is None and not c.execute("SELECT 1 FROM fc_arch WHERE model = ? LIMIT 1", (model,)).fetchone()
            # a state from before the top-up was per model has only "last"
            at = due_at.get(model, 0 if new else state.get("last", 0) + EVERY_H * 3600)
            if days is None and not force and now < at:
                continue
            stations = _open(everyone) if new else everyone
            span = days or (HISTORY_DAYS if new else TOPUP_DAYS)
            start = end - timedelta(days=span)
            with_prof = PROF and model in PROF_LEVELS and (prof is None or model in prof)
            cost = _weight(len(stations), math.ceil(span) + 1, VARS.count(",") + 1)
            if with_prof:
                cost += _weight(len(stations), math.ceil(span) + 1, len(PROF_LEVELS[model]))
            if days is None and calls and sum(n for _, n in calls) + cost > CALLS_PER_HOUR:
                rep.setdefault("waiting", []).append(model)
                continue
            http = http or Http()
            calls.append([time.time(), cost])
            try:
                rows = fetch(http, model, stations, start, end)
            except (NotAvailable, OSError, ValueError, KeyError) as e:
                log.warning("archive %s: %s", model, e)
                rep[f"{model}_error"] = str(e)[:200]
                due_at[model] = time.time() + RETRY_H * 3600
                continue
            with c:
                c.executemany("INSERT OR REPLACE INTO fc_arch(model, t, station, u10, v10, u7, v7, gust, t2, t7, z7, cape)"
                              " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
            rep[model] = len(rows)
            due_at[model] = time.time() + EVERY_H * 3600
            if with_prof:
                try:
                    rep[f"{model}_prof"] = update_prof(c, http, model, stations, start, end)
                except (NotAvailable, OSError, ValueError, KeyError) as e:
                    log.warning("archive %s profile: %s", model, e)
                    rep[f"{model}_prof_error"] = str(e)[:200]
    if http is None or not any(k != "waiting" for k in rep):
        return None
    rep["requests"] = http.requests
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"last": state.get("last", now), "next": due_at, "calls": calls}))
    log.info("archive: %s", rep)
    return rep
