"""Snowfall scoreboard: each model's precipitation, turned into snow, against BC's automated snow pillows.

Truth: the Province of BC's automated snow weather stations (pillows), daily 16:00 UTC (08:00 PST, 09:00 PDT) water
equivalent in mm (SW.csv for this season, SW_DailyArchive.csv for earlier ones). Contains information
licensed under the Open Government Licence - British Columbia.

Forecast: Open-Meteo's historical-forecast archive (the same stitched, SHORT-LEAD history as archive.py:
roughly the first hours of every run, so it flatters the models against a 1-3 day forecast), hourly
precipitation, 2 m temperature and humidity at each pillow, at the pillow's elevation. Summed to the 24 h
ending 16:00 UTC; the snow share of each hour comes from the wet-bulb temperature.

Each day's window is the 24 hours ending 16:00 UTC, so a request starts the day before its first day, only
complete windows (>= 23 hours with precipitation, temperature and humidity all present) are stored, and a
stored complete row is never replaced by a less complete one.

Scored days (October to April only): every model compared puts the day's mean temperature below -0.5 C
(rain and melt days are mostly sensor noise), the pillow has a reading on both days (consecutive), a jump of < 150 mm either way is believed, and the
forecast covers >= 23 hours. MAE and the event scores use the pillow's gain clipped at 0 (a pillow cannot
snow negative water); bias, storm totals and the season ratio use the NET change, because clipping turns
sensor noise into snowfall and makes every model look too dry. Per winter, the models with at least 80% of the days
expected so far (to today minus a 2-day lag) at at least 80% of ALL that winter's pillows are compared, on the
station-days all of them have; the others are listed as excluded. Numbers that rest on too little are published as
null with their count: a season ratio from fewer than 10 pillows, a region row under 5 pillows or 100 station-days, hit
rate / CSI under 10 event days, false alarm under 10 forecast days, three-day totals under 10 storms.

The pillows sit in sheltered clearings: this says nothing about wind loading, and it is not an avalanche
forecast. Needs numpy and the standard library only. Memory: one batch of 10 sites at a time.

    python -m slopewind snowverify [--backfill START END]   -> verify/snow.json
"""

from __future__ import annotations

import csv
import io
import json
import logging
import math
import os
import sqlite3
import threading
import time
from contextlib import closing
from datetime import date, datetime, timedelta, timezone

import numpy as np

from .archive import OM_MODELS, URL
from .sources import Http, NotAvailable, RateLimited
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

DB = DATA / "state" / "snow.sqlite"
STATE = DATA / "state" / "snow.json"
OUT = DATA / "verify" / "snow.json"
ASWS = "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/"
WFS = ("https://openmaps.gov.bc.ca/geo/pub/WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP/ows?service=WFS&version=2.0.0"
       "&request=GetFeature&typeName=pub:WHSE_WATER_MANAGEMENT.SSL_SNOW_ASWS_STNS_SP&outputFormat=json&srsName=EPSG:4326")
MODELS = {k: OM_MODELS[k] for k in ("hrdps", "rdps", "gdps", "ecmwf")}
LABEL = {"hrdps": "HRDPS 2.5 km", "rdps": "RDPS 10 km", "gdps": "GDPS 15 km", "ecmwf": "ECMWF IFS 25 km"}
REGION_LABEL = {"all": "All of BC", "columbia_kootenay": "Columbia / Kootenay", "okanagan": "Okanagan / Similkameen",
                "fraser_interior": "Fraser, Thompson and central interior", "coast": "South Coast, Island and Lower Fraser",
                "north": "Northern BC"}


def region(stn: str) -> str:
    """Grouping by the station ID's basin prefix (BC River Forecast Centre numbering), approximate."""
    d, b = stn[:1], stn[1:2]
    if d == "3" or (d == "1" and b == "D"):
        return "coast"
    if d == "2":
        return "okanagan" if b in ("F", "G") else "columbia_kootenay"
    return {"1": "fraser_interior", "4": "north"}.get(d, "other")


BATCH = 10           # sites per Open-Meteo request
PAUSE_S = 20         # between requests (the free quota is shared with the live ingest)
EVERY_H = 24
RETRY_H = 3
COLD_C = -0.5
BIG_MM = 10.0
MAX_JUMP = 150.0
MIN_HOURS = 23
RATIO_MIN_DAYS, RATIO_MIN_MM = 50, 100.0
STORM_MM = 15.0      # three-day totals: a storm when the pillow OR the model reaches this
CHUNK_DAYS = 31      # one request covers at most a month, so a stopped backfill leaves whole months
RECENT_DAYS = 3      # always refetched
VARS = ("precipitation", "temperature_2m", "relative_humidity_2m")
CAP = float(os.environ.get("SW_SNOW_CALLS_PER_DAY", "2500"))   # weighted Open-Meteo calls per UTC day, of the 10,000 shared with the ingest
PILLOW_FROM = os.environ.get("SW_SNOW_FROM", "2022-07-01")
MAX_ATTEMPTS = 4      # answers without a complete window, on different UTC days, before a day is given up on
ELIGIBLE = 0.8        # a model is compared in a winter when it has this share of the days expected so far
PARTIAL = 0.95        # a winter is labelled partial when a compared model has less than this share
MIN_PILLOWS = 20      # fewer than this in a download or the station list is a failed fetch
# What is too little to publish. Below these a number is left out (null) and the page says so.
RATIO_MIN_PILLOWS = 10   # season ratio: median and quartiles of fewer pillows than this are not published
REGION_MIN_PILLOWS = 5   # a region row with fewer pillows, or fewer than REGION_MIN_DAYS station-days, shows counts only
REGION_MIN_DAYS = 100
MIN_EVENTS = 10          # hit rate / CSI need this many pillow event days, false alarm this many model-forecast days
MIN_STORMS = 10          # three-day totals (and the within-30% share) need this many storms
STATION_MIN_DAYS = 10    # a pillow's own bias and MAE need this many scored days
PILLOW_SHARE = 0.8       # a model is compared in a winter only with forecasts at this share of ALL that winter's pillows
LAG_DAYS = 2             # the provider's archive trails today: days after today - LAG_DAYS are not yet expected
STALL_DAYS = 3           # no new pillow or forecast day for more than this many days is called a stall
PRIORITY_DAYS = 14       # this season's last days are fetched before anything older, backfill included
FAIL_FREE = 3            # consecutive failing days of a batch retried the next day; then 2, 4, ... days, at most FAIL_MAX_DELAY
FAIL_MAX_DELAY = 7
LOCK = threading.Lock()


# ---- storage -----------------------------------------------------------------------------------

def connect(path=None) -> sqlite3.Connection:
    path = path or DB
    path.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(path, timeout=30)
    c.executescript("""
    CREATE TABLE IF NOT EXISTS stn(id TEXT PRIMARY KEY, name TEXT, lat REAL, lng REAL, elev REAL);
    CREATE TABLE IF NOT EXISTS pillow(stn TEXT, day TEXT, swe REAL, PRIMARY KEY(stn, day));
    CREATE TABLE IF NOT EXISTS fc(model TEXT, stn TEXT, day TEXT, pr REAL, snw REAL, t REAL, n INTEGER,
                                  PRIMARY KEY(model, stn, day));
    CREATE TABLE IF NOT EXISTS budget(day TEXT PRIMARY KEY, used REAL);
    CREATE TABLE IF NOT EXISTS attempts(model TEXT, stn TEXT, day TEXT, n INTEGER, last TEXT, PRIMARY KEY(model, stn, day));
    CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS fails(model TEXT, batch TEXT, month TEXT, n INTEGER, last TEXT, PRIMARY KEY(model, batch, month));""")
    return c


# ---- pillows -----------------------------------------------------------------------------------

def parse_pillow_csv(text: str, names: dict | None = None, since: str = "") -> list[tuple]:
    """(stn, 'YYYY-MM-DD', swe) for every 16:00 row. Header columns are '<ID> <name>'; names, if given, gets id -> name; since: first day to keep (the model archive starts in 2022).
    The 00:00 row of each day is nearly empty, so only 16:00 is used."""
    rd = csv.reader(io.StringIO(text))
    head = next(rd, None)
    if not head:
        return []
    ids = [h.split()[0] if h.strip() else "" for h in head[1:]]
    if names is not None:
        for h in head[1:]:
            if h.strip():
                names[h.split()[0]] = h.split(None, 1)[1] if " " in h.strip() else ""
    out = []
    for row in rd:
        if not row or not row[0].endswith(" 16:00"):
            continue
        day = row[0][:10]
        if day < since:
            continue
        for sid, v in zip(ids, row[1:]):
            if v == "" or not sid:
                continue
            try:
                f = float(v)
            except ValueError:
                continue
            if math.isfinite(f):
                out.append((sid, day, f))
    return out


def fetch_stations(http: Http) -> list[tuple]:
    """(id, lat, lng, elev) with a usable elevation: a null one makes Open-Meteo answer 400 for the whole batch."""
    d = json.loads(http.get(WFS))
    out = []
    for f in d.get("features") or []:
        p, g = f.get("properties") or {}, (f.get("geometry") or {}).get("coordinates")
        if p.get("LOCATION_ID") and g and p.get("ELEVATION") is not None:
            out.append((p["LOCATION_ID"], float(g[1]), float(g[0]), float(p["ELEVATION"])))
    return out


class PillowError(Exception):
    """The pillow download or station list isn't plausible (empty, header only, a handful of stations)."""


def update_pillows(c, http: Http, archive: bool) -> dict:
    """Store the pillow readings and station positions. All files are fetched and checked before anything is
    written: an empty or implausibly small file is a failed fetch that changes nothing. Stations are never
    deleted (one with readings last winter and none this season is still scored and still fetched for that winter)."""
    names: dict = {}
    rows: list = []
    for f in (("SW_DailyArchive.csv",) if archive else ()) + ("SW.csv",):
        got: dict = {}
        r = parse_pillow_csv(http.get(ASWS + f).decode("utf-8", "replace"), got, PILLOW_FROM)
        if len(got) < MIN_PILLOWS or not r:
            raise PillowError(f"{f}: {len(got)} pillows, {len(r)} readings: not plausible, nothing changed")
        names.update(got)
        rows += r
    meta = {s[0]: s for s in fetch_stations(http)}
    live = {r[0] for r in rows} & set(meta)          # readings since PILLOW_FROM, with a position and an elevation
    if len(meta) < MIN_PILLOWS or len(live) < MIN_PILLOWS:
        raise PillowError(f"station list: {len(meta)} stations, {len(live)} with readings: not plausible, nothing changed")
    with c:
        c.executemany("INSERT OR REPLACE INTO pillow VALUES (?,?,?)", [r for r in rows if r[0] in live])
        c.executemany("INSERT OR REPLACE INTO stn VALUES (?,?,?,?,?)",
                      [(i, names.get(i, ""), meta[i][1], meta[i][2], meta[i][3]) for i in live])
    return {"pillow_rows": len(rows), "stations": len(live)}


# ---- forecasts ---------------------------------------------------------------------------------

def wet_bulb(t, rh):
    """Stull (2011), C, from 2 m temperature (C) and relative humidity (%)."""
    rh = np.clip(rh, 5, 100)
    return (t * np.arctan(0.151977 * np.sqrt(rh + 8.313659)) + np.arctan(t + rh) - np.arctan(rh - 1.676331)
            + 0.00391838 * rh ** 1.5 * np.arctan(0.023101 * rh) - 4.686035)


def daily(times, pr, t, rh) -> list[tuple]:
    """(day, precip mm, snow mm, mean t, hours) per 24 h window ending 16:00 UTC (the hour labelled 16:00 is the
    last of that day's window, so a window starts at 17:00 the day before). times: epoch seconds; pr, t, rh:
    float arrays, nan for missing. An hour with any of the three missing counts as missing (not as 0 mm of snow)."""
    ok = ~(np.isnan(pr) | np.isnan(t) | np.isnan(rh))
    tw = wet_bulb(np.where(ok, t, 0.0), np.where(ok, rh, 50.0))
    snw = np.where(ok, pr, 0.0) * np.clip((1.0 - tw) / 1.5, 0, 1)
    k = (np.asarray(times) - 16 * 3600 - 60) // 86400 + 1       # window id: the day whose 16:00 ends it
    out = []
    for kk in np.unique(k):
        m = (k == kk) & ok
        n = int(m.sum())
        out.append((datetime.fromtimestamp(int(kk) * 86400, timezone.utc).strftime("%Y-%m-%d"),
                    float(pr[m].sum()), float(snw[m].sum()), float(t[m].mean()) if n else None, n))
    return out


def _arr(h, key, n):
    v = h.get(key) or [None] * n
    return np.array([np.nan if x is None else x for x in v], dtype=float)


def fetch_batch(http: Http, model: str, sites: list[tuple], start: date, end: date) -> list[tuple]:
    """fc rows (model, stn, day, pr, snw, t, n) for the days start..end of up to BATCH sites. The request starts
    the day before: a day's window begins at 17:00 UTC the day before. Windows with fewer than MIN_HOURS
    complete hours (the half-covered edges, hours not yet issued) are left out."""
    q = (f"latitude={','.join('%.4f' % s[1] for s in sites)}&longitude={','.join('%.4f' % s[2] for s in sites)}"
         f"&elevation={','.join('%d' % round(s[3]) for s in sites)}&start_date={start - timedelta(days=1)}&end_date={end}"
         f"&hourly={','.join(VARS)}&models={MODELS[model]}&timeformat=unixtime&timezone=GMT")
    d = json.loads(http.get(f"{URL}?{q}"))
    rows = []
    for s, loc in zip(sites, d if isinstance(d, list) else [d]):
        h = loc.get("hourly") or {}
        tm = h.get("time") or []
        if not tm:
            continue
        n = len(tm)
        for day, pr, snw, t, hrs in daily(np.array(tm), _arr(h, "precipitation", n), _arr(h, "temperature_2m", n),
                                          _arr(h, "relative_humidity_2m", n)):
            if hrs >= MIN_HOURS and str(start) <= day <= str(end):
                rows.append((model, s[0], day, round(pr, 2), round(snw, 2), round(t, 2), hrs))
    return rows


def store_fc(c, rows: list[tuple]) -> None:
    """Insert, but never replace a row with a less complete one."""
    c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?) ON CONFLICT(model, stn, day) DO UPDATE SET pr = excluded.pr,"
                  " snw = excluded.snw, t = excluded.t, n = excluded.n WHERE excluded.n >= fc.n", rows)


def weight(sites: int, days: int) -> float:
    """Open-Meteo's weighted calls for one request: sites x max(1, days / 14) x max(1, variables / 10). Their
    documented weight is fractional below those floors; counting the floors keeps this on the safe side.
    One day more than asked is counted (the request starts the day before)."""
    return sites * max(1.0, (days + 1) / 14) * max(1.0, len(VARS) / 10)


def budget_used(c, day: str) -> float:
    r = c.execute("SELECT used FROM budget WHERE day = ?", (day,)).fetchone()
    return r[0] if r else 0.0


def reserve(c, day: str, wt: float, cap: float) -> bool:
    """Spend wt of the day's budget in one statement, so a CLI backfill beside the loop can't overspend."""
    if wt > cap:
        return False
    with c:
        cur = c.execute("INSERT INTO budget(day, used) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET used = used + excluded.used"
                        " WHERE used + excluded.used <= ?", (day, wt, cap))
    return cur.rowcount == 1


def missing_range(c, model: str, ids: list[str], d0: date, d1: date, today: date) -> tuple[date, date] | None:
    """First and last day in [d0, d1] that some site still lacks: no complete stored row (n >= MIN_HOURS). A day
    older than RECENT_DAYS is given up on after MAX_ATTEMPTS answers without a complete window on different UTC days
    (a transient fault must not lose it for good), and asked for at most once a day. The last RECENT_DAYS are
    always asked for."""
    ph = ",".join("?" * len(ids))
    args = (model, str(d0), str(d1), *ids)
    have = {(r[0], r[1]) for r in c.execute(f"SELECT stn, day FROM fc WHERE model = ? AND day BETWEEN ? AND ? AND stn IN ({ph})"
                                            f" AND n >= {MIN_HOURS}", args)}
    att = {(r[0], r[1]): (r[2], r[3]) for r in c.execute(f"SELECT stn, day, n, last FROM attempts WHERE model = ? AND day BETWEEN ? AND ?"
                                                         f" AND stn IN ({ph})", args)}
    recent = today - timedelta(days=RECENT_DAYS)

    def need(s, d):
        if d >= recent:
            return True
        if (s, str(d)) in have:
            return False
        n, last = att.get((s, str(d)), (0, ""))
        return n < MAX_ATTEMPTS and last != str(today)

    miss = [d0 + timedelta(i) for i in range((d1 - d0).days + 1) if any(need(s, d0 + timedelta(i)) for s in ids)]
    return (miss[0], miss[-1]) if miss else None


def window_done(c, w0: date, w1: date) -> bool:
    """Every site x model x day of the window has a complete stored row or has been given up on. This is what
    clears a backfill: an answer that arrived is not the same as a day that was stored."""
    sites = [x[0] for x in window_sites(c, w0, w1)]
    if not sites:
        return False
    ph = ",".join("?" * len(sites))
    args = (str(w0), str(w1), *sites)
    stored = c.execute(f"SELECT count(*) FROM fc WHERE day BETWEEN ? AND ? AND stn IN ({ph}) AND n >= {MIN_HOURS}", args).fetchone()[0]
    gave = c.execute(f"SELECT count(*) FROM attempts a WHERE day BETWEEN ? AND ? AND stn IN ({ph}) AND n >= {MAX_ATTEMPTS} AND NOT EXISTS"
                     f" (SELECT 1 FROM fc f WHERE f.model = a.model AND f.stn = a.stn AND f.day = a.day AND f.n >= {MIN_HOURS})", args).fetchone()[0]
    return stored + gave >= len(sites) * len(MODELS) * ((w1 - w0).days + 1)


def window_sites(c, w0: date, w1: date) -> list[tuple]:
    """The pillows with a reading in the window (a retired one is not fetched for a season it didn't report)."""
    return [tuple(r) for r in c.execute("SELECT s.id, s.lat, s.lng, s.elev FROM stn s WHERE EXISTS (SELECT 1 FROM pillow p"
                                        " WHERE p.stn = s.id AND p.day BETWEEN ? AND ?) ORDER BY s.id", (str(w0), str(w1)))]


def fail_delay(n: int) -> int:
    """Days to leave a batch alone after its n-th failing day in a row: 1 for the first FAIL_FREE, then 2, 4, ..., FAIL_MAX_DELAY."""
    return 1 if n <= FAIL_FREE else min(2 ** (n - FAIL_FREE), FAIL_MAX_DELAY)


def batch_key(sub: list[tuple]) -> str:
    """Names a batch by its pillows (first, last, count): when the list of pillows shifts, so does the batch, and its
    old failure count no longer applies."""
    return f"{sub[0][0]}..{sub[-1][0]}/{len(sub)}"


def backed_off(c, model: str, batch: str, month: str, today: date) -> bool:
    """Has this batch failed for this month recently enough that it should not be asked again yet? Per month: one
    always-failing month must not hold back the batch's other months, and their successes must not reset its count."""
    r = c.execute("SELECT n, last FROM fails WHERE model = ? AND batch = ? AND month = ?", (model, batch, month)).fetchone()
    return bool(r) and today < date.fromisoformat(r[1]) + timedelta(days=fail_delay(r[0]))


def note_failure(c, model: str, batch: str, month: str, today: date) -> None:
    """One more failing day for the batch and month (several failures on one day count once). Days are never given up
    on for this: it only spaces the retries, so a short outage costs a day or two and a request that always errors
    costs one request per FAIL_MAX_DELAY days. Counts untouched for 60 days are dropped."""
    with c:
        c.execute("DELETE FROM fails WHERE last < ?", (str(today - timedelta(days=60)),))
        c.execute("INSERT INTO fails VALUES (?,?,?,1,?) ON CONFLICT(model, batch, month) DO UPDATE SET"
                  " n = CASE WHEN last = excluded.last THEN n ELSE n + 1 END, last = excluded.last", (model, batch, month, str(today)))


def plan_segments(windows: list[tuple[date, date]], today: date) -> list[tuple[int, date, date]]:
    """(window index, first, last) in the order they are worked: the current season's last PRIORITY_DAYS first (the
    daily top-up), then the rest of the season (windows[0]), then every other window (backfills), oldest first
    inside each."""
    out = []
    for wi, (w0, w1) in enumerate(windows):
        if wi == 0:
            a = max(w0, min(w1, today) - timedelta(days=PRIORITY_DAYS - 1))
            out.append((wi, a, w1))
            if w0 < a:
                out.append((wi, w0, a - timedelta(days=1)))
        else:
            out.append((wi, w0, w1))
    return out


def update_forecasts(c, http: Http, windows: list[tuple[date, date]], pause: float = PAUSE_S, cap: float | None = None,
                     today: date | None = None) -> dict:
    """Fill fc for the date windows (windows[0] is the current season, the others backfills), skipping what is
    already stored. Order: the season's last PRIORITY_DAYS, the rest of the season, then the backfills, so a queued
    backfill never starves the daily top-up; oldest month first inside each, across all models (a stopped run leaves
    contiguous coverage). Each request is paid for out of today's weighted-call budget before it is sent, failed ones
    included; the run stops when the budget is spent or after two 429s in a row (the next daily step continues).
    A batch whose request fails (an HTTP error, not a 429) is not asked again for fail_delay() days. rep["windows"]
    says, per window, how many pillows it had and how many requests are still to do (failures, back-offs and
    unattempted ones included)."""
    cap = CAP if cap is None else cap
    today = today or datetime.now(timezone.utc).date()
    rep: dict = {"weighted": 0.0, "requests": 0, "capped": False, "rate_limited": False}
    todo = []                                    # (window, model, batch, first, last)
    wsites = [len(window_sites(c, *w)) for w in windows]
    for wi, w0, w1 in plan_segments(windows, today):
        sites = window_sites(c, *windows[wi])
        d = w0
        while d <= min(w1, today):
            e = min(d + timedelta(days=CHUNK_DAYS - 1), w1, today)
            for model in MODELS:
                for i in range(0, len(sites), BATCH):
                    sub = sites[i:i + BATCH]
                    r = missing_range(c, model, [x[0] for x in sub], d, e, today)
                    if r:
                        todo.append((wi, model, sub, r[0], r[1]))
            d = e + timedelta(days=1)
    est = sum(weight(len(sub), (b - a).days + 1) for _, _, sub, a, b in todo)
    log.info("snowverify: %d requests, ~%.0f weighted calls to fetch; %.0f of %.0f used today", len(todo), est,
             budget_used(c, str(today)), cap)
    rep["estimate"] = round(est)
    left = [0] * len(windows)
    for t in todo:
        left[t[0]] += 1
    streak = 0
    first = True
    for wi, model, sub, a, b in todo:
        wt = weight(len(sub), (b - a).days + 1)
        if backed_off(c, model, batch_key(sub), str(a)[:7], today):
            rep["backed_off"] = rep.get("backed_off", 0) + 1
            continue
        if not reserve(c, str(today), wt, cap):
            rep["capped"] = True
            break
        rep["weighted"] += wt
        if not first:
            time.sleep(pause)
        first = False
        try:
            rows = fetch_batch(http, model, sub, a, b)
        except (NotAvailable, OSError, ValueError, KeyError) as e:
            log.warning("snowverify %s %s..%s: %s", model, a, b, e)
            rep[f"{model}_errors"] = rep.get(f"{model}_errors", 0) + 1
            if isinstance(e, RateLimited):
                streak += 1
                if streak >= 2:
                    rep["rate_limited"] = True
                    break
            else:
                streak = 0
                note_failure(c, model, batch_key(sub), str(a)[:7], today)
            continue
        streak = 0
        with c:
            c.execute("DELETE FROM fails WHERE model = ? AND batch = ? AND month = ?", (model, batch_key(sub), str(a)[:7]))
        left[wi] -= 1
        rep["requests"] += 1
        rep[model] = rep.get(model, 0) + len(rows)
        old = str(today - timedelta(days=RECENT_DAYS))
        ids = [s[0] for s in sub]
        days = [str(a + timedelta(i)) for i in range((b - a).days + 1) if str(a + timedelta(i)) < old]
        with c:
            store_fc(c, rows)
            if days:                                     # an answer without a complete window is one attempt that day
                done = {(r[0], r[1]) for r in c.execute(
                    f"SELECT stn, day FROM fc WHERE model = ? AND day BETWEEN ? AND ? AND n >= {MIN_HOURS} AND stn IN ({','.join('?' * len(ids))})",
                    (model, str(a), str(b), *ids))}
                c.executemany("INSERT INTO attempts VALUES (?,?,?,1,?) ON CONFLICT(model, stn, day) DO UPDATE SET"
                              " n = CASE WHEN last = excluded.last THEN n ELSE n + 1 END, last = excluded.last",
                              [(model, s, d, str(today)) for s in ids for d in days if (s, d) not in done])
    rep["windows"] = [{"sites": n, "remaining": r} for n, r in zip(wsites, left)]
    rep["remaining_requests"] = sum(left)
    rep["weighted"] = round(rep["weighted"], 1)
    return rep


# ---- scoring -----------------------------------------------------------------------------------

def metrics(m: np.ndarray, net: np.ndarray) -> dict:
    """Model snow m against the pillow's net change (mm). bias is m - net; MAE, r and the >= BIG_MM event scores use
    the gain clipped at 0 (a pillow cannot snow negative water)."""
    if len(m) == 0:
        return {"days": 0}
    g = np.clip(net, 0, None)
    e = m - g
    big, f = g >= BIG_MM, m >= BIG_MM
    hits = int((big & f).sum())
    r = float(np.corrcoef(m, g)[0, 1]) if len(m) > 2 and m.std() > 0 and g.std() > 0 else None
    ne, nf = int(big.sum()), int(f.sum())
    rd = lambda x, k=2: None if x is None or not math.isfinite(x) else round(float(x), k)
    return {"days": int(len(m)), "bias": rd((m - net).mean()), "mae": rd(np.abs(e).mean()), "r": rd(r),
            "event_days": int(big.sum()), "forecast_days": int(f.sum()),
            "hit": rd(hits / ne) if ne >= MIN_EVENTS else None,                    # too few events: no rate
            "false_alarm": rd(1 - hits / nf) if nf >= MIN_EVENTS else None,
            "csi": rd(hits / (big | f).sum()) if ne >= MIN_EVENTS else None}


def quartiles(x, min_n: int = 1) -> dict:
    """n, median and quartiles; with fewer than min_n values only n (the others null: too little to publish)."""
    a = np.asarray(x, float)
    if len(a) == 0:
        return {"n": 0}
    if len(a) < min_n:
        return {"n": int(len(a)), "median": None, "q1": None, "q3": None}
    q1, md, q3 = np.percentile(a, [25, 50, 75])
    return {"n": int(len(a)), "median": round(float(md), 2), "q1": round(float(q1), 2), "q3": round(float(q3), 2)}


def winter(day: str) -> str:
    y, mo = int(day[:4]), int(day[5:7])
    y0 = y if mo >= 7 else y - 1
    return f"{y0}-{str(y0 + 1)[2:]}"


def in_season(day: str) -> bool:
    """October to April."""
    return day[5:7] >= "10" or day[5:7] <= "04"


def pairs(c, model: str) -> dict:
    """Station-days (October-April) the pillow and the model both cover, as column arrays: the pillow reading on
    both days (consecutive), a net change under MAX_JUMP either way, a complete model window. Not cold-filtered."""
    q = """SELECT f.stn, f.day, f.snw, f.t, p.swe - p0.swe
           FROM fc f JOIN pillow p ON p.stn = f.stn AND p.day = f.day
                     JOIN pillow p0 ON p0.stn = f.stn AND p0.day = date(f.day, '-1 day')
           WHERE f.model = ? AND f.n >= ? AND abs(p.swe - p0.swe) < ? ORDER BY f.stn, f.day"""
    r = [x for x in c.execute(q, (model, MIN_HOURS, MAX_JUMP)) if in_season(x[1])]
    return {"stn": np.array([x[0] for x in r], dtype=str), "day": np.array([x[1] for x in r], dtype=str),
            "w": np.array([winter(x[1]) for x in r], dtype=str),
            "m": np.array([x[2] for x in r], float), "t": np.array([x[3] for x in r], float),
            "net": np.array([x[4] for x in r], float)}


def take(P: dict, k) -> dict:
    return {key: v[k] for key, v in P.items()}


def three_day(P: dict, k: int = 3) -> dict:
    """Totals over k consecutive scored days. A storm is chosen where the pillow OR the model reaches STORM_MM, so
    the bias isn't built in by choosing on the pillow alone. Net pillow change."""
    blocks: dict = {}
    for s, d, m, net in zip(P["stn"], P["day"], P["m"], P["net"]):
        b = blocks.setdefault((s, date.fromisoformat(d).toordinal() // k), [0, 0.0, 0.0])
        b[0] += 1; b[1] += m; b[2] += net
    g = [(b[1], b[2]) for b in blocks.values() if b[0] == k and (b[2] >= STORM_MM or b[1] >= STORM_MM)]
    if not g:
        return {"n": 0}
    if len(g) < MIN_STORMS:
        return {"n": len(g), "thin": True}
    m, o = np.array(g).T
    obs = o >= STORM_MM
    return {"n": len(g), "pillow_storms": int(obs.sum()), "model_storms": int((m >= STORM_MM).sum()),
            "mae": round(float(np.abs(m - o).mean()), 1), "bias": round(float((m - o).mean()), 1),
            "within_30pct": round(float((np.abs(m[obs] / o[obs] - 1) < 0.3).mean()), 2) if obs.sum() >= MIN_STORMS else None}


def ratios(P: dict) -> list[float]:
    """Per pillow and winter: model total / pillow NET total over the scored days (>= RATIO_MIN_DAYS days and
    RATIO_MIN_MM of net change)."""
    by: dict = {}
    for s, d, m, net in zip(P["stn"], P["day"], P["m"], P["net"]):
        a = by.setdefault((winter(d), s), [0, 0.0, 0.0])
        a[0] += 1; a[1] += m; a[2] += net
    return [m / o for n, m, o in by.values() if n >= RATIO_MIN_DAYS and o >= RATIO_MIN_MM]


def block(P: dict) -> dict:
    """Everything the page shows for one set of station-days: by region, storm totals, season ratio."""
    rg = np.array([region(s) for s in P["stn"]])
    regions = {}
    for key in ("all", *REGION_LABEL):
        k = np.ones(len(rg), bool) if key == "all" else rg == key
        if k.any():
            n, days = int(len(set(P["stn"][k]))), int(k.sum())
            regions[key] = ({"stations": n, "days": days, "thin": True} if n < REGION_MIN_PILLOWS or days < REGION_MIN_DAYS
                            else {"stations": n, **metrics(P["m"][k], P["net"][k])})
    return {"regions": regions, "three_day": three_day(P), "season_ratio": quartiles(ratios(P), RATIO_MIN_PILLOWS)}


def utc_today() -> date:
    return datetime.now(timezone.utc).date()


def coverage(c, today: date | None = None) -> list[dict]:
    """Per winter (October to April): the days expected so far run to today - LAG_DAYS (never to the last stored
    day, so a stalled feed shows as incomplete). A day is stored for a model when it has forecasts at at least PILLOW_SHARE
    of ALL that winter's pillows (those with a reading), not of its own. Also the pillows each model covers.
    Days given up on after MAX_ATTEMPTS are counted as missing, never as stored."""
    exp_to = (today or utc_today()) - timedelta(days=LAG_DAYS)
    wexpr = "CASE WHEN CAST(substr(day, 6, 2) AS INTEGER) >= 7 THEN CAST(substr(day, 1, 4) AS INTEGER) ELSE CAST(substr(day, 1, 4) AS INTEGER) - 1 END"
    season = "(substr(day, 6, 2) >= '10' OR substr(day, 6, 2) <= '04')"
    upto = f"day <= '{exp_to}'"
    npill = {w: n for w, n in c.execute(f"SELECT {wexpr}, count(DISTINCT stn) FROM pillow WHERE {season} AND {upto} GROUP BY 1")}
    nst = {(m, w): n for m, w, n in c.execute(
        f"SELECT model, {wexpr}, count(DISTINCT stn) FROM fc WHERE n >= ? AND {season} AND {upto} GROUP BY 1, 2", (MIN_HOURS,))}
    out: dict = {w: {} for _, w in nst}
    for m, w, day, k in c.execute(f"SELECT model, {wexpr}, day, count(*) FROM fc WHERE n >= ? AND {season} AND {upto} GROUP BY 1, 2, 3", (MIN_HOURS,)):
        if k >= PILLOW_SHARE * max(npill.get(w, 0), 1):
            out[w].setdefault(m, set()).add(day)
    gave = {w: n for w, n in c.execute(f"SELECT {wexpr}, count(*) FROM attempts a WHERE n >= ? AND {season} AND NOT EXISTS"
                                       f" (SELECT 1 FROM fc f WHERE f.model = a.model AND f.stn = a.stn AND f.day = a.day AND f.n >= ?) GROUP BY 1",
                                       (MAX_ATTEMPTS, MIN_HOURS))}
    res = []
    for y0 in sorted(out):
        end = min(date(y0 + 1, 4, 30), exp_to)
        if end < date(y0, 10, 1):
            continue
        res.append({"id": f"{y0}-{str(y0 + 1)[2:]}", "expected_days": (end - date(y0, 10, 1)).days + 1,
                    "to_date": exp_to < date(y0 + 1, 4, 30), "given_up": gave.get(y0, 0), "pillows": npill.get(y0, 0),
                    "days_present": {m: len(ds) for m, ds in out[y0].items()},
                    "pillows_present": {m: n for (m, w), n in nst.items() if w == y0},
                    "months": sorted({d[:7] for ds in out[y0].values() for d in ds})})
    return res


def freshness(c, today: date | None = None) -> dict:
    """What the data runs to, and what has stalled: the newest pillow day and the newest complete forecast day of each
    model, against today. A source whose newest day is more than STALL_DAYS old is listed in stalled with that day
    (since: null when it has nothing at all)."""
    today = today or utc_today()
    pil = c.execute("SELECT max(day) FROM pillow").fetchone()[0]
    fcl = {m: d for m, d in c.execute("SELECT model, max(day) FROM fc WHERE n >= ? GROUP BY model", (MIN_HOURS,))}
    old = lambda d: d is None or (today - date.fromisoformat(d)).days > STALL_DAYS
    stalled = ([{"what": "pillows", "label": "pillow readings", "since": pil}] if old(pil) else [])
    stalled += [{"what": m, "label": f"{LABEL[m]} forecasts", "since": fcl.get(m)} for m in MODELS if m in fcl and old(fcl[m])]
    if not fcl and pil:
        stalled.append({"what": "forecasts", "label": "forecasts", "since": None})
    return {"today": str(today), "expected_to": str(today - timedelta(days=LAG_DAYS)), "pillows_last": pil,
            "forecast_last": fcl, "stalled": stalled}


def score(c, today: date | None = None) -> dict:
    """Per winter, the models with >= ELIGIBLE of the days expected so far, forecasts at >= PILLOW_SHARE of all the winter's pillows, are compared on the station-days they all
    have AND that every one of them calls cold; the rest are listed as excluded. No winters are pooled."""
    meta = {r[0]: r for r in c.execute("SELECT id, name, lat, lng, elev FROM stn")}
    allp = {m: pairs(c, m) for m in MODELS}
    today = today or utc_today()
    cov = coverage(c, today)
    out: dict = {"models": {}, "stations": [], "freshness": freshness(c, today)}
    per_st: dict = {}
    for w in cov:
        exp, have = w["expected_days"], w["days_present"]
        pil = w["pillows_present"]
        w["eligible"] = [m for m in MODELS if have.get(m, 0) >= ELIGIBLE * exp and pil.get(m, 0) >= PILLOW_SHARE * w["pillows"]]
        w["excluded"] = [{"model": m, "label": LABEL[m], "days_present": have.get(m, 0), "pillows": pil.get(m, 0)}
                         for m in MODELS if m not in w["eligible"]]
        w["partial"] = any(have[m] < PARTIAL * exp for m in w["eligible"]) or any(x["days_present"] for x in w["excluded"])
        w["scored_days"], w["cold_filter"], w["reason"] = 0, None, None
        el = w["eligible"]
        if not el:
            w["reason"] = (f"no model has {round(ELIGIBLE * 100)}% of the {exp} days expected so far"
                           f" at {round(PILLOW_SHARE * 100)}% of the winter's {w['pillows']} pillows")
            continue
        sel = {m: take(allp[m], allp[m]["w"] == w["id"]) for m in el}
        idx = {m: {k: i for i, k in enumerate(zip(sel[m]["stn"].tolist(), sel[m]["day"].tolist()))} for m in el}
        keys = sorted(set.intersection(*[set(i) for i in idx.values()]))
        if not keys:
            w["reason"] = "no station-day has a pillow reading and a complete forecast from every model compared"
            continue
        net = np.array([sel[el[0]]["net"][idx[el[0]][k]] for k in keys])
        cold = (np.array([[sel[m]["t"][idx[m][k]] for k in keys] for m in el]) < COLD_C).all(axis=0)
        ev = np.clip(net, 0, None) >= BIG_MM
        w["cold_filter"] = {"days": len(keys), "dropped_days": round(1 - float(cold.mean()), 3), "event_days": int(ev.sum()),
                            "dropped_event_days": round(1 - float((cold & ev).sum() / ev.sum()), 3) if ev.any() else None}
        w["scored_days"] = int(cold.sum())
        if not cold.any():
            w["reason"] = "no cold station-days"
            continue
        kk = [k for k, f in zip(keys, cold) if f]
        stn, day = np.array([k[0] for k in kk]), np.array([k[1] for k in kk])
        for m in el:
            P = {"stn": stn, "day": day, "m": np.array([sel[m]["m"][idx[m][k]] for k in kk]), "net": net[cold]}
            b = block(P)
            own = take(sel[m], sel[m]["t"] < COLD_C)               # the model's own cold days, whatever the others say
            b["own"] = {**metrics(own["m"], own["net"]), "season_ratio": quartiles(ratios(own), RATIO_MIN_PILLOWS)}
            out["models"].setdefault(m, {"label": LABEL[m], "scores": {}})["scores"][w["id"]] = b
            for s in sorted(set(stn.tolist())):
                k = stn == s
                e = metrics(P["m"][k], P["net"][k])
                mm, oo = float(P["m"][k].sum()), float(P["net"][k].sum())
                per_st.setdefault(s, {}).setdefault(w["id"], {})[m] = {
                    "days": e["days"], "bias": e["bias"] if e["days"] >= STATION_MIN_DAYS else None,
                    "mae": e["mae"] if e["days"] >= STATION_MIN_DAYS else None, "model_mm": round(mm), "pillow_mm": round(oo),
                    "ratio": round(mm / oo, 2) if oo >= RATIO_MIN_MM and e["days"] >= RATIO_MIN_DAYS else None}
    for s, ms in sorted(per_st.items()):
        _, name, lat, lng, elev = meta.get(s, (s, s, None, None, None))      # a station the list no longer has is still scored
        out["stations"].append({"id": s, "name": name or s, "region": region(s), "elev": elev, "lat": lat, "lng": lng, "scores": ms})
    lo, hi = c.execute("SELECT min(day), max(day) FROM fc WHERE n >= ?", (MIN_HOURS,)).fetchone()
    out["window"] = {"first": lo, "last": hi}
    out["winters"] = cov
    pend = c.execute("SELECT v FROM kv WHERE k = 'backfill'").fetchone()
    out["backfill_pending"] = dict(zip(("start", "end"), pend[0].split(","))) if pend else None
    return out


def publish(c, today: date | None = None) -> dict:
    res = score(c, today)
    res.update({"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
                "rules": {"cold_c": COLD_C, "event_mm": BIG_MM, "storm_mm": STORM_MM, "max_jump_mm": MAX_JUMP,
                          "min_hours": MIN_HOURS, "ratio_min_days": RATIO_MIN_DAYS, "ratio_min_mm": RATIO_MIN_MM,
                          "eligible_share": ELIGIBLE, "partial_share": PARTIAL, "max_attempts": MAX_ATTEMPTS,
                          "ratio_min_pillows": RATIO_MIN_PILLOWS, "region_min_pillows": REGION_MIN_PILLOWS,
                          "region_min_days": REGION_MIN_DAYS, "min_events": MIN_EVENTS, "min_storms": MIN_STORMS,
                          "station_min_days": STATION_MIN_DAYS, "pillow_share": PILLOW_SHARE, "lag_days": LAG_DAYS,
                          "stall_days": STALL_DAYS},
                "regions": REGION_LABEL,
                "forecast": "Open-Meteo historical-forecast archive: short-lead stitched runs, not a 1-3 day forecast",
                "pillows": "BC automated snow weather stations (Open Government Licence - British Columbia)"})
    write_json(OUT, res)
    return res


# ---- driving -----------------------------------------------------------------------------------

def update(backfill: tuple[date, date] | None = None, http: Http | None = None, pause: float = PAUSE_S,
           cap: float | None = None, today: date | None = None) -> dict:
    """Fetch pillows, fill forecasts for this season (and any backfill still pending), write verify/snow.json.
    A backfill is remembered, and cleared only when its ranges were worked out from a non-empty list of pillows and
    every one is stored; later daily steps continue it within each day's budget. A pillow fetch that fails or isn't
    plausible changes nothing."""
    http = http or Http()
    today = today or datetime.now(timezone.utc).date()
    with closing(connect()) as c:
        rep: dict = {}
        try:
            rep.update(update_pillows(c, http, archive=backfill is not None or not c.execute("SELECT 1 FROM pillow LIMIT 1").fetchone()))
        except (PillowError, NotAvailable, OSError, ValueError, KeyError) as e:
            log.warning("snowverify pillows: %s", e)
            rep["pillow_error"] = str(e)[:200]
        if backfill:
            with c:
                c.execute("DELETE FROM attempts WHERE day BETWEEN ? AND ?", (str(backfill[0]), str(backfill[1])))   # try them all again
                c.execute("DELETE FROM fails")
                c.execute("INSERT OR REPLACE INTO kv VALUES ('backfill', ?)", (f"{backfill[0]},{backfill[1]}",))
        pend = c.execute("SELECT v FROM kv WHERE k = 'backfill'").fetchone()
        windows = [(date(today.year if today.month >= 10 else today.year - 1, 10, 1), today)]
        if pend:
            windows.append(tuple(date.fromisoformat(x) for x in pend[0].split(",")))
        rep["forecast"] = f = update_forecasts(c, http, windows, pause, cap, today)
        if pend and window_done(c, *windows[1]):
            with c:
                c.execute("DELETE FROM kv WHERE k = 'backfill'")
        res = publish(c, today)
    rep["window"] = res["window"]
    rep["requests"] = http.requests
    return rep


def run_background() -> None:
    """The loop's once-a-day step. Runs in its own thread (it spends ~20 min waiting between Open-Meteo
    requests), never raises, never overlaps itself; a failure is retried after RETRY_H, a success after EVERY_H,
    a rate limit the next UTC day."""
    if not LOCK.acquire(blocking=False):
        return
    try:
        st = read_json(STATE, {})
        if time.time() < st.get("next_after", 0):
            return
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps({"next_after": time.time() + RETRY_H * 3600}))
        rep = update()
        f = rep.get("forecast", {})
        ok = not f.get("capped") and "pillow_error" not in rep and not any(k.endswith("_errors") for k in f)
        wait = EVERY_H * 3600 if ok else RETRY_H * 3600
        if f.get("rate_limited"):
            wait = 86400 - time.time() % 86400 + 1800
        STATE.write_text(json.dumps({"next_after": time.time() + wait, "report": rep}))
        log.info("snowverify: %s", rep)
    except BaseException:
        log.exception("snowverify failed")
    finally:
        LOCK.release()


def maybe_start() -> None:
    """Called from the ingest loop: start the daily step in a daemon thread if it is due. Cannot raise or block."""
    try:
        if LOCK.locked() or time.time() < read_json(STATE, {}).get("next_after", 0):
            return
        threading.Thread(target=run_background, name="snowverify", daemon=True).start()
    except Exception:
        log.exception("snowverify start failed")


class _World:
    """Stand-in for BC's pillow files, the station list and Open-Meteo, for selfcheck and for end-to-end runs offline.
    Everything is a function of the date, so any sequence of runs can be compared with a one-go fetch."""

    def __init__(self, n: int = 24, origin: date = date(2024, 1, 1)):
        self.ids = [f"1A{i:02d}P" for i in range(n)]
        self.origin, self.requests = origin, 0
        self.until = date(2025, 10, 1)          # last day the current-season file has
        self.now = 0.0                          # Open-Meteo has issued hours up to this epoch second
        self.drop: set = set()                  # pillows missing from SW.csv
        self.header_only = self.null = False
        self.fail = ""
        self.fail_if = None                     # optional: fail the requests whose query this accepts
        self.ends: list = []
        self._swe: dict = {}

    def at(self, day: date) -> None:
        self.until, self.now = day, datetime(day.year, day.month, day.day, 23, tzinfo=timezone.utc).timestamp()

    def swe(self, i: int, d: date) -> float:
        if i not in self._swe:
            v, out, day = 200.0, [], self.origin
            while day <= date(2027, 1, 1):
                v += (day.toordinal() * 7 + i * 3) % 11 - 3
                out.append(v)
                day += timedelta(days=1)
            self._swe[i] = out
        return self._swe[i][(d - self.origin).days]

    def csv(self, f: str) -> str:
        cols = [(i, x) for i, x in enumerate(self.ids) if not (f == "SW.csv" and x in self.drop)]
        out = ["DATE(UTC)," + ",".join(f"{x} Pillow {x}" for _, x in cols)]
        if f == "SW.csv" and self.header_only:
            return out[0] + "\n"
        d, last = (self.origin, date(2025, 9, 30)) if f != "SW.csv" else (date(2025, 10, 1), self.until)
        while d <= last:
            out.append(f"{d} 00:00," + "," * (len(cols) - 1))
            out.append(f"{d} 16:00," + ",".join(f"{self.swe(i, d):.0f}" for i, _ in cols))
            d += timedelta(days=1)
        return "\n".join(out) + "\n"

    def _refuse(self, url: str, code: int):
        """Raise what Http raises for this status: the real Http, on a urlopen that answers it (no waiting)."""
        import urllib.error
        import urllib.request
        from email.message import Message
        from unittest import mock

        def urlopen(req, timeout):
            raise urllib.error.HTTPError(req.full_url, code, "refused", Message(), None)

        with mock.patch.object(urllib.request, "urlopen", urlopen), mock.patch.object(time, "sleep"):
            Http().get(url)

    def get(self, url, *a, **k):
        from urllib.parse import parse_qs, urlparse
        if url.startswith(ASWS):
            return self.csv(url.rsplit("/", 1)[1]).encode()
        if url.startswith("https://openmaps"):
            return json.dumps({"features": [{"properties": {"LOCATION_ID": x, "ELEVATION": 1500},
                                             "geometry": {"coordinates": [-120.0, 49.0 + i * 0.1]}} for i, x in enumerate(self.ids)]}).encode()
        self.requests += 1
        if self.fail:
            self._refuse(url, int(self.fail))
        q = {k_: v[0] for k_, v in parse_qs(urlparse(url).query).items()}
        self.ends.append(q["end_date"])
        if self.fail_if and self.fail_if(q):
            self._refuse(url, 500)
        t0 = int(datetime.fromisoformat(q["start_date"]).replace(tzinfo=timezone.utc).timestamp())
        t1 = int(datetime.fromisoformat(q["end_date"]).replace(tzinfo=timezone.utc).timestamp()) + 86400
        ts = list(range(t0, t1, 3600))
        ok = [t <= self.now and not self.null for t in ts]
        locs = []
        for lat in q["latitude"].split(","):
            f = float(lat)
            locs.append({"hourly": {"time": ts, "precipitation": [((t // 3600) % 7) * 0.3 + f / 50 if o else None for t, o in zip(ts, ok)],
                                    "temperature_2m": [-4.0 - (t // 3600) % 5 if o else None for t, o in zip(ts, ok)],
                                    "relative_humidity_2m": [80.0 if o else None for o in ok]}})
        return json.dumps(locs).encode()


def _step(w: "_World", day: date, **kw) -> dict:
    """One run of the daily step on `day` (the provider has issued everything up to 23:00 that day)."""
    flags = {k: kw.pop(k) for k in ("drop", "header_only", "null", "fail") if k in kw}
    w.at(day)
    w.drop, w.header_only, w.null, w.fail = flags.get("drop", w.drop), flags.get("header_only", False), flags.get("null", False), flags.get("fail", "")
    return update(http=w, pause=0, today=day, **kw)


def _tables(c, skip: str = "") -> tuple:
    return (sorted(c.execute("SELECT model, stn, day, pr, snw, t, n FROM fc WHERE stn != ?", (skip,))),
            sorted(c.execute("SELECT * FROM pillow WHERE stn != ?", (skip,))))


def sequence(td, messy: bool = True) -> tuple:
    """Run the whole life of the step offline: first loop, a capped backfill, a header-only pillow file, all-null and
    failing Open-Meteo days, a pillow dropping out of SW.csv, and several daily runs (messy), or the same final state
    in one go. Returns the fc and pillow tables (without the pillow that dropped out) and the last run's report."""
    from pathlib import Path
    g = globals()
    saved = {k: g[k] for k in ("DB", "OUT", "STATE")}
    tag = "messy" if messy else "clean"
    g["DB"], g["OUT"], g["STATE"] = Path(td) / f"{tag}.sqlite", Path(td) / f"{tag}.json", Path(td) / f"{tag}-state.json"
    try:
        w, bf, dr = _World(), (date(2024, 11, 1), date(2024, 12, 10)), {"1A03P"}
        notes: dict = {}
        if messy:
            _step(w, date(2025, 12, 1))                                           # first loop
            r = _step(w, date(2025, 12, 2), backfill=bf, cap=60)                  # a backfill that the cap interrupts
            notes["capped"] = r["forecast"]["capped"]
            with closing(connect()) as c:
                notes["pending"] = c.execute("SELECT count(*) FROM kv WHERE k = 'backfill'").fetchone()[0]
                n0 = c.execute("SELECT count(*) FROM stn").fetchone()[0]
            r = _step(w, date(2025, 12, 3), header_only=True, cap=0)                   # SW.csv with only a header
            notes["pillow_error"] = "pillow_error" in r
            with closing(connect()) as c:
                notes["stn_kept"] = c.execute("SELECT count(*) FROM stn").fetchone()[0] == n0
                notes["pending_kept"] = c.execute("SELECT count(*) FROM kv WHERE k = 'backfill'").fetchone()[0] == 1
            _step(w, date(2025, 12, 4), null=True)                                # ten or more all-null answers, one day
            r = _step(w, date(2025, 12, 5), fail="429")                           # rate limited
            notes["rate_limited"] = r["forecast"]["rate_limited"]
            _step(w, date(2025, 12, 6), drop=dr)                                  # a pillow drops out of SW.csv
            for i in range(7, 13):
                r = _step(w, date(2025, 12, i), drop=dr)
        else:
            r = _step(w, date(2025, 12, 12), backfill=bf, drop=dr)
        with closing(connect()) as c:
            notes["pending_end"] = c.execute("SELECT count(*) FROM kv WHERE k = 'backfill'").fetchone()[0]
            if messy:
                c.execute("DELETE FROM stn WHERE id = '1A03P'")                   # score() must cope with an unknown station
                res = score(c, date(2025, 12, 12))
                notes["unknown_station_ok"] = any(s["id"] == "1A03P" for s in res["stations"])
            t = _tables(c, "1A03P")
            notes["dropped_rows_kept"] = c.execute("SELECT count(*) FROM fc WHERE stn = '1A03P'").fetchone()[0] > 0 if messy else True
        return t, r, notes
    finally:
        g.update(saved)


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks of the parsing, the day window, the resumable fetching, the pillow list and the scoring."""
    import tempfile
    from pathlib import Path
    out = []
    ck = lambda name, cond: out.append((name, bool(cond)))
    rows = parse_pillow_csv("DATE(UTC),1A01P Lake One,2B02P Two\n2026-01-01 00:00,,\n2026-01-01 16:00,5,x\n2026-01-02 16:00,,9\n")
    ck("pillow csv: 16:00 rows, blanks and junk skipped", rows == [("1A01P", "2026-01-01", 5.0), ("2B02P", "2026-01-02", 9.0)])
    t = np.arange(datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp(), datetime(2026, 1, 3, tzinfo=timezone.utc).timestamp(), 3600)
    pr = np.where(np.arange(len(t)) == 16, 4.0, 0.0)          # 16:00 on 1 Jan belongs to 1 Jan; 17:00 to 2 Jan
    pr[17] = 1.0
    d = {x[0]: x for x in daily(t, pr, np.full(len(t), -10.0), np.full(len(t), 80.0))}
    ck("24 h window ends at 16:00", d["2026-01-01"][1] == 4.0 and d["2026-01-02"][1] == 1.0)
    ck("cold air is all snow, warm air none", abs(d["2026-01-01"][2] - 4.0) < 1e-6
       and daily(t, pr, np.full(len(t), 8.0), np.full(len(t), 80.0))[0][2] == 0.0)
    rh = np.full(len(t), 80.0)
    rh[20] = np.nan
    ck("a missing humidity makes the hour missing, not dry", daily(t, pr, np.full(len(t), -10.0), rh)[1][4] == 23)
    ck("metrics: perfect forecast", metrics(np.array([0, 3.0] + [12.0] * 12), np.array([0, 3.0] + [12.0] * 12))["csi"] == 1.0)
    thin = metrics(np.array([0, 12.0, 3]), np.array([0, 12.0, 3]))
    ck("metrics: 1 event day gives no hit rate, false alarm or CSI, but still the MAE", thin["hit"] is None and thin["csi"] is None
       and thin["false_alarm"] is None and thin["mae"] == 0.0)
    ck("regions: 2F Okanagan, 1D with the coast, 2A Columbia", [region("2F05P"), region("1D06P"), region("2A01P")]
       == ["okanagan", "coast", "columbia_kootenay"])
    ck("October to April only", in_season("2025-10-01") and in_season("2026-04-30") and not in_season("2025-07-15") and not in_season("2026-05-01"))
    with tempfile.TemporaryDirectory() as td:
        # the whole life of the step, offline: messy sequence must end equal to a one-go fetch
        (a, pa), r, notes = sequence(td, True)
        (b, pb), r2, _ = sequence(td, False)
        ck("capped backfill stays pending, the cap is reported", notes["capped"] and notes["pending"] == 1)
        ck("a header-only pillow file changes nothing (stations and pending backfill kept)", notes["pillow_error"] and notes["stn_kept"] and notes["pending_kept"])
        ck("two 429s in a row stop the run", notes["rate_limited"])
        ck("a pillow that drops out keeps its rows and score() copes without its station", notes["dropped_rows_kept"] and notes["unknown_station_ok"])
        ck("after failures, null answers, a dropped pillow and daily runs the data equals a one-go fetch",
           len(a) > 2000 and a == b and pa == pb and all(x[6] == 24 for x in a))
        ck("the backfill is cleared once every range is stored", notes["pending_end"] == 0)
        # days given up on after four null days are missing, not stored; --backfill resets and recovers them
        g = globals()
        saved = {k: g[k] for k in ("DB", "OUT", "STATE")}
        g["DB"], g["OUT"], g["STATE"] = Path(td) / "n.sqlite", Path(td) / "n.json", Path(td) / "n-state.json"
        try:
            w = _World()
            for i in range(1, 5):
                _step(w, date(2025, 12, i), null=True)
            _step(w, date(2025, 12, 5))
            with closing(connect()) as c:
                old = c.execute("SELECT count(*) FROM fc WHERE day = '2025-11-20'").fetchone()[0]
                cov = coverage(c, date(2025, 12, 5))
                gave = c.execute("SELECT count(*) FROM attempts WHERE n >= ?", (MAX_ATTEMPTS,)).fetchone()[0]
            ck("four null days: given up on, counted as missing in coverage, never stored", old == 0 and gave > 0 and cov[0]["given_up"] > 0
               and all(v < cov[0]["expected_days"] for v in cov[0]["days_present"].values()))
            _step(w, date(2025, 12, 6), backfill=(date(2025, 10, 1), date(2025, 12, 4)))
            with closing(connect()) as c:
                got = [r for r in _tables(c, "1A03P")[0] if "2025-10-01" <= r[2] <= "2025-12-04"]
            ck("--backfill resets the attempts and recovers them (equal to a clean fetch)",
               len(got) > 500 and got == [r for r in b if "2025-10-01" <= r[2] <= "2025-12-04"])
        finally:
            g.update(saved)
        # scoring: eligibility per winter, the cold rule, October-April
        c = connect(Path(td) / "s.sqlite")
        days = [date(2025, 10, 1) + timedelta(i) for i in range(92)]                 # 1 Oct to 31 Dec
        c.executemany("INSERT INTO stn VALUES (?,?,?,?,?)", [(f"1A0{i}P", "x", 50.0, -120.0, 1500.0) for i in range(4)])
        c.executemany("INSERT INTO pillow VALUES (?,?,?)", [(f"1A0{i}P", str(d), 100.0 + j) for i in range(4) for j, d in enumerate([date(2025, 9, 30)] + days)]
                      + [(f"1A0{i}P", "2025-07-15", 1.0) for i in range(4)] + [(f"1A0{i}P", "2025-07-14", 0.0) for i in range(4)])
        fc = lambda m, ds, t: [(m, f"1A0{i}P", str(d), 0.0, 1.0, t(d), 24) for i in range(4) for d in ds]
        rows = fc("hrdps", days, lambda d: -5.0) + [("hrdps", f"1A0{i}P", "2025-07-15", 0, 1.0, -5.0, 24) for i in range(4)]
        rows += fc("rdps", days[:10], lambda d: -5.0) + fc("gdps", days[:10], lambda d: -5.0) + fc("ecmwf", days[:10], lambda d: -5.0)
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", rows)
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", [("hrdps", f"1A0{i}P", "2025-10-01", 0, 0, -5, 24) for i in range(0)])
        TODAY = date(2026, 1, 2)                                                      # days expected so far: to 31 Dec
        r1 = score(c, TODAY)
        w = r1["winters"][0]
        ck("HRDPS complete, the others at 10 days: only HRDPS is compared, the rest listed with their days",
           w["eligible"] == ["hrdps"] and {x["model"]: x["days_present"] for x in w["excluded"]} == {"rdps": 10, "gdps": 10, "ecmwf": 10}
           and w["partial"] and list(r1["models"]) == ["hrdps"] and w["reason"] is None)
        ck("only October to April is scored (the July day is left out)", r1["models"]["hrdps"]["scores"][w["id"]]["regions"]["all"]["days"] == 4 * 92 and w["scored_days"] == 4 * 92)
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", fc("ecmwf", days[10:], lambda d: 2.0 if d.day % 10 == 0 else -5.0))
        r2_ = score(c, TODAY)
        w2 = r2_["winters"][0]
        warm = sum(1 for d in days[10:] if d.day % 10 == 0)
        ck("a day counts only when every compared model calls it cold",
           w2["eligible"] == ["hrdps", "ecmwf"] and w2["scored_days"] == 4 * (92 - warm) and abs(w2["cold_filter"]["dropped_days"] - warm / 92) < 1e-3
           and r2_["models"]["hrdps"]["scores"][w2["id"]]["regions"]["all"]["days"] == 4 * (92 - warm))
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", [("hrdps", "1A00P", str(date(2024, 10, 1) + timedelta(i)), 0, 1.0, -5.0, 24) for i in range(3)])
        c.executemany("INSERT INTO pillow VALUES (?,?,?)", [("1A00P", str(date(2024, 9, 30) + timedelta(i)), 100.0 + i) for i in range(4)])
        r3 = score(c, TODAY)
        ck("a winter no model covers is listed with the reason it has no scores", r3["winters"][0]["id"] == "2024-25" and r3["winters"][0]["reason"]
           and r3["winters"][1]["reason"] is None)
        r4 = score(c, date(2026, 1, 20))
        w4 = r4["winters"][1]
        ck("expected days run to today minus the lag, not to the last stored day: a stalled feed is partial, with the stall named",
           w4["expected_days"] == (date(2026, 1, 18) - date(2025, 10, 1)).days + 1 and w4["partial"]
           and {x["what"] for x in r4["freshness"]["stalled"]} == {"pillows", "hrdps", "rdps", "gdps", "ecmwf"}
           and next(x for x in r4["freshness"]["stalled"] if x["what"] == "hrdps")["since"] == "2025-12-31"
           and r4["freshness"]["expected_to"] == "2026-01-18" and {x["what"] for x in score(c, TODAY)["freshness"]["stalled"]} == {"rdps", "gdps"})
        c.close()
        _checks_thin(ck)
        _checks_eligibility(ck, td)
        _checks_order_and_failures(ck, td)
    return out


def _checks_thin(ck) -> None:
    rng = np.random.default_rng(1)
    ck("quartiles: 9 values give a count and no median, 10 give one",
       quartiles(range(9), RATIO_MIN_PILLOWS) == {"n": 9, "median": None, "q1": None, "q3": None}
       and quartiles(range(10), RATIO_MIN_PILLOWS)["median"] == 4.5 and quartiles([]) == {"n": 0})
    one = {"stn": np.array(["1A01P"] * 60), "day": np.array([str(date(2025, 11, 1) + timedelta(i)) for i in range(60)]),
           "m": rng.uniform(0, 12, 60), "net": rng.uniform(0, 12, 60)}
    b = block(one)
    ck("one pillow: the season ratio is null with its count, the region row has counts only",
       b["season_ratio"] == {"n": 1, "median": None, "q1": None, "q3": None} and b["regions"]["all"] == {"stations": 1, "days": 60, "thin": True}
       and b["regions"]["fraser_interior"]["thin"])
    many = {k: np.concatenate([v] * 10) for k, v in one.items()}
    many["stn"] = np.array([f"1A{i:02d}P" for i in range(10) for _ in range(60)])
    b = block(many)
    ck("ten pillows and 600 station-days: the ratio and the region metrics are published",
       b["season_ratio"]["n"] == 10 and b["season_ratio"]["median"] is not None and "bias" in b["regions"]["all"]
       and "thin" not in b["regions"]["all"])


def _checks_eligibility(ck, td) -> None:
    from pathlib import Path
    c = connect(Path(td) / "e.sqlite")
    days = [date(2025, 10, 1) + timedelta(i) for i in range(30)]
    c.executemany("INSERT INTO stn VALUES (?,?,?,?,?)", [(f"1A{i:02d}P", "x", 50.0, -120.0, 1500.0) for i in range(10)])
    c.executemany("INSERT INTO pillow VALUES (?,?,?)", [(f"1A{i:02d}P", str(d), 100.0 + j) for i in range(10) for j, d in enumerate([date(2025, 9, 30)] + days)])
    for m, n in (("hrdps", 10), ("rdps", 9), ("gdps", 6), ("ecmwf", 3)):
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", [(m, f"1A{i:02d}P", str(d), 0.0, 1.0, -5.0, 24) for i in range(n) for d in days])
    w = score(c, date(2025, 11, 2))["winters"][0]
    ck("a model at 6 or 3 of 10 pillows is not compared and stores no day; 9 of 10 is",
       w["eligible"] == ["hrdps", "rdps"] and {x["model"]: x["pillows"] for x in w["excluded"]} == {"gdps": 6, "ecmwf": 3}
       and w["pillows"] == 10 and w["days_present"].get("gdps", 0) == 0 and w["days_present"].get("ecmwf", 0) == 0)
    # uneven: 10 pillows for the first 10 days, then 6 (60%): no day after the tenth counts as covered
    c.executemany("INSERT OR REPLACE INTO fc VALUES (?,?,?,?,?,?,?)", [("gdps", f"1A{i:02d}P", str(d), 0.0, 1.0, -5.0, 24) for i in range(10) for d in days[:10]])
    w = score(c, date(2025, 11, 2))["winters"][0]
    ck("the 80% rules are one: a model with all pillows for 10 days and 6 of 10 after that has 10 of 30 days, so it is left out",
       w["days_present"]["gdps"] == 10 and w["pillows_present"]["gdps"] == 10 and "gdps" not in w["eligible"])
    c.close()


class _scratch:
    """Point DB, OUT and STATE at fresh files in td for a with-block."""

    def __init__(self, td, name):
        from pathlib import Path
        self.new = {"DB": Path(td) / f"{name}.sqlite", "OUT": Path(td) / f"{name}.json", "STATE": Path(td) / f"{name}-state.json"}

    def __enter__(self):
        self.g = globals()
        self.saved = {k: self.g[k] for k in self.new}
        self.g.update(self.new)
        return self

    def __exit__(self, *a):
        self.g.update(self.saved)


def _checks_order_and_failures(ck, td) -> None:
    import sqlite3 as sq
    bf = (date(2024, 11, 1), date(2024, 12, 10))
    # 2: the season's last days come before a queued backfill, whatever the cap leaves
    with _scratch(td, "order"):
        w = _World()
        r = _step(w, date(2025, 12, 12), backfill=bf, cap=110)
        with closing(connect()) as c:
            d0, d1 = c.execute("SELECT min(day), max(day) FROM fc").fetchone()
            nfc = c.execute("SELECT count(*) FROM fc").fetchone()[0]
        ck("a queued backfill does not starve this season's last days: the cap runs out after the last 14 days, none of the backfill is fetched",
           r["forecast"]["capped"] and d0 == "2025-11-29" and d1 == "2025-12-12" and nfc > 1000)
        _step(w, date(2025, 12, 13), cap=110)
        with closing(connect()) as c:
            ck("the next day tops up the new day first, again before the older season and the backfill",
               c.execute("SELECT max(day) FROM fc").fetchone()[0] == "2025-12-13" and c.execute("SELECT min(day) FROM fc").fetchone()[0] == "2025-11-29")
    # 5: an HTTP error that always comes back is retried less and less, and never costs a day
    with _scratch(td, "fail"):
        w = _World()
        per = []
        for day in range(1, 11):
            n0 = w.requests
            _step(w, date(2025, 12, day), fail="500", cap=10000)
            first = w.requests - n0
            n1 = w.requests
            _step(w, date(2025, 12, day), fail="500", cap=10000)
            per.append((first, w.requests - n1))
        with closing(connect()) as c:
            att = c.execute("SELECT count(*) FROM attempts").fetchone()[0]
            nfc = c.execute("SELECT count(*) FROM fc").fetchone()[0]
        ck("an always-failing batch is asked once a day for 3 days, then every 2, 4 and 7 days, never twice in a day",
           [x > 0 for x, _ in per] == [True, True, True, True, False, True, False, False, False, True] and all(y == 0 for _, y in per))
        ck("failed answers are not attempts: no day is given up on, nothing is stored", att == 0 and nfc == 0)
    # ... and a short outage loses nothing: the data equals a clean run
    with _scratch(td, "outage"):
        w = _World()
        _step(w, date(2025, 12, 1), fail="503")
        _step(w, date(2025, 12, 2), fail="503")
        _step(w, date(2025, 12, 3))
        with closing(connect()) as c:
            a = _tables(c)
            att = c.execute("SELECT count(*) FROM attempts WHERE n >= ?", (MAX_ATTEMPTS,)).fetchone()[0]
    with _scratch(td, "outage-clean"):
        _step(_World(), date(2025, 12, 3))
        with closing(connect()) as c:
            b = _tables(c)
    ck("a two-day outage costs nothing: the next run fetches everything, equal to a clean run, no day given up", len(a[0]) > 1000 and a == b and att == 0)
    # 2: failures are kept per batch and month; other months' successes don't reset them; a shifted batch starts afresh
    with _scratch(td, "months"):
        with closing(connect()) as c:
            t = date(2025, 12, 1)
            for _ in range(2):
                note_failure(c, "hrdps", "A..B/10", "2025-10", date(2025, 11, 30) if _ == 0 else t)
            ck("failures are per model, batch and month: October backed off, November and another batch are not",
               backed_off(c, "hrdps", "A..B/10", "2025-10", t) and not backed_off(c, "hrdps", "A..B/10", "2025-11", t)
               and not backed_off(c, "hrdps", "A..C/10", "2025-10", t) and not backed_off(c, "rdps", "A..B/10", "2025-10", t))
            note_failure(c, "hrdps", "OLD..Z/10", "2025-10", date(2024, 1, 1))
            note_failure(c, "hrdps", "X..Y/10", "2025-10", t)                  # a later failure drops the stale row
            ck("stale counts are pruned", c.execute("SELECT count(*) FROM fails WHERE last < '2025-01-01'").fetchone()[0] == 0)
    with _scratch(td, "month-e2e"):
        w = _World()
        w.fail_if = lambda q: q["end_date"] < "2025-11-01"                 # October always errors, November and December answer
        per = []
        for day in range(1, 7):
            n0 = len(w.ends)
            _step(w, date(2025, 12, day), cap=10000)
            per.append(sum(1 for e in w.ends[n0:] if e == "2025-10-31"))
        with closing(connect()) as c:
            nov = c.execute("SELECT count(*) FROM fc WHERE day BETWEEN '2025-11-01' AND '2025-11-17'").fetchone()[0]
        ck("an always-failing October is backed off although the same batches succeed for November: tried on days 1-4 and 6, not 5",
           [x > 0 for x in per] == [True, True, True, True, False, True] and nov > 1000)
    # an existing snow.sqlite (schema as on main, pending backfill, no fails table) opens and carries on
    with _scratch(td, "old"):
        old = sq.connect(DB)
        old.executescript("""
        CREATE TABLE stn(id TEXT PRIMARY KEY, name TEXT, lat REAL, lng REAL, elev REAL);
        CREATE TABLE pillow(stn TEXT, day TEXT, swe REAL, PRIMARY KEY(stn, day));
        CREATE TABLE fc(model TEXT, stn TEXT, day TEXT, pr REAL, snw REAL, t REAL, n INTEGER, PRIMARY KEY(model, stn, day));
        CREATE TABLE budget(day TEXT PRIMARY KEY, used REAL);
        CREATE TABLE attempts(model TEXT, stn TEXT, day TEXT, n INTEGER, last TEXT, PRIMARY KEY(model, stn, day));
        CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT);
        INSERT INTO kv VALUES ('backfill', '2024-11-01,2024-12-10');
        INSERT INTO fc VALUES ('hrdps', '9Z99P', '2025-11-30', 1.0, 1.0, -5.0, 24);
        INSERT INTO attempts VALUES ('hrdps', '9Z99P', '2025-10-05', 2, '2025-12-01');
        INSERT INTO budget VALUES ('2025-12-12', 5.0);""")
        old.commit()
        old.close()
        w = _World()
        r = _step(w, date(2025, 12, 12), cap=110)
        with closing(connect()) as c:
            kept = (c.execute("SELECT count(*) FROM fc WHERE stn = '9Z99P'").fetchone()[0] == 1 and
                    c.execute("SELECT n FROM attempts WHERE stn = '9Z99P'").fetchone()[0] == 2 and
                    c.execute("SELECT v FROM kv WHERE k = 'backfill'").fetchone() is not None)
            ck("an old snow.sqlite (no fails table, pending backfill) opens, keeps its rows and goes on",
               kept and c.execute("SELECT count(*) FROM fails").fetchone()[0] == 0 and r["forecast"]["requests"] > 0)
    # 6: nothing stored at all publishes a file the page can say so from
    with _scratch(td, "empty"):
        with closing(connect()) as c:
            res = publish(c, date(2025, 12, 12))
        ck("with no forecasts stored the file has no winters, no window and a stall note", res["winters"] == [] and res["window"] == {"first": None, "last": None}
           and res["models"] == {} and res["freshness"]["stalled"])
