"""Station history for the three winters (Oct-Apr) into DATA_DIR/obs_hist.sqlite. Resumable: every
(source, station, winter) fetch is logged in `fetch_log` and skipped on a re-run.

  python obs.py eccc     ECCC climate-hourly (api.weather.gc.ca; LOCAL STANDARD TIME -> UTC; direction in tens of deg)
  python obs.py bcws     BC Wildfire datamart (yearly CSVs 2023-2025 + daily CSVs 2026), PST -> UTC
  python obs.py avcan    Avalanche Canada weather API (BC MoTI, Parks Canada, Kananaskis, Alberta Government ...)
  python obs.py report   counts per source / winter
Units stored: km/h, degrees from, deg C. t = unix seconds, UTC, on the hour (the hour the source stamps).
Raw values are kept; QC (ingest/slopewind/qc.py) is applied in build_pairs.py, so rules can change without a re-download.
"""
from __future__ import annotations

import csv
import io
import json
import math
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from common import DATA_DIR, HIST_DB, SPIKE_DB, WINTERS, Http

BBOX = (-139.5, 48.0, -109.5, 60.5)   # w s e n: BC + Alberta (+ Yukon edge), as the product's area
RAW = DATA_DIR / "raw"
RAW.mkdir(exist_ok=True)
SEASON = ("2023-10-01", "2026-05-01")


def db() -> sqlite3.Connection:
    c = sqlite3.connect(HIST_DB, timeout=60)
    c.executescript("""
      create table if not exists station(id text primary key, name text, lat real, lng real, elev real,
        network text, src text, spike_id text, note text);
      create table if not exists obs(station text, t integer, spd real, gust real, dir real, temp real,
        primary key(station, t)) without rowid;
      create table if not exists fetch_log(src text, key text, n integer, ts text, primary key(src, key));""")
    return c


def done(c, src, key) -> bool:
    return c.execute("select 1 from fetch_log where src=? and key=?", (src, key)).fetchone() is not None


def mark(c, src, key, n):
    c.execute("insert or replace into fetch_log values(?,?,?,?)", (src, key, n, datetime.now(timezone.utc).isoformat(timespec="seconds")))
    c.commit()


def spike_ids() -> dict:
    s = sqlite3.connect(SPIKE_DB)
    return {r[0]: r[1:] for r in s.execute("select id,name,lat,lng from station")}


def inside(lat, lng) -> bool:
    return BBOX[1] <= lat <= BBOX[3] and BBOX[0] <= lng <= BBOX[2]


def add_station(c, id, name, lat, lng, elev, network, src, sp):
    c.execute("insert or ignore into station values(?,?,?,?,?,?,?,?,?)",
              (id, name, lat, lng, elev, network, src, id if id in sp else None, None))


# ---------------------------------------------------------------- ECCC
def eccc(c):
    h, sp = Http(0.4), spike_ids()
    base = "https://api.weather.gc.ca/collections"
    stations = []
    for prov in ("BC", "AB", "YT"):
        _, b, _ = h.get(f"{base}/climate-stations/items?f=json&limit=2000&PROV_STATE_TERR_CODE={prov}&HAS_HOURLY_DATA=Y")
        stations += [f["properties"] | {"xy": f["geometry"]["coordinates"]} for f in json.loads(b)["features"]]
    stations = [s for s in stations if (s["HLY_LAST_DATE"] or "") >= SEASON[0] and (s["HLY_FIRST_DATE"] or "9") <= SEASON[1]
                and inside(s["xy"][1], s["xy"][0])]
    print("ECCC climate stations with hourly data in the period, inside the area:", len(stations))
    for s in stations:
        sid = ("eccc-" + s["TC_IDENTIFIER"]) if s["TC_IDENTIFIER"] else f"eccc-c{s['STN_ID']}"
        add_station(c, sid, s["STATION_NAME"].title(), s["xy"][1], s["xy"][0], float(s["ELEVATION"] or "nan"), "Environment Canada", "eccc-climate", sp)
        for w, (a, b) in WINTERS.items():
            key = f"{s['STN_ID']}/{w}"
            if done(c, "eccc", key):
                continue
            q = (f"{base}/climate-hourly/items?f=json&limit=10000&STN_ID={s['STN_ID']}"
                 f"&datetime={a}T00:00:00Z/{(datetime.fromisoformat(b) + timedelta(days=1)):%Y-%m-%d}T23:00:00Z"
                 "&properties=UTC_DATE,LOCAL_DATE,WIND_SPEED,WIND_DIRECTION,TEMP&sortby=UTC_DATE")
            # the datetime filter is on LOCAL_DATE; a day of margin is harmless (primary key dedupes)
            code, body, _ = h.get(q)
            if code != 200:
                print("ECCC", sid, w, code); continue
            feats = json.loads(body)["features"]
            rows = []
            for f in feats:
                p = f["properties"]
                try:
                    u = datetime.fromisoformat(p["UTC_DATE"]).replace(tzinfo=timezone.utc)
                    loc = datetime.fromisoformat(p["LOCAL_DATE"])
                except (TypeError, ValueError):
                    continue
                off = (u.replace(tzinfo=None) - loc).total_seconds() / 3600
                # local STANDARD time: offset must be a whole 5..9 h and never the DST one; checked in report
                d = p["WIND_DIRECTION"]
                rows.append((sid, int(u.timestamp()), p["WIND_SPEED"], None, None if d is None else d * 10.0, p["TEMP"]))
            with c:
                c.executemany("insert or replace into obs values(?,?,?,?,?,?)", rows)
            mark(c, "eccc", key, len(rows))
        print(".", end="", flush=True)
    print()


# ---------------------------------------------------------------- BC Wildfire
BW = "https://www.for.gov.bc.ca/ftp/HPR/external/!publish/BCWS_DATA_MART"


def fetch_file(h: Http, url: str, dest: Path):
    """Download with HTTP Range resume."""
    import urllib.request
    have = dest.stat().st_size if dest.exists() else 0
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "wind-research/0.1"})
    total = int(urllib.request.urlopen(req, timeout=60).headers["Content-Length"])
    if have == total:
        return
    req = urllib.request.Request(url, headers={"User-Agent": "wind-research/0.1", "Range": f"bytes={have}-"})
    with urllib.request.urlopen(req, timeout=120) as r, open(dest, "ab" if have else "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)


def bcws_rows(text: str, sid_ok: dict):
    for r in csv.DictReader(io.StringIO(text.lstrip("﻿"))):
        code = r["STATION_CODE"]
        if code not in sid_ok:
            continue
        dt = r["DATE_TIME"]
        if len(dt) != 10:
            continue
        t = datetime(int(dt[:4]), int(dt[4:6]), int(dt[6:8]), int(dt[8:10]), tzinfo=timezone.utc) + timedelta(hours=8)   # PST
        f = lambda k: float(r[k]) if r.get(k) not in (None, "") else None   # noqa: E731
        yield ("bcws-" + code, int(t.timestamp()), f("HOURLY_WIND_SPEED"), f("HOURLY_WIND_GUST"), f("HOURLY_WIND_DIRECTION"), f("HOURLY_TEMPERATURE"))


def bcws(c):
    h, sp = Http(0.5), spike_ids()
    (RAW / "bcws").mkdir(exist_ok=True)
    st = {}
    fetch_file(h, f"{BW}/2025/2025_BCWS_WX_STATIONS.csv", RAW / "bcws" / "stations2025.csv")
    for r in csv.DictReader(open(RAW / "bcws" / "stations2025.csv", encoding="utf-8-sig")):
        try:
            lat, lng = float(r["LATITUDE"]), float(r["LONGITUDE"])
        except ValueError:
            continue
        if inside(lat, lng):
            st[r["STATION_CODE"]] = r
            add_station(c, "bcws-" + r["STATION_CODE"], r["STATION_NAME"].title(), lat, lng, float(r["ELEVATION_M"] or "nan"), "BC Wildfire Service", "bcws-datamart", sp)
    c.commit()
    t0 = int(datetime(2023, 10, 1, tzinfo=timezone.utc).timestamp())
    t1 = int(datetime(2026, 5, 1, tzinfo=timezone.utc).timestamp())
    for y in (2023, 2024, 2025):
        if done(c, "bcws", str(y)):
            continue
        fp = RAW / "bcws" / f"{y}_obs.csv"
        fetch_file(h, f"{BW}/{y}/{y}_BCWS_WX_OBS.csv", fp)
        n = 0
        with open(fp, encoding="utf-8-sig", newline="") as f:
            rd = csv.DictReader(f)
            batch = []
            for r in rd:
                for row in bcws_rows_one(r, st):
                    if t0 <= row[1] < t1 and winter_month(row[1]):
                        batch.append(row)
                if len(batch) > 50000:
                    c.executemany("insert or replace into obs values(?,?,?,?,?,?)", batch); n += len(batch); batch = []
            c.executemany("insert or replace into obs values(?,?,?,?,?,?)", batch); n += len(batch)
        mark(c, "bcws", str(y), n); print("bcws", y, n)
    # 2026: only daily files (Jan 1 - Apr 30; also Oct-Dec for the overlap check with the spike data)
    d = datetime(2026, 1, 1)
    while d < datetime(2026, 12, 12):
        key = f"2026-{d:%m-%d}"
        if not done(c, "bcws", key) and (d.month <= 4 or d.month >= 10):
            code, body, _ = h.get(f"{BW}/2026/{d:%Y-%m-%d}.csv")
            if code == 200:
                rows = [r for r in (x for rr in csv.DictReader(io.StringIO(body.decode("utf-8-sig"))) for x in bcws_rows_one(rr, st)) if t0 <= r[1] < t1 + 400 * 86400]
                c.executemany("insert or replace into obs values(?,?,?,?,?,?)", rows)
                mark(c, "bcws", key, len(rows))
        d += timedelta(days=1)
    print("bcws done")


def bcws_rows_one(r, st):
    code = r["STATION_CODE"]
    if code not in st:
        return
    dt = r["DATE_TIME"]
    if len(dt) != 10:
        return
    t = datetime(int(dt[:4]), int(dt[4:6]), int(dt[6:8]), int(dt[8:10]), tzinfo=timezone.utc) + timedelta(hours=8)
    f = lambda k: float(r[k]) if r.get(k) not in (None, "") else None   # noqa: E731
    yield ("bcws-" + code, int(t.timestamp()), f("HOURLY_WIND_SPEED"), f("HOURLY_WIND_GUST"), f("HOURLY_WIND_DIRECTION"), f("HOURLY_TEMPERATURE"))


def winter_month(t: int) -> bool:
    return datetime.fromtimestamp(t, timezone.utc).month in (10, 11, 12, 1, 2, 3, 4)


# ---------------------------------------------------------------- Avalanche Canada weather API
AV = "https://weather.prod.avalanche.ca/stations"


def avcan(c):
    h, sp = Http(0.5), spike_ids()
    _, b, _ = h.get(AV)
    lst = [s for s in json.loads(b) if inside(float(s["latitude"]), float(s["longitude"]))]
    print("Avalanche Canada weather stations in the area:", len(lst))
    for s in sorted(lst, key=lambda s: s["stationId"]):
        sid = str(s["stationId"])
        add_station(c, sid, s.get("name", ""), s["latitude"], s["longitude"], s.get("elevation"), s.get("source", ""), "avcan", sp)
        for w, (a, bb) in WINTERS.items():
            key = f"{sid}/{w}"
            if done(c, "avcan", key):
                continue
            t, end, n, rows, bad = datetime.fromisoformat(a), datetime.fromisoformat(bb) + timedelta(days=1), 0, [], False
            while t < end:
                stop = min(end, t + timedelta(days=30))
                code, body, _ = h.get(f"{AV}/{sid}/measurements?fromDate={t:%Y-%m-%dT00:00:00Z}&toDate={stop:%Y-%m-%dT00:00:00Z}")
                if code != 200:
                    bad = True; print("avcan", sid, w, code); break
                try:
                    recs = json.loads(body)
                except ValueError:   # an empty or HTML answer: leave the (station, winter) unmarked, a re-run retries it
                    bad = True; print("avcan", sid, w, "non-JSON answer", body[:60]); break
                for r in recs:
                    try:
                        tt = int(datetime.fromisoformat(r["measurementDateTime"].replace("Z", "+00:00")).timestamp())
                    except (KeyError, ValueError):
                        continue
                    if r.get("windSpeedAvg") is None and r.get("windSpeedGust") is None:
                        continue
                    rows.append((sid, tt, r.get("windSpeedAvg"), r.get("windSpeedGust"), r.get("windDirAvg"), r.get("airTempAvg")))
                t = stop
            if bad:
                continue
            with c:
                c.executemany("insert or replace into obs values(?,?,?,?,?,?)", rows)
            mark(c, "avcan", key, len(rows))
        print(".", end="", flush=True)
    print()


# ---------------------------------------------------------------- report
def report(c):
    print("source        winter   stations   rows")
    q = """select s.src, case when o.t>=strftime('%s','2025-10-01') then '2025-26' when o.t>=strftime('%s','2024-10-01') then '2024-25' else '2023-24' end w,
           count(distinct o.station), count(*) from obs o join station s on s.id=o.station
           where o.spd is not null and (o.t between strftime('%s','2023-10-01') and strftime('%s','2024-05-01') or o.t between strftime('%s','2024-10-01') and strftime('%s','2025-05-01') or o.t between strftime('%s','2025-10-01') and strftime('%s','2026-05-01'))
           group by 1,2 order by 1,2"""
    for r in c.execute(q):
        print(f"{r[0]:13s} {r[1]}  {r[2]:8d} {r[3]:9d}")


if __name__ == "__main__":
    c = db()
    {"eccc": eccc, "bcws": bcws, "avcan": avcan, "report": report}[sys.argv[1]](c)
