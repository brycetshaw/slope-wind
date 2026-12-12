"""Forecast verification against the weather stations (v2).

All models are poor at location-specific surface wind in complex terrain, and they fail in
different ways, so before we weight or correct anything we measure. Two tables, kept for a year
in DATA/state/verify.sqlite (not served):

  obs  station-hour observations, kept past stations.json's 7-day window
  fc   every model run and lead sampled at every station: 10 m and 700 hPa u/v (true east/north,
       m/s), the model's gust (m/s, when the model publishes one) and the model's ground height there

`python -m slopewind verify` prints error statistics; each ingest pass also writes
DATA/verify/skill.json (aggregates only) for the browser.
"""

from __future__ import annotations

import logging
import math
import os
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timezone

import numpy as np

from . import grid as G
from . import qc, stability
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

DB = DATA / "state" / "verify.sqlite"
KEEP_DAYS = int(os.environ.get("SW_VERIFY_DAYS", 400))
BLEND = (1600.0, 2600.0)  # must match web/src/lib/point.ts
LEAD_BUCKETS = ((0, 12), (12, 24), (24, 48), (48, 9999))
PROF_LEVELS = (1000, 950, 925, 900, 850, 800, 750)  # hPa, fc_arch.tp<level> (0.35, decouple.py)
MIN_DIR_KMH = 10.0  # direction is only scored when the observed wind is at least this
SCHEMA = """
CREATE TABLE IF NOT EXISTS station(id TEXT PRIMARY KEY, name TEXT, lat REAL, lng REAL, elev REAL,
                                   network TEXT, src TEXT);
CREATE TABLE IF NOT EXISTS obs(station TEXT, t INTEGER, spd REAL, gust REAL, dir REAL, temp REAL,
                               PRIMARY KEY(station, t)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS fc(model TEXT, run INTEGER, lead INTEGER, station TEXT,
                              u10 REAL, v10 REAL, u7 REAL, v7 REAL, gust REAL, hgt REAL,
                              PRIMARY KEY(model, run, lead, station)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS fc_valid ON fc(station, run, lead);
CREATE TABLE IF NOT EXISTS fc_arch(model TEXT, t INTEGER, station TEXT, u10 REAL, v10 REAL, u7 REAL, v7 REAL,
                                   gust REAL, PRIMARY KEY(model, t, station)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS gap(model TEXT, t INTEGER, station TEXT, dp REAL, frm REAL, est REAL, along REAL,
                               fr REAL, PRIMARY KEY(model, t, station)) WITHOUT ROWID;
"""


def connect() -> sqlite3.Connection:
    DB.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(DB, timeout=30)
    c.executescript(SCHEMA + stability.SCHEMA)  # 0.30.3: stab, stability inputs at stations and pins
    cols = {r[1] for r in c.execute("PRAGMA table_info(gap)")}
    for col in ("dpf", "frmf"):  # 0.22: pressure difference at the valley floor (from surface pressure)
        if col not in cols:
            c.execute(f"ALTER TABLE gap ADD COLUMN {col} REAL")
    if "hs" not in {r[1] for r in c.execute("PRAGMA table_info(obs)")}:  # 0.23: snow depth at the station, cm
        c.execute("ALTER TABLE obs ADD COLUMN hs REAL")
    have = {r[1] for r in c.execute("PRAGMA table_info(fc_arch)")}
    # 0.24: stability and CAPE from the archive; 0.35: temperature at the pressure levels below 700 hPa
    for col in ("t2", "t7", "z7", "cape") + tuple(f"tp{p}" for p in PROF_LEVELS):
        if col not in have:
            c.execute(f"ALTER TABLE fc_arch ADD COLUMN {col} REAL")
    if "sensor" not in {r[1] for r in c.execute("PRAGMA table_info(station)")}:  # 0.23: published anemometer height, m
        c.execute("ALTER TABLE station ADD COLUMN sensor REAL")
    return c


def _sid(s) -> str:
    return str(s["id"])


def record_obs(stations: list[dict]):
    """Upsert every observation in a stations.json-style list."""
    rows, meta = [], []
    for s in stations:
        sid = _sid(s)
        meta.append((sid, s.get("name"), s["lat"], s["lng"], s.get("elev"), s.get("network"), s.get("src"),
                     s.get("sensor_m")))
        for i, t in enumerate(s.get("times") or []):
            vals = [(s.get(k) or [None] * (i + 1))[i] for k in ("spd", "gust", "dir", "temp")]
            if all(v is None for v in vals):
                continue
            hs = (s.get("hs") or [None] * (i + 1))[i]
            rows.append((sid, int(t // 1000), *vals, hs if hs is None or 0 <= hs < 1500 else None))
    with closing(connect()) as c, c:
        c.executemany("INSERT OR REPLACE INTO station(id, name, lat, lng, elev, network, src, sensor) VALUES (?,?,?,?,?,?,?,?)", meta)
        c.executemany("INSERT OR REPLACE INTO obs(station, t, spd, gust, dir, temp, hs) VALUES (?,?,?,?,?,?,?)", rows)
        c.execute("DELETE FROM obs WHERE t < ?", (int(time.time()) - KEEP_DAYS * 86400,))
    return len(rows)


class Sampler:
    """Bilinear samples of wind-grid fields at the station positions."""

    def __init__(self, stations: list[dict]):
        g = G.WIND
        self.ids = [_sid(s) for s in stations]
        fx = np.array([(G.merc_x(s["lng"]) - g.xmin) / g.dx - 0.5 for s in stations])
        fy = np.array([(g.ymax - G.merc_y(s["lat"])) / g.dy - 0.5 for s in stations])
        fx, fy = np.clip(fx, 0, g.nx - 1.001), np.clip(fy, 0, g.ny - 1.001)
        self.x0, self.y0 = fx.astype(int), fy.astype(int)
        self.fx, self.fy = fx - self.x0, fy - self.y0

    def __call__(self, a: np.ndarray) -> np.ndarray:
        x0, y0, fx, fy = self.x0, self.y0, self.fx, self.fy
        top = a[y0, x0] * (1 - fx) + a[y0, x0 + 1] * fx
        bot = a[y0 + 1, x0] * (1 - fx) + a[y0 + 1, x0 + 1] * fx
        return top * (1 - fy) + bot * fy

    @classmethod
    def from_disk(cls) -> "Sampler | None":
        st = read_json(DATA / "stations.json", {}).get("stations") or []
        return cls(st) if st else None


def record_fc(conn: sqlite3.Connection, sampler: Sampler, model: str, run: datetime, lead: int,
              u10, v10, u7, v7, gust=None, hgt=None):
    f = [sampler(a) if a is not None else [None] * len(sampler.ids) for a in (u10, v10, u7, v7, gust, hgt)]
    r = int(run.timestamp())
    conn.executemany("INSERT OR REPLACE INTO fc VALUES (?,?,?,?,?,?,?,?,?,?)",
                     [(model, r, lead, sid, *(None if x[i] is None else round(float(x[i]), 2) for x in f))
                      for i, sid in enumerate(sampler.ids)])


def prune_fc(conn: sqlite3.Connection):
    conn.execute("DELETE FROM fc WHERE run < ?", (int(time.time()) - KEEP_DAYS * 86400,))
    conn.execute("DELETE FROM gap WHERE t < ?", (int(time.time()) - KEEP_DAYS * 86400,))
    conn.execute("DELETE FROM fc_arch WHERE t < ?", (int(time.time()) - KEEP_DAYS * 86400,))
    conn.execute("DELETE FROM stab WHERE run < ?", (int(time.time()) - KEEP_DAYS * 86400,))


# ---------- scores ----------

def blend_weight(elev: float | None) -> float:
    if elev is None:
        return 0.5
    k = min(1.0, max(0.0, (elev - BLEND[0]) / (BLEND[1] - BLEND[0])))
    return k * k * (3 - 2 * k)


def _dir_from(u, v):
    return (np.degrees(np.arctan2(-u, -v)) + 360) % 360


def wn_lookup(table: dict, frm: float) -> tuple[float, float]:
    """WindNinja speed ratio and turn for a wind from `frm` degrees, linear between table directions."""
    ds = sorted((float(k), v) for k, v in table.items())
    if not ds:
        return 1.0, 0.0
    f = frm % 360
    for i, (d, v) in enumerate(ds):
        d2, v2 = ds[(i + 1) % len(ds)]
        span = (d2 - d) % 360 or 360
        if (f - d) % 360 <= span:
            w = ((f - d) % 360) / span
            return v[0] * (1 - w) + v2[0] * w, v[1] * (1 - w) + v2[1] * w
    return 1.0, 0.0


def wn_tables() -> dict:
    """The WindNinja sites, each with "model_tables": {model: table} already normalised per model."""
    f = read_json(DATA / "windninja" / "tables.json", {})
    sites = f.get("sites", {})
    for site in sites.values():
        site["model_tables"] = {m: wn_model_table(site, box) for m, box in f.get("model_box", {}).items()}
    return sites


def wn_model_table(site: dict, box: str | None) -> dict:
    """A site's table for a model whose 10 m wind is the mean over `box` (a key of site["box"]):
    ratio = speed at the spot / mean speed over the box (the model already resolves its own cell).
    Tables made before 0.19 have no boxes: the ratio stays relative to the domain average."""
    tab = site.get("table") or {}
    bx = (site.get("box") or {}).get(box or "") or {}
    return {d: [round(r / bx[d], 3) if bx.get(d) else r, turn] for d, (r, turn) in tab.items()}


def wn_for(tabs: dict, sid, model: str) -> dict | None:
    """The table a model's wind uses at station sid, or None without one."""
    t = tabs.get(f"st:{sid}")
    if not t or len(t.get("table") or {}) < 16:
        return None
    return t["model_tables"].get(model) or t["table"]


PAIR_COLS = ("lead", "elev", "u10", "v10", "u7", "v7", "fg", "hgt", "ospd", "ogust", "odir", "gest", "ot")


def pairs(conn: sqlite3.Connection, since: int, model: str, clean: bool = True, fl: dict | None = None) -> dict:
    """Forecast/observation pairs of one model as numpy columns (PAIR_COLS, plus "station"): each
    forecast with the observation nearest its valid time (within 30 min; some stations report every
    15 min, and each forecast must count once). A model at a time and columns instead of tuples keep
    memory flat however long the archive (0.37.1).
    clean (0.37): hours qc.py flags are left out and an impossible gust is missing; `fl` is
    qc.flags() when the caller already has it."""
    q = """SELECT lead, station, elev, u10, v10, u7, v7, gust, hgt, ospd, ogust, odir, est, ot FROM (
             SELECT f.lead, f.station, s.elev, f.u10, f.v10, f.u7, f.v7, f.gust, f.hgt, o.spd AS ospd,
                    o.gust AS ogust, o.dir AS odir, g.est, o.t AS ot,
                    ROW_NUMBER() OVER (PARTITION BY f.run, f.lead, f.station
                                       ORDER BY abs(o.t - (f.run + f.lead*3600)), o.t) AS rn
             FROM fc f JOIN station s ON s.id = f.station
             JOIN obs o ON o.station = f.station AND o.t BETWEEN f.run + f.lead*3600 - 1800
                                                        AND f.run + f.lead*3600 + 1800
             LEFT JOIN gap g ON g.model = f.model AND g.station = f.station AND g.t = f.run + f.lead*3600
             WHERE f.model = ? AND f.run >= ? AND o.spd IS NOT NULL) WHERE rn = 1"""
    st, num, seen = [], [], {}
    cur = conn.execute(q, (model, since))
    while chunk := cur.fetchmany(50000):
        st.append(np.array([seen.setdefault(r[1], r[1]) for r in chunk]))
        num.append(np.array([(r[0], *r[2:]) for r in chunk], float))   # None becomes nan
    if not st:
        return {}
    cols = dict(zip(PAIR_COLS, np.concatenate(num).T.copy()))
    cols["station"] = np.concatenate(st)
    del st, num
    if clean:
        if fl is None:
            fl = qc.flags(iter_hourly_pairs(conn, since))
        if fl:
            keep = ~qc.mask(cols["station"], np.rint(cols["ot"] / 3600).astype(np.int64) * 3600, fl)
            cols = {k: v[keep] for k, v in cols.items()}
        g = cols["ogust"]
        cols["ogust"] = np.where((g >= 0) & (g <= qc.MAX_GUST_KMH), g, np.nan)   # qc.sane_gust, on columns
    return cols if len(cols["lead"]) else {}


HOURLY_COLS = ("model", "station", "t", "lead", "u10", "v10", "u7", "v7", "gust", "ospd", "ogust", "odir")


Z0_OPEN = 0.03  # m, roughness for the log-profile height correction (open, snow-covered or short-grass)


def _hourly_obs(conn: sqlite3.Connection, since: int) -> dict:
    """{(station, hour): (offset s, speed, gust, dir)}: the reading nearest each hour."""
    obs = {}
    # Where a network publishes its anemometer height and it isn't 10 m, the observation is moved to
    # 10 m by the neutral log profile (0.23), so it compares with the models' 10 m wind like the rest.
    to10 = {sid: math.log(10 / Z0_OPEN) / math.log(z / Z0_OPEN)
            for sid, z in conn.execute("SELECT id, sensor FROM station WHERE sensor IS NOT NULL")
            if z and 1 <= z <= 50 and abs(z - 10) > 0.5}
    for sid, t, spd, gust, d in conn.execute("SELECT station, t, spd, gust, dir FROM obs WHERE t >= ? AND spd IS NOT NULL",
                                              (since - 1800,)):
        if sid in to10:   # a feed's "no reading" code stays as sent, so qc.MISSING_CODES still sees it
            if abs(spd) not in qc.MISSING_CODES:
                spd = spd * to10[sid]
            if gust is not None and abs(gust) not in qc.MISSING_CODES:
                gust = gust * to10[sid]
        h = int(round(t / 3600) * 3600)
        prev = obs.get((sid, h))
        if prev is None or abs(t - h) < prev[0]:
            obs[(sid, h)] = (abs(t - h), spd, gust, d)
    return obs


def iter_hourly_pairs(conn: sqlite3.Connection, since: int, max_lead: int = 24):
    """hourly_pairs rows (unsorted), streamed from the database one model at a time: only the rows
    that have an observed hour are ever held."""
    obs = _hourly_obs(conn, since)
    models = sorted({r[0] for r in conn.execute("SELECT DISTINCT model FROM fc")}
                    | {r[0] for r in conn.execute("SELECT DISTINCT model FROM fc_arch")})
    for m in models:
        live = {}   # our own forecasts win over the archive's
        for r in conn.execute("""
                SELECT f.station, f.run + f.lead*3600 AS v, MIN(f.lead), f.u10, f.v10, f.u7, f.v7, f.gust
                FROM fc f WHERE f.model = ? AND f.run + f.lead*3600 >= ? AND f.lead <= ? AND f.u10 IS NOT NULL
                      AND f.u7 IS NOT NULL
                GROUP BY f.station, v""", (m, since, max_lead)):
            o = obs.get((r[0], r[1]))
            if o and o[0] <= 1800:
                live[(r[0], r[1])] = (m, r[0], r[1], r[2], *r[3:8], o[1], o[2], o[3])
        yield from live.values()
        for r in conn.execute("SELECT station, t, u10, v10, u7, v7, gust FROM fc_arch WHERE model = ? AND t >= ?",
                              (m, since)):
            o = obs.get((r[0], r[1]))
            if o and o[0] <= 1800 and (r[0], r[1]) not in live:
                yield (m, r[0], r[1], -1, *r[2:7], o[1], o[2], o[3])


def hourly_pairs(conn: sqlite3.Connection, since: int, max_lead: int = 24) -> list[tuple]:
    """One forecast per model, station and observed hour: from our own runs the shortest lead in
    0..max_lead, else Open-Meteo's archive (lead -1). Rows in HOURLY_COLS order (u/v m/s, obs km/h)."""
    return sorted(iter_hourly_pairs(conn, since, max_lead), key=lambda r: (r[0], r[1], r[2]))


def _stats(fc: np.ndarray, ob: np.ndarray) -> dict:
    e = fc - ob
    return {"n": int(len(e)), "bias": round(float(e.mean()), 1), "mae": round(float(np.abs(e).mean()), 1),
            "rmse": round(float(math.sqrt((e ** 2).mean())), 1),
            "corr": round(float(np.corrcoef(fc, ob)[0, 1]), 2) if len(e) > 2 and fc.std() > 0 and ob.std() > 0 else None}


def _model_scores(model: str, c: dict, tabs: dict) -> dict:
    """All, by-lead and by-station statistics of one model's pairs (columns from pairs())."""
    lead, station, n = c["lead"], c["station"], len(c["lead"])
    elev, u10, v10, u7, v7, fg, hgt, ospd, ogust, odir, gest = (c[k] for k in (
        "elev", "u10", "v10", "u7", "v7", "fg", "hgt", "ospd", "ogust", "odir", "gest"))
    w = np.array([blend_weight(None if np.isnan(e) else e) for e in elev])
    s10, s7 = np.hypot(u10, v10) * 3.6, np.hypot(u7, v7) * 3.6
    ub, vb = u10 + (u7 - u10) * w, v10 + (v7 - v10) * w
    sb = np.hypot(ub, vb) * 3.6
    fdir = _dir_from(ub, vb)
    # WindNinja-adjusted 10 m wind, where the station has a table
    swn = np.full(n, np.nan)
    f10 = _dir_from(u10, v10)
    for sid in np.unique(station):
        t = wn_for(tabs, sid, model)
        if t:
            for i in np.flatnonzero(station == sid):
                swn[i] = s10[i] * wn_lookup(t, f10[i])[0]

    def block(m):
        d = {}
        for name, fc in (("10m", s10), ("700", s7), ("blend", sb)):
            d[name] = _stats(fc[m], ospd[m])
        mw = m & ~np.isnan(swn)
        if mw.any():
            d["windninja"] = _stats(swn[mw], ospd[mw])
        mg = m & ~np.isnan(gest)
        if mg.any():  # gap-flow indicator alone, and as a floor under the 10 m wind
            d["gap"] = _stats(gest[mg], ospd[mg])
            d["gap_max"] = _stats(np.fmax(s10[mg], gest[mg]), ospd[mg])
        g = m & ~np.isnan(fg) & ~np.isnan(ogust)
        if g.any():
            d["gust"] = _stats(fg[g] * 3.6, ogust[g])
        dm = m & ~np.isnan(odir) & (ospd >= MIN_DIR_KMH)
        if dm.any():
            d["dir_mae"] = round(float(np.abs((fdir[dm] - odir[dm] + 180) % 360 - 180).mean()))
            d["dir_n"] = int(dm.sum())
        return d

    mm = np.ones(n, bool)
    by_lead = {f"{a}-{b}": block((lead >= a) & (lead < b))
               for a, b in LEAD_BUCKETS if ((lead >= a) & (lead < b)).any()}
    by_station = {}
    for sid in sorted(set(station)):
        ms = station == sid
        d = block(ms)
        h = hgt[ms]
        if not np.isnan(h).all() and not np.isnan(elev[ms][0]):
            d["elev_minus_model_ground"] = round(float(elev[ms][0] - np.nanmean(h)))
        by_station[sid] = d
    return {"all": block(mm), "by_lead": by_lead, "by_station": by_station}


def scores(days: float = 30, conn: sqlite3.Connection | None = None) -> dict:
    """Speed errors (km/h) for 10 m, 700 hPa and blended wind, gust, and direction, per model x
    lead bucket (all stations) and per model x station (all leads). Model by model, and the QC flags
    streamed (0.37.1), so memory stays at one model's pairs however long the archive."""
    own = conn is None
    conn = conn or connect()
    out = {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "days": days,
           "units": "km/h; bias = forecast - observed; dir_mae in degrees for obs >= 10 km/h",
           "lead_buckets": [list(b) for b in LEAD_BUCKETS], "models": {}}
    try:
        since = int(time.time() - days * 86400)
        models = sorted(r[0] for r in conn.execute("SELECT DISTINCT model FROM fc WHERE run >= ?", (since,)))
        if not models:
            return out
        fl = qc.flags(iter_hourly_pairs(conn, since))
        tabs = wn_tables()
        for mk in models:
            cols = pairs(conn, since, mk, fl=fl)
            if cols:
                out["models"][mk] = _model_scores(mk, cols, tabs)
            del cols
    finally:
        if own:
            conn.close()
    return out


def publish(days: float = 30):
    """Write DATA/verify/skill.json for the browser (aggregates only)."""
    s = scores(days)
    write_json(DATA / "verify" / "skill.json", s)
    return {m: v["all"]["blend"]["n"] for m, v in s["models"].items()}


def report(days: float = 30) -> str:
    s = scores(days)
    lines = [f"Verification, last {days:g} days ({s['units']})"]
    if not s["models"]:
        return lines[0] + "\n  no forecast/observation pairs yet"
    lines.append(f"{'model':8} {'lead h':8} {'n':>6} | {'MAE 10m':>8} {'MAE 700':>8} {'MAE blend':>9} "
                 f"{'bias blend':>10} {'MAE WN':>7} {'MAE gap':>7} | {'gust MAE':>8} {'gust bias':>9} | {'dir MAE':>7}")
    for mk, v in s["models"].items():
        for lk, d in [("all", v["all"]), *v["by_lead"].items()]:
            g = d.get("gust", {})
            lines.append(f"{mk:8} {lk:8} {d['blend']['n']:>6} | {d['10m']['mae']:>8} {d['700']['mae']:>8} "
                         f"{d['blend']['mae']:>9} {d['blend']['bias']:>10} {d.get('windninja', {}).get('mae', '-'):>7} {d.get('gap', {}).get('mae', '-'):>7} | {g.get('mae', '-'):>8} "
                         f"{g.get('bias', '-'):>9} | {d.get('dir_mae', '-'):>7}")
    return "\n".join(lines)
