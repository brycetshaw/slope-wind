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

Scored days: the model's mean temperature is below -0.5 C (rain and melt days are mostly sensor noise),
the pillow has a reading on both days (consecutive), a jump of < 150 mm either way is believed, and the
forecast covers >= 23 hours. MAE and the event scores use the pillow's gain clipped at 0 (a pillow cannot
snow negative water); bias, storm totals and the season ratio use the NET change, because clipping turns
sensor noise into snowfall and makes every model look too dry. Models are compared on the station-days all
of them have.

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
from .sources import Http, NotAvailable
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
    CREATE TABLE IF NOT EXISTS tried(model TEXT, stn TEXT, day TEXT, PRIMARY KEY(model, stn, day));
    CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);""")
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


def update_pillows(c, http: Http, archive: bool) -> dict:
    names: dict = {}
    rows = []
    for f in (("SW_DailyArchive.csv",) if archive else ()) + ("SW.csv",):
        rows += parse_pillow_csv(http.get(ASWS + f).decode("utf-8", "replace"), names, PILLOW_FROM)
    meta = {s[0]: s for s in fetch_stations(http)}
    live = {r[0] for r in rows} & set(meta)          # pillows with readings since PILLOW_FROM (the archive has retired ones)
    with c:
        c.executemany("INSERT OR REPLACE INTO pillow VALUES (?,?,?)", [r for r in rows if r[0] in live])
        c.executemany("INSERT OR REPLACE INTO stn VALUES (?,?,?,?,?)",
                      [(i, names.get(i, ""), meta[i][1], meta[i][2], meta[i][3]) for i in live])
        c.execute(f"DELETE FROM stn WHERE id NOT IN ({','.join('?' * len(live))})", tuple(live))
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
    """First and last day in [d0, d1] that some site still lacks: no complete stored row (n >= MIN_HOURS) and not
    already asked for (a day the provider could not complete is not asked for again once it is RECENT_DAYS old).
    The last RECENT_DAYS are always asked for."""
    ph = ",".join("?" * len(ids))
    args = (model, str(d0), str(d1), *ids)
    have = {(r[0], r[1]) for r in c.execute(f"SELECT stn, day FROM fc WHERE model = ? AND day BETWEEN ? AND ? AND stn IN ({ph})"
                                            f" AND n >= {MIN_HOURS}", args)}
    have |= {(r[0], r[1]) for r in c.execute(f"SELECT stn, day FROM tried WHERE model = ? AND day BETWEEN ? AND ? AND stn IN ({ph})", args)}
    miss = [d0 + timedelta(i) for i in range((d1 - d0).days + 1)
            if d0 + timedelta(i) >= today - timedelta(days=RECENT_DAYS) or any((s, str(d0 + timedelta(i))) not in have for s in ids)]
    return (miss[0], miss[-1]) if miss else None


def update_forecasts(c, http: Http, windows: list[tuple[date, date]], pause: float = PAUSE_S, cap: float | None = None,
                     today: date | None = None) -> dict:
    """Fill fc for the date windows, skipping what is already stored, oldest month first across all models (so a
    stopped run leaves contiguous coverage). Each request is paid for out of today's weighted-call budget before it
    is sent, failed ones included; the run stops when the budget is spent or after two 429s in a row (the next
    daily step continues). remaining_requests counts everything not yet stored, failures included."""
    cap = CAP if cap is None else cap
    today = today or datetime.now(timezone.utc).date()
    sites = [tuple(r) for r in c.execute("SELECT id, lat, lng, elev FROM stn ORDER BY id")]
    rep: dict = {"weighted": 0.0, "requests": 0, "capped": False, "rate_limited": False}
    todo = []                                    # (model, batch, first, last)
    for w0, w1 in windows:
        d = w0
        while d <= min(w1, today):
            e = min(d + timedelta(days=CHUNK_DAYS - 1), w1, today)
            for model in MODELS:
                for i in range(0, len(sites), BATCH):
                    sub = sites[i:i + BATCH]
                    r = missing_range(c, model, [x[0] for x in sub], d, e, today)
                    if r:
                        todo.append((model, sub, r[0], r[1]))
            d = e + timedelta(days=1)
    est = sum(weight(len(sub), (b - a).days + 1) for _, sub, a, b in todo)
    log.info("snowverify: %d requests, ~%.0f weighted calls to fetch; %.0f of %.0f used today", len(todo), est,
             budget_used(c, str(today)), cap)
    rep["estimate"] = round(est)
    done = streak = 0
    first = True
    for model, sub, a, b in todo:
        wt = weight(len(sub), (b - a).days + 1)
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
            streak = streak + 1 if "429" in str(e) else 0
            if streak >= 2:
                rep["rate_limited"] = True
                break
            continue
        streak = 0
        done += 1
        rep[model] = rep.get(model, 0) + len(rows)
        old = today - timedelta(days=RECENT_DAYS)
        tried = [(model, s[0], str(a + timedelta(i))) for s in sub for i in range((b - a).days + 1) if a + timedelta(i) < old]
        with c:
            store_fc(c, rows)
            c.executemany("INSERT OR IGNORE INTO tried VALUES (?,?,?)", tried)
    rep["requests"] = done
    rep["remaining_requests"] = len(todo) - done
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
    rd = lambda x, k=2: None if x is None or not math.isfinite(x) else round(float(x), k)
    return {"days": int(len(m)), "bias": rd((m - net).mean()), "mae": rd(np.abs(e).mean()), "r": rd(r),
            "event_days": int(big.sum()), "forecast_days": int(f.sum()),
            "hit": rd(hits / big.sum()) if big.any() else None,
            "false_alarm": rd(1 - hits / f.sum()) if f.any() else None,
            "csi": rd(hits / (big | f).sum()) if (big | f).any() else None}


def quartiles(x) -> dict:
    a = np.asarray(x, float)
    if len(a) == 0:
        return {"n": 0}
    q1, md, q3 = np.percentile(a, [25, 50, 75])
    return {"n": int(len(a)), "median": round(float(md), 2), "q1": round(float(q1), 2), "q3": round(float(q3), 2)}


def winter(day: str) -> str:
    y, mo = int(day[:4]), int(day[5:7])
    y0 = y if mo >= 7 else y - 1
    return f"{y0}-{str(y0 + 1)[2:]}"


def pairs(c, model: str) -> dict:
    """Station-days the pillow and the model both cover, as column arrays: the pillow reading on both days
    (consecutive), a net change under MAX_JUMP either way, a complete model window. Not yet cold-filtered."""
    q = """SELECT f.stn, f.day, f.snw, f.t, p.swe - p0.swe
           FROM fc f JOIN pillow p ON p.stn = f.stn AND p.day = f.day
                     JOIN pillow p0 ON p0.stn = f.stn AND p0.day = date(f.day, '-1 day')
           WHERE f.model = ? AND f.n >= ? AND abs(p.swe - p0.swe) < ? ORDER BY f.stn, f.day"""
    r = c.execute(q, (model, MIN_HOURS, MAX_JUMP)).fetchall()
    return {"stn": np.array([x[0] for x in r], dtype=str), "day": np.array([x[1] for x in r], dtype=str),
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
    m, o = np.array(g).T
    obs = o >= STORM_MM
    return {"n": len(g), "pillow_storms": int(obs.sum()), "model_storms": int((m >= STORM_MM).sum()),
            "mae": round(float(np.abs(m - o).mean()), 1), "bias": round(float((m - o).mean()), 1),
            "within_30pct": round(float((np.abs(m[obs] / o[obs] - 1) < 0.3).mean()), 2) if obs.any() else None}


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
            regions[key] = {"stations": int(len(set(P["stn"][k]))), **metrics(P["m"][k], P["net"][k])}
    return {"regions": regions, "three_day": three_day(P), "season_ratio": quartiles(ratios(P))}


def coverage(c) -> list[dict]:
    """Per winter (October to April): days with at least half the sites stored, of the days expected to date."""
    last = c.execute("SELECT max(day) FROM fc WHERE n >= ?", (MIN_HOURS,)).fetchone()[0]
    if not last:
        return []
    out: dict = {}
    for model in MODELS:
        n = c.execute("SELECT count(DISTINCT stn) FROM fc WHERE model = ? AND n >= ?", (model, MIN_HOURS)).fetchone()[0]
        for day, k in c.execute("SELECT day, count(*) FROM fc WHERE model = ? AND n >= ? GROUP BY day", (model, MIN_HOURS)):
            if k * 2 >= n and (day[5:7] >= "10" or day[5:7] <= "04"):
                out.setdefault(winter(day), {}).setdefault(model, set()).add(day)
    res = []
    for w in sorted(out):
        y0 = int(w[:4])
        end = min(date(y0 + 1, 4, 30), date.fromisoformat(last))
        months = sorted({d[:7] for ds in out[w].values() for d in ds})
        res.append({"id": w, "expected_days": (end - date(y0, 10, 1)).days + 1, "to_date": date.fromisoformat(last) < date(y0 + 1, 4, 30),
                    "days_present": {m: len(ds) for m, ds in out[w].items()}, "months": months})
    return res


def score(c) -> dict:
    meta = {r[0]: r for r in c.execute("SELECT id, name, lat, lng, elev FROM stn")}
    allp = {m: pairs(c, m) for m in MODELS}
    P, cold = {}, {}
    for m, ap in allp.items():
        if not len(ap["m"]):
            continue
        g = np.clip(ap["net"], 0, None)
        k = ap["t"] < COLD_C
        ev = g >= BIG_MM
        cold[m] = {"days": int(len(g)), "dropped_days": round(1 - float(k.mean()), 3), "event_days": int(ev.sum()),
                   "dropped_event_days": round(1 - float((k & ev).sum() / ev.sum()), 3) if ev.any() else None}
        P[m] = take(ap, k)
    out: dict = {"models": {}, "stations": [], "cold_filter": cold}
    if P:
        keys = None
        for p in P.values():
            ks = set(zip(p["stn"].tolist(), p["day"].tolist()))
            keys = ks if keys is None else keys & ks
        common = {m: take(p, np.array([(s, d) in keys for s, d in zip(p["stn"].tolist(), p["day"].tolist())], bool)) for m, p in P.items()}
        wins = sorted({winter(d) for d in next(iter(common.values()))["day"].tolist()})
        out["common_days"] = len(keys)
        per_st: dict = {}
        for m, p in common.items():
            wk = np.array([winter(d) for d in p["day"].tolist()])
            scores = {}
            for key in ("all", *wins):
                q = p if key == "all" else take(p, wk == key)
                if not len(q["m"]):
                    continue
                scores[key] = block(q)
                for s in sorted(set(q["stn"])):
                    k = q["stn"] == s
                    e = metrics(q["m"][k], q["net"][k])
                    mm, oo = float(q["m"][k].sum()), float(q["net"][k].sum())
                    per_st.setdefault(str(s), {}).setdefault(key, {})[m] = {
                        "days": e["days"], "bias": e["bias"], "mae": e["mae"], "model_mm": round(mm), "pillow_mm": round(oo),
                        "ratio": round(mm / oo, 2) if oo >= RATIO_MIN_MM and e["days"] >= RATIO_MIN_DAYS else None}
            out["models"][m] = {"label": LABEL[m], "scores": scores, "own": metrics(P[m]["m"], P[m]["net"])}
        for s, ms in sorted(per_st.items()):
            _, name, lat, lng, elev = meta[s]
            out["stations"].append({"id": s, "name": name, "region": region(s), "elev": elev, "lat": lat, "lng": lng, "scores": ms})
    lo, hi = c.execute("SELECT min(day), max(day) FROM fc WHERE n >= ?", (MIN_HOURS,)).fetchone()
    out["window"] = {"first": lo, "last": hi}
    out["winters"] = coverage(c)
    pend = c.execute("SELECT v FROM kv WHERE k = 'backfill'").fetchone()
    out["backfill_pending"] = dict(zip(("start", "end"), pend[0].split(","))) if pend else None
    return out


def publish(c) -> dict:
    res = score(c)
    res.update({"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
                "rules": {"cold_c": COLD_C, "event_mm": BIG_MM, "storm_mm": STORM_MM, "max_jump_mm": MAX_JUMP,
                          "min_hours": MIN_HOURS, "ratio_min_days": RATIO_MIN_DAYS, "ratio_min_mm": RATIO_MIN_MM},
                "regions": REGION_LABEL,
                "forecast": "Open-Meteo historical-forecast archive: short-lead stitched runs, not a 1-3 day forecast",
                "pillows": "BC automated snow weather stations (Open Government Licence - British Columbia)"})
    write_json(OUT, res)
    return res


# ---- driving -----------------------------------------------------------------------------------

def update(backfill: tuple[date, date] | None = None, http: Http | None = None, pause: float = PAUSE_S,
           cap: float | None = None) -> dict:
    """Fetch pillows, fill forecasts for this season (and any backfill still pending), write verify/snow.json.
    A backfill is remembered until every range of it is stored, so later daily steps continue it within each
    day's budget."""
    http = http or Http()
    today = datetime.now(timezone.utc).date()
    with closing(connect()) as c:
        rep = update_pillows(c, http, archive=backfill is not None or not c.execute("SELECT 1 FROM pillow LIMIT 1").fetchone())
        if backfill:
            with c:
                c.execute("INSERT OR REPLACE INTO kv VALUES ('backfill', ?)", (f"{backfill[0]},{backfill[1]}",))
        pend = c.execute("SELECT v FROM kv WHERE k = 'backfill'").fetchone()
        windows = [(date(today.year if today.month >= 10 else today.year - 1, 10, 1), today)]
        if pend:
            windows.append(tuple(date.fromisoformat(x) for x in pend[0].split(",")))
        rep["forecast"] = update_forecasts(c, http, windows, pause, cap, today)
        if pend and not rep["forecast"]["remaining_requests"]:
            with c:
                c.execute("DELETE FROM kv WHERE k = 'backfill'")
        res = publish(c)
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
        ok = not f.get("capped") and not any(k.endswith("_errors") for k in f)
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


class _FakeHttp:
    """Open-Meteo stand-in for selfcheck: hourly data that is a function of the timestamp, nothing after `now`."""

    def __init__(self, now: float, fail: bool = False):
        self.now, self.fail, self.requests = now, fail, 0

    def get(self, url, *a, **k):
        from urllib.parse import parse_qs, urlparse
        self.requests += 1
        if self.fail:
            raise NotAvailable("HTTP Error 429")
        q = {k_: v[0] for k_, v in parse_qs(urlparse(url).query).items()}
        t0 = int(datetime.fromisoformat(q["start_date"]).replace(tzinfo=timezone.utc).timestamp())
        t1 = int(datetime.fromisoformat(q["end_date"]).replace(tzinfo=timezone.utc).timestamp()) + 86400
        ts = list(range(t0, t1, 3600))
        ok = [t <= self.now for t in ts]
        locs = []
        for lat in q["latitude"].split(","):
            f = float(lat)
            locs.append({"hourly": {"time": ts, "precipitation": [((t // 3600) % 7) * 0.3 + f if o else None for t, o in zip(ts, ok)],
                                    "temperature_2m": [-4.0 - (t // 3600) % 5 if o else None for t, o in zip(ts, ok)],
                                    "relative_humidity_2m": [80.0 if o else None for o in ok]}})
        return json.dumps(locs).encode()


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks of the parsing, the day window, the resumable fetching and the scoring."""
    import tempfile
    from pathlib import Path
    out = []
    rows = parse_pillow_csv("DATE(UTC),1A01P Lake One,2B02P Two\n2026-01-01 00:00,,\n2026-01-01 16:00,5,x\n2026-01-02 16:00,,9\n")
    out.append(("pillow csv: 16:00 rows, blanks and junk skipped", rows == [("1A01P", "2026-01-01", 5.0), ("2B02P", "2026-01-02", 9.0)]))
    t = np.arange(datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp(), datetime(2026, 1, 3, tzinfo=timezone.utc).timestamp(), 3600)
    pr = np.where(np.arange(len(t)) == 16, 4.0, 0.0)          # 16:00 on 1 Jan belongs to 1 Jan; 17:00 to 2 Jan
    pr[17] = 1.0
    d = {x[0]: x for x in daily(t, pr, np.full(len(t), -10.0), np.full(len(t), 80.0))}
    out.append(("24 h window ends at 16:00", d["2026-01-01"][1] == 4.0 and d["2026-01-02"][1] == 1.0))
    out.append(("cold air is all snow, warm air none", abs(d["2026-01-01"][2] - 4.0) < 1e-6
                and daily(t, pr, np.full(len(t), 8.0), np.full(len(t), 80.0))[0][2] == 0.0))
    rh = np.full(len(t), 80.0)
    rh[20] = np.nan
    out.append(("a missing humidity makes the hour missing, not dry", daily(t, pr, np.full(len(t), -10.0), rh)[1][4] == 23))
    out.append(("metrics: perfect forecast", metrics(np.array([0, 12.0, 3]), np.array([0, 12.0, 3]))["csi"] == 1.0))
    out.append(("regions: 2F Okanagan, 1D with the coast, 2A Columbia", [region("2F05P"), region("1D06P"), region("2A01P")]
                == ["okanagan", "coast", "columbia_kootenay"]))
    with tempfile.TemporaryDirectory() as td:
        c = connect(Path(td) / "a.sqlite")
        c.executemany("INSERT INTO pillow VALUES ('1A01P',?,?)", [("2026-01-01", 100), ("2026-01-02", 112), ("2026-01-03", 400)])
        c.executemany("INSERT INTO fc VALUES ('hrdps','1A01P',?,0,?,-5,24)", [("2026-01-02", 10.0), ("2026-01-03", 1.0)])
        P = pairs(c, "hrdps")
        out.append(("a 288 mm jump is a sensor reset, not scored; net 12 mm is", list(P["day"]) == ["2026-01-02"]
                    and list(P["net"]) == [12.0]))
        c.close()
        d0, d1 = date(2026, 1, 1), date(2026, 1, 9)
        sites = [(f"S{i:02d}", 50.0 + i, -120.0, 1500.0) for i in range(12)]

        def fresh(name):
            c = connect(Path(td) / name)
            c.executemany("INSERT INTO stn VALUES (?,?,?,?,?)", [(s[0], "", s[1], s[2], s[3]) for s in sites])
            return c

        def rowset(c):
            return sorted(c.execute("SELECT model, stn, day, pr, snw, t, n FROM fc"))

        def at(day):    # the provider has issued everything up to 23:00 on `day`
            return datetime(day.year, day.month, day.day, 23, tzinfo=timezone.utc).timestamp()

        one = fresh("one.sqlite")
        update_forecasts(one, _FakeHttp(at(d1)), [(d0, d1)], pause=0, cap=1e9, today=d1)
        rep = fresh("rep.sqlite")
        for i in range((d1 - d0).days + 1):
            day = d0 + timedelta(i)
            update_forecasts(rep, _FakeHttp(at(day)), [(d0, day)], pause=0, cap=1e9, today=day)
        a, b = rowset(one), rowset(rep)
        out.append(("day-by-day replay equals one-go, every stored window has 24 h", a == b and len(a) > 0 and all(r[6] == 24 for r in a)))
        out.append(("the replay stored every day of the window", {r[2] for r in a} == {str(d0 + timedelta(i)) for i in range(9)}))
        n0 = len(a)
        again = update_forecasts(one, _FakeHttp(at(d1)), [(d0, d1)], pause=0, cap=1e9, today=d1)
        out.append(("a second pass asks only for the recent days and changes nothing", again["requests"] <= 8 and len(rowset(one)) == n0 and rowset(one) == a))
        out.append(("budget: a request over the cap is refused", reserve(one, "x", 60, 100) and not reserve(one, "x", 60, 100)
                    and budget_used(one, "x") == 60))
        bad = fresh("bad.sqlite")
        r = update_forecasts(bad, _FakeHttp(at(d1), fail=True), [(d0, d1)], pause=0, cap=1e9, today=d1)
        out.append(("failures stay pending and cost budget; two 429s in a row stop the run",
                    r["remaining_requests"] > 0 and r["rate_limited"] and r["requests"] == 0 and budget_used(bad, str(d1)) > 0))
        for x in (one, rep, bad):
            x.close()
    return out
