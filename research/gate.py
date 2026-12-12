"""B3's gate, as written in the plan's B3 block (clarified 2026-12-12). No options: the winters, the stride and the rules are fixed.

Train on one winter, score the other, both ways, hidden ~100 km blocks, HRDPS day-ahead (previous_day1), one vote per station.
Main result = stations present in BOTH winters, one vote each (every station with a windy hour votes); all stations are shown beside it;
a 24-windy-hour minimum is a sensitivity only. Learned model = HRDPS-only, terrain + land cover; compared with the same model without GIS.
PASS needs ALL of:
  1  each direction: windy MAE (per station) change < 0 with the 95 % block interval entirely below zero; and the plain average of
     the two directions at least 5 % lower
  2  open stations not worse (each direction, point estimate <= 0)
  3  no tree-cover class clearly worse (class interval entirely above zero, in either direction); > 60 % trees = the forest switch-off line,
     which came from winter 2025-26 and is chosen for each test winter from the TRAINING winter only
  3b no elevation band clearly worse (same rule); 1500-2200 m is printed on its own line
  4  it also beats the app's real fit (with 700 hPa, short lead): each direction's interval below zero, forest switch-off applied.
A failed or missing check 4 means NOT PASSED. The verdict is printed only when every task of the four day-ahead slices is done and the
pairs file is newer than the downloads; otherwise nothing is scored.
"""
from __future__ import annotations

import sqlite3
from datetime import datetime
from types import SimpleNamespace

import numpy as np
import pandas as pd

import score
from common import DATA_DIR

WINTERS = ("2024-25", "2025-26")
STRIDE = 7
FOREST = 0.6
MIN_WINDY_HOURS = 24   # sensitivity only
G_, N_, F_ = "GBM hrdps-only + terrain + land cover", "GBM hrdps-only, no GIS", "global HRDPS fit (baseline)"
TREE_CLASSES = ([-1, .1, .3, .6, 2], ["< 10 %", "10-30 %", "30-60 %", "> 60 %"])
ELEV_BANDS = ([-1e9, 800, 1500, 2200, 1e9], ["< 800 m", "800-1500 m", "1500-2200 m", "> 2200 m"])
MIN_CLASS = 8   # stations; a smaller class is shown, not judged


# ------------------------------------------------------------------ completeness
def day_ahead_slices():
    import om
    return [sl for sl in om.SLICES if sl[0] == "hrdps" and sl[1] == "prev1" and sl[2] in WINTERS]


def short_slices():
    import om
    return [sl for sl in om.SLICES if sl[0] == "hrdps" and sl[1] == "short" and sl[2] in WINTERS]


def completeness(slices, pairs_path, c=None):
    """[] when every task of the slices is done and the pairs file is newer than the downloads; else the reasons."""
    import om
    c = c or om.db()
    why, last = [], 0.0
    for sl in slices:
        n, ts = c.execute("select count(*), max(ts) from task where slice=?", (om.name(sl),)).fetchone()
        n_all = len(om.tasks(c, sl))
        if n < n_all:
            why.append(f"{om.name(sl)}: {n}/{n_all} tasks")
        if ts:
            last = max(last, datetime.fromisoformat(ts).timestamp())
    if not pairs_path.exists():
        why.append(f"{pairs_path.name} missing")
    elif pairs_path.stat().st_mtime < last:
        why.append(f"{pairs_path.name} is older than the downloads (run build_pairs.py)")
    return why


# ------------------------------------------------------------------ the pure decision (tested with synthetic tables)
def station_ci(info, ea, eb):
    return score.block_ci(SimpleNamespace(sinfo=info), ea, eb)


def judge_classes(info, df, col, edges, labels, direction, out):
    """Per-class change of df.gis vs df.no; returns list of (class, ci, clearly_worse)."""
    res = []
    cls = pd.cut(info.loc[df.index, col], edges, labels=labels)
    for k in labels:
        idx = df.index[(cls == k).values]
        if len(idx) < MIN_CLASS:
            res.append((k, None, False)); out(f"      {direction}  {k:12s} {len(idx)} stations: too few to judge"); continue
        c = station_ci(info, df.loc[idx, "gis"], df.loc[idx, "no"])
        worse = c["lo"] > 0
        res.append((k, c, worse)); out(f"      {direction}  {k:12s} {score.fmt(c)}   {'CLEARLY WORSE' if worse else 'ok'}")
    return res


def decide(E, info, short=None, out=print):
    """E: {test winter: DataFrame(index station; fit, no, gis, nwindy)} with the final (switch-off applied) predictions.
    info: DataFrame(index station; blk, tree500, elev, open, both). short: same for short lead (columns fit, gis) or None.
    Returns (passed: bool, failures: list[str])."""
    fails = []
    winters = list(E)
    both = info.index[info.both]
    out(f"stations: {int(info.both.sum())} present in both winters (the main result), {int((~info.both).sum())} in one only; all {len(info)} shown beside")
    rel_main, rel_all = {}, {}
    for x in winters:
        df = E[x]; m = df.loc[df.index.isin(both)]
        c = station_ci(info, m.gis, m.no); rel_main[x] = c
        ca = station_ci(info, df.gis, df.no)
        cs = station_ci(info, m.loc[m.nwindy >= MIN_WINDY_HOURS].gis, m.loc[m.nwindy >= MIN_WINDY_HOURS].no)
        out(f"  test winter {x} (trained on the other)")
        out(f"    MAIN  both-winter stations, GIS vs no GIS: {score.fmt(c)}")
        out(f"    all stations beside it:                    {score.fmt(ca)}")
        out(f"    sensitivity, >= {MIN_WINDY_HOURS} windy hours:           {score.fmt(cs)}")
        if not c["hi"] < 0:
            fails.append(f"1: {x} interval not below zero")
    avg = float(np.mean([rel_main[x]["rel"] for x in winters]))
    out(f"  plain average of the directions: {avg:+.1f} %   (need <= -5.0)")
    if avg > -5.0:
        fails.append("1: average of the two directions is not 5 % lower")
    for x in winters:
        df = E[x]; m = df.loc[df.index.isin(both)]
        o = m.loc[info.loc[m.index, "open"].values]
        if len(o) >= 1:
            c = station_ci(info, o.gis, o.no)
            out(f"  open stations, {x}: {score.fmt(c)}   {'ok' if c['rel'] <= 0 else 'WORSE'}")
            if c["rel"] > 0:
                fails.append(f"2: open stations worse in {x}")
    out("  tree-cover classes (after the forest switch-off):")
    for x in winters:
        df = E[x]; m = df.loc[df.index.isin(both)]
        for k, c, w in judge_classes(info, m, "tree500", *TREE_CLASSES, x, out):
            if w:
                fails.append(f"3: trees {k} clearly worse in {x}")
    out("  elevation bands (after the forest switch-off), 1500-2200 m on its own line:")
    for x in winters:
        df = E[x]; m = df.loc[df.index.isin(both)]
        res = judge_classes(info, m, "elev", *ELEV_BANDS, x, out)
        for k, c, w in res:
            if w:
                fails.append(f"3b: elevation {k} clearly worse in {x}")
        k = [r for r in res if r[0] == "1500-2200 m"][0]
        out(f"    >> 1500-2200 m, test winter {x}: " + ("too few stations" if k[1] is None else score.fmt(k[1])))
    if short is None:
        fails.append("4: short-lead check missing")
        out("  4  beats the app's fit at short lead: NOT RUN")
    else:
        for x in short:
            df = short[x]; m = df.loc[df.index.isin(both)]
            c = station_ci(info, m.gis, m.fit)
            out(f"  4  short lead, {x}: learned GIS vs the app's fit (with 700 hPa): {score.fmt(c)}")
            if not c["hi"] < 0:
                fails.append(f"4: short lead {x} interval not below zero")
    passed = not fails
    out("VERDICT: " + ("PASSED" if passed else "NOT PASSED: " + "; ".join(fails)))
    return passed, fails


# ------------------------------------------------------------------ the models
def station_frame(D):
    S = D.sinfo.copy()
    w = D.d.groupby("station").winter.agg(lambda v: set(v))
    S["both"] = w.reindex(S.index).map(lambda s: set(WINTERS) <= s).fillna(False).astype(bool)
    return S


def predictions(D, lead_has_700=False):
    """-> ({test winter: DataFrame fit/no/gis/nwindy}, worse: {training winter: bool})."""
    lc = D.lc.shape[1] > 0
    wv = D.d.winter.values
    forest = D.d.tree500.values > FOREST
    keep = (G_, N_)
    worse = {}
    for w in WINTERS:   # the switch-off is decided inside each winter by its own hidden-block CV
        P = score.run_folds(D, [(a & (wv == w), b & (wv == w)) for a, b in score.folds_weeks(D)], D.alls, D.alls, lc, False, STRIDE, keep)
        E, _ = score.per_station(D, P, D.alls & (wv == w))
        fs = D.sinfo.loc[E.index].tree500 > FOREST
        worse[w] = bool(fs.sum() >= MIN_CLASS and score.block_ci(D, E.loc[fs, G_], E.loc[fs, N_])["rel"] > 0)
    P = score.run_folds(D, score.folds_winter(D), D.alls, D.alls, lc, False, STRIDE, keep)
    out = {}
    for x in WINTERS:
        train = [w for w in WINTERS if w != x]
        Px = {k: v.copy() for k, v in P.items()}
        if any(worse[w] for w in train):
            r = (wv == x) & forest
            Px[G_][r] = Px[N_][r]
        E, common = score.per_station(D, Px, D.alls & (wv == x))
        m = common & D.windy & (wv == x)
        nw = pd.Series(1, index=np.arange(m.sum())).groupby(D.st[m]).size()
        out[x] = pd.DataFrame({"fit": E[F_], "no": E[N_], "gis": E[G_], "nwindy": nw.reindex(E.index).fillna(0)})
    return out, worse


def short_predictions(D, worse):
    lc = D.lc.shape[1] > 0
    wv = D.d.winter.values
    forest = D.d.tree500.values > FOREST
    P = score.run_folds(D, score.folds_winter(D), D.alls, D.alls, lc, False, STRIDE, (G_, N_))
    out = {}
    for x in WINTERS:
        Px = {k: v.copy() for k, v in P.items()}
        if any(worse[w] for w in WINTERS if w != x):
            r = (wv == x) & forest
            Px[G_][r] = Px[N_][r]
        E, _ = score.per_station(D, Px, D.alls & (wv == x))
        out[x] = pd.DataFrame({"fit": E[F_], "gis": E[G_]})
    return out


def load(lead):
    d = pd.read_parquet(DATA_DIR / f"pairs_hist_{lead}.parquet")
    d = d[d.winter.isin(WINTERS)]
    M = [m for m in ("hrdps", "ecmwf") if f"{m}_u10" in d]
    return score.Data(d, M, use_dem=True, train_weights=True)


def main():
    why = completeness(day_ahead_slices(), DATA_DIR / "pairs_hist_prev1.parquet")
    if why:
        print("NOT FINAL: no verdict is printed (nothing scored).\n  " + "\n  ".join(why))
        return
    D = load("prev1")
    if set(D.d.winter) != set(WINTERS):
        print("NOT FINAL: the pairs file lacks a pinned winter", sorted(set(D.d.winter))); return
    print(f"gate: HRDPS day-ahead, winters {WINTERS}, stride {STRIDE}; forest line {FOREST:.0%} trees within 500 m came from winter 2025-26")
    E, worse = predictions(D)
    for w, v in worse.items():
        print(f"  training-winter forest check {w}: switch off in forest = {v}")
    info = station_frame(D)
    short = None
    sw = completeness(short_slices(), DATA_DIR / "pairs_hist_short.parquet")
    if sw:
        print("  short-lead data incomplete: " + "; ".join(sw))
    else:
        Ds = load("short")
        short = short_predictions(Ds, worse)
    decide(E, info, short)
