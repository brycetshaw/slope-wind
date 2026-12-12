"""B5 step 1c: the same test at TRUE lead, on our own forecast runs (table fc, ~5 days: 5-10 Dec 2026).
The correction uses the same run's forecast at the reading hour (as the app would), the run must be at
least 3 h old at the reading hour (availability), and a(k) is the archive's, fitted on weeks that leave
out the run's own week. Baseline = the out-of-sample station prediction from oof_baseline.py.
usage: python gate_own.py <db> <oof dir> [A=1]"""
import sys
import numpy as np
import gate as G

NF, WINDY = G.NF, G.WINDY
MINW_OWN = 5


def run(model, L, form="add"):
    z = np.load(G.oof / f"{model}.npz", allow_pickle=True)
    k = L + G.A
    p = G.pairs(z, k)
    sts = sorted(set(z["station"]) | set(z["o_station"]))
    ids = {s: i for i, s in enumerate(sts)}
    ost = np.array([ids[s] for s in z["o_station"]], np.int64)
    rh = z["o_run"] // 3600 - 490000
    key = ost * 10**9 + rh * 10**3 + z["o_lead"]
    o = np.argsort(key); ks = key[o]
    q = key - k
    j = np.minimum(np.searchsorted(ks, q), len(ks) - 1)
    r = o[j]
    ok = (ks[j] == q) & (z["o_lead"] - k >= 3) & ~np.isnan(z["o_pred"]) & ~np.isnan(z["o_pred"][r])
    # observations at target and reading hour
    okey = np.array([ids[s] for s in z["station"]], np.int64) * 10**7 + (z["t"] // 3600 - 490000)
    oo = np.argsort(okey); oks = okey[oo]
    def obs_at(t):
        kk = ost * 10**7 + (t // 3600 - 490000)
        jj = np.minimum(np.searchsorted(oks, kk), len(oks) - 1)
        return np.where(oks[jj] == kk, z["obs"][oo[jj]], np.nan)
    Ot, Or = obs_at(z["o_t"]), obs_at(z["o_t"] - k * 3600)
    ok &= ~np.isnan(Ot) & ~np.isnan(Or)
    i = np.flatnonzero(ok)
    if len(i) < 50:
        return None
    P = dict(Ot=Ot[i], Pt=z["o_pred"][i], Or=Or[i], Pr=z["o_pred"][r[i]], st=z["o_station"][i])
    fold = G.fold_of_t(z["o_t"][i])
    pred = np.full(len(i), np.nan)
    for f in np.unique(fold):
        a = G.fit_a(p, form, p["fold"] != f)
        m = fold == f
        pred[m] = G.cand({x: v[m] for x, v in P.items()}, a, form)
    leadv = z["o_lead"][i]
    res = {}
    for nm, lo, hi in (("all leads", 0, 99), ("lead<=12h", 0, 12), ("lead 12-48h", 12, 99)):
        sel = (leadv >= lo) & (leadv < hi)
        w = sel & ((P["Ot"] >= WINDY) | (P["Pt"] >= WINDY))
        sb = G.swmae(np.abs(P["Pt"] - P["Ot"]), P["st"], w); sc = G.swmae(np.abs(pred - P["Ot"]), P["st"], w)
        sp = G.swmae(np.abs(P["Or"] - P["Ot"]), P["st"], w)
        ss = sorted(set(sb) & set(sc) & set(sp))
        if len(ss) < 5:
            continue
        b = np.array([sb[s] for s in ss]); c = np.array([sc[s] for s in ss]); q_ = np.array([sp[s] for s in ss])
        res[nm] = dict(stations=len(ss), rows=int(w.sum()), base=b.mean(), pers=q_.mean(), corr=c.mean(), d=(c - b).mean(), ci=G.boot(ss, c - b),
                       pool_base=float(np.abs(P["Pt"] - P["Ot"])[w].mean()), pool_corr=float(np.abs(pred - P["Ot"])[w].mean()))
    return res


if __name__ == "__main__":
    G.MINW = MINW_OWN
    for m in G.MODELS:
        for L in G.LEADS:
            res = run(m, L)
            for nm, r in (res or {}).items():
                print(f"{m:6s} L={L:2d} {nm:12s} stn={r['stations']:3d} rows={r['rows']:5d} windy base {r['base']:.2f} pers {r['pers']:.2f} corr {r['corr']:.2f} "
                      f"d {r['d']:+.2f} [{r['ci'][0]:+.2f},{r['ci'][1]:+.2f}] pooled {r['pool_base']:.2f}->{r['pool_corr']:.2f}", flush=True)
