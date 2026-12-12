"""Snowfall scoreboard: each model's precipitation, turned into snow, against BC's automated snow pillows.

Truth: the Province of BC's automated snow weather stations (pillows), daily 16:00 UTC (08:00 PST) water
equivalent in mm (SW.csv for this season, SW_DailyArchive.csv for earlier ones). Contains information
licensed under the Open Government Licence - British Columbia.

Forecast: Open-Meteo's historical-forecast archive (the same stitched, SHORT-LEAD history as archive.py:
roughly the first hours of every run, so it flatters the models against a 1-3 day forecast), hourly
precipitation, 2 m temperature and humidity at each pillow, at the pillow's elevation. Summed to the 24 h
ending 16:00 UTC; the snow share of each hour comes from the wet-bulb temperature.

Scored days: the model's mean temperature is below -0.5 C (rain and melt days are mostly sensor noise),
the pillow has a reading on both days (consecutive), a jump of < 150 mm either way is believed, and the
forecast covers >= 23 hours. Daily scores use the pillow's gain clipped at 0 (a pillow cannot snow
negative water); the season ratio uses the NET change, because clipping turns sensor noise into snowfall.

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
REGION = {"1": "fraser_interior", "2": "columbia_kootenay", "3": "south_coast_island", "4": "north"}
REGION_LABEL = {"all": "All of BC", "columbia_kootenay": "Columbia / Kootenay", "fraser_interior": "Fraser and northern interior",
                "south_coast_island": "South Coast / Island", "north": "North"}

BATCH = 10           # sites per Open-Meteo request
PAUSE_S = 20         # between requests (the free quota is shared with the live ingest)
EVERY_H = 24
RETRY_H = 3
COLD_C = -0.5
BIG_MM = 10.0
MAX_JUMP = 150.0
MIN_HOURS = 23
RATIO_MIN_DAYS, RATIO_MIN_MM = 60, 100.0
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
    with c:
        c.executemany("INSERT OR REPLACE INTO pillow VALUES (?,?,?)", [r for r in rows if r[0] in meta])
        c.executemany("INSERT OR REPLACE INTO stn VALUES (?,?,?,?,?)",
                      [(i, names.get(i, ""), m[1], m[2], m[3]) for i, m in meta.items() if i in names])
    return {"pillow_rows": len(rows), "stations": len(meta)}


# ---- forecasts ---------------------------------------------------------------------------------

def wet_bulb(t, rh):
    """Stull (2011), C, from 2 m temperature (C) and relative humidity (%)."""
    rh = np.clip(rh, 5, 100)
    return (t * np.arctan(0.151977 * np.sqrt(rh + 8.313659)) + np.arctan(t + rh) - np.arctan(rh - 1.676331)
            + 0.00391838 * rh ** 1.5 * np.arctan(0.023101 * rh) - 4.686035)


def daily(times, pr, t, rh) -> list[tuple]:
    """(day, precip mm, snow mm, mean t, hours) per 24 h window ending 16:00 UTC (hours labelled 16:00 belong to
    that day). times: epoch seconds; pr, t, rh: float arrays with nan for missing."""
    tw = wet_bulb(t, rh)
    snw = pr * np.clip((1.0 - tw) / 1.5, 0, 1)
    k = (np.asarray(times) - 16 * 3600 - 60) // 86400 + 1       # window id: the day whose 16:00 ends it
    out = []
    for kk in np.unique(k):
        m = k == kk
        ok = ~np.isnan(pr[m])
        out.append((datetime.fromtimestamp(int(kk) * 86400, timezone.utc).strftime("%Y-%m-%d"),
                    float(np.nansum(pr[m])), float(np.nansum(snw[m])),
                    float(np.nanmean(t[m])) if not np.all(np.isnan(t[m])) else None, int(ok.sum())))
    return out


def _arr(h, key, n):
    v = h.get(key) or [None] * n
    return np.array([np.nan if x is None else x for x in v], dtype=float)


def fetch_batch(http: Http, model: str, sites: list[tuple], start: date, end: date) -> list[tuple]:
    """fc rows (model, stn, day, pr, snw, t, n) for up to BATCH sites."""
    q = (f"latitude={','.join('%.4f' % s[1] for s in sites)}&longitude={','.join('%.4f' % s[2] for s in sites)}"
         f"&elevation={','.join('%d' % round(s[3]) for s in sites)}&start_date={start}&end_date={end}"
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
            rows.append((model, s[0], day, round(pr, 2), round(snw, 2), None if t is None else round(t, 2), hrs))
    return rows


def weight(sites: int, days: int) -> float:
    """Open-Meteo's weighted calls for one request: sites x max(1, days / 14) x max(1, variables / 10). Their
    documented weight is fractional below those floors; counting the floors keeps this on the safe side."""
    return sites * max(1.0, days / 14) * max(1.0, len(VARS) / 10)


def budget_used(c, day: str) -> float:
    r = c.execute("SELECT used FROM budget WHERE day = ?", (day,)).fetchone()
    return r[0] if r else 0.0


def missing_range(c, model: str, ids: list[str], d0: date, d1: date, today: date) -> tuple[date, date] | None:
    """First and last day in [d0, d1] for which some site has no stored row for the model; the last
    RECENT_DAYS are always refetched (their windows may have been incomplete)."""
    have = {(r[0], r[1]) for r in c.execute(
        f"SELECT stn, day FROM fc WHERE model = ? AND day BETWEEN ? AND ? AND stn IN ({','.join('?' * len(ids))})",
        (model, str(d0), str(d1), *ids))}
    miss = [d0 + timedelta(i) for i in range((d1 - d0).days + 1)
            if d0 + timedelta(i) >= today - timedelta(days=RECENT_DAYS) or any((s, str(d0 + timedelta(i))) not in have for s in ids)]
    return (miss[0], miss[-1]) if miss else None


def update_forecasts(c, http: Http, windows: list[tuple[date, date]], pause: float = PAUSE_S, cap: float | None = None,
                     today: date | None = None) -> dict:
    """Fill fc for the date windows, skipping site/model/day ranges already stored, oldest month first across
    all models (so a stopped run leaves contiguous coverage). Stops when today's weighted-call budget (cap, shared
    with the live ingest) would be exceeded; the next daily step continues."""
    cap = CAP if cap is None else cap
    today = today or datetime.now(timezone.utc).date()
    sites = [tuple(r) for r in c.execute("SELECT id, lat, lng, elev FROM stn ORDER BY id")]
    used = budget_used(c, str(today))
    rep: dict = {"weighted": 0.0, "requests": 0, "capped": False}
    todo = []                                    # (model, batch, first, last) still to fetch, with its weight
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
    log.info("snowverify: %d requests, ~%.0f weighted calls to fetch; %.0f of %.0f used today", len(todo), est, used, cap)
    rep["estimate"] = round(est)
    first = True
    for model, sub, a, b in todo:
        wt = weight(len(sub), (b - a).days + 1)
        if used + wt > cap:
            rep["capped"] = True
            break
        if not first:
            time.sleep(pause)
        first = False
        try:
            rows = fetch_batch(http, model, sub, a, b)
        except (NotAvailable, OSError, ValueError, KeyError) as e:
            log.warning("snowverify %s %s..%s: %s", model, a, b, e)
            rep[f"{model}_errors"] = rep.get(f"{model}_errors", 0) + 1
            continue
        used += wt
        rep["weighted"] += wt
        rep["requests"] += 1
        rep[model] = rep.get(model, 0) + len(rows)
        with c:
            c.executemany("INSERT OR REPLACE INTO fc VALUES (?,?,?,?,?,?,?)", rows)
            c.execute("INSERT OR REPLACE INTO budget VALUES (?, ?)", (str(today), used))
    rep["remaining_requests"] = len(todo) - rep["requests"] - sum(v for k, v in rep.items() if k.endswith("_errors"))
    rep["weighted"] = round(rep["weighted"], 1)
    return rep


# ---- scoring -----------------------------------------------------------------------------------

def metrics(m: np.ndarray, g: np.ndarray) -> dict:
    """Model snow m against pillow gain g (mm): bias, MAE, r, and the >= BIG_MM event hit / false-alarm / CSI."""
    if len(m) == 0:
        return {"days": 0}
    e = m - g
    big, f = g >= BIG_MM, m >= BIG_MM
    hits = int((big & f).sum())
    r = float(np.corrcoef(m, g)[0, 1]) if len(m) > 2 and m.std() > 0 and g.std() > 0 else None
    rd = lambda x, k=2: None if x is None or not math.isfinite(x) else round(float(x), k)
    return {"days": int(len(m)), "bias": rd(e.mean()), "mae": rd(np.abs(e).mean()), "r": rd(r),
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
    """Scoreable station-days for a model as column arrays."""
    q = """SELECT f.stn, f.day, f.snw, f.t, p.swe - p0.swe
           FROM fc f JOIN pillow p ON p.stn = f.stn AND p.day = f.day
                     JOIN pillow p0 ON p0.stn = f.stn AND p0.day = date(f.day, '-1 day')
           WHERE f.model = ? AND f.n >= ? AND f.t < ? AND abs(p.swe - p0.swe) < ? ORDER BY f.stn, f.day"""
    r = c.execute(q, (model, MIN_HOURS, COLD_C, MAX_JUMP)).fetchall()
    return {"stn": [x[0] for x in r], "day": [x[1] for x in r], "m": np.array([x[2] for x in r], float),
            "net": np.array([x[4] for x in r], float)}


def three_day(P: dict, k: int = 3, min_obs: float = 15.0) -> dict:
    """Totals over k consecutive scored days, where the pillow's net change is at least min_obs mm."""
    blocks: dict = {}
    for s, d, m, net in zip(P["stn"], P["day"], P["m"], P["net"]):
        b = blocks.setdefault((s, date.fromisoformat(d).toordinal() // k), [0, 0.0, 0.0])
        b[0] += 1; b[1] += m; b[2] += net
    g = [(b[1], b[2]) for b in blocks.values() if b[0] == k and b[2] >= min_obs]
    if not g:
        return {"n": 0}
    m, o = np.array(g).T
    return {"n": len(g), "obs_mean_mm": round(float(o.mean()), 1), "mae": round(float(np.abs(m - o).mean()), 1),
            "bias": round(float((m - o).mean()), 1), "within_30pct": round(float((np.abs(m / o - 1) < 0.3).mean()), 2)}


def season_ratio(P: dict) -> dict:
    """Per winter: median and quartiles over stations of model total / pillow NET total on the scored days."""
    by: dict = {}
    for s, d, m, net in zip(P["stn"], P["day"], P["m"], P["net"]):
        a = by.setdefault((winter(d), s), [0, 0.0, 0.0])
        a[0] += 1; a[1] += m; a[2] += net
    out: dict = {}
    for (w, _), (n, m, o) in by.items():
        if n >= RATIO_MIN_DAYS and o >= RATIO_MIN_MM:
            out.setdefault(w, []).append(m / o)
    return {w: quartiles(v) for w, v in sorted(out.items())}


def score(c) -> dict:
    meta = {r[0]: r for r in c.execute("SELECT id, name, lat, lng, elev FROM stn")}
    reg = lambda s: REGION.get(s[:1], "other")
    out = {"models": {}, "stations": []}
    per_st: dict = {}
    for model in MODELS:
        P = pairs(c, model)
        if not len(P["m"]):
            continue
        g = np.clip(P["net"], 0, None)
        rg = np.array([reg(s) for s in P["stn"]])
        stn = np.array(P["stn"])
        regions = {}
        for key in ("all", *REGION.values()):
            k = np.ones(len(g), bool) if key == "all" else rg == key
            if k.any():
                regions[key] = {"stations": int(len(set(stn[k]))), **metrics(P["m"][k], g[k])}
        out["models"][model] = {"label": LABEL[model], "regions": regions, "three_day": three_day(P),
                                "season_ratio": season_ratio(P)}
        for s in set(P["stn"]):
            k = stn == s
            e = metrics(P["m"][k], g[k])
            mm, oo = float(P["m"][k].sum()), float(P["net"][k].sum())
            per_st.setdefault(s, {})[model] = {"days": e["days"], "bias": e["bias"], "mae": e["mae"], "model_mm": round(mm),
                                              "pillow_mm": round(oo), "ratio": round(mm / oo, 2) if oo >= RATIO_MIN_MM else None}
    for s, mods in sorted(per_st.items()):
        _, name, lat, lng, elev = meta[s]
        out["stations"].append({"id": s, "name": name, "region": reg(s), "elev": elev, "lat": lat, "lng": lng, "models": mods})
    lo, hi = c.execute("SELECT min(day), max(day) FROM fc WHERE n >= ?", (MIN_HOURS,)).fetchone()
    out["window"] = {"first": lo, "last": hi}
    return out


def publish(c) -> dict:
    res = score(c)
    res.update({"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
                "rules": {"cold_c": COLD_C, "event_mm": BIG_MM, "max_jump_mm": MAX_JUMP, "min_hours": MIN_HOURS,
                          "ratio_min_days": RATIO_MIN_DAYS, "ratio_min_mm": RATIO_MIN_MM},
                "forecast": "Open-Meteo historical-forecast archive: short-lead stitched runs, not a 1-3 day forecast",
                "pillows": "BC automated snow weather stations (Open Government Licence - British Columbia)"})
    write_json(OUT, res)
    return res


# ---- driving -----------------------------------------------------------------------------------

def update(backfill: tuple[date, date] | None = None, http: Http | None = None, pause: float = PAUSE_S,
           cap: float | None = None) -> dict:
    """Fetch pillows, fill forecasts for this season (and any backfill still pending), write verify/snow.json.
    A backfill is remembered, so later daily steps continue it within each day's budget."""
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
        if pend and not rep["forecast"]["capped"] and not rep["forecast"].get("remaining_requests"):
            with c:
                c.execute("DELETE FROM kv WHERE k = 'backfill'")
        res = publish(c)
    rep["window"] = res["window"]
    rep["requests"] = http.requests
    return rep


def run_background() -> None:
    """The loop's once-a-day step. Runs in its own thread (it spends ~20 min waiting between Open-Meteo
    requests), never raises, never overlaps itself; a failure is retried after RETRY_H, a success after EVERY_H."""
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
        STATE.write_text(json.dumps({"next_after": time.time() + (EVERY_H if ok else RETRY_H) * 3600, "report": rep}))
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


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks of the parsing, the day window and the scoring."""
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
    out.append(("metrics: perfect forecast", metrics(np.array([0, 12.0, 3]), np.array([0, 12.0, 3]))["csi"] == 1.0))
    with closing(sqlite3.connect(":memory:")) as c:
        c.executescript("""CREATE TABLE stn(id,name,lat,lng,elev);CREATE TABLE pillow(stn,day,swe);
        CREATE TABLE fc(model,stn,day,pr,snw,t,n);""")
        c.executemany("INSERT INTO pillow VALUES ('1A01P',?,?)", [("2026-01-01", 100), ("2026-01-02", 112), ("2026-01-03", 400)])
        c.executemany("INSERT INTO fc VALUES ('hrdps','1A01P',?,0,?,-5,24)", [("2026-01-02", 10.0), ("2026-01-03", 1.0)])
        P = pairs(c, "hrdps")
        out.append(("a 288 mm jump is a sensor reset, not scored; net 12 mm is", list(P["day"]) == ["2026-01-02"]
                    and list(P["net"]) == [12.0]))
    with closing(sqlite3.connect(":memory:")) as c:
        c.execute("CREATE TABLE fc(model,stn,day,pr,snw,t,n)")
        c.executemany("INSERT INTO fc VALUES ('hrdps',?,?,0,0,-5,24)", [(x, f"2026-01-0{d}") for x in ("a", "b") for d in (1, 2, 3)] + [("a", "2026-01-04")])
        t = date(2026, 6, 1)
        out.append(("stored ranges are skipped", missing_range(c, "hrdps", ["a", "b"], date(2026, 1, 1), date(2026, 1, 3), t) is None))
        out.append(("only the missing span is fetched", missing_range(c, "hrdps", ["a", "b"], date(2026, 1, 1), date(2026, 1, 5), t)
                    == (date(2026, 1, 4), date(2026, 1, 5))))
        out.append(("a request is weighed by sites x days/14", weight(10, 31) > weight(10, 7) == 10))
    return out
