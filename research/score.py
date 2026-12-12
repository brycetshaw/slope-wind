"""Scoring: does a learned correction from terrain + land cover cut windy-hour error at places with no station?

  python score.py spike                reproduce the 45-day evidence table (plan 2026-12-11-accuracy.md) from spike_v.sqlite
  python score.py hist LEAD [--scheme weeks|winter|both]   the multi-winter history; LEAD = short | prev1 | mixed

Method (kept from the spike, nothing tuned on test folds; hyper-parameters are the spike's):
  * hidden = the station's ~100 km block (1.0 deg lat x 1.5 deg lng, 5 random groups, seed 0) AND the week (4 groups of whole
    weeks, week index mod 4) are both unseen: train on G != g and W != f, test on G == g and W == f.
    scheme "winter" (needs >= 2 winters): train on the other winters and the other blocks, test on one whole held-out winter.
  * windy = observed or HRDPS >= 20 km/h (HRDPS 10 m, or the 10 m/700 hPa blend). Stations weigh equally (weight 1/rows).
  * baseline = the global HRDPS fit: wind = scale * smoothstep blend of 10 m and 700 hPa by elevation, parameters chosen on the
    training folds only (the product's calib in miniature). Learned variants = gradient boosting on the residual of that fit.
  * variants: HRDPS-only features vs all models, with / without terrain, with / without 10 m land cover (and canopy height).
  * interval: bootstrap over stations (paired with the baseline, 1000 draws).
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

    def __init__(self, d: pd.DataFrame, M: list[str], drop: tuple = (), filt: bool = True):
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


def run_folds(D: Data, folds, train_sel, test_sel, have_lc, have_chm, stride: int = 1) -> dict:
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


def report(D: Data, P: dict, base_sel: np.ndarray, ref="global HRDPS fit (baseline)", title=""):
    print(f"\n== {title}  (stations scored: {len(np.unique(D.st[base_sel]))}, windy MAE km/h, stations weigh equally)")
    e0 = None; rows = []
    mae = lambda p, m: np.sum(D.wt[m] * abs(p[m] - D.o[m])) / D.wt[m].sum()   # noqa: E731
    common = base_sel.copy()
    for p in P.values():
        common &= ~np.isnan(p)
    for n, p in P.items():
        a = common
        e = pd.Series(abs(p - D.o)[a & D.windy]).groupby(D.st[a & D.windy]).mean()
        if n == ref:
            e0 = e
        rows.append((n, p, a, e))
    out = []
    for n, p, a, e in rows:
        w = mae(p, a & D.windy); ci = ""
        if e0 is not None and n != ref:
            df = pd.concat([e, e0], axis=1).dropna(); r = np.random.RandomState(1)
            diff, b0 = df.iloc[:, 0].values, df.iloc[:, 1].values
            bs = []
            for _ in range(1000):
                j = r.randint(0, len(diff), len(diff)); bs.append((diff[j].mean() - b0[j].mean()) / b0[j].mean() * 100)
            rel = (diff.mean() - b0.mean()) / b0.mean() * 100
            ci = f"{rel:+5.1f} % [{np.percentile(bs, 2.5):+5.1f}, {np.percentile(bs, 97.5):+5.1f}]  stations better {np.mean(diff < b0):.0%}"
        out.append((n, w, mae(p, a), ci))
    w0 = next(w for n, w, _, _ in out if n == ref)
    print(f"{'variant':46s} {'windy':>6s} {'vs fit':>7s} {'all':>6s}  change in the mean of per-station windy MAE (bootstrap by station, 95 % interval)")
    for n, w, al, ci in out:
        print(f"{n:46s} {w:6.2f} {'' if n == ref else format((w - w0) / w0 * 100, '+6.1f') + '%':>7s} {al:6.2f}  {ci}")
    return out


SPIKE_REF = {  # the plan's Evidence table (km/h windy MAE, 152 open stations unless noted)
    "global HRDPS fit (baseline)": 10.90, "mean of 4 fitted models": 11.48, "GBM 4 models, no GIS": 11.01,
    "GBM 4 models + terrain": 10.52, "GBM 4 models + terrain + land cover": 10.14, "oracle: true fixed site factor": 7.43}


def folds_weeks(D: Data):
    return [((D.G != g) & (D.W != f), (D.G == g) & (D.W == f)) for g in range(5) for f in range(4)]


def folds_winter(D: Data):
    w = D.d.winter.values
    return [((D.G != g) & (w != x), (D.G == g) & (w == x)) for x in sorted(set(w)) for g in range(5)]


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
                for n, w, _, _ in out:
                    if n in SPIKE_REF:
                        print(f"    {n:42s} plan {SPIKE_REF[n]:6.2f}  here {w:6.2f}  diff {w - SPIKE_REF[n]:+.2f}")
            else:
                print("  plan: all stations 11.66 -> 9.90 (fit -> terrain + land cover)")
        # stations of the plan's variants are named "GBM 4 models ..." here too
    else:
        import build_pairs as bp
        lead = sys.argv[2]; scheme = sys.argv[sys.argv.index("--scheme") + 1] if "--scheme" in sys.argv else "both"
        d = pd.read_parquet(DATA_DIR / f"pairs_hist_{lead}.parquet")
        M = [m for m in ("hrdps", "ecmwf") if f"{m}_u10" in d]
        D = Data(d, M)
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
