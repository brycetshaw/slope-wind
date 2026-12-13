"""Open-Meteo forecast history at the stations, resumable and hard-capped.

  python om.py plan                      weight and days per slice (nothing is downloaded)
  python om.py run [--slice NAME] [--max-weight N]   download the next tasks until the day's cap (4000) is reached
  python om.py status                    done / left per slice, weight used today
  python om.py run --clear-429           after two 429s in a row the run stops for good until this is given

Slices, in the order of SLICES below. A slice is (model, kind, winter, part): kind "short" = the historical-forecast API
(first hours of every run, ~analysis; has 700 hPa), "prev1" = previous-runs API with _previous_day1 (what the forecast said
one day ahead: the true lead; NO pressure-level variables there, checked 2026-12-12: 700 hPa wind/temperature/geopotential are
rejected with HTTP 400, ECMWF has no gusts). Part A = the 250 stations of the winter with the MOST windy hours (none of
the remaining ones is an "open" station, so A alone is biased towards windy sites); part B = the other ~254.
Quota: a call is charged the X-RateLimit-Cost header Open-Meteo returns (their own fractional count: per location
max(1, variables * days / 140)); the brief's formula sites * max(1, days/14) * max(1, vars/10) is stored beside it and is
charged for calls without a header (errors, retries). At most Ledger.DAILY_CAP per UTC day across everything this folder
does (probes and retries included); the ledger is in fc_hist.sqlite.
"""
from __future__ import annotations

import argparse
import json
import math
import sqlite3
import sys
from datetime import date, datetime, timedelta, timezone

from common import FC_DB, WINTERS, Http, Ledger, Pacer, QuotaStop
from pick import good_stations

URLS = {"short": "https://historical-forecast-api.open-meteo.com/v1/forecast",
        "prev1": "https://previous-runs-api.open-meteo.com/v1/forecast"}
MODELS = {"hrdps": "gem_hrdps_continental", "ecmwf": "ecmwf_ifs025"}
EARLIEST = {"hrdps": "2023-03-01", "ecmwf": "2024-02-01"}   # as stated by Open-Meteo; empty answers are stored as done
# base variable -> column; prev1 has no pressure levels, ecmwf prev1 no gusts
VARS = {"wind_speed_10m": "ws10", "wind_direction_10m": "wd10", "wind_gusts_10m": "gust", "temperature_2m": "t2",
        "wind_speed_700hPa": "ws7", "wind_direction_700hPa": "wd7", "temperature_700hPa": "t7", "geopotential_height_700hPa": "z7"}
NOT_IN = {("prev1", "*"): {"wind_speed_700hPa", "wind_direction_700hPa", "temperature_700hPa", "geopotential_height_700hPa"},
          ("prev1", "ecmwf"): {"wind_gusts_10m"}}
CHUNK_DAYS, BATCH = 56, 50
TOP_N = 250   # part A = the TOP_N stations of the winter with the most windy hours, part B = the rest
# Order: the three slices that decide B3's gate (HRDPS day-ahead, winters 2025-26 and 2024-25, every station) first, then short lead.
SLICES = [("hrdps", "prev1", "2025-26", "A"), ("hrdps", "prev1", "2025-26", "B"), ("hrdps", "prev1", "2024-25", "A"), ("hrdps", "prev1", "2024-25", "B"),
          ("hrdps", "short", "2025-26", "A"), ("hrdps", "short", "2025-26", "B"), ("hrdps", "short", "2024-25", "A"), ("hrdps", "short", "2024-25", "B"),
          ("ecmwf", "prev1", "2025-26", "A"), ("ecmwf", "short", "2025-26", "A"), ("ecmwf", "prev1", "2025-26", "B"), ("ecmwf", "short", "2025-26", "B"),
          ("hrdps", "prev1", "2023-24", "A"), ("hrdps", "prev1", "2023-24", "B"), ("hrdps", "short", "2023-24", "A"), ("hrdps", "short", "2023-24", "B"),
          ("ecmwf", "prev1", "2024-25", "A"), ("ecmwf", "prev1", "2024-25", "B"), ("ecmwf", "short", "2024-25", "A"), ("ecmwf", "short", "2024-25", "B"),
          ("ecmwf", "prev1", "2023-24", "A"), ("ecmwf", "prev1", "2023-24", "B"), ("ecmwf", "short", "2023-24", "A"), ("ecmwf", "short", "2023-24", "B")]


def name(s):
    return f"{s[0]}-{s[1]}-{s[2]}-{s[3]}"


def variables(model, kind):
    skip = NOT_IN.get((kind, "*"), set()) | NOT_IN.get((kind, model), set())
    return [v for v in VARS if v not in skip]


def db():
    c = sqlite3.connect(FC_DB, timeout=60)
    c.executescript("""create table if not exists fc(kind text, model text, station text, t integer,
        ws10 real, wd10 real, gust real, t2 real, ws7 real, wd7 real, t7 real, z7 real,
        primary key(kind, model, station, t)) without rowid;
        create table if not exists ground(kind text, model text, station text, elev real, primary key(kind, model, station));
        create table if not exists task(slice text, chunk text, batch text, nrows integer, weight real, ts text,
        primary key(slice, chunk, batch));
        create table if not exists selr(winter text, station text, lat real, lng real, rk integer, primary key(winter, station));""")
    return c


def chunks(model, winter):
    a, b = (date.fromisoformat(x) for x in WINTERS[winter])
    a = max(a, date.fromisoformat(EARLIEST[model]))
    out = []
    while a <= b:
        e = min(b, a + timedelta(days=CHUNK_DAYS - 1))
        if e >= a:
            out.append((a, e))
        a = e + timedelta(days=1)
    return out


def stations_for(c, winter, part=None):
    """Stations of the winter, ranked by windy hours (QC'd readings >= 20 km/h in all three winters). part A = best TOP_N, B = rest."""
    if not c.execute("select 1 from selr where winter=?", (winter,)).fetchone():
        import sqlite3 as s3
        from common import HIST_DB
        h = s3.connect(HIST_DB)
        ids = good_stations(winter)
        pos = {r[0]: (r[1], r[2]) for r in h.execute("select id,lat,lng from station")}
        windy = dict(h.execute("select station,count(*) from obs where spd>=20 and spd<=200 group by 1"))
        ids.sort(key=lambda i: (-windy.get(i, 0), i))
        with c:
            c.executemany("insert into selr values(?,?,?,?,?)", [(winter, i, *pos[i], k) for k, i in enumerate(ids)])
    q = "select station,lat,lng from selr where winter=?" + {None: "", "A": " and rk<%d" % TOP_N, "B": " and rk>=%d" % TOP_N}[part] + " order by rk"
    return [(r[0], r[1], r[2]) for r in c.execute(q, (winter,))]


def tasks(c, sl):
    model, kind, winter, part = sl
    st = stations_for(c, winter, part)
    out = []
    for a, e in chunks(model, winter):
        for i in range(0, len(st), BATCH):
            out.append((a, e, st[i:i + BATCH]))
    return out


def weight(n_sites, days, nvars):
    return Ledger.expected(n_sites, days, nvars)   # what the header will say; the cap check uses it before the call


def plan(c):
    cap = Ledger.DAILY_CAP
    tot = 0
    print(f"{'slice':22s} {'stations':>8s} {'weight':>8s} {'days@4000':>9s}  vars")
    cum = 0
    for sl in SLICES:
        ts = tasks(c, sl)
        nv = len(variables(sl[0], sl[1]))
        w = sum(weight(len(t[2]), (t[1] - t[0]).days + 1, nv) for t in ts)
        left = sum(weight(len(t[2]), (t[1] - t[0]).days + 1, nv) for t in ts
                   if not c.execute("select 1 from task where slice=? and chunk=? and batch=?", (name(sl), f"{t[0]}", t[2][0][0])).fetchone())
        cum += left
        print(f"{name(sl):22s} {len(stations_for(c, sl[2], sl[3])):8d} {w:8.0f} {w / cap:9.2f}  {nv}   (left {left:.0f}; cumulative left {cum:.0f} = {cum / cap:.1f} days)")
        tot += w
    print(f"total weight {tot:.0f}  = {tot / cap:.1f} UTC days at {cap:.0f}/day")


def parse(res, kind, model, st, vars_, ground=None):
    rows = []
    locs = res if isinstance(res, list) else [res]
    suffix = "_previous_day1" if kind == "prev1" else ""
    for (sid, _, _), loc in zip(st, locs):
        h = loc.get("hourly") or {}
        ts = h.get("time") or []
        if ground is not None and loc.get("elevation") is not None:
            ground.append((kind, model, sid, loc["elevation"]))   # the model cell's own height (elevation=nan in the request)
        cols = {VARS[v]: h.get(v + suffix) or [None] * len(ts) for v in vars_}
        for i, t in enumerate(ts):
            r = [cols.get(k, [None] * len(ts))[i] for k in ("ws10", "wd10", "gust", "t2", "ws7", "wd7", "t7", "z7")]
            if r[0] is None and r[1] is None:
                continue
            rows.append((kind, model, sid, int(t), *r))
    return rows


def run(c, only=None, max_weight=None, http=None, pacer=None, ledger=None):
    L = ledger or Ledger()
    http = http or Http(1.0)
    pacer = pacer or Pacer(L)
    spent = 0.0
    for sl in SLICES:
        if only and name(sl) != only:
            continue
        model, kind, winter, part = sl
        vars_ = variables(model, kind)
        for a, e, st in tasks(c, sl):
            key = (name(sl), f"{a}", st[0][0])
            if c.execute("select 1 from task where slice=? and chunk=? and batch=?", key).fetchone():
                continue
            days = (e - a).days + 1
            w = weight(len(st), days, len(vars_))
            if max_weight is not None and spent + w > max_weight:
                print("max-weight reached"); return
            try:
                L.check(w)
            except QuotaStop as x:
                print("STOP:", x); return
            hv = ",".join(v + ("_previous_day1" if kind == "prev1" else "") for v in vars_)
            q = (f"latitude={','.join('%.4f' % s[1] for s in st)}&longitude={','.join('%.4f' % s[2] for s in st)}"
                 f"&elevation={','.join(['nan'] * len(st))}&start_date={a}&end_date={e}&hourly={hv}"
                 f"&models={MODELS[model]}&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT")
            fw = Ledger.formula(len(st), days, len(vars_))
            http.on_retry = lambda st_, note, fw=fw, n=name(sl): L.log(st_, fw, f"{n} {note}", None, fw)   # unknown cost: charge the formula
            for attempt in (0, 1):
                pacer.wait(w)   # per-minute allowance (shared) and hourly budget
                code, body, hd = http.get(f"{URLS[kind]}?{q}")
                pacer.update(hd)
                cost = float(hd.get("X-RateLimit-Cost", 0) or 0)
                hdr_lim = {k: hd.get(k) for k in ("X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset") if hd.get(k)}
                L.log(code, cost if cost else fw, f"{name(sl)} {a}..{e} {len(st)} sites {hdr_lim}", cost or None, fw)
                if code != 429:
                    break
                try:
                    L.check(0)
                except QuotaStop as x:
                    print("STOP:", x); return
                pacer.remaining = 0.0; pacer.seen = True   # a 429: wait for the window to reset before the one retry
            if code == 429:
                print("429 again; stopping this run"); return
            spent += cost or fw
            if code != 200:
                print("HTTP", code, body[:200], name(sl), a); continue
            gr = []
            rows = parse(json.loads(body), kind, model, st, vars_, gr)
            with c:
                c.executemany("insert or replace into ground values(?,?,?,?)", gr)
                c.executemany("insert or replace into fc values(?,?,?,?,?,?,?,?,?,?,?,?)", rows)
                c.execute("insert into task values(?,?,?,?,?,?)", (*key, len(rows), cost or fw, datetime.now(timezone.utc).isoformat(timespec="seconds")))
            print(f"{name(sl)} {a}..{e} {len(st)} sites -> {len(rows)} rows, weight {cost or fw:.0f} (formula {fw:.0f}), today {L.used():.0f}", flush=True)
    print("nothing left" if not only else f"slice {only} finished or capped")


def status(c):
    L = Ledger()
    print(f"weighted calls used today (UTC {datetime.now(timezone.utc):%Y-%m-%d}): {L.used():.0f} of {L.DAILY_CAP:.0f}  (the brief's formula would say {L.used_formula():.0f})")
    for sl in SLICES:
        n = c.execute("select count(*),coalesce(sum(nrows),0),coalesce(sum(weight),0) from task where slice=?", (name(sl),)).fetchone()
        tot = len(tasks(c, sl))
        print(f"{name(sl):22s} tasks {n[0]:3d}/{tot:3d}  rows {n[1]:9d}  weight spent {n[2]:7.0f}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["plan", "run", "status"])
    ap.add_argument("--slice"); ap.add_argument("--max-weight", type=float); ap.add_argument("--clear-429", action="store_true")
    a = ap.parse_args()
    c = db()
    if a.clear_429:
        Ledger().clear_429()
    {"plan": lambda: plan(c), "status": lambda: status(c), "run": lambda: run(c, a.slice, a.max_weight)}[a.cmd]()
