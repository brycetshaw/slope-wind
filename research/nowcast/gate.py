"""B5 step 1b: does correcting the first hours of a model's station forecast with the station's latest
reading beat the app's real station prediction? (the gate is fixed in advance, see README "Nowcast")

Input: the out-of-sample baseline from oof_baseline.py (<dir>/<model>.npz) and the station table.
Time: the user looks at time T; the newest reading is on average A = 1 h old (assumption, README);
"L hours ahead" = T + L, so the reading and the target hour are k = L + 1 hours apart on the hourly grid.
Candidates at target t, with e = obs(t-k) - base(t-k):
  add  base(t) + a(k) * e                      (km/h, floored at 0)
  mul  base(t) * (1 + a(k) * (ratio - 1)),     ratio = clip((obs+3)/(base+3), 1/4, 4) at t-k
  pers obs(t-k)                                (plain persistence of the latest reading)
a(k) is fitted per model on the other week folds (windy hours, one vote per station, grid 0..1).
Scores: windy hours (observed or baseline >= 20 km/h), mean over stations of the station MAE; all hours
likewise; difference to the baseline with a 95 % bootstrap over ~100 km blocks (1 deg lat x 1.5 deg lng).
usage: python gate.py <db> <oof dir> [A=1]
"""
import sqlite3, sys, json
from pathlib import Path
import numpy as np

db, oof = sys.argv[1], Path(sys.argv[2])
A = int(sys.argv[3]) if len(sys.argv) > 3 else 1
MODELS = ["hrdps", "rdps", "gdps", "ecmwf"]
LEADS = [1, 2, 3, 4, 5, 6, 8, 12]
GATE_LEADS = (1, 3, 6)
WINDY, NF, MINW = 20.0, 4, 10
GRID = np.round(np.arange(0, 1.001, 0.05), 2)
co = {r[0]: (r[1], r[2]) for r in sqlite3.connect(db).execute("SELECT id, lat, lng FROM station")}
rng = np.random.default_rng(0)


WK0 = 1792972800 // (7 * 86400)


def fold_of_t(t):
    return ((np.asarray(t) // (7 * 86400)) - WK0) % NF


def pairs(z, k):
    """Target rows with a reading k hours earlier: arrays Ot, Pt, Or, Pr, station, fold."""
    st = z["station"]; t = z["t"]
    ids = {s: i for i, s in enumerate(sorted(set(st)))}
    key = np.array([ids[s] for s in st], np.int64) * 10**7 + (t // 3600 - 490000)
    o = np.argsort(key); ks = key[o]
    q = key - k
    j = np.searchsorted(ks, q); j = np.minimum(j, len(ks) - 1)
    ok = (ks[j] == q) & ~np.isnan(z["obs"]) & ~np.isnan(z["pred"])
    r = o[j]
    ok &= ~np.isnan(z["obs"][r]) & ~np.isnan(z["pred"][r])
    i = np.flatnonzero(ok)
    return dict(Ot=z["obs"][i], Pt=z["pred"][i], Or=z["obs"][r[i]], Pr=z["pred"][r[i]], st=st[i], fold=z["fold"][i])


def cand(p, a, form):
    if form == "add":
        return np.maximum(p["Pt"] + a * (p["Or"] - p["Pr"]), 0)
    ratio = np.clip((p["Or"] + 3) / (p["Pr"] + 3), .25, 4)
    return p["Pt"] * (1 + a * (ratio - 1))


def swmae(err, st, mask):
    """{station: MAE} over mask."""
    out = {}
    for s in np.unique(st[mask]):
        m = mask & (st == s)
        if m.sum() >= MINW:
            out[s] = float(err[m].mean())
    return out


def fit_a(p, form, train):
    w = train & ((p["Ot"] >= WINDY) | (p["Pt"] >= WINDY))
    if w.sum() < 50:
        return 0.0
    _, inv, cnt = np.unique(p["st"][w], return_inverse=True, return_counts=True)
    wt = 1.0 / cnt[inv]
    q = {k: v[w] for k, v in p.items()}
    best = min(GRID, key=lambda a: float((wt * np.abs(cand(q, a, form) - q["Ot"])).sum()))
    return float(best)


def boot(sids, delta, n=2000):
    blk = np.array([f"{int(np.floor(co[s][0]))}_{int(np.floor(co[s][1] / 1.5))}" for s in sids])
    ub = np.unique(blk); idx = [np.flatnonzero(blk == b) for b in ub]
    d = np.asarray(delta); res = []
    for _ in range(n):
        pick = rng.integers(0, len(ub), len(ub))
        sel = np.concatenate([idx[i] for i in pick])
        res.append(d[sel].mean())
    return np.percentile(res, [2.5, 97.5])


def score(p, pred, mask):
    s = swmae(np.abs(pred - p["Ot"]), p["st"], mask)
    return s


def evaluate(model, L, form):
    k = L + A
    z = np.load(oof / f"{model}.npz", allow_pickle=True)
    p = pairs(z, k)
    pred = np.full(len(p["Ot"]), np.nan); aa = {}
    for f in range(NF):
        te = p["fold"] == f
        a = fit_a(p, form, ~te); aa[f] = a
        pred[te] = cand(p, a, form)[te]
    windy = (p["Ot"] >= WINDY) | (p["Pt"] >= WINDY)
    res = {"L": L, "k": k, "a": round(float(np.mean(list(aa.values()))), 2), "n": int(len(pred))}
    for nm, mk in (("windy", windy), ("all", np.ones_like(windy))):
        sb = score(p, p["Pt"], mk); sc = score(p, pred, mk); sp = score(p, p["Or"], mk)
        ss = sorted(set(sb) & set(sc) & set(sp))
        b = np.array([sb[s] for s in ss]); c = np.array([sc[s] for s in ss]); q = np.array([sp[s] for s in ss])
        res[nm] = dict(stations=len(ss), base=b.mean(), corr=c.mean(), pers=q.mean(), d=(c - b).mean(),
                       ci=boot(ss, c - b), dp=(q - b).mean())
        # pooled (all rows, label it pooled): reported beside, not gated
        res[nm]["pool_base"] = float(np.abs(p["Pt"] - p["Ot"])[mk].mean()); res[nm]["pool_corr"] = float(np.abs(pred - p["Ot"])[mk].mean())
    return res


if __name__ == "__main__":
    out = {}
    for m in MODELS:
        if not (oof / f"{m}.npz").exists():
            continue
        for form in ("add", "mul"):
            for L in LEADS:
                out[(m, form, L)] = r = evaluate(m, L, form)
                w, a = r["windy"], r["all"]
                gate = (w["d"] <= -0.3 and w["ci"][1] < 0 and a["d"] <= 0.3)
                print(f"{m:6s} {form} L={L:2d} k={r['k']:2d} a={r['a']:.2f} stn={w['stations']:3d} windy base {w['base']:.2f} pers {w['pers']:.2f} corr {w['corr']:.2f} "
                      f"d {w['d']:+.2f} [{w['ci'][0]:+.2f},{w['ci'][1]:+.2f}] | all d {a['d']:+.2f} (base {a['base']:.2f}) | pooled windy {w['pool_base']:.2f}->{w['pool_corr']:.2f} "
                      f"{'PASS' if gate else ''}", flush=True)
