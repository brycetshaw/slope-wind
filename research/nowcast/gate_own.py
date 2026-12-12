"""B5 step 1c: the same test at TRUE lead, on our own forecast runs (table fc, ~5 days: 5-10 Dec 2026).
The correction uses the same run's forecast at the reading hour (as the app would), the run must be at least 3 h
old at the reading, iced readings are left out, and (a, d) are the shipped code's, fitted on the archive weeks that
leave out the run's own week, with the caps off (to see what own runs support) and on. Baseline = the
out-of-sample station prediction from oof_baseline.py. Windy = observed or baseline >= 20 km/h (own rows carry no blend).
usage: python gate_own.py <oof dir> [age h = 1]"""
import sys
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ingest"))
from slopewind import nowcast as N  # noqa: E402

oof = Path(sys.argv[1])
if len(sys.argv) > 2:
    N.A_H = int(sys.argv[2])
WK0 = 1792972800 // (7 * 86400)
fold_of = lambda t: ((np.asarray(t) // (7 * 86400)) - WK0) % 4  # noqa: E731


def run(model, L, cap):
    z = np.load(oof / f"{model}.npz", allow_pickle=True)
    k = L + N.A_H
    ok0 = ~np.isnan(z["pred"])
    st, t, o, p, fold = z["station"][ok0], z["t"][ok0], z["obs"][ok0], z["pred"][ok0], z["fold"][ok0]
    windy_a = ((o >= 20) | (p >= 20))
    ids, sid, t, o2, windy_a = N.prepare(st, t, o, p, windy_a)
    i, j = N._pairs(sid, t, o2, p, k)
    ot, pt, orr, pr, s_, f_, w_ = o2[i], p[i], o2[j], p[j], sid[i], fold[i], windy_a[i]
    sts = sorted(set(z["station"]) | set(z["o_station"]))
    ix = {s: n for n, s in enumerate(sts)}
    ost = np.array([ix[s] for s in z["o_station"]], np.int64)
    key = ost * 10**9 + (z["o_run"] // 3600 - 490000) * 10**3 + z["o_lead"]
    order = np.argsort(key); ks = key[order]
    q = key - k
    pos = np.minimum(np.searchsorted(ks, q), len(ks) - 1); r = order[pos]
    ok = (ks[pos] == q) & (z["o_lead"] - k >= 3) & ~np.isnan(z["o_pred"]) & ~np.isnan(z["o_pred"][r])
    okey = np.array([ix[s] for s in st], np.int64) * 10**7 + (z["t"][ok0] // 3600 - 490000)
    oo = np.argsort(okey); oks = okey[oo]
    def obs_at(tt):
        kk = ost * 10**7 + (tt // 3600 - 490000)
        jj = np.minimum(np.searchsorted(oks, kk), len(oks) - 1)
        return np.where(oks[jj] == kk, o2[oo[jj]], np.nan)   # iced hours are NaN here
    Ot, Or = obs_at(z["o_t"]), obs_at(z["o_t"] - k * 3600)
    ok &= ~np.isnan(Ot) & ~np.isnan(Or)
    n = np.flatnonzero(ok)
    if len(n) < 50:
        return None
    Pt, Pr, S = z["o_pred"][n], z["o_pred"][r[n]], z["o_station"][n]
    Ot, Or, lead = Ot[n], Or[n], z["o_lead"][n]
    fo = fold_of(z["o_t"][n])
    N.CAP, old = (cap,) * 6, N.CAP
    pred = np.full(len(n), np.nan)
    for f in np.unique(fo):
        a, d = N._fit_ad(ot[f_ != f], pt[f_ != f], orr[f_ != f], pr[f_ != f], s_[f_ != f], w_[f_ != f], cap)
        m = fo == f
        e = Or[m] - Pr[m]
        pred[m] = N._apply(Pt[m], e, a, d, ((Pt[m] - Pr[m]) >= N.RISE_KMH) & (e < 0))
    N.CAP = old
    w = (Ot >= 20) | (Pt >= 20)
    sidn = np.array([ix[s] for s in S])
    blk = np.array([str(s) for s in sts])
    b = N._station_mae(np.abs(Pt - Ot), sidn, w); c = N._station_mae(np.abs(pred - Ot), sidn, w)
    ss = sorted(set(b) & set(c))
    if len(ss) < 5:
        return None
    dd = np.array([c[s] - b[s] for s in ss])
    lo, hi = N._boot(dd, blk[ss], np.random.default_rng(0))
    return len(ss), int(w.sum()), np.mean([b[s] for s in ss]), np.mean([c[s] for s in ss]), dd.mean(), lo, hi


if __name__ == "__main__":
    for m in ("hrdps", "rdps", "gdps", "ecmwf"):
        for L in (1, 2, 3, 4, 5, 6, 8):
            for cap, nm in ((1.0, "no cap"), (None, "capped")):
                r = run(m, L, N.CAP[min(L, 6) - 1] if cap is None else cap)
                if r:
                    print(f"{m:6s} L={L} {nm:7s} stn={r[0]:3d} rows={r[1]:5d} windy base {r[2]:.2f} corr {r[3]:.2f} d {r[4]:+.2f} [{r[5]:+.2f},{r[6]:+.2f}]", flush=True)
