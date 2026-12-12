"""Scoring: does a learned correction from terrain + land cover cut windy-hour error at places with no station?

  python score.py spike                reproduce the 45-day evidence table from spike_v.sqlite
  python score.py hist LEAD [--scheme weeks|winter|both] [--train open|all|both] [--stride N]   LEAD = short | prev1 | mixed
  python score.py gate [--split-test] [--stride N]   B3's gate: whole winter held out both ways x hidden blocks, all stations, per station

Method (the spike's, nothing tuned on test folds; hyper-parameters are the spike's):
  * hidden = the station's ~100 km block (1.0 deg lat x 1.5 deg lng, 5 random groups, seed 0) AND the week (4 groups of whole
    weeks) are both unseen. Scheme "winter": train on the other winters and other blocks, test on one held-out winter and block.
  * windy = observed or HRDPS >= 20 km/h. Two scores are always printed and labelled:
      per station (HEADLINE): each station's mean absolute error over its own windy hours, then the mean over stations (one vote each);
      pooled: windy hours of all stations, each hour weighted 1/(the station's hours), i.e. the spike's table; long-record, windy
              stations count for more of it. Plan evidence rows before 2026-12-12 were pooled.
  * baseline = the global HRDPS fit chosen on training folds; learned variants = gradient boosting on its residual.
  * intervals: bootstrap over ~100 km BLOCKS (stations in a block move together), 1000 draws, both vs the fit and GIS vs no-GIS,
    plus the share of blocks and stations that get worse, and breakdowns by region, elevation band and tree cover.
  * history uses the DEM elevation of the site (a pin has no listed elevation); the spike path keeps the listed one to reproduce.
"""
from __future__ import annotations

import sys
import time

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor as H

from common import DATA_DIR

K = 3.6
MIN_ROWS_ALL = 72
AZ = np.arange(0, 360, 10)
SMALL = ["elev", "hrdps_dz", "tpi300", "tpi600", "tpi2500", "tpi10000", "sd600", "sd2500", "sd10000", "pct1200", "pct5000", "hmeann",
         "hmeanm", "hmeanf", "up10m", "up10f", "dn10f", "cr10f", "up7f", "dn7f", "cr7f", "sl10"]
TERRAIN_T = ["elev"] + [f"{a}{q}" for a in ("tpi", "sd", "pct") for q in (300, 600, 1200, 2500, 5000, 10000, 20000)]


def sp(u, v):
    return np.hypot(u, v) * K


class Data:
    """d (pairs frame) -> arrays, features, folds. Port of the spike's base.py / exp2.py."""

    def __init__(self, d: pd.DataFrame, M: list[str], drop: tuple = (), filt: bool = True, use_dem: bool = False):
        if use_dem and "dem" in d:   # as a pin would: elevation from the DEM, the listed height only where there is no DEM
            d = d.assign(elev=d.dem.where(d.dem.notna(), d.elev))
        if filt:   # the spike's base.py: impossible means and one named garbage station
            d = d[(d.spd <= 200) & ~((d.ogust.notna()) & (d.spd > d.ogust * 1.1 + 2)) & ~d.station.isin(drop)]
        self.d = d = d.sort_values(["station", "t"]).reset_index(drop=True)
        self.M = M
        self.o = d.spd.values
        F = pd.DataFrame(index=d.index)
        for m in M:
            F[m + "_s10"] = sp(d[m + "_u10"], d[m + "_v10"]); F[m + "_s7"] = sp(d[m + "_u7"], d[m + "_v7"])
            F[m + "_g"] = d[m + "_gust"] * K if d[m + "_gust"].median() < 12 else d[m + "_gust"]
            F[m + "_lr"] = d[m + "_t2"] - d[m + "_t7"]
            g = d.get("ground_" + m)
            F[m + "_dz"] = d.elev - g if g is not None else np.nan
        F["hrdps_t2"] = d.hrdps_t2
        s10 = [m + "_s10" for m in M]
        F["spread"] = F[s10].std(axis=1); F["mean10"] = F[s10].mean(axis=1); F["mean7"] = F[[m + "_s7" for m in M]].mean(axis=1)
        hr = (d.t / 3600 + d.lng / 15) % 24
        F["hs"] = np.sin(hr * np.pi / 12); F["hc"] = np.cos(hr * np.pi / 12)
        self.nwp = list(F.columns)
        for c in TERRAIN_T:
            F[c] = d[c]
        n = len(M)
        for lv in ("10", "7"):
            U = sum(d[m + "_u" + lv] for m in M) / n; V = sum(d[m + "_v" + lv] for m in M) / n
            fr = (np.degrees(np.arctan2(-U, -V)) % 360).values
            for l in "nmfx":
                A = d[[f"hz_{l}_{a}" for a in AZ]].values
                i = np.arange(len(d)); k = (np.rint(fr / 10).astype(int)) % 36
                up = np.mean([A[i, (k + j) % 36] for j in (-2, -1, 0, 1, 2)], axis=0)
                dn = np.mean([A[i, (k + 18 + j) % 36] for j in (-2, -1, 0, 1, 2)], axis=0)
                F[f"up{lv}{l}"] = up; F[f"dn{lv}{l}"] = dn; F[f"cr{lv}{l}"] = (A[i, (k + 9) % 36] + A[i, (k + 27) % 36]) / 2
            r = np.radians(fr); F["sl" + lv] = -(d.dzdx * np.sin(r) + d.dzdy * np.cos(r))
        for l in "nmfx":
            F["hmean" + l] = d[[f"hz_{l}_{a}" for a in AZ]].mean(axis=1)
        self.F = F
        self.small = [c for c in SMALL if c in F.columns]
        self.one = [c for c in self.nwp if c.startswith("hrdps")] + ["hs", "hc"]
        # ~100 km blocks, shuffled into 5 groups; whole weeks into 4 groups
        blk = np.floor(d.lat / 1.0).astype(int).astype(str) + "_" + np.floor(d.lng / 1.5).astype(int).astype(str)
        ub = sorted(blk.unique()); rng = np.random.RandomState(0); rng.shuffle(ub)
        self.G = blk.map({b: i % 5 for i, b in enumerate(ub)}).values
        self.blk = blk.values
        si = d.groupby("station").first()
        self.sinfo = pd.DataFrame({"blk": si.apply(lambda r: f"{int(np.floor(r.lat))}_{int(np.floor(r.lng / 1.5))}", axis=1), "lat": si.lat, "lng": si.lng,
                                   "elev": si.elev, "tree500": si["tree500"] if "tree500" in si else np.nan, "open": si.open})
        self.W = ((d.t - d.t.min()) // (7 * 86400)).values % 4
        self.n = d.groupby("station").t.transform("size").values
        self.wt = 1 / self.n
        self.op = d.open.values
        self.alls = self.n >= MIN_ROWS_ALL   # as the spike: every station with enough hours, not just the open ones
        self.raw10 = F.hrdps_s10.values
        k = np.clip((d.elev - 1600) / 1000, 0, 1); k = k * k * (3 - 2 * k)
        self.raw = sp(d.hrdps_u10 + k * (d.hrdps_u7 - d.hrdps_u10), d.hrdps_v10 + k * (d.hrdps_v7 - d.hrdps_v10)).values
        self.windy = (self.o >= 20) | (self.raw >= 20) | (self.raw10 >= 20)
        self.el = d.elev.values
        self.st = d.station.values
        self.arr = {m + x: d[m + x].values for m in M for x in ("_u10", "_v10", "_u7", "_v7")}
        # land cover: upwind-sector tree and water share + rings; canopy height rings
        U_, V_ = d.hrdps_u10.values, d.hrdps_v10.values
        fr = np.degrees(np.arctan2(-U_, -V_)) % 360; kk = np.rint(fr / 45).astype(int) % 8; i = np.arange(len(d))
        L = pd.DataFrame(index=d.index)
        for c in d.columns:
            if c[:4] in ("tree", "wate", "open") and c[-1].isdigit() and "sec" not in c:
                L[c] = d[c]
        if "tsec0" in d:
            L["tup"] = d[[f"tsec{j}" for j in range(8)]].values[i, kk]; L["wup"] = d[[f"wsec{j}" for j in range(8)]].values[i, kk]
        self.lc = L
        self.chm = d[[c for c in d.columns if c.startswith("chm_")]]

    # -- the global fit, parameters chosen on the training rows only
    def fitg(self, m, tr):
        a = self.arr; u, v, u7, v7 = (a[m + x][tr] for x in ("_u10", "_v10", "_u7", "_v7"))
        e, y, w = self.el[tr], self.o[tr], self.wt[tr]; best = None
        for lo in range(1000, 2401, 400):
            for hi in range(lo + 800, 4001, 600):
                for wm in (.2, .4, .6, .8, 1.):
                    q = smooth(e, lo, hi, wm); s = np.maximum(sp(u + q * (u7 - u), v + q * (v7 - v)), .1)
                    al = wmed(y / s, w * s); L = np.sum(w * abs(al * s - y))
                    if best is None or L < best[0]:
                        best = (L, lo, hi, wm, al)
        return best[1:]

    def preg(self, m, p, te):
        a = self.arr; u, v, u7, v7 = (a[m + x][te] for x in ("_u10", "_v10", "_u7", "_v7"))
        q = smooth(self.el[te], *p[:3]); return p[3] * sp(u + q * (u7 - u), v + q * (v7 - v))


def wmed(x, w):
    i = np.argsort(x); c = np.cumsum(w[i]); return x[i][np.searchsorted(c, c[-1] / 2)]


def smooth(e, lo, hi, wm):
    k = np.clip((e - lo) / (hi - lo), 0, 1); return wm * k * k * (3 - 2 * k)


def gbm(X, y, w, Xt, leaf=300, it=250, nl=15):
    return H(loss="absolute_error", max_iter=it, learning_rate=.05, max_leaf_nodes=nl, min_samples_leaf=leaf, l2_regularization=5,
             max_features=.3, random_state=0).fit(X, y, sample_weight=w * 1000).predict(Xt)


def variants(D: Data, have_lc: bool, have_chm: bool) -> dict:
    """name -> (feature columns of D.F, extra matrix or None, terrain?)  The models list decides 'HRDPS-only' vs 'all models'."""
    nm = f"{len(D.M)} models"
    v = {"GBM hrdps-only, no GIS": (D.one, None, False),
         f"GBM {nm}, no GIS": (D.nwp, None, False),
         "GBM hrdps-only + terrain": (D.one + D.small, None, True),
         f"GBM {nm} + terrain": (D.nwp + D.small, None, True)}
    if have_lc:
        v["GBM hrdps-only + terrain + land cover"] = (D.one + D.small, D.lc.values, True)
        v[f"GBM {nm} + terrain + land cover"] = (D.nwp + D.small, D.lc.values, True)
    if have_chm:
        v[f"GBM {nm} + terrain + land cover + canopy"] = (D.nwp + D.small, np.c_[D.lc.values, D.chm.values], True)
    return v


def run_folds(D: Data, folds, train_sel, test_sel, have_lc, have_chm, stride: int = 1, keep: tuple | None = None) -> dict:
    """folds: iterable of (train_mask, test_mask) already combined with hidden blocks / weeks. Returns {name: prediction array}."""
    P: dict = {}
    V = variants(D, have_lc, have_chm)
    put = lambda n, te, x: P.setdefault(n, np.full(len(D.d), np.nan)).__setitem__(te, x)   # noqa: E731
    for k, (trm, tem) in enumerate(folds):
        tr = np.where(trm & train_sel)[0]; te = np.where(tem & test_sel)[0]
        if len(te) == 0 or len(tr) == 0:
            continue
        fp = {m: D.fitg(m, tr) for m in D.M}   # the global fit always sees every training row
        a = {m: D.preg(m, fp[m], tr) for m in D.M}; b = {m: D.preg(m, fp[m], te) for m in D.M}
        sub = np.arange(len(tr)) % stride == 0   # the boosting sees every stride-th training hour (neighbouring hours are near-duplicates)
        put("global HRDPS fit (baseline)", te, b["hrdps"])
        put(f"mean of {len(D.M)} fitted models", te, np.mean([b[m] for m in D.M], 0))
        for n, (cols, ex, terr) in V.items():
            if keep and n not in keep:
                continue
            A = D.F[cols].values
            if ex is not None:
                A = np.c_[A, ex]
            kw = dict(nl=8, it=300, leaf=800 // stride) if terr else dict(leaf=300 // stride)   # leaf in original-hour units
            put(n, te, np.maximum(b["hrdps"] + gbm(np.c_[A[tr], a["hrdps"]][sub], (D.o[tr] - a["hrdps"])[sub], D.wt[tr][sub] * stride,
                                                   np.c_[A[te], b["hrdps"]], **kw), 0))
        print(f"  fold {k + 1}/{len(folds)} train {len(tr)} test {len(te)}", flush=True)
    # oracle: each station's true fixed factor on the baseline (uses the test rows: an upper bound, not a method)
    base = P["global HRDPS fit (baseline)"]; orc = np.full(len(D.d), np.nan)
    idx = np.where(test_sel & ~np.isnan(base))[0]
    for s in np.unique(D.st[idx]):
        i = idx[D.st[idx] == s]; x = np.maximum(base[i], .1); orc[i] = wmed(D.o[i] / x, x) * x
    P["oracle: true fixed site factor"] = orc
    return P


def per_station(D: Data, P: dict, sel: np.ndarray):
    """(E, common): E[station, variant] = mean |error| over the station's windy hours, on rows every variant predicts."""
    common = sel.copy()
    for p in P.values():
        common &= ~np.isnan(p)
    m = common & D.windy
    E = pd.DataFrame({n: pd.Series(abs(p - D.o)[m]).groupby(D.st[m]).mean() for n, p in P.items()})
    return E, common


def block_ci(D: Data, ea: pd.Series, eb: pd.Series, draws: int = 1000, seed: int = 1):
    """Relative change (mean ea / mean eb - 1, %) per station with a bootstrap over ~100 km blocks, and shares worse."""
    df = pd.concat([ea, eb], axis=1, keys=["a", "b"]).dropna().join(D.sinfo.blk)
    g = df.groupby("blk").agg(sa=("a", "sum"), sb=("b", "sum"), n=("a", "size"))
    rel = (df.a.mean() / df.b.mean() - 1) * 100
    rng = np.random.RandomState(seed); idx = rng.randint(0, len(g), (draws, len(g)))
    bs = (g.sa.values[idx].sum(1) / g.sb.values[idx].sum(1) - 1) * 100
    return dict(rel=rel, lo=np.percentile(bs, 2.5), hi=np.percentile(bs, 97.5), n=len(df), blocks=len(g),
                worse_blocks=float((g.sa > g.sb).mean()), worse_stations=float((df.a > df.b).mean()))


def fmt(c):
    return (f"{c['rel']:+5.1f} % [{c['lo']:+5.1f}, {c['hi']:+5.1f}]  worse: {c['worse_blocks']:.0%} of {c['blocks']} blocks, "
            f"{c['worse_stations']:.0%} of {c['n']} stations")


def region(r):
    if r.lat >= 56: return "north (>= 56 N)"
    if r.lng > -120 + (60 - r.lat) * 0.55: return "Alberta"
    if r.lng < -122.5: return "BC coast"
    return "BC interior"


def breakdowns(D: Data, E: pd.DataFrame, gis: str, nog: str):
    S = D.sinfo.loc[E.index].copy()
    S["region"] = S.apply(region, axis=1)
    S["elev band (m)"] = pd.cut(S.elev, [-1e9, 800, 1500, 2200, 1e9], labels=["< 800", "800-1500", "1500-2200", "> 2200"]).astype(str)
    S["trees within 500 m"] = pd.cut(S.tree500, [-1, .1, .3, .6, 2], labels=["< 10 %", "10-30 %", "30-60 %", "> 60 %"]).astype(str)
    S["open station"] = np.where(S.open, "open", "not open")
    print(f"  breakdowns, {gis}  vs  {nog}  (per-station windy MAE, block interval)")
    out = {}
    for col in ("region", "elev band (m)", "trees within 500 m", "open station"):
        for k, idx in S.groupby(col).groups.items():
            if len(idx) < 8:
                continue
            c = block_ci(D, E.loc[idx, gis], E.loc[idx, nog]); out[(col, k)] = c
            print(f"    {col:20s} {k:16s} {fmt(c)}   ({E.loc[idx, nog].mean():.2f} -> {E.loc[idx, gis].mean():.2f})")
    return out


def pairs_of(P: dict):
    out = []
    for n in P:
        if " + terrain" in n:
            nog = n.split(" + ")[0] + ", no GIS"
            if nog in P:
                out.append((n, nog))
    return out


def report(D: Data, P: dict, base_sel: np.ndarray, ref="global HRDPS fit (baseline)", title="", detail=True):
    E, common = per_station(D, P, base_sel)
    w = common & D.windy
    mae = lambda p, m: np.sum(D.wt[m] * abs(p[m] - D.o[m])) / D.wt[m].sum()   # noqa: E731
    print(f"\n== {title}\n   stations scored: {len(E)}; windy MAE km/h. PER STATION = mean over stations of each one's own windy-hour MAE (headline); "
          f"POOLED = windy hours weighted 1/(station hours) (the spike's table)")
    print(f"{'variant':46s} {'PER STATION':>11s} {'vs fit':>7s} {'POOLED':>7s} {'vs fit':>7s}   vs the fit: change per station [95 % interval over ~100 km blocks]; share worse")
    e0, p0 = E[ref].mean(), mae(P[ref], w)
    out = []
    for n, p in P.items():
        ps, pl = E[n].mean(), mae(p, w)
        ci = "" if n == ref else fmt(block_ci(D, E[n], E[ref]))
        print(f"{n:46s} {ps:11.2f} {'' if n == ref else format((ps / e0 - 1) * 100, '+6.1f') + '%':>7s} {pl:7.2f} {'' if n == ref else format((pl / p0 - 1) * 100, '+6.1f') + '%':>7s}   {ci}")
        out.append((n, ps, pl))
    if detail:
        print("  GIS vs the same model without GIS (per station, block interval):")
        for g, nog in pairs_of(P):
            print(f"    {g:46s} {fmt(block_ci(D, E[g], E[nog]))}")
        prs = pairs_of(P)
        if prs:
            breakdowns(D, E, *prs[-1] if "canopy" not in prs[-1][0] else prs[-2])
    return out


SPIKE_REF = {  # the plan's Evidence table (km/h windy MAE, 152 open stations unless noted)
    "global HRDPS fit (baseline)": 10.90, "mean of 4 fitted models": 11.48, "GBM 4 models, no GIS": 11.01,
    "GBM 4 models + terrain": 10.52, "GBM 4 models + terrain + land cover": 10.14, "oracle: true fixed site factor": 7.43}


def folds_weeks(D: Data):
    return [((D.G != g) & (D.W != f), (D.G == g) & (D.W == f)) for g in range(5) for f in range(4)]


def folds_winter(D: Data):
    w = D.d.winter.values
    return [((D.G != g) & (w != x), (D.G == g) & (w == x)) for x in sorted(set(w)) for g in range(5)]


FOREST = 0.6   # share of trees within 500 m


def opt(name, default):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


def load_hist(lead, split_test=False):
    d = pd.read_parquet(DATA_DIR / f"pairs_hist_{lead}.parquet")
    if split_test:   # plumbing test only: one winter cut in two by date; says nothing about two winters
        d = d.assign(winter=np.where(d.t < pd.Timestamp("2026-01-15", tz="UTC").timestamp(), "A (test split)", "B (test split)"))
    M = [m for m in ("hrdps", "ecmwf") if f"{m}_u10" in d]
    return Data(d, M, use_dem=True)


def gate():
    """B3's gate (plan 2026-12-11-accuracy.md): train on one winter, score the other, both ways, hidden ~100 km blocks, HRDPS day-ahead,
    ALL stations, one vote per station. Passes when, for the HRDPS-only learned model (terrain + land cover) vs the same model without GIS:
      (1) per-station windy MAE at least 5 % lower with the 95 % block interval entirely below zero,
      (2) open stations not worse, (3) no tree-cover class clearly worse (class interval entirely above zero),
      (4) it also beats the app's real fit (with 700 hPa) at short lead (needs the short-lead history).
    A forest switch-off (no-GIS prediction where > 60 % trees within 500 m) is decided on the TRAINING winter(s) only, by the
    hidden-block CV inside them, never on the test winter."""
    stride = int(opt("--stride", 8)); split = "--split-test" in sys.argv
    D = load_hist("prev1", split)
    winters = sorted(set(D.d.winter))
    print(f"gate on day-ahead HRDPS (prev1): {len(D.d)} rows, {D.d.station.nunique()} stations, winters {winters}" + ("   [SPLIT TEST: plumbing only]" if split else ""))
    if len(winters) < 2:
        print("needs two winters of day-ahead history; run om.py (first the three gate slices) then build_pairs.py hist prev1"); return
    lc = D.lc.shape[1] > 0; chm = False
    cnt = D.d.groupby("winter").station.nunique(); days = D.d.groupby("winter").t.agg(lambda t: (t.max() - t.min()) / 86400)
    print("  coverage:", {w: f"{cnt[w]} stations, {days[w]:.0f} days" for w in winters})
    incomplete = cnt.min() < 0.8 * cnt.max() or days.min() < 0.8 * days.max()
    if incomplete:
        print("  WARNING: the winters differ in stations or length (downloads unfinished): the result below is PRELIMINARY, not the gate")
    G_, N_ = "GBM hrdps-only + terrain + land cover", "GBM hrdps-only, no GIS"
    KEEP = (G_, N_)
    forest = (D.d.tree500.values > FOREST)
    wv = D.d.winter.values
    # 1. verdict per winter, from hidden-block CV inside that winter alone
    worse = {}
    for w in winters:
        P = run_folds(D, [(a & (wv == w), b & (wv == w)) for a, b in folds_weeks(D)], D.alls, D.alls, lc, chm, stride, KEEP)
        E, _ = per_station(D, P, D.alls & (wv == w))
        fs = D.sinfo.loc[E.index].tree500 > FOREST
        c = block_ci(D, E.loc[fs, G_], E.loc[fs, N_])
        worse[w] = c["rel"] > 0
        print(f"  training-winter check {w}: forest stations ({fs.sum()}) GIS vs no GIS {fmt(c)}  -> switch off in forest: {worse[w]}")
    # 2. held-out winter x hidden blocks (each winter is the test winter once = both ways when there are two)
    P = run_folds(D, folds_winter(D), D.alls, D.alls, lc, chm, stride, KEEP)
    print("\nheld-out winters (train on the others, blocks hidden), ALL stations")
    report(D, P, D.alls, title="held-out winter x hidden blocks, ALL stations")
    # 3. switch-off decided on the training winters only
    P2 = {k: v.copy() for k, v in P.items()}
    for x in winters:
        if any(worse[w] for w in winters if w != x):
            r = (wv == x) & forest
            P2[G_][r] = P2[N_][r]
    sw = any(worse.values())
    pg = P2 if sw else P
    E, common = per_station(D, pg, D.alls)
    allc = block_ci(D, E[G_], E[N_]); S = D.sinfo.loc[E.index]
    opn = block_ci(D, E.loc[S.open, G_], E.loc[S.open, N_])
    cls = {}
    for k, idx in S.groupby(pd.cut(S.tree500, [-1, .1, .3, .6, 2], labels=["< 10 %", "10-30 %", "30-60 %", "> 60 %"]), observed=True).groups.items():
        if len(idx) >= 8:
            cls[k] = block_ci(D, E.loc[idx, G_], E.loc[idx, N_])
    print(f"\nGATE ({'with forest switch-off chosen on the training winter' if sw else 'no forest switch-off was indicated by the training winters'})")
    c1 = allc["rel"] <= -5 and allc["hi"] < 0
    c2 = opn["rel"] <= 0
    c3 = not any(c["lo"] > 0 for c in cls.values())
    print(f"  (1) all stations, GIS vs no-GIS: {fmt(allc)}   need <= -5 % and interval below 0: {'PASS' if c1 else 'FAIL'}")
    print(f"  (2) open stations: {fmt(opn)}   need not worse: {'PASS' if c2 else 'FAIL'}")
    for k, c in cls.items():
        print(f"      trees {k}: {fmt(c)}")
    print(f"  (3) no tree-cover class clearly worse: {'PASS' if c3 else 'FAIL'}")
    try:
        short_check(stride, split)
    except FileNotFoundError:
        print("  (4) beats the app's real fit at short lead: NOT RUN (no pairs_hist_short.parquet; needs the short-lead slices)")
    print("  verdict so far:", ("PRELIMINARY " if incomplete else "") + ("PASS (1-3; (4) pending)" if c1 and c2 and c3 else "FAIL / not shown"))


def short_check(stride, split):
    D = load_hist("short", split)
    winters = sorted(set(D.d.winter))
    if len(winters) < 2:
        print("  (4) beats the app's real fit at short lead: NOT RUN (short-lead history has one winter)"); return
    lc = D.lc.shape[1] > 0
    P = run_folds(D, folds_winter(D), D.alls, D.alls, lc, False, stride, ("GBM hrdps-only + terrain + land cover",))
    E, _ = per_station(D, P, D.alls)
    g = "GBM hrdps-only + terrain + land cover"; f = "global HRDPS fit (baseline)"
    c = block_ci(D, E[g], E[f])
    print(f"  (4) short lead, learned GIS vs the app's fit (with 700 hPa): {fmt(c)}   need interval below 0: {'PASS' if c['hi'] < 0 else 'FAIL'}")


def main():
    mode = sys.argv[1]
    t0 = time.time()
    if mode == "spike":
        import build_pairs as bp
        # row 1: the app's QC before sensor limits (no upper limit, Kindakun Rocks reads 24,660 km/h)
        raw = bp.cached("pairs_spike_raw.parquet", lambda: bp.spike(raw_qc=True))
        Dr = Data(raw, bp.MODELS_SPIKE, filt=False)
        Pr = run_folds_fit_only(Dr)
        print("row 1  global HRDPS fit, data as the app used it (no upper limit): windy MAE %.2f   [plan: 13.02]" % Pr)
        d = bp.cached("pairs_spike.parquet", bp.spike)
        D = Data(d, bp.MODELS_SPIKE, drop=("eccc-WQS",))
        lc = D.lc.shape[1] > 0
        which = sys.argv[sys.argv.index("--train") + 1] if "--train" in sys.argv else "both"
        for tn, trn in [x for x in (("train on OPEN stations, score OPEN", D.op), ("train on ALL stations, score ALL", D.alls))
                        if which in ("both", x[0].split()[2].strip(",").lower())]:
            P = run_folds(D, folds_weeks(D), trn, trn, lc, False)
            out = report(D, P, trn, title=tn)
            if trn is D.op:
                print("\n  reproduction check (plan Evidence vs here, windy MAE):")
                for n, ps, pl in out:
                    if n in SPIKE_REF:
                        print(f"    {n:42s} plan (pooled) {SPIKE_REF[n]:6.2f}  here pooled {pl:6.2f}  diff {pl - SPIKE_REF[n]:+.2f}   (per station {ps:.2f})")
            else:
                print("  plan: all stations 11.66 -> 9.90 (fit -> terrain + land cover)")
        # stations of the plan's variants are named "GBM 4 models ..." here too
    elif mode == "gate":
        gate()
    else:
        import build_pairs as bp
        lead = sys.argv[2]; scheme = sys.argv[sys.argv.index("--scheme") + 1] if "--scheme" in sys.argv else "both"
        d = pd.read_parquet(DATA_DIR / f"pairs_hist_{lead}.parquet")
        if "--winter" in sys.argv:
            d = d[d.winter == opt("--winter", "")]
        M = [m for m in ("hrdps", "ecmwf") if f"{m}_u10" in d]
        D = Data(d, M, use_dem=True)
        lc = D.lc.shape[1] > 0; chm = D.chm.shape[1] > 0
        print(f"history lead={lead}: {len(D.d)} rows, {D.d.station.nunique()} stations, winters {sorted(set(D.d.winter))}, models {M}")
        stride = int(sys.argv[sys.argv.index("--stride") + 1]) if "--stride" in sys.argv else 8
        which = sys.argv[sys.argv.index("--train") + 1] if "--train" in sys.argv else "open"
        sets = [x for x in (("train on OPEN, score OPEN", D.op), ("train on ALL, score ALL", D.alls)) if which in ("both", x[0].split()[2].strip(",").lower())]
        for tn, trn in sets:
            if scheme in ("weeks", "both"):
                P = run_folds(D, folds_weeks(D), trn, trn, lc, chm, stride); report(D, P, trn, title=f"{lead}: whole weeks x 100 km blocks hidden; {tn}")
            if scheme in ("winter", "both") and D.d.winter.nunique() >= 2:
                P = run_folds(D, folds_winter(D), trn, trn, lc, chm, stride); report(D, P, trn, title=f"{lead}: whole WINTER held out x 100 km blocks hidden; {tn}")
    print(f"\n[{time.time() - t0:.0f} s]")


def run_folds_fit_only(D: Data) -> float:
    P = np.full(len(D.d), np.nan)
    for trm, tem in folds_weeks(D):
        tr = np.where(trm & D.op)[0]; te = np.where(tem & D.op)[0]
        if len(te):
            P[te] = D.preg("hrdps", D.fitg("hrdps", tr), te)
    a = D.op & ~np.isnan(P) & D.windy
    return np.sum(D.wt[a] * abs(P[a] - D.o[a])) / D.wt[a].sum()


if __name__ == "__main__":
    main()
