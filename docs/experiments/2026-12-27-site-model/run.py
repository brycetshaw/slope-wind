"""Scores the site model at pins and prints every number in README.md. Reads only; writes nothing.

    python run.py DATA_DIR              needs numpy, pandas, pyarrow, scikit-learn; 4 processes, about 2 minutes
    python run.py DATA_DIR --audit      also rebuilds the audit's two numbers (E0), about 1 minute more
    python run.py DATA_DIR --robust     also the seed, split and leave-one-out checks, about 4 minutes more

DATA_DIR holds audit-2026-12-27/recheck/data (the pairs, with terrain and land cover) and b14-site-model (fetch.py).
The forms, comparisons and pass rules are the ones fixed in README.md before the first score.
"""
import os
import sys
import tempfile
from pathlib import Path

for k in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ[k] = "1"
os.environ["SW_DATA"] = tempfile.mkdtemp()   # calib.py keeps its state here; nothing is read from it
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "ingest"))

import multiprocessing as mp
import sqlite3
import time
import warnings

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor as HGB

from slopewind import calib as C   # the app's own fit: one definition

AZ = range(0, 360, 10)
SMALL = ["elev", "dz", "tpi300", "tpi600", "tpi2500", "tpi10000", "sd600", "sd2500", "sd10000", "pct1200", "pct5000",
         "hmeann", "hmeanm", "hmeanf", "up10m", "up10f", "dn10f", "cr10f", "up7f", "dn7f", "cr7f", "sl10"]
NWP = ["s10", "s7", "gust", "lr", "dz", "t2", "hs", "hc"]
LC = [f"{a}{q}" for q in (50, 150, 500, 2000) for a in ("tree", "water", "open")] + ["tup", "wup"]
FORMS = ["table", "linear, no GIS", "linear", "trees, no GIS", "trees, terrain only", "trees"]
BANDS = ([-1e9, 800, 1500, 2200, 1e9], ["< 800 m", "800-1500 m", "1500-2200 m", "> 2200 m"])
TREES = ([-1, .1, .3, .6, 2], ["< 10 %", "10-30 %", "30-60 %", "> 60 %"])
MIN_CLASS = 5
DAY = 86400
T = {}   # datasets; workers inherit them by fork
SEED = {"trees": 0, "blocks": 0}   # changed only by --robust


# ---------------------------------------------------------------- data
def season(t):
    d = pd.to_datetime(t, unit="s")
    return np.where(d >= "2026-08-01", 2026, np.where(d >= "2025-08-01", 2025, 2024))


def read(path):
    """Open-station rows of a pairs file, and the per-station terrain and land cover."""
    import pyarrow.parquet as pq
    have = pq.read_schema(path).names
    cols = ["station", "t", "spd", "open", "lat", "lng", "elev", "dem", "ground_hrdps", "dzdx", "dzdy",
            "hrdps_u10", "hrdps_v10", "hrdps_u7", "hrdps_v7", "hrdps_gust", "hrdps_t2", "hrdps_t7"]
    st_cols = [c for c in SMALL if c in have and c != "elev"] + [c for c in LC if c in have]
    hz = [f"hz_{l}_{a}" for l in "nmfx" for a in AZ]
    sec = [f"{p}{j}" for p in ("tsec", "wsec") for j in range(8)]
    st = pq.read_table(path, columns=["station", "open"] + st_cols + hz + sec).to_pandas()
    st = st[st.open].drop_duplicates("station").set_index("station")
    d = pq.read_table(path, columns=cols, filters=[("open", "==", True)]).to_pandas()
    return d.sort_values(["station", "t"]).reset_index(drop=True), st


def features(d, st):
    d = d.reset_index(drop=True)
    idx = st.index.get_indexer(d.station)
    H = {l: st[[f"hz_{l}_{a}" for a in AZ]].values for l in "nmfx"}
    F = pd.DataFrame(index=d.index)
    elev = d.dem.fillna(d.elev).values          # as a pin would have it
    F["elev"] = elev
    F["s10"] = np.hypot(d.hrdps_u10, d.hrdps_v10) * 3.6
    F["s7"] = np.hypot(d.hrdps_u7, d.hrdps_v7) * 3.6
    F["gust"] = d.hrdps_gust * 3.6
    F["lr"] = d.hrdps_t2 - d.hrdps_t7
    F["dz"] = elev - d.ground_hrdps
    F["t2"] = d.hrdps_t2
    hour = (d.t / 3600 + d.lng / 15) % 24
    F["hs"], F["hc"] = np.sin(hour * np.pi / 12), np.cos(hour * np.pi / 12)
    for c in st.columns:
        if c in SMALL or c in LC:
            F[c] = st[c].values[idx]
    for lv in ("10", "7"):
        frm = np.degrees(np.arctan2(-d[f"hrdps_u{lv}"], -d[f"hrdps_v{lv}"])).values % 360
        k = np.rint(frm / 10).astype(int) % 36
        for l in "nmfx":
            A = H[l]
            F[f"up{lv}{l}"] = np.mean([A[idx, (k + j) % 36] for j in (-2, -1, 0, 1, 2)], axis=0)
            F[f"dn{lv}{l}"] = np.mean([A[idx, (k + 18 + j) % 36] for j in (-2, -1, 0, 1, 2)], axis=0)
            F[f"cr{lv}{l}"] = (A[idx, (k + 9) % 36] + A[idx, (k + 27) % 36]) / 2
        r = np.radians(frm)
        F["sl" + lv] = -(d.dzdx * np.sin(r) + d.dzdy * np.cos(r))
    for l in "nmfx":
        F["hmean" + l] = H[l].mean(axis=1)[idx]
    frm = np.degrees(np.arctan2(-d.hrdps_u10, -d.hrdps_v10)).values % 360
    k = np.rint(frm / 45).astype(int) % 8
    for name, p in (("tup", "tsec"), ("wup", "wsec")):
        F[name] = st[[f"{p}{j}" for j in range(8)]].values[idx, k]
    return F.astype("float32")


def broken_winters(*frames):
    """Faulty sensors: {(station, winter)}. A month whose mean reading is at least 45 km/h and at least 3 times the
    mean HRDPS 10 m wind of the same hours condemns the station's whole winter, in every dataset. Added in review
    (a departure, marked in README.md); it looks at readings and forecasts, never at a score."""
    out = set()
    for d in frames:
        f = np.hypot(d.hrdps_u10, d.hrdps_v10) * 3.6
        g = pd.DataFrame({"station": d.station, "month": pd.to_datetime(d.t, unit="s").dt.strftime("%Y-%m"),
                          "season": season(d.t.values), "o": d.spd, "f": f})
        m = g.groupby(["station", "season", "month"])[["o", "f"]].mean()
        out |= {(st, int(sn)) for st, sn, _ in m.index[(m.o >= 45) & (m.o >= 3 * m.f)]}
    return out


def drop(d, bad):
    keep = [(st, sn) not in bad for st, sn in zip(d.station, season(d.t.values))]
    return d[np.array(keep)].reset_index(drop=True)


class Set:
    def __init__(self, d, st, windows=True):
        self.F = features(d, st)
        self.o = d.spd.values.astype(float)
        self.t = d.t.values
        self.station = d.station.values
        self.season = season(d.t.values)
        self.elev = self.F.elev.values.astype(float)
        self.blk = (np.floor(d.lat).astype(int).astype(str) + "_" + np.floor(d.lng / 1.5).astype(int).astype(str)).values
        k = C.smooth(self.elev, 1600, 2600, 1.0)
        blend = np.hypot(d.hrdps_u10 + k * (d.hrdps_u7 - d.hrdps_u10), d.hrdps_v10 + k * (d.hrdps_v7 - d.hrdps_v10)).values * 3.6
        self.s10 = self.F.s10.values.astype(float)
        self.windy = (self.o >= C.WINDY) | (self.s10 >= C.WINDY) | (blend >= C.WINDY)
        _, inv, n = np.unique(self.station, return_inverse=True, return_counts=True)
        self.wt = 1.0 / n[inv]
        # about 45-day windows inside each season, the app's refit period
        self.win = np.zeros(len(d), int)
        for s in np.unique(self.season):
            m = self.season == s
            a, b = self.t[m].min(), self.t[m].max() + 1
            n = max(1, round((b - a) / (45 * DAY))) if windows else 1
            self.win[m] = s * 10 + np.minimum((self.t[m] - a) * n // (b - a), n - 1)
        self.d = d


class AppData(C.Data):
    """The arrays calib.fit_global reads, without the station tables calib.Data builds."""

    def __init__(self, S, m):
        d = S.d[m]
        self.obs, self.elev = S.o[m], S.elev[m]
        self.tpi = np.zeros(len(d))
        self.S = self._speeds_of(d)

    def _speeds_of(self, d):
        self.u10, self.v10, self.u7, self.v7 = (d[f"hrdps_{c}"].values.astype(float) for c in ("u10", "v10", "u7", "v7"))
        return self._speeds(self.u10, self.v10)


def app_fit(S, train, apply, has700):
    """The app's global fit made on rows `train`, predicted on rows `apply`. Without 700 hPa only its scale exists."""
    w = 1.0 / pd.Series(S.station[train]).groupby(S.station[train]).transform("size").values
    if not has700:
        return C.mae_scale(S.s10[train], S.o[train], w) * S.s10[apply]
    d = AppData(S, train)
    g = C.fit_global(d, np.ones(len(d.obs), bool), w)
    return C.global_pred(AppData(S, apply), np.ones(int(apply.sum()), bool), g)


def base_job(job):
    name, win, g = job
    S = T[name]
    w = S.win == win
    # 3-hourly rows are enough for four numbers
    return job, app_fit(S, w & (S.grp != g) & (S.t % 10800 == 0), w, S.has700)


# ---------------------------------------------------------------- the correction forms
def lad(A, r, w, iters=25):
    """Weighted least absolute error, by reweighted least squares."""
    q = w.copy()
    ridge = 1e-4 * w.sum() * np.eye(A.shape[1])
    ridge[0, 0] = 0
    for _ in range(iters):
        b = np.linalg.solve((A * q[:, None]).T @ A + ridge, (A * q[:, None]).T @ r)
        q = w / np.maximum(np.abs(r - A @ b), 0.5)
    return b


def linear_terms(F, base, gis):
    z = [F.elev / 1000, F.dz / 1000, F.lr / 10, np.minimum(F.gust / np.maximum(F.s10, 5), 5),
         np.minimum(F.s7 / np.maximum(base, 5), 5), F.hs, F.hc]
    if gis:
        z += [np.clip(F.tpi600 / 100, -3, 3), np.clip(F.tpi2500 / 100, -3, 3), F.tree150, F.tree500, F.tup, F.water2000,
              F.sl10, F.up10m / 10, F.hmeanm / 10]
    return np.stack([np.asarray(x, float) for x in z], 1)


def linear(Ftr, btr, otr, wtr, Fte, bte, gis):
    Z, Zt = linear_terms(Ftr, btr, gis), linear_terms(Fte, bte, gis)
    with warnings.catch_warnings():   # day-ahead has no 700 hPa: the lapse column is empty and drops out
        warnings.simplefilter("ignore", RuntimeWarning)
        mu = np.nan_to_num(np.nanmean(Z, 0))
        sd = np.nan_to_num(np.nanstd(Z, 0))
    sd[sd < 1e-9] = 1
    Z, Zt = (np.nan_to_num((x - mu) / sd) for x in (Z, Zt))
    design = lambda z, b: np.c_[np.ones(len(b)), b, z * b[:, None]]   # noqa: E731
    beta = lad(design(Z, btr), otr - btr, wtr)
    return np.maximum(bte + design(Zt, bte) @ beta, 0)


def table(Ftr, btr, otr, wtr, sttr, Fte, bte):
    cell = lambda F: np.digitize(F.tpi2500, [-100, 100]) * 3 + np.digitize(F.tree500, [.1, .5])   # noqa: E731
    ctr, cte = cell(Ftr), cell(Fte)
    out = bte.copy()
    for c in range(9):
        m = ctr == c
        if m.any():
            n = len(np.unique(sttr[m]))
            f = np.exp(n / (n + 5) * np.log(C.mae_scale(btr[m], otr[m], wtr[m])))
            out[cte == c] *= f
    return out


def trees(Ftr, btr, otr, wtr, Fte, bte, cols, terrain, stride):
    X, Xt = (np.c_[F[cols].values, b] for F, b in ((Ftr, btr), (Fte, bte)))
    kw = dict(max_leaf_nodes=8, max_iter=300, min_samples_leaf=800 // 3) if terrain else \
        dict(max_leaf_nodes=15, max_iter=250, min_samples_leaf=300 // 3)
    m = HGB(loss="absolute_error", learning_rate=.05, l2_regularization=5, max_features=.3, random_state=SEED["trees"], **kw)
    s = slice(None, None, stride)
    m.fit(X[s], (otr - btr)[s], sample_weight=wtr[s] * stride * 1000)
    return np.maximum(bte + m.predict(Xt), 0)


def fold_job(job):
    """One hidden fold: rows of `test` in block group g (and one season or week group), trained on other data."""
    test, trains, g, hold, forms = job
    A = T[test]
    te = (A.grp == g) & hold_mask(A, hold, True)
    Fs, bs, os_, ws, sts = [], [], [], [], []
    for name in trains:
        S = T[name]
        tr = (S.grp != g) & hold_mask(S, hold, False)
        if name == "short":
            tr &= S.t % 10800 == 0   # neighbouring hours are near-duplicates ("day" is read 3-hourly already)
        Fs.append(S.F[tr])
        bs.append(S.base[g][tr])
        os_.append(S.o[tr])
        sts.append(S.station[tr])
    Ftr = pd.concat(Fs, ignore_index=True)
    btr, otr, sttr = np.concatenate(bs), np.concatenate(os_), np.concatenate(sts)
    wtr = 1.0 / pd.Series(sttr).groupby(sttr).transform("size").values
    Fte, bte = A.F[te], A.base[g][te]
    one = NWP
    gis = NWP + [c for c in SMALL if c in Fte and c not in NWP]
    lc = [c for c in LC if c in Fte]
    out = {"base": bte}
    for f in forms:
        if f == "table":
            p = table(Ftr, btr, otr, wtr, sttr, Fte, bte)
        elif f.startswith("linear"):
            p = linear(Ftr, btr, otr, wtr, Fte, bte, f == "linear")
        else:
            cols = one if f.endswith("no GIS") else gis if f.endswith("terrain only") else gis + lc
            # the trees train on every third row kept, as in the audit: neighbouring hours are near-duplicates
            p = trees(Ftr, btr, otr, wtr, Fte, bte, cols, not f.endswith("no GIS"), 3)
        out[f] = p
    return job, np.where(te)[0], out


def hold_mask(S, hold, testing):
    """hold = ("season", s): season s is the test. ("week", k): that week group is the test. None: nothing held."""
    if hold is None:
        return np.ones(len(S.o), bool)
    kind, v = hold
    x = S.season if kind == "season" else ((S.t - S.t.min()) // (7 * DAY)) % 4
    return (x == v) if testing else (x != v)


def run(pool, jobs):
    """All folds of all experiments in one pool: {experiment: {form: predictions}}."""
    out = {}
    for (test, *_), idx, p in pool.imap_unordered(fold_job, jobs):
        for k, v in p.items():
            out.setdefault(test, {}).setdefault(k, np.full(len(T[test].o), np.nan))[idx] = v
    return out


# ---------------------------------------------------------------- scoring
def per_station(S, pred, m):
    m = m & ~np.isnan(pred)
    return pd.Series(np.abs(pred - S.o)[m]).groupby(S.station[m]).mean()


def boot(S, diff, draws=4000):
    """Mean of a per-station difference and its 95 % interval, resampling ~100 km blocks."""
    blk = pd.Series(S.blk, index=S.station).groupby(level=0).first().reindex(diff.index)
    g = diff.groupby(blk).agg(["sum", "size"])
    i = np.random.RandomState(1).randint(0, len(g), (draws, len(g)))
    bs = g["sum"].values[i].sum(1) / g["size"].values[i].sum(1)
    return diff.mean(), np.percentile(bs, 2.5), np.percentile(bs, 97.5), len(diff)


def fmt(c):
    return f"{c[0]:+.2f} [{c[1]:+.2f}, {c[2]:+.2f}]"


def score(S, pred, ref, season_=None):
    """Per-station (windy diff, all-hours diff) of pred against ref."""
    sel = np.ones(len(S.o), bool) if season_ is None else S.season == season_
    return tuple((per_station(S, pred, sel & w) - per_station(S, ref, sel & w)).dropna()
                 for w in (S.windy, np.ones(len(S.o), bool)))


def gates(S, w, a):
    c, al = boot(S, w), a.mean()
    today = c[0] <= -C.MARGIN and al <= C.MARGIN
    b11 = c[0] <= -0.15 and c[2] < 0 and al <= C.MARGIN
    return c, al, today, b11


def line(label, S, w, a):
    c, al, today, b11 = gates(S, w, a)
    print(f"  {label:34s} windy {fmt(c)}  all {al:+.2f}  today {'pass' if today else 'fail'}  B11 {'pass' if b11 else 'fail'}  ({c[3]} st)")
    return today, b11


def header(S, P, title, sel=None):
    sel = np.ones(len(S.o), bool) if sel is None else sel
    base = per_station(S, P["base"], sel & S.windy)
    print(f"\n== {title}\n  baseline windy MAE {base.mean():.2f} km/h, {len(base)} stations")


def info(S):
    g = pd.DataFrame({"station": S.station, "elev": S.elev, "tree500": S.F.tree500.values}).groupby("station").first()
    return g


def classes(S, w, a, verbose=True):
    """By elevation band and tree class; returns {class: (interval, all-hours change)}."""
    g = info(S).reindex(w.index)
    out = {}
    for col, (edges, labels) in (("elev", BANDS), ("tree500", TREES)):
        cut = pd.cut(g[col], edges, labels=labels)
        for k in labels:
            i = cut.index[cut == k]
            if len(i) >= MIN_CLASS:
                out[k] = (boot(S, w[i]), a.reindex(i).mean())
    return out


def decisions(S, pred, lo=20, hi=62):
    """Hit and false-alarm rate of "lo-hi km/h", stations counting equally."""
    ok = ~np.isnan(pred)
    w = S.wt[ok]
    f, y = (pred[ok] >= lo) & (pred[ok] < hi), (S.o[ok] >= lo) & (S.o[ok] < hi)
    return (w * (f & y)).sum() / (w * y).sum(), (w * (f & ~y)).sum() / (w * f).sum()


# ---------------------------------------------------------------- main
def load(data):
    D = data / "audit-2026-12-27/recheck/data"
    d, st = read(D / "pairs_hist_short.parquet")
    f = data / "b14-site-model/short_2024-25.sqlite"
    if not f.exists():
        sys.exit(f"missing {f}: run fetch.py first")
    with sqlite3.connect(f"file:{f}?mode=ro", uri=True) as c:
        new = pd.read_sql("select station,t,ws10,wd10,gust,t2,ws7,wd7,t7 from fc", c)
    for lv in ("10", "7"):
        r = np.radians(new["wd" + lv])
        new[f"hrdps_u{lv}"], new[f"hrdps_v{lv}"] = -new["ws" + lv] * np.sin(r), -new["ws" + lv] * np.cos(r)
    new = new.rename(columns={"gust": "hrdps_gust", "t2": "hrdps_t2", "t7": "hrdps_t7"}).drop(columns=["ws10", "wd10", "ws7", "wd7"])
    obs, dst = read(D / "pairs_hist_prev1.parquet")
    spike, pst = read(D / "pairs_spike.parquet")
    bad = broken_winters(obs, d, spike)
    print("faulty sensor, station-winters dropped:", ", ".join(f"{st} {sn}-{(sn + 1) % 100}" for st, sn in sorted(bad)),
          f"(of them in E2's station set: {', '.join(sorted(st_ for st_, _ in bad if st_ in st.index)) or 'none'})")
    obs, d, spike = (drop(x, bad) for x in (obs, d, spike))
    day = obs[obs.t % 10800 == 0].reset_index(drop=True)
    # 2024-25: observations (already quality-checked) from the day-ahead pairs, forecasts from fetch.py
    obs = obs[(season(obs.t.values) == 2024) & obs.station.isin(st.index)]
    ground = d.groupby("station").ground_hrdps.first()
    old = obs.drop(columns=[c for c in obs.columns if c.startswith("hrdps_")]).merge(new, on=["station", "t"])
    old["ground_hrdps"] = ground.reindex(old.station).values
    d = pd.concat([d, old], ignore_index=True).sort_values(["station", "t"]).reset_index(drop=True)
    T["short"] = Set(d, st)
    T["day"] = Set(day, dst)
    T["spike"] = Set(spike, pst)
    T["short"].has700 = T["spike"].has700 = True
    T["day"].has700 = False
    deal_blocks()


def deal_blocks():
    """~100 km blocks into 5 hidden groups, the same in every dataset."""
    blocks = sorted(set().union(*(set(S.blk) for S in T.values())))
    np.random.RandomState(SEED["blocks"]).shuffle(blocks)
    for S in T.values():
        S.grp = pd.Series(S.blk).map({b: i % 5 for i, b in enumerate(blocks)}).values


def baselines(ctx, names):
    """The app's fit per window, made without each hidden block group."""
    jobs = [(n, int(w), g) for n in names for w in np.unique(T[n].win) for g in range(5)]
    for n in names:
        T[n].base = {g: np.full(len(T[n].o), np.nan) for g in range(5)}
    with ctx.Pool(4) as pool:
        for (n, w, g), p in pool.imap_unordered(base_job, jobs):
            T[n].base[g][T[n].win == w] = p


def winter_folds(name, forms):
    return [(name, [name], g, ("season", s), forms) for s in sorted(set(T[name].season)) for g in range(5)]


def main():
    t0 = time.time()
    data = Path(sys.argv[1])
    load(data)
    for n, S in T.items():
        print(f"{n}: {len(S.o)} rows, {len(np.unique(S.station))} open stations, seasons {sorted(map(int, set(S.season)))}")
    ctx = mp.get_context("fork")
    baselines(ctx, list(T))
    jobs = winter_folds("short", FORMS) + winter_folds("day", ["linear, no GIS", "linear", "trees, no GIS", "trees"])
    jobs += [("spike", ["short"], g, None, FORMS) for g in range(5)]
    with ctx.Pool(4) as pool:   # forked again, so workers see the baselines
        res = run(pool, jobs)
    if "--audit" in sys.argv:
        e0 = reproduce(ctx)
        print("\n== E0 the audit's numbers, rebuilt its way (one fit from the training rows)")
        print(f"  day-ahead, winter x block hidden: trees vs trees no GIS, windy {e0[0]}   [audit -0.50 [-0.87, -0.17]]")
        print(f"  short 2025-26, weeks x block hidden: trees vs app-style fit, windy {e0[1]}   [audit -1.17 [-1.43, -0.90]]")

    S, P = T["short"], res["short"]
    header(S, P, "E2 short lead, 700 hPa, each winter trained on the other: change vs the app's fit (decides)")
    verdict = {}
    for f in FORMS:
        print(f" {f}")
        both = [line(f"test {s}-{(s + 1) % 100}", S, *score(S, P[f], P["base"], s)) for s in (2024, 2025)]
        # one vote per station: its two winters averaged
        pooled = [pd.concat([score(S, P[f], P["base"], s)[i] for s in (2024, 2025)]).groupby(level=0).mean() for i in (0, 1)]
        line("both, one vote per station", S, *pooled)
        verdict[f] = dict(dirs=both, cls=classes(S, *pooled))
    print("\n  E2 1500-2200 m first, then every band and tree class (both directions pooled, vs the app's fit)")
    for k in ["1500-2200 m", "< 800 m", "800-1500 m", "> 2200 m"] + TREES[1]:
        print(f"  {k}")
        for f in FORMS:
            if k in verdict[f]["cls"]:
                c, al = verdict[f]["cls"][k]
                print(f"    {f:22s} windy {fmt(c)}  all {al:+.2f}  ({c[3]} st)")
    print("\n  E2 what land cover and terrain add (same form without them)")
    for a, b in (("linear", "linear, no GIS"), ("trees", "trees, no GIS"), ("trees", "trees, terrain only")):
        print(f"  {a} vs {b}")
        w, al = score(S, P[a], P[b])
        line("all stations", S, w, al)
        i = info(S)
        hi = i.index[(i.elev >= 1500) & (i.elev < 2200)].intersection(w.index)
        line("1500-2200 m", S, w[hi], al.reindex(hi))
    print("\n  E2 20-62 km/h: hit rate / false-alarm rate")
    for f in ["base"] + FORMS:
        h, fa = decisions(S, P[f])
        print(f"    {f:22s} {h:.2f} / {fa:.2f}")

    S, P = T["spike"], res["spike"]
    header(S, P, "E3 26 Oct-10 Dec 2026, trained on both earlier winters: change vs the app's fit")
    e3 = {}
    for f in FORMS:
        w, al = score(S, P[f], P["base"])
        line(f, S, w, al)
        e3[f] = w.mean() < 0 and al.mean() <= C.MARGIN
        c = classes(S, w, al).get("1500-2200 m")
        if c:
            print(f"    1500-2200 m: windy {fmt(c[0])}  all {c[1]:+.2f}  ({c[0][3]} st)")

    S, P = T["day"], res["day"]
    header(S, P, "E1 day-ahead, two whole winters: change vs a 10 m scale fit (NOT the app's fit: no 700 hPa)")
    for f in ["linear, no GIS", "linear", "trees, no GIS", "trees"]:
        w, al = [pd.concat([score(S, P[f], P["base"], s)[i] for s in (2024, 2025)]).groupby(level=0).mean() for i in (0, 1)]
        line(f, S, w, al)
        c = classes(S, w, al).get("1500-2200 m")
        print(f"    1500-2200 m: windy {fmt(c[0])}  ({c[0][3]} st)")
    for a, b in (("linear", "linear, no GIS"), ("trees", "trees, no GIS")):
        w, al = [pd.concat([score(S, P[a], P[b], s)[i] for s in (2024, 2025)]).groupby(level=0).mean() for i in (0, 1)]
        line(f"{a} vs {b}", S, w, al)
        i = info(S)
        hi = i.index[(i.elev >= 1500) & (i.elev < 2200)].intersection(w.index)
        line("  1500-2200 m", S, w[hi], al.reindex(hi))

    print("\n== Verdict by the rules in README.md (1 both E2 directions B11; 2 1500-2200 m B11; 3 no class clearly worse; 4 E3)")
    for f in ["table", "linear", "trees"]:
        v = verdict[f]
        r1 = all(b11 for _, b11 in v["dirs"])
        c, al = v["cls"]["1500-2200 m"]
        r2 = c[0] <= -0.15 and c[2] < 0 and al <= C.MARGIN
        worse = [k for k, (c_, _) in v["cls"].items() if c_[1] > 0]
        out = "SHIP" if r1 and r2 and not worse and e3[f] else \
            "DATA MISSING" if r1 and not worse and e3[f] and c[1] <= 0 <= c[2] else "DON'T SHIP"
        print(f"  {f:8s} 1 {'pass' if r1 else 'fail'}  2 {'pass' if r2 else 'fail'}  3 {'pass' if not worse else 'worse: ' + ', '.join(worse)}"
              f"  4 {'pass' if e3[f] else 'fail'}  -> {out}")
    if "--robust" in sys.argv:
        robust(ctx)
    print(f"\n[{time.time() - t0:.0f} s]")


def band_row(S, P, f):
    """E2 pooled, one vote per station: (all stations, 1500-2200 m windy and all-hours differences)."""
    w, al = [pd.concat([score(S, P[f], P["base"], s)[i] for s in (2024, 2025)]).groupby(level=0).mean() for i in (0, 1)]
    i = info(S)
    hi = i.index[(i.elev >= 1500) & (i.elev < 2200)].intersection(w.index)
    return w, al, hi


def robust(ctx):
    """Added after the first scores (a deviation, marked in README.md): does the 1500-2200 m pass of `trees` hold?"""
    S = T["short"]
    forms = ["trees, no GIS", "trees"]
    passed, gains = [], []
    print("\n== Robustness of E2 (added after the first scores): tree seed and block split, pooled, vs the app's fit")
    for tree, blocks in [(0, 0), (1, 0), (2, 0), (3, 0), (4, 0), (0, 1), (0, 2), (0, 3), (0, 4)]:
        SEED.update(trees=tree, blocks=blocks)
        deal_blocks()
        baselines(ctx, ["short"])
        with ctx.Pool(4) as pool:
            P = run(pool, winter_folds("short", forms))["short"]
        for f in forms:
            w, al, hi = band_row(S, P, f)
            c, h = boot(S, w), boot(S, w[hi])
            if f == "trees":
                gains.append(h[0])
                passed.append(h[0] <= -0.15 and h[2] < 0 and al.reindex(hi).mean() <= C.MARGIN)
            print(f"  tree seed {tree} block split {blocks}  {f:14s} all st {fmt(c)}   1500-2200 m {fmt(h)}  all-hours {al.reindex(hi).mean():+.2f}")
        if (tree, blocks) == (0, 0):
            w, al, hi = band_row(S, P, "trees")
            blk = pd.Series(S.blk, index=S.station).groupby(level=0).first().reindex(hi)
            order = w[hi].sort_values()
            print(f"  trees, 1500-2200 m: {len(hi)} stations in {blk.nunique()} blocks (largest {blk.value_counts().max()}), "
                  f"{(order < 0).sum()} improve")
            for k in (1, 2):
                print(f"  without the best {k}: {fmt(boot(S, w[order.index[k:]]))}; without the worst {k}: {fmt(boot(S, w[order.index[:-k]]))}")
            best = order.index[0]
            hours = [int((S.windy & (S.station == best) & (S.season == s)).sum()) for s in (2024, 2025)]
            print(f"  the best is station {best}: {order.iloc[0]:+.2f}, windy hours per winter {hours}")
            for what, drops in (("station", [[x] for x in hi]), ("~100 km block", [list(blk.index[blk == b]) for b in blk.unique()])):
                res = [boot(S, w[hi.difference(x)]) for x in drops]
                print(f"  trees, 1500-2200 m, leaving out one {what} at a time ({len(res)}): mean {min(r[0] for r in res):+.2f} to "
                      f"{max(r[0] for r in res):+.2f}; interval below zero in {sum(r[2] < 0 for r in res)}")
    SEED.update(trees=0, blocks=0)
    print(f"  trees, 1500-2200 m: passes B11's gate in {sum(passed)} of {len(passed)} reruns; windy {min(gains):+.2f} to {max(gains):+.2f}")


def e0_job(job):
    name, g, hold, seasons, week = job
    S = T[name]
    sel = np.isin(S.season, seasons)
    x = ((S.t - S.t[sel].min()) // (7 * DAY)) % 4 if week else S.season
    te = sel & (S.grp == g) & (x == hold)
    tr = sel & (S.grp != g) & (x != hold)
    # one fit on the training rows, the same for training and test (PR #48's construction)
    base = app_fit(S, tr & (S.t % 10800 == 0), np.ones(len(S.o), bool), S.has700)
    step = tr & (S.t % (10800 if not week else 3600) == 0)
    st = S.station[step]
    wtr = 1.0 / pd.Series(st).groupby(st).transform("size").values
    gis = NWP + [c for c in SMALL if c in S.F and c not in NWP]
    args = (S.F[step], base[step], S.o[step], wtr, S.F[te], base[te])
    out = {"base": base[te], "trees": trees(*args, gis + LC, True, 3)}
    if not week:
        out["no"] = trees(*args, NWP, False, 3)
    return name, np.where(te)[0], out


def reproduce(ctx):
    out = []
    for name, seasons, holds, week, ref in (("day", [2024, 2025], [2024, 2025], False, "no"), ("short", [2025], [0, 1, 2, 3], True, "base")):
        S = T[name]
        P = {}
        with ctx.Pool(4) as pool:
            for _, idx, p in pool.imap_unordered(e0_job, [(name, g, h, seasons, week) for h in holds for g in range(5)]):
                for k, v in p.items():
                    P.setdefault(k, np.full(len(S.o), np.nan))[idx] = v
        if week:
            w = score(S, P["trees"], P[ref], 2025)[0]
        else:
            w = pd.concat([score(S, P["trees"], P[ref], s)[0] for s in (2024, 2025)]).groupby(level=0).mean()
        out.append(fmt(boot(S, w)) + f" ({len(w)} st)")
    return out


if __name__ == "__main__":
    main()
