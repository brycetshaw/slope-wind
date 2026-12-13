"""Observation x forecast pairs with sensor QC and GIS features, one parquet per dataset.

  python build_pairs.py spike            the 45-day spike (spike_v.sqlite): same pairing as the spike's build.py
  python build_pairs.py hist LEAD        the winters in obs_hist.sqlite x fc_hist.sqlite;  LEAD = short | prev1 | mixed
        short  historical-forecast API (first hours of each run; has 700 hPa)
        prev1  previous-runs API _previous_day1: the true one-day lead; 10 m wind, gusts (HRDPS), 2 m temperature only
               (700 hPa is not offered there), so u7/v7 = the 10 m wind and t7/z7 are missing
        mixed  prev1 10 m wind + short-lead 700 hPa (the 700 hPa part is then NOT true lead)
Every observation goes through ingest/slopewind/qc.py (mean > 200, mean > gust*1.1+2, directions outside 0..360, stuck values,
feed codes such as -99999 via the 1000/9999/99999 markers, unreliable sensors dropped whole) plus the spike's base.py filters.
"""
from __future__ import annotations

import math
import sqlite3
import sys

import numpy as np
import pandas as pd

import gis
from common import DATA_DIR, FC_DB, HIST_DB, SPIKE_DB, load_qc

MODELS_SPIKE = ["hrdps", "rdps", "gdps", "ecmwf"]
FC_COLS = ["u10", "v10", "u7", "v7", "gust", "t2", "t7", "z7"]
KINDS_QC_ROW = 12


def uv(spd, frm):
    r = np.radians(frm)
    return -spd * np.sin(r), -spd * np.cos(r)


def cached(name, fn):
    p = DATA_DIR / name
    if p.exists():
        return pd.read_parquet(p)
    df = fn()
    df.to_parquet(p)
    return df


def run_qc(o: pd.DataFrame, rows: list, keep_new_rules: bool = True) -> pd.DataFrame:
    """o: hourly obs (station,t,spd,ogust,dir). rows: qc.flags rows. Returns o without flagged hours; slow readings -> 0."""
    qc = load_qc()
    fl = qc.flags(rows)
    if not keep_new_rules:   # the app as it was before B1: only dead / stuck runs
        fl = {s: [r for r in rs if r[2] in ("dead", "stuck at zero", "stuck value")] for s, rs in fl.items()}
        fl = {s: r for s, r in fl.items() if r}
    print("qc:", qc.summary(fl))
    bad = qc.mask(o.station.values, o.t.values, fl)
    o = o[~bad].copy()
    o.loc[o.spd < qc.ZERO_KMH, "spd"] = 0
    return o


def assemble(o: pd.DataFrame, fc: dict, ground: pd.DataFrame, st: pd.DataFrame, gisd: pd.DataFrame, open_rule: tuple,
             extra_filters: bool = True, models: list | None = None) -> pd.DataFrame:
    """o: station,t,spd,ogust,dir (after QC). fc: {model: station,t + FC_COLS}. ground: station x ground_<model>."""
    models = models or list(fc)
    w = None
    for m in models:
        x = fc[m].rename(columns={k: f"{m}_{k}" for k in FC_COLS})
        w = x if w is None else w.merge(x, on=["t", "station"])
    d = (o.merge(w, on=["station", "t"]).merge(st[["id", "name", "lat", "lng", "elev", "network"]], left_on="station", right_on="id")
         .merge(ground, on="station", how="left"))
    d = d[d.elev.notna() & d.hrdps_u10.notna()]
    if extra_filters:   # spike base.py: impossible means (the product's old QC had no upper limit), sensor with garbage
        d = d[(d.spd <= 200) & ~(d.ogust.notna() & (d.spd > d.ogust * 1.1 + 2))]
    d = d.merge(gisd, on="station")
    n = d.groupby("station").spd.agg(n="size", share=lambda v: (v >= 20).mean())
    op = n.index[(n.n >= open_rule[0]) & (n.share >= open_rule[1])]
    d["open"] = d.station.isin(op)
    print(len(d), "rows", d.station.nunique(), "stations, open", len(op))
    return d.sort_values(["station", "t"]).reset_index(drop=True)


def spike(raw_qc: bool = False) -> pd.DataFrame:
    """The 45-day set, mirroring spike/build.py. raw_qc=True: no upper limit (the app as the spike found it)."""
    c = sqlite3.connect(SPIKE_DB)
    st = pd.read_sql("select * from station", c)
    T0 = 1792972800   # 2026-10-26
    obs = pd.read_sql("select station,t,spd,dir,gust ogust from obs where spd is not null and t>=%d" % (T0 - 1800), c)
    obs["h"] = ((obs.t / 3600).round() * 3600).astype("int64")
    obs["d"] = (obs.t - obs.h).abs()
    obs = obs[obs.d <= 1800].sort_values("d").drop_duplicates(["station", "h"]).drop(columns=["t", "d"]).rename(columns={"h": "t"})
    fa = pd.read_sql("select model,t,station,u10,v10,u7,v7,gust,t2,t7,z7 from fc_arch", c)
    pairs = fa.merge(obs, on=["station", "t"])
    rows = [(r.model, r.station, r.t, -1, r.u10, r.v10, r.u7, r.v7, r.gust, r.spd, r.ogust, r.dir) for r in pairs.itertuples()]
    rows = [tuple(None if isinstance(x, float) and math.isnan(x) else x for x in r) for r in rows]
    o = obs[obs.t.isin(fa.t.unique())].copy()
    o = run_qc(o, rows, keep_new_rules=not raw_qc)
    fc = {m: fa[fa.model == m].drop(columns="model") for m in MODELS_SPIKE}
    hg = (pd.read_sql("select station,model,avg(hgt) g from fc where hgt is not null group by 1,2", c)
          .pivot(index="station", columns="model", values="g").add_prefix("ground_").reset_index())
    stn = st.rename(columns={})
    g = gis_for(stn[["id", "lat", "lng", "elev"]].rename(columns={"id": "station"}), "spike")
    return assemble(o, fc, hg, st, g, (72, 0.02), extra_filters=not raw_qc)


def gis_for(s: pd.DataFrame, tag: str) -> pd.DataFrame:
    t = cached(f"{tag}_terrain.parquet", lambda: gis.terrain(s))
    lc = cached(f"{tag}_lc.parquet", lambda: gis.landcover(s))
    out = t.merge(lc.drop(columns="err", errors="ignore"), on="station", how="left")
    return out


def hist(lead: str) -> pd.DataFrame:
    c = sqlite3.connect(HIST_DB)
    st = pd.read_sql("select id,name,lat,lng,elev,network from station", c)
    fcc = sqlite3.connect(FC_DB)
    obs = pd.read_sql("select station,t,spd,gust ogust,dir from obs where spd is not null", c)
    kinds = {"short": ("short", "short"), "prev1": ("prev1", "prev1"), "mixed": ("prev1", "short")}[lead]
    fc, gr = {}, {}
    for m in ("hrdps", "ecmwf"):
        a = pd.read_sql("select * from fc where kind=? and model=?", fcc, params=(kinds[0], m))
        if a.empty:
            continue
        u10, v10 = uv(a.ws10, a.wd10)
        f = pd.DataFrame({"station": a.station, "t": a.t, "u10": u10, "v10": v10, "gust": a.gust, "t2": a.t2})
        if kinds[0] == "prev1" and kinds[1] == "short":
            b = pd.read_sql("select station,t,ws7,wd7,t7,z7 from fc where kind='short' and model=?", fcc, params=(m,))
            u7, v7 = uv(b.ws7, b.wd7)
            b = pd.DataFrame({"station": b.station, "t": b.t, "u7": u7, "v7": v7, "t7": b.t7, "z7": b.z7})
            f = f.merge(b, on=["station", "t"], how="left")
        elif kinds[0] == "short":
            u7, v7 = uv(a.ws7, a.wd7)
            f["u7"], f["v7"], f["t7"], f["z7"] = u7, v7, a.t7, a.z7
        else:
            f["u7"], f["v7"], f["t7"], f["z7"] = f.u10, f.v10, np.nan, np.nan
        fc[m] = f[["station", "t"] + FC_COLS].dropna(subset=["u10"])
        gr[m] = pd.read_sql("select station,elev ground_" + m + " from ground where kind=? and model=?", fcc, params=(kinds[0], m))
    if "hrdps" not in fc:
        raise SystemExit("no HRDPS rows for lead=%s yet (python om.py status)" % lead)
    models = list(fc)
    ground = None
    for m in models:
        ground = gr[m] if ground is None else ground.merge(gr[m], on="station", how="outer")
    pairs = obs.merge(fc["hrdps"], on=["station", "t"])
    rows = [(("hrdps"), r.station, r.t, -1, r.u10, r.v10, r.u7, r.v7, r.gust, r.spd, r.ogust, r.dir) for r in pairs.itertuples()]
    rows = [tuple(None if isinstance(x, float) and math.isnan(x) else x for x in r) for r in rows]
    o = obs[obs.t.isin(pairs.t.unique())].copy()
    o = run_qc(o, rows)
    g = pd.read_parquet(DATA_DIR / "gis_terrain.parquet")
    for n in ("lc", "chm"):   # python gis.py all
        g = g.merge(pd.read_parquet(DATA_DIR / f"gis_{n}.parquet").drop(columns="err", errors="ignore"), on="station", how="left")
    d = assemble(o, fc, ground, st, g, (300, 0.02), models=models)
    d["winter"] = np.where(d.t >= pd.Timestamp("2025-08-01", tz="UTC").timestamp(), "2025-26",
                           np.where(d.t >= pd.Timestamp("2024-08-01", tz="UTC").timestamp(), "2024-25", "2023-24"))
    return d


if __name__ == "__main__":
    if sys.argv[1] == "spike":
        d = spike(raw_qc="--raw" in sys.argv)
        d.to_parquet(DATA_DIR / ("pairs_spike_raw.parquet" if "--raw" in sys.argv else "pairs_spike.parquet"))
    else:
        d = hist(sys.argv[2])
        d.to_parquet(DATA_DIR / f"pairs_hist_{sys.argv[2]}.parquet")
    print(d.shape)
