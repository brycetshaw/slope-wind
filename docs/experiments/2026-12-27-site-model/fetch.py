"""Download the one slice E2 lacks: short-lead HRDPS with 700 hPa, 1 Oct 2024 to 20 Jan 2025, at the open stations.

    python fetch.py DATA_DIR        about 1,000 weighted Open-Meteo calls, 9 minutes; resumable

Writes DATA_DIR/b14-site-model/short_2024-25.sqlite. One request a minute, because the quota is shared; two 429s
in a row stop it.
"""
import json
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from datetime import date, timedelta
from pathlib import Path

import pandas as pd

VARS = ["wind_speed_10m", "wind_direction_10m", "wind_gusts_10m", "temperature_2m",
        "wind_speed_700hPa", "wind_direction_700hPa", "temperature_700hPa"]
CHUNKS = [(date(2024, 10, 1), date(2024, 10, 1) + timedelta(55)), (date(2024, 11, 26), date(2025, 1, 20))]

data = Path(sys.argv[1])
out = data / "b14-site-model"
out.mkdir(exist_ok=True)
c = sqlite3.connect(out / "short_2024-25.sqlite")
c.executescript("""create table if not exists fc(station text, t integer, ws10 real, wd10 real, gust real, t2 real,
    ws7 real, wd7 real, t7 real, primary key(station, t)) without rowid;
    create table if not exists task(start text, first text, weight real, status integer);""")
st = pd.read_parquet(data / "audit-2026-12-27/recheck/data/pairs_hist_short.parquet", columns=["station", "lat", "lng", "open"])
st = st[st.open].drop_duplicates("station").sort_values("station")
last429 = False
for a, b in CHUNKS:
    for i in range(0, len(st), 50):
        g = st.iloc[i:i + 50]
        key = (str(a), g.station.iloc[0])
        if c.execute("select 1 from task where start=? and first=? and status=200", key).fetchone():
            continue
        url = ("https://historical-forecast-api.open-meteo.com/v1/forecast?"
               f"latitude={','.join('%.4f' % x for x in g.lat)}&longitude={','.join('%.4f' % x for x in g.lng)}"
               f"&elevation={','.join(['nan'] * len(g))}&start_date={a}&end_date={b}&hourly={','.join(VARS)}"
               "&models=gem_hrdps_continental&wind_speed_unit=ms&timeformat=unixtime&timezone=GMT")
        estimate = len(g) * max(1.0, len(VARS) * ((b - a).days + 1) / 140)
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "wind-research/0.1"}), timeout=120) as r:
                body, cost, status = r.read(), float(r.headers.get("X-RateLimit-Cost") or estimate), r.status
        except urllib.error.HTTPError as e:
            body, cost, status = e.read(), estimate, e.code
        with c:
            c.execute("insert into task values(?,?,?,?)", (*key, cost, status))
        print(a, len(g), "stations: HTTP", status, "weight", round(cost), flush=True)
        if status == 429 and last429:
            sys.exit("two 429s in a row: stopped")
        last429 = status == 429
        if status == 200:
            res = json.loads(body)
            rows = []
            for sid, loc in zip(g.station, res if isinstance(res, list) else [res]):
                h = loc["hourly"]
                rows += [(sid, t, *[h[v][k] for v in VARS]) for k, t in enumerate(h["time"]) if h[VARS[0]][k] is not None]
            with c:
                c.executemany("insert or replace into fc values(?,?,?,?,?,?,?,?,?)", rows)
        time.sleep(62)
used = c.execute("select coalesce(sum(weight),0), count(*) from task").fetchone()
print("weighted calls used: %.0f in %d requests; rows %d" % (*used, c.execute("select count(*) from fc").fetchone()[0]))
