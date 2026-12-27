"""Checks behind review items 5 and 8 (0.23), run on the verification archive.

Anemometer height (`python -m slopewind heights`). Station winds are compared with the models' 10 m
wind as if every sensor stood at 10 m. Environment Canada and the fire-weather networks publish 10 m
(GeoMet's wnd_snsr_vert_disp; kept as stations.json "sensor_m" where given); the avalanche networks
(Parks Canada, Kananaskis, BC MoTI) publish no height, and their masts are typically 3-6 m with the
snow rising up them. A *fixed* height is already in each station's fitted scale (the fit is
obs ~ scale x model, so a 4 m sensor just gets a lower scale). What a fit can't absorb is the snow:
as it deepens, the sensor sits closer to the surface and, by the log profile, reads lower. So the
check: does correcting each hour by the log profile for a mast of height H (per network, H fitted
on training weeks) with the measured snow depth beat the plain per-station scale on hidden weeks?

Time interpolation (`python -m slopewind interp`). The browser moves between a model's stored
hours by interpolating u and v linearly. When the direction turns between steps, the interpolated
vector is shorter than either end (a 180 deg turn passes through 0). HRDPS is stored hourly, so
sub-sampling it to 3-hourly and rebuilding the hours in between, both ways, against the real
hourly values (and the observations) measures the dip.
"""

from __future__ import annotations

import math
import time
from contextlib import closing

import numpy as np

from . import verify
from .calib import CV_FOLDS, MARGIN, WEEK, _mae, mae_scale

Z0_SNOW = 0.01      # m, roughness of a snow surface around a mast (open snowfield ~0.001-0.01)
HGRID = (2.5, 3.0, 3.5, 4.0, 5.0, 6.0, 8.0, 10.0)
MIN_CLEAR = 1.0     # m: the sensor is never treated as closer than this to the snow


def log_profile(spd, z_from, z_to, z0: float = Z0_SNOW):
    """Neutral log-profile speed at z_to from a speed at z_from (heights above the surface, m)."""
    z_from = np.maximum(np.asarray(z_from, float), MIN_CLEAR)
    z_to = np.maximum(np.asarray(z_to, float), MIN_CLEAR)
    return np.asarray(spd, float) * np.log(z_to / z0) / np.log(z_from / z0)


def snow_factor(hs_cm, mast_m: float, z0: float = Z0_SNOW):
    """Reading of a mast_m sensor over hs_cm of snow relative to the same sensor on bare ground."""
    return log_profile(1.0, mast_m, mast_m - np.asarray(hs_cm, float) / 100.0, z0)


def _snow_rows(conn, since: int, model: str):
    q = """SELECT o.station, o.t, o.spd, o.hs, s.network, a.u10, a.v10 FROM obs o
           JOIN station s ON s.id = o.station
           JOIN fc_arch a ON a.station = o.station AND a.t = o.t AND a.model = ?
           WHERE o.t >= ? AND o.spd IS NOT NULL AND o.hs IS NOT NULL AND a.u10 IS NOT NULL"""
    return conn.execute(q, (model, since)).fetchall()


def heights(days: float = 60, model: str = "hrdps") -> dict:
    """Per network: does a snow-depth log-profile correction beat a plain per-station scale on
    hidden weeks? Each station counts equally; a win must be MARGIN km/h."""
    with closing(verify.connect()) as c:
        rows = _snow_rows(c, int(time.time() - days * 86400), model)
    out = {"model": model, "days": days, "z0": Z0_SNOW, "networks": {}}
    by = {}
    for sid, t, o, hs, net, u, v in rows:
        if 0 <= hs < 600:
            by.setdefault(net, []).append((sid, t, o, hs, math.hypot(u, v) * 3.6))
    for net, rs in sorted(by.items()):
        st = np.array([r[0] for r in rs], dtype=object)
        t, o, hs, s = (np.array([r[i] for r in rs], float) for i in (1, 2, 3, 4))
        keep = np.zeros(len(o), bool)
        for sid in set(st):  # stations whose snow actually changed (≥ 30 cm range)
            m = st == sid
            if m.sum() >= 72 and np.ptp(hs[m]) >= 30:
                keep |= m
        if keep.sum() < 200:
            out["networks"][net] = {"stations": 0, "note": "too little snow-depth change"}
            continue
        st, t, o, hs, s = st[keep], t[keep], o[keep], hs[keep], s[keep]
        wt = np.zeros(len(o))
        for sid in set(st):
            wt[st == sid] = 1.0 / (st == sid).sum()
        fold = ((t.astype(np.int64) // WEEK) - int(t.min()) // WEEK) % CV_FOLDS

        def fit_pred(f_all, tr, te):
            """Per-station scale (MAE) on training weeks applied to s x factor on the test weeks."""
            p = np.full(te.sum(), np.nan)
            idx = np.where(te)[0]
            for sid in set(st[te]):
                mtr, mte = tr & (st == sid), st[idx] == sid
                if mtr.sum() < 24:
                    continue
                b = mae_scale(s[mtr] * f_all[mtr], o[mtr])
                p[mte] = b * s[idx][mte] * f_all[idx][mte]
            return p

        ones = np.ones(len(o))
        pred0, pred1, hpick = np.full(len(o), np.nan), np.full(len(o), np.nan), []
        for f in range(CV_FOLDS):
            te, tr = fold == f, fold != f
            if te.sum() < 24:
                continue
            pred0[te] = fit_pred(ones, tr, te)
            # mast height chosen on the training weeks only
            errs = []
            for H in HGRID:
                fac = snow_factor(hs, H)
                inner = fit_pred(fac, tr, tr)
                ok = ~np.isnan(inner)
                errs.append(_mae(inner[ok], o[tr][ok], wt[tr][ok]))
            H = HGRID[int(np.nanargmin(errs))]
            hpick.append(H)
            pred1[te] = fit_pred(snow_factor(hs, H), tr, te)
        ok = ~np.isnan(pred0) & ~np.isnan(pred1)
        # the within-station slope of log(obs / model) against snow depth, per metre
        y = np.log(np.maximum(o, 0.5) / np.maximum(s, 0.5))
        yd, xd = y.copy(), hs / 100.0
        for sid in set(st):
            m = st == sid
            yd[m] -= np.average(y[m]); xd[m] = xd[m] - np.average(xd[m])
        slope = float(np.sum(wt * xd * yd) / np.sum(wt * xd * xd))
        exp = {H: round(float(np.log(snow_factor(100, H))), 3) for H in (3.0, 5.0, 10.0)}
        a, b = _mae(pred0[ok], o[ok], wt[ok]), _mae(pred1[ok], o[ok], wt[ok])
        out["networks"][net] = {
            "stations": len(set(st)), "hours": int(ok.sum()), "hs_median": float(np.median(hs)),
            "slope_per_m": round(slope, 3), "expected_per_m": exp,
            "cv_plain": round(a, 2), "cv_snow": round(b, 2), "mast_m": hpick,
            "passes": bool(b < a - MARGIN)}
    return out


def interp(days: float = 60, model: str = "hrdps", step_h: int = 3) -> dict:
    """Rebuild the hours between 3-hourly steps of an hourly model by (a) linear u/v and (b) linear
    speed with the direction turned the short way, and score both against the real hourly model wind
    and against the observations."""
    since = int(time.time() - days * 86400)
    with closing(verify.connect()) as c:
        rows = c.execute("""SELECT a.station, a.t, a.u10, a.v10, o.spd FROM fc_arch a
                            LEFT JOIN obs o ON o.station = a.station AND o.t = a.t
                            WHERE a.model = ? AND a.t >= ? AND a.u10 IS NOT NULL ORDER BY a.station, a.t""",
                         (model, since)).fetchall()
    by = {}
    for sid, t, u, v, o in rows:
        by.setdefault(sid, {})[t] = (u * 3.6, v * 3.6, o)
    S = step_h * 3600
    e = {"uv": [], "sd": [], "obs_uv": [], "obs_sd": [], "obs_true": [], "turn": [], "st": []}
    for sid, ts in by.items():
        for t0 in [t for t in ts if t % S == 0]:
            t1 = t0 + S
            if t1 not in ts:
                continue
            (u0, v0, _), (u1, v1, _) = ts[t0], ts[t1]
            s0, s1 = math.hypot(u0, v0), math.hypot(u1, v1)
            a0, a1 = math.atan2(u0, v0), math.atan2(u1, v1)
            da = (a1 - a0 + math.pi) % (2 * math.pi) - math.pi
            for h in range(1, step_h):
                t = t0 + h * 3600
                if t not in ts:
                    continue
                f = h / step_h
                uv = math.hypot(u0 + f * (u1 - u0), v0 + f * (v1 - v0))
                sd = s0 + f * (s1 - s0)
                u, v, o = ts[t]
                true = math.hypot(u, v)
                e["uv"].append(uv - true); e["sd"].append(sd - true); e["turn"].append(abs(math.degrees(da)))
                e["st"].append(sid)
                e["obs_uv"].append(np.nan if o is None else abs(uv - o))
                e["obs_sd"].append(np.nan if o is None else abs(sd - o))
                e["obs_true"].append(np.nan if o is None else abs(true - o))
    a = {k: np.array(v, dtype=object if k == "st" else float) for k, v in e.items()}
    if not len(a["uv"]):
        return {"model": model, "n": 0}
    big = a["turn"] >= 90
    om = ~np.isnan(a["obs_uv"])
    r = lambda x: round(float(x), 2)
    return {
        "model": model, "days": days, "step_h": step_h, "n": int(len(a["uv"])),
        "vs_model": {"uv_bias": r(np.mean(a["uv"])), "uv_mae": r(np.mean(np.abs(a["uv"]))),
                     "sd_bias": r(np.mean(a["sd"])), "sd_mae": r(np.mean(np.abs(a["sd"])))},
        "turn_ge_90": {"share": r(big.mean()), "uv_bias": r(np.mean(a["uv"][big])) if big.any() else None,
                       "sd_bias": r(np.mean(a["sd"][big])) if big.any() else None},
        "vs_obs": {"n": int(om.sum()), "uv": r(np.mean(a["obs_uv"][om])), "sd": r(np.mean(a["obs_sd"][om])),
                   "hourly_model": r(np.mean(a["obs_true"][om]))},
    }


# ---------------------------------------------------------------- mixing (0.24)

LAPSE_BINS = (-99, 0.0, 3.0, 5.0, 6.5, 99)        # K/km between the station and 700 hPa
CAPE_BINS = (-1, 1, 50, 200, 1e9)                  # J/kg
AGRID = np.round(np.arange(-0.15, 0.1501, 0.01), 2)  # w change per K/km of lapse rate


def _mix_rows(conn, since: int, model: str):
    q = """SELECT a.station, a.t, a.u10, a.v10, a.u7, a.v7, a.t2, a.t7, a.z7, a.cape, o.spd, o.gust, s.elev
           FROM fc_arch a JOIN obs o ON o.station = a.station AND o.t = a.t JOIN station s ON s.id = a.station
           WHERE a.model = ? AND a.t >= ? AND o.spd IS NOT NULL AND a.t2 IS NOT NULL AND a.t7 IS NOT NULL
             AND a.z7 IS NOT NULL AND s.elev IS NOT NULL"""
    return conn.execute(q, (model, since)).fetchall()


def mixing(days: float = 60, model: str = "hrdps") -> dict:
    """Does the air's stability (lapse rate from the station's height to 700 hPa, a stand-in for how
    deep the mixed layer is) or CAPE change how much of the 700 hPa wind reaches the station?

    1. Descriptive: per lapse-rate and CAPE bin on the open stations, the best 700 hPa share w (with
       its own MAE scale) and the gust factor observed.
    2. The test: w = w_calib(elev) + a * (lapse - 6.5 K/km), clipped to [0, 1], a and the scale fitted
       on training weeks, against a = 0; whole-week CV, each station equal, MARGIN to pass."""
    from . import calib as C
    since = int(time.time() - days * 86400)
    with closing(verify.connect()) as c:
        rows = _mix_rows(c, since, model)
    g = (read_calib().get("models", {}).get(model) or {}).get("global") or {"lo": 1000, "hi": 3800, "wmax": 0.6}
    if not rows:
        return {"model": model, "n": 0}
    A = {k: np.array([r[i] for r in rows], dtype=object if k == "st" else float)
         for i, k in enumerate(("st", "t", "u10", "v10", "u7", "v7", "t2", "t7", "z7", "cape", "o", "og", "elev"))}
    dz = A["z7"] - A["elev"]
    lapse = np.where(dz > 300, (A["t2"] - A["t7"]) / np.maximum(dz, 1) * 1000, np.nan)
    mean_o = {sid: A["o"][A["st"] == sid].mean() for sid in set(A["st"])}
    keep = ~np.isnan(lapse) & np.array([mean_o[s] >= C.OPEN_KMH for s in A["st"]])
    A = {k: v[keep] for k, v in A.items()}
    lapse = lapse[keep]
    st, o = A["st"], A["o"]
    wt = np.zeros(len(o))
    for sid in set(st):
        wt[st == sid] = 1.0 / (st == sid).sum()
    w0 = C.smooth(A["elev"], g["lo"], g["hi"], g["wmax"])

    def speed(w):
        return np.hypot(A["u10"] + w * (A["u7"] - A["u10"]), A["v10"] + w * (A["v7"] - A["v10"])) * 3.6

    out = {"model": model, "days": days, "n": int(len(o)), "stations": len(set(st)), "global": g, "bins": {}}
    WG = np.round(np.arange(0, 1.001, 0.05), 2)
    for name, x, edges in (("lapse_K_per_km", lapse, LAPSE_BINS), ("cape", A["cape"], CAPE_BINS)):
        rowsb = []
        for lo, hi in zip(edges[:-1], edges[1:]):
            m = (x > lo) & (x <= hi) & ~np.isnan(x)
            if m.sum() < 100:
                continue
            errs = []
            for w in WG:
                s = speed(np.full(len(o), w))
                errs.append(_mae(mae_scale(s[m], o[m], wt[m]) * s[m], o[m], wt[m]))
            gm = m & (o >= 10) & ~np.isnan(A["og"])
            rowsb.append({"bin": [lo, hi], "hours": int(m.sum()), "best_w": float(WG[int(np.argmin(errs))]),
                          "obs_mean": round(float(np.average(o[m], weights=wt[m])), 1),
                          "gust_factor": round(float(np.median(A["og"][gm] / o[gm])), 2) if gm.sum() > 30 else None})
        out["bins"][name] = rowsb
    fold = ((A["t"].astype(np.int64) // WEEK) - int(A["t"].min()) // WEEK) % CV_FOLDS

    def pred(a, tr, te):
        w = np.clip(w0 + a * (lapse - 6.5), 0, 1)
        s = speed(w)
        return mae_scale(s[tr], o[tr], wt[tr]) * s[te]

    p0, p1, picks = np.full(len(o), np.nan), np.full(len(o), np.nan), []
    for f in range(CV_FOLDS):
        te, tr = fold == f, fold != f
        if te.sum() < 24 or tr.sum() < 100:
            continue
        p0[te] = pred(0.0, tr, te)
        errs = [_mae(pred(a, tr, tr), o[tr], wt[tr]) for a in AGRID]
        a = float(AGRID[int(np.argmin(errs))])
        picks.append(a)
        p1[te] = pred(a, tr, te)
    ok = ~np.isnan(p0)
    a0, a1 = _mae(p0[ok], o[ok], wt[ok]), _mae(p1[ok], o[ok], wt[ok])
    out["test"] = {"cv_plain": round(a0, 2), "cv_stability": round(a1, 2), "a_per_fold": picks,
                   "passes": bool(a1 < a0 - MARGIN)}

    # 2b. A step instead of a line: under an inversion (lapse below L) the share is w_inv, else the
    # calibrated w. The bins show the coarse models want the full 700 hPa wind under inversions.
    def pred_step(L, w_inv, tr, te):
        w = w0 if L is None else np.where(lapse < L, w_inv, w0)
        s = speed(w)
        return mae_scale(s[tr], o[tr], wt[tr]) * s[te]

    p2, steps = np.full(len(o), np.nan), []
    grid = [(None, 0.0)] + [(L, wi) for L in (-2.0, 0.0, 2.0) for wi in np.round(np.arange(0, 1.001, 0.1), 1)]
    for f in range(CV_FOLDS):
        te, tr = fold == f, fold != f
        if te.sum() < 24 or tr.sum() < 100:
            continue
        errs = [_mae(pred_step(L, wi, tr, tr), o[tr], wt[tr]) for L, wi in grid]
        L, wi = grid[int(np.argmin(errs))]
        steps.append(None if L is None else [L, float(wi)])
        p2[te] = pred_step(L, wi, tr, te)
    a2 = _mae(p2[ok], o[ok], wt[ok])
    out["test_step"] = {"cv_plain": round(a0, 2), "cv_step": round(a2, 2), "per_fold": steps,
                        "passes": bool(a2 < a0 - MARGIN)}

    # 3. Gusts: observed gust against (a) the model's gust scaled on training weeks, (b) the observed-wind
    # forecast (plain calibrated speed) times a gust factor per stability/CAPE class, from training weeks.
    gm = ~np.isnan(A["og"]) & (o >= 5)
    cls = np.where(lapse < 0, 0, np.where(A["cape"] >= 50, 2, np.where(A["cape"] >= 1, 1, 3)))
    base = speed(w0)
    pg0, pg1 = np.full(len(o), np.nan), np.full(len(o), np.nan)
    for f in range(CV_FOLDS):
        te, tr = (fold == f) & gm, (fold != f) & gm
        if te.sum() < 24 or tr.sum() < 100:
            continue
        b = mae_scale(base[tr], o[tr], wt[tr])
        gf_all = float(np.median(A["og"][tr] / o[tr]))
        pg0[te] = gf_all * b * base[te]
        for k in range(4):
            mk = tr & (cls == k)
            gf = float(np.median(A["og"][mk] / o[mk])) if mk.sum() >= 50 else gf_all
            pg1[te & (cls == k)] = gf * b * base[te & (cls == k)]
    okg = ~np.isnan(pg0) & ~np.isnan(pg1)
    g0, g1 = _mae(pg0[okg], A["og"][okg], wt[okg]), _mae(pg1[okg], A["og"][okg], wt[okg])
    out["test_gust"] = {"cv_one_factor": round(g0, 2), "cv_by_class": round(g1, 2),
                        "classes": "0 inversion, 1 CAPE 1-50, 2 CAPE >= 50, 3 neutral/no CAPE",
                        "passes": bool(g1 < g0 - MARGIN)}
    return out


def read_calib() -> dict:
    from .store import DATA, read_json
    return read_json(DATA / "verify" / "calib.json", {})


# ---------------------------------------------------------------- boundary-layer height (0.24)

def pbl_backfill(days: float = 45, step_h: int = 3) -> dict:
    """HRDPS boundary-layer height (HPBL_Sfc; the only model here that publishes it) at the stations,
    3-hourly from the ECCC mirror, into table pbl(model, t, station, hpbl, zg): zg is HRDPS's own
    ground height there. Points only, no grids."""
    import tempfile
    from datetime import datetime, timedelta, timezone
    from pathlib import Path
    from . import grib, met
    from . import grid as G
    from .sources import MODELS, Http, NotAvailable
    m, http = MODELS["hrdps"], Http()
    smp = verify.Sampler.from_disk()
    if smp is None:
        return {"error": "no stations"}
    zg = smp(np.frombuffer(met.hgt_path("hrdps").read_bytes(), "<i2").reshape(G.WIND.ny, G.WIND.nx).astype(float))
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    n = 0
    with closing(verify.connect()) as c:
        c.execute("CREATE TABLE IF NOT EXISTS pbl(model TEXT, t INTEGER, station TEXT, hpbl REAL, zg REAL,"
                  " PRIMARY KEY(model, t, station)) WITHOUT ROWID")
        have = {r[0] for r in c.execute("SELECT DISTINCT t FROM pbl WHERE model = 'hrdps'")}
        run = (now - timedelta(days=days)).replace(hour=0)
        while run < now - timedelta(hours=12):
            for lead in range(0, 12, step_h):
                t = int((run + timedelta(hours=lead)).timestamp())
                if t in have:
                    continue
                try:
                    with tempfile.TemporaryDirectory() as tmp:
                        p = Path(tmp) / "hpbl.grib2"
                        p.write_bytes(m._get_field(http, run, lead, "HPBL_Sfc"))
                        h = smp(grib.warp(str(p))[0])
                except (NotAvailable, ValueError, RuntimeError):
                    continue
                with c:
                    c.executemany("INSERT OR REPLACE INTO pbl VALUES ('hrdps',?,?,?,?)",
                                  [(t, sid, round(float(v), 1), round(float(z), 1))
                                   for sid, v, z in zip(smp.ids, h, zg) if np.isfinite(v)])
                n += 1
            run += timedelta(hours=12)
    return {"hours": n}


def pbl(days: float = 45) -> dict:
    """Does it matter whether a station sits inside HRDPS's mixed layer or above it? Above it, the
    station is in the free flow, so the 700 hPa wind should matter more. Per class of
    x = (station height - HRDPS ground) / boundary-layer height: the best 700 hPa share and the
    observed/10 m ratio; then a step test (share w_above where x > 1) under whole-week CV."""
    from . import calib as C
    since = int(time.time() - days * 86400)
    with closing(verify.connect()) as c:
        rows = c.execute("""SELECT a.station, a.t, a.u10, a.v10, a.u7, a.v7, o.spd, s.elev, p.hpbl, p.zg
            FROM pbl p JOIN fc_arch a ON a.model = 'hrdps' AND a.t = p.t AND a.station = p.station
            JOIN obs o ON o.station = p.station AND o.t = p.t JOIN station s ON s.id = p.station
            WHERE p.t >= ? AND o.spd IS NOT NULL AND s.elev IS NOT NULL AND p.hpbl > 0""", (since,)).fetchall()
    if not rows:
        return {"n": 0}
    A = {k: np.array([r[i] for r in rows], dtype=object if k == "st" else float)
         for i, k in enumerate(("st", "t", "u10", "v10", "u7", "v7", "o", "elev", "hpbl", "zg"))}
    mean_o = {sid: A["o"][A["st"] == sid].mean() for sid in set(A["st"])}
    keep = np.array([mean_o[s] >= C.OPEN_KMH for s in A["st"]])
    A = {k: v[keep] for k, v in A.items()}
    st, o = A["st"], A["o"]
    wt = np.zeros(len(o))
    for sid in set(st):
        wt[st == sid] = 1.0 / (st == sid).sum()
    g = (read_calib().get("models", {}).get("hrdps") or {}).get("global") or {"lo": 1000, "hi": 3800, "wmax": 0.6}
    w0 = C.smooth(A["elev"], g["lo"], g["hi"], g["wmax"])
    x = (A["elev"] - A["zg"]) / A["hpbl"]

    def speed(w):
        return np.hypot(A["u10"] + w * (A["u7"] - A["u10"]), A["v10"] + w * (A["v7"] - A["v10"])) * 3.6

    WG = np.round(np.arange(0, 1.001, 0.05), 2)
    out = {"n": int(len(o)), "stations": len(set(st)), "hpbl_median": round(float(np.median(A["hpbl"]))),
           "share_above": round(float((x > 1).mean()), 2), "classes": []}
    for lo, hi in ((-99, 0), (0, 0.5), (0.5, 1), (1, 2), (2, 99)):
        m = (x > lo) & (x <= hi)
        if m.sum() < 100:
            continue
        errs = [_mae(mae_scale(speed(np.full(len(o), w))[m], o[m], wt[m]) * speed(np.full(len(o), w))[m], o[m], wt[m]) for w in WG]
        s10 = speed(np.zeros(len(o)))
        out["classes"].append({"x": [lo, hi], "hours": int(m.sum()), "best_w": float(WG[int(np.argmin(errs))]),
                               "obs_over_10m": round(float(np.median(o[m] / np.maximum(s10[m], 1))), 2),
                               "hpbl_median": round(float(np.median(A["hpbl"][m])))})
    fold = ((A["t"].astype(np.int64) // WEEK) - int(A["t"].min()) // WEEK) % CV_FOLDS

    def pred(wa, tr, te):
        w = w0 if wa is None else np.where(x > 1, wa, w0)
        s = speed(w)
        return mae_scale(s[tr], o[tr], wt[tr]) * s[te]

    p0, p1, picks = np.full(len(o), np.nan), np.full(len(o), np.nan), []
    opts = [None] + list(np.round(np.arange(0, 1.001, 0.1), 1))
    for f in range(CV_FOLDS):
        te, tr = fold == f, fold != f
        if te.sum() < 24 or tr.sum() < 100:
            continue
        p0[te] = pred(None, tr, te)
        errs = [_mae(pred(wa, tr, tr), o[tr], wt[tr]) for wa in opts]
        wa = opts[int(np.argmin(errs))]
        picks.append(None if wa is None else float(wa))
        p1[te] = pred(wa, tr, te)
    ok = ~np.isnan(p0)
    a0, a1 = _mae(p0[ok], o[ok], wt[ok]), _mae(p1[ok], o[ok], wt[ok])
    out["test"] = {"cv_plain": round(a0, 2), "cv_pbl": round(a1, 2), "w_above_per_fold": picks,
                   "passes": bool(a1 < a0 - MARGIN)}
    return out


# ---------------------------------------------------------------- precipitation at run starts (B10)

class _Clock:
    """Stands in for the time module: only sleeping and slow answers pass time."""

    def __init__(self):
        self.now = 0.0

    def time(self):
        return self.now

    monotonic = time

    def sleep(self, s):
        self.now += s


class _Upstream:
    """Stands in for urllib's urlopen: ECCC files whose content is one number, with 1 mm/h of precipitation
    in every run. Only the runs in `runs` are published. `mode` is what happens to the precipitation of the
    runs in `bad`: "gone", "slow gone" (a 404 after 9 s), "hang", "429" or "cut"; `on_bad` is called first."""

    def __init__(self, clock, runs=()):
        self.clock, self.runs, self.bad, self.mode = clock, set(runs), set(), "gone"
        self.asked, self.on_bad = [], lambda: None

    def __call__(self, req, timeout):
        import io
        import re
        import urllib.error
        from email.message import Message
        url, hdr = req.full_url, Message()
        self.clock.now += 0.2

        def fail(code):
            raise urllib.error.HTTPError(url, code, "", hdr, None)

        day, hh, name = re.search(r"/(\d{8})T(\d\d)Z_MSC_(.*)$", url).groups()
        acc = re.search(r"Accum(\d)h", name)
        if day + hh not in self.runs:
            fail(404)
        body = b"3000" if "0700" in name and ("HGT" in name or "Height" in name) else b"-5"
        if acc:
            self.asked.append(day + hh)
            body = acc.group(1).encode() + b".0"
        hdr["Content-Length"] = str(len(body))
        if acc and day + hh in self.bad:
            self.on_bad()
            wait = {"hang": 1e9, "slow gone": 9.0}.get(self.mode, 0.0)
            self.clock.now += min(wait, timeout)
            if wait > timeout:
                raise TimeoutError("timed out")
            if self.mode == "429":
                hdr["Retry-After"] = "300"
                fail(429)
            if self.mode == "cut":
                body = body[:1]
            else:
                fail(404)
        r = io.BytesIO(body)
        r.headers = hdr
        return r


class _Killed(BaseException):
    """Stands in for a SIGKILL: no `except Exception` sees it."""


def gust_selfcheck() -> list[tuple[str, bool]]:
    """Offline: ECMWF names its gust 10fg3 at steps 93-144 and 10fg elsewhere (index lines cut to the gust)."""
    import json
    import tempfile
    from datetime import datetime, timedelta, timezone
    from pathlib import Path
    from unittest import mock

    from osgeo import gdal, osr

    from . import grib, ingest
    from . import grid as G
    from .sources import MODELS, NotAvailable

    res = []
    day = datetime(2026, 12, 10, tzinfo=timezone.utc)
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        # one GRIB2 message of 12.5 m/s around the area, standing for the byte range
        mem = gdal.GetDriverByName("MEM").Create("", 140, 70, 1, gdal.GDT_Float64)
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(4326)
        mem.SetProjection(srs.ExportToWkt())
        mem.SetGeoTransform((-160, 0.5, 0, 75, 0, -0.5))
        mem.GetRasterBand(1).Fill(12.5)
        gdal.GetDriverByName("GRIB").CreateCopy(str(tmp / "one.grib2"), mem)
        body = (tmp / "one.grib2").read_bytes()

        class Fake:
            def __init__(self, *params):
                self.params, self.ranges = params, []

            def get(self, url, rng=None):
                if rng:
                    self.ranges.append(rng)
                    return body
                return "\n".join(json.dumps({"param": p, "_offset": 1000 * i, "_length": len(body)})
                                 for i, p in enumerate(self.params)).encode()

        def gust(lead, *params):
            http = Fake(*params)
            try:
                path = MODELS["ecmwf"].fetch_gust(http, day, lead, tmp)
            except NotAvailable:
                return None, None
            with mock.patch.object(ingest, "DATA", tmp):
                ingest.store_gust("ecmwf", day + timedelta(hours=lead), grib.warp(str(path))[0])
            stored = np.fromfile(tmp / "gust" / "ecmwf" / f"{ingest._key(day + timedelta(hours=lead))}.bin", "<i2")
            return float(np.median(stored)) / ingest.WIND_SCALE, http.ranges[0][0]

        res.append(("a step with only 10fg3 stores a gust", gust(96, "10u", "10fg3")[0] == 12.5))
        res.append(("10fg is read before 10fg3", gust(150, "10fg3", "10fg") == (12.5, 1000)))
        res.append(("a step with neither has no gust", gust(99, "10u")[0] is None))
    return res


def snow_rewrite_selfcheck() -> list[tuple[str, bool]]:
    """Offline: snow.build on top of stored files gives what a build from nothing gives, and writes only the
    hours whose content changed: with hours added, with the oldest dropped, and after a kill halfway."""
    import os
    import tempfile
    from pathlib import Path
    from unittest import mock

    from . import grid as G
    from . import snow, tiles
    from .store import write_bin

    g, rng = G.Grid(0, 0, 1, 1, 10, 9), np.random.default_rng(3)
    keys = [f"202612{1 + h // 24:02d}{h % 24:02d}" for h in range(0, 240, 3)]
    res = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)

        def store(k):
            write_bin(root / "wind" / "m" / f"{k}.bin", rng.integers(-2500, 2500, (g.ny, g.nx, 4)).astype("<i2").tobytes())
            met = np.stack([np.full((g.ny, g.nx), x) for x in (-800, -1500, 3000, 100)], -1)
            write_bin(root / "met" / "m" / f"{k}.bin", met.astype("<i2").tobytes())

        def build(ks):
            return snow.build("m", {"hours": {k: 1 for k in ks}, "met": {k: 1 for k in ks}}, g=g, data=root)

        def files():
            d = root / "snow" / "m"
            return {str(p.relative_to(d)): p.read_bytes() for p in d.rglob("*") if p.is_file()}

        def as_new(ks):
            """Whether what is stored is what a build from nothing writes."""
            have = files()
            (root / "snow" / "m").rename(root / "aside")
            build(ks)
            same = files() == have
            (root / "snow" / "m").rename(root / f"new{len(res)}-{len(ks)}")
            (root / "aside").rename(root / "snow" / "m")
            return same

        def changed(before, after):
            return sum(before.get(f"{k}.bin") != after.get(f"{k}.bin") for k in keys if f"{k}.bin" in after)

        for k in keys:
            store(k)
        build(keys[:-4])
        n = build(keys)
        res.append((f"snow transport: 4 hours added, {n} written, as a build from nothing", n == 4 and as_new(keys)))
        before = files()
        n = build(keys[1:])
        res.append((f"snow transport: the oldest hour dropped, only the {n} hours that differ written, as a build from nothing",
                    n == changed(before, files()) > 60 and as_new(keys[1:])))
        for k in keys[40:]:
            store(k)
        with mock.patch.object(tiles, "write", mock.Mock(side_effect=_Killed("tiles"))):
            try:
                build(keys[1:])
            except _Killed:
                pass
        build(keys[1:])
        res.append(("snow transport: killed before an hour's tiles, the next build writes them", as_new(keys[1:])))
        d = root / "snow" / "m" / keys[50]  # as such a kill left it before 0.60: old tiles, new full file
        write_bin(d / "0_0.bin", bytes(len((d / "0_0.bin").read_bytes())))
        t = (d / "o.bin").stat().st_mtime - 3600
        os.utime(d / "o.bin", (t, t))
        n = build(keys[1:])
        res.append(("snow transport: tiles much older than their full file are written again", n == 1 and as_new(keys[1:])))
    return res


def global_selfcheck() -> list[tuple[str, bool]]:
    """Offline: 1 mm/h of steady rain as the IFS, AIFS and GFS publish it (metres since the start, mm since the
    start, mm since the last multiple of 6 h) is stored as 1 mm/h at every step; no gust is not a calm one."""
    import json
    import tempfile
    import urllib.request
    from http.client import IncompleteRead
    from dataclasses import replace
    from datetime import datetime, timezone
    from pathlib import Path
    from unittest import mock

    from osgeo import gdal, osr

    from . import met
    from .sources import MODELS, Failed, Http, Later, NotAvailable

    res = []
    day = datetime(2026, 12, 10, tzinfo=timezone.utc)
    with tempfile.TemporaryDirectory() as d:
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(4326)

        def body(value: float) -> bytes:
            mem = gdal.GetDriverByName("MEM").Create("", 140, 70, 1, gdal.GDT_Float64)
            mem.SetProjection(srs.ExportToWkt())
            mem.SetGeoTransform((-160, 0.5, 0, 75, 0, -0.5))
            mem.GetRasterBand(1).Fill(value)
            out = Path(d) / "one.grib2"
            gdal.GetDriverByName("GRIB").CreateCopy(str(out), mem)
            return out.read_bytes()

        class Server:
            """Files of (index entry, value) records, as `records` gives them for a lead."""

            def __init__(self, lead_of, records, index):
                self.lead_of, self.records, self.index = lead_of, records, index

            def get(self, url, rng=None):
                recs, pos = [], 0
                for entry, value in self.records(self.lead_of(url)):
                    b = body(value)
                    recs.append((entry, pos, b))
                    pos += len(b)
                if rng:
                    return next(b for _, off, b in recs if off == rng[0])
                return "\n".join(self.index(i, e, off, len(b)) for i, (e, off, b) in enumerate(recs)).encode()

        def rates(model, server) -> list[int]:
            with tempfile.TemporaryDirectory(dir=d) as tmp:
                return [int(np.median(met.rate(model.fetch_apcp(server, day, lead, Path(tmp))))) for lead in model.leads[1:]]

        for key, per_h in (("ecmwf", 0.001), ("aifs", 1.0)):
            m = replace(MODELS[key], leads=(0, 6, 12))
            srv = Server(lambda u: int(u.split("-")[-3].rstrip("h")), lambda lead, k=per_h: [("tp", lead * k)],
                         lambda i, e, off, n: json.dumps({"param": e, "_offset": off, "_length": n}))
            res.append((f"{key}: steady rain is stored as it falls", rates(m, srv) == [100, 100]))

        def gfs(lead):
            b = (lead - 1) // 6 * 6
            return [(f"{b}-{lead} hour acc fcst", lead - b), (f"0-{lead} hour acc fcst" if lead % 24 else f"0-{lead // 24} day acc fcst", lead)]
        srv = Server(lambda u: int(u.removesuffix(".idx")[-3:]), gfs,
                     lambda i, e, off, n: f"{i + 1}:{off}:d=2026121000:APCP:surface:{e}:")
        m = replace(MODELS["gfs"], leads=(0, 3, 6, 9, 12, 18, 24, 36, 48))
        res.append(("gfs: steady rain is stored as it falls, at 3, 6 and 12 h steps", rates(m, srv) == [100] * 8))
        # every field from its own record and its own model's files: u is not v, and the gust is the gust
        codes = {"10u": 1.0, "10v": 2.0, ("u", "700"): 3.0, ("v", "700"): 4.0, "10fg": 5.0, "2t": 270.0, ("t", "700"): 260.0,
                 ("gh", "700"): 3000.0, "tcc": 60.0}
        noaa = {"UGRD:10 m above ground": 1.0, "VGRD:10 m above ground": 2.0, "UGRD:700 mb": 3.0, "VGRD:700 mb": 4.0,
                "GUST:surface": 5.0, "TMP:2 m above ground": 270.0, "TMP:700 mb": 260.0, "HGT:700 mb": 3000.0,
                "TCDC:entire atmosphere": 60.0}
        ec = Server(lambda u: 6, lambda lead: list(codes.items()), lambda i, e, off, n: json.dumps(
            {"param": e if isinstance(e, str) else e[0], "_offset": off, "_length": n} | ({} if isinstance(e, str) else {"levelist": e[1]})))
        us = Server(lambda u: 6, lambda lead: list(noaa.items()), lambda i, e, off, n: f"{i + 1}:{off}:d=2026121000:{e}:6 hour fcst:")
        for key, srv, where in (("ecmwf", ec, "/ifs/"), ("aifs", ec, "/aifs-single/"), ("gfs", us, "/atmos/gfs.t00z.pgrb2.0p25.f006")):
            m, urls = MODELS[key], []

            class Seen:
                def get(self, url, rng=None, srv=srv, urls=urls):
                    urls.append(url)
                    return srv.get(url, rng)

            with tempfile.TemporaryDirectory(dir=d) as tmp:
                t = Path(tmp)
                files = [*m.fetch(Seen(), day, 6, "10m", t), *m.fetch(Seen(), day, 6, "700", t)]
                if key != "aifs":  # no gust, and its cloud wants the layers too
                    files += [m.fetch_cloud(Seen(), day, 6, t)["total"], m.fetch_gust(Seen(), day, 6, t)]
                got = [round(float(gdal.Open(str(f)).ReadAsArray().mean()), 1) for f in files]
            want = [1.0, 2.0, 3.0, 4.0] + ([] if key == "aifs" else [60.0, 5.0])
            res.append((f"{key}: each field is its own, from its own files {got}", got == want and all(where in u for u in urls)))
        # the mirror without the step (404), and the mirror in trouble: both times the origin's file is used
        cls = type(MODELS["ecmwf"])
        for err, again in ((NotAvailable("404"), 1), (Failed("timed out"), 0)):
            asked = []

            class Two:
                def get(self, url, rng=None):
                    asked.append("mirror" in url)
                    if "mirror" in url:
                        raise err
                    return body(12.0) if rng else json.dumps({"param": "2t", "_offset": 0, "_length": 9}).encode()

            with mock.patch.object(cls, "bases", ("https://mirror", "https://origin")), mock.patch.object(cls, "down", {}), \
                    tempfile.TemporaryDirectory(dir=d) as tmp:
                for lead in (3, 6):
                    ok = MODELS["ecmwf"]._get(Two(), day, lead, Path(tmp), {"t": ("2t", None)})["t"].exists()
            res.append((f"ecmwf: the origin stands in for the mirror ({err})", ok and sum(asked) == 1 + again))
        # AIFS is at the mirror first: while that can't be asked, the origin's 404 means later, not never
        class Early(Http):
            def get(self, url, rng=None, head=False, once=False):
                asked.append((url.split("/")[2], once))
                raise Failed("cut off") if "mirror" in url else NotAvailable("404")

        asked = []
        with mock.patch.object(cls, "bases", ("https://mirror", "https://origin")), mock.patch.object(cls, "down", {}):
            whole = MODELS["aifs"].complete(Early(), day)
            for _ in range(2):
                try:
                    MODELS["aifs"].fetch(Early(), day, 6, "10m", Path(d))
                    kind = None
                except NotAvailable as e:
                    kind = type(e)
        res.append(("aifs: a mirror that fails once, on the first look at a run, rests; the run's leads are asked for later",
                    not whole and kind is Later and asked == [("mirror", True)] + [("origin", False)] * 3))

        class Cut:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): raise IncompleteRead(b"x", 5)

        with mock.patch.object(urllib.request, "urlopen", lambda *a, **k: Cut()), mock.patch("time.sleep"):
            h = Http()
            try:
                h.get("https://x/y")
                cut = False
            except Failed:
                cut = h.requests == 4
        res.append(("a body cut short is read again, then a failure", cut))
        try:
            MODELS["aifs"].fetch_gust(None, day, 6, Path(d))
            res.append(("aifs: has no gust", False))
        except NotAvailable:
            res.append(("aifs: has no gust", True))
    return res


def archive_selfcheck() -> list[tuple[str, bool]]:
    """Offline: days of archive top-ups with two new models: never over the hourly limit, a refused model is asked
    for again an hour later, and each new one has its history within hours."""
    import json
    import re
    import tempfile
    from pathlib import Path
    from unittest import mock

    from . import archive

    res, clock, seen = [], [1_798_200_000.0], []

    class OpenMeteo:
        requests, refuse = 0, True

        def get(self, url):
            n, m = url.split("latitude=")[1].split("&")[0].count(",") + 1, re.search(r"models=(\w+)", url)[1]
            span = re.search(r"start_date=(\S{10})&end_date=(\S{10})", url)
            days = (np.datetime64(span[2]) - np.datetime64(span[1])).astype(int) + 1 if span else 6
            seen.append((clock[0], m, n * max(1, days / 14), days))
            if self.refuse and m == "gfs_global":
                self.refuse = False
                raise archive.NotAvailable("429")
            return json.dumps([{"hourly": {"time": [int(clock[0]) - 7200]} | {k: [1.0] for k in archive.VARS.split(",")}}] * n)

    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        (root / "verify").mkdir()
        (root / "stations.json").write_text(json.dumps({"stations": [{"id": i, "lat": 50, "lng": -115} for i in range(405)]}))
        (root / "verify" / "calib.json").write_text(json.dumps({"models": {"m": {"stations": {str(i): {"open": True} for i in range(158)}}}}))
        with mock.patch.object(archive, "DATA", root), mock.patch.object(archive, "STATE", root / "state" / "archive.json"), \
                mock.patch.object(archive.verify, "DB", root / "v.sqlite"), mock.patch.object(archive, "ENABLED", list(archive.OM_MODELS)), \
                mock.patch.object(archive.time, "time", lambda: clock[0]):
            om = OpenMeteo()
            for _ in range(3 * 24 * 4):
                archive.update(http=om)
                clock[0] += 900
    worst = max(sum(w for t, _, w, _ in seen if t0 - 3600 < t <= t0) for t0 in {t for t, *_ in seen})
    first = {m: min(t for t, k, _, days in seen if k == m and days > 30) - 1_798_200_000 for m in archive.OM_MODELS.values()}
    gfs = sorted({t for t, k, *_ in seen if k == "gfs_global"})
    res.append((f"archive: at most {worst:.0f} weighted calls in an hour", worst <= archive.CALLS_PER_HOUR))
    res.append(("archive: a refused model is asked again after an hour, then daily", gfs[1] - gfs[0] == 3600 and gfs[2] - gfs[1] == 86400))
    res.append((f"archive: every model's history is asked for within {max(first.values()) / 3600:.0f} h", max(first.values()) <= 6 * 3600))
    return res


def precip_selfcheck() -> list[tuple[str, bool]]:
    """Offline: whole ingest passes over steady rain, for hourly and 3-hourly models, summed as
    web/src/lib/met.ts does (each rate covers the time since the frame before). Then what a browser
    sees while passes run, fail and are killed."""
    import contextlib
    import json
    import errno
    import logging
    import os
    import shutil
    import tempfile
    import urllib.request
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from pathlib import Path
    from unittest import mock

    from . import archive, calib, gap, grib, ingest, met, series, snow, sources, stations, tiles
    from . import grid as G
    from .sources import MODELS

    g = G.Grid(0, 0, 1, 1, 10, 9)
    day = datetime(2026, 12, 10, tzinfo=timezone.utc)
    res, clock = [], _Clock()

    def k(h):
        return (day + timedelta(hours=h)).strftime(ingest.FMT)

    def number(path):
        try:
            return float(path)
        except ValueError:
            return float(Path(path).read_text())

    def warp(path, *_):
        return np.full((g.ny, g.nx), number(path), np.float32), ""

    def uv(*_):
        return np.full((g.ny, g.nx), 12.0), np.zeros((g.ny, g.nx)), {}

    @contextlib.contextmanager
    def data(name, runs=()):
        """An empty data directory and an upstream with these runs."""
        up = _Upstream(clock, runs)
        root = Path(tmp) / name
        (root / "series").mkdir(parents=True)
        with contextlib.ExitStack() as st:
            for mod in (ingest, met, tiles, series, snow):
                st.enter_context(mock.patch.object(mod, "DATA", root))
            st.enter_context(mock.patch.object(urllib.request, "urlopen", up))
            yield up

    def one_pass(keys, h):
        """(report, manifest, met rebuilds per model) of a whole ingest pass at hour h."""
        with mock.patch.object(ingest, "utcnow", lambda: day + timedelta(hours=h)), \
                mock.patch.object(series, "rebuild", wraps=series.rebuild) as rb:
            rep = ingest.run_once(list(keys))
        built = [c.args[0] for c in rb.call_args_list if c.kwargs.get("kind") == "met"]
        return rep, ingest.load_manifest(), {x: built.count(x) for x in keys}

    def total(m, key):
        """(mm summed from the point series, hours from the first frame to the last, hours missing)."""
        mh = m["models"][key]["met"]
        ks = sorted(mh)
        s = np.frombuffer((ingest.DATA / "series" / key / "m0_0.bin").read_bytes(), "<i2").reshape(len(ks), 8, 8, 4)
        mm = gone = 0
        for i in range(1, len(ks)):
            dt = ingest._hours_between(ks[i - 1], ks[i])
            mm += max(0, s[i, 4, 4, 3]) / met.SCALE_P * dt
            gone += dt * met.precip_missing(mh[ks[i]])
        return mm, ingest._hours_between(ks[0], ks[-1]), gone

    def whole(m, key):
        mm, hours, gone = total(m, key)
        return abs(mm - hours) < 1e-6 and gone == 0 and hours > 48

    def quiet(*_, **__):
        return None

    models = {"hrdps": replace(MODELS["hrdps"], cycles=(0, 6, 12, 18), leads=tuple(range(0, 25)), latency_h=3),
              "rdps": replace(MODELS["rdps"], cycles=(0, 12), leads=tuple(range(0, 37, 3)), latency_h=3),
              "gdps": replace(MODELS["gdps"], cycles=(0, 12), leads=tuple(range(0, 37, 3)), latency_h=3)}
    level = logging.root.manager.disable
    logging.disable(logging.CRITICAL)  # the failures here are meant
    with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as st:
        st.callback(logging.disable, level)
        st.enter_context(mock.patch.dict(MODELS, models))
        for obj, name, new in (
                (G, "WIND", g), (grib, "warp", warp), (grib, "load_uv", uv), (sources, "time", clock), (ingest, "time", clock),
                (sources, "ECCC_HOSTS", ["https://a.test", "https://b.test"]),
                (ingest, "NO_GUST", set()), (ingest, "LOOKBACK_H", 72), (ingest, "HISTORY_DAYS", 7.0),
                (met, "dem_height", lambda km: np.full((g.ny, g.nx), 1500.0)),
                (verify.Sampler, "from_disk", classmethod(quiet)), (verify, "publish", quiet), (verify, "prune_fc", quiet),
                (verify, "connect", lambda: __import__("sqlite3").connect(":memory:")),
                (stations, "update", quiet), (archive, "update", quiet), (gap, "build", quiet), (calib, "publish", quiet)):
            st.enter_context(mock.patch.object(obj, name, new))

        for key in ("hrdps", "rdps"):
            every = models[key].interval
            runs = [k(every * j) for j in range(48 // every)]
            starts = runs[1:]  # nothing is summed before the first frame

            # Runs arriving one by one: each start hour keeps the rate of the run before it.
            with data(f"{key}-live") as up:
                asked = []
                for j, r in enumerate(runs):
                    up.runs.add(r)
                    rep, m, _ = one_pass([key], every * j + 4)
                    asked.append("precip" in rep)
                mh = m["models"][key]["met"]
                res.append((f"{key}: steady rain over {len(runs)} runs sums to 1 mm/h, nothing fetched twice",
                            whole(m, key) and not any(asked)
                            and all(mh[r] == [r, 0, runs[j]] for j, r in enumerate(starts))))
                res.append((f"{key}: later leads are untouched", all(e == [runs[-1], e[1]] and e[1] > 0
                            for q, e in mh.items() if q > runs[-1])))

            # Everything at once, newest run first: no older frame to copy, so it is fetched.
            with data(f"{key}-late", runs):
                rep, m, b1 = one_pass([key], 48)
                early = total(m, key)[2] > 0
                _, m, b2 = one_pass([key], 48.25)
                _, _, b3 = one_pass([key], 48.5)
                st1 = rep["precip"][key]
                res.append((f"{key}: after an outage the older runs fill in by the next pass, one request each, one rebuild a pass",
                            early and whole(m, key) and st1["fetched"] == st1["requests"] == len(starts)
                            and (b1[key], b2[key], b3[key]) == (1, 1, 0)))

            # The older runs are gone: missing, never dry, and not asked for again at once.
            with data(f"{key}-gone", runs) as up:
                with mock.patch.object(ingest, "repair_pass", quiet):
                    one_pass([key], 48)
                up.bad = set(runs)
                first = one_pass([key], 48.25)[0]["precip"][key]
                rep, m, _ = one_pass([key], 48.5)
                again, mh = rep["precip"][key], m["models"][key]["met"]
                res.append((f"{key}: missing stays missing, with no retry the next pass",
                            all(mh[r] == [r, 0] and (met.read(key, r)[..., 3] == met.MISSING_P).all() for r in starts)
                            and first["missing"] == len(starts) and first["requests"] > 0 and again["requests"] == 0))

                # Snow transport: missing snowfall is not a dry step.
                def snow_at_end(prate, entry):
                    for r in starts:
                        a = met.read(key, r)
                        a[..., 3] = prate
                        met.store(key, r, a)
                        mh[r] = [r, 0, *entry]
                    snow.build(key, m["models"][key])
                    return (ingest.DATA / "snow" / key / f"{k(24)}.bin").read_bytes()
                missing, dry, real = snow_at_end(met.MISSING_P, []), snow_at_end(0, ["x"]), snow_at_end(met.SCALE_P, ["x"])
                res.append((f"{key}: snow transport doesn't read missing precipitation as dry", missing == real != dry))

            # A dry lead-0 file left under the older run's entry by an interrupted pass is no evidence.
            with data(f"{key}-crash", runs[:1]) as up:
                one_pass([key], 4)
                a = met.read(key, runs[1])
                a[..., 3] = 0
                met.store(key, runs[1], a)
                up.runs.add(runs[1])
                up.bad.add(runs[0])
                _, m, _ = one_pass([key], every + 4)
                res.append((f"{key}: a dry file from an interrupted pass isn't taken as real",
                            m["models"][key]["met"][runs[1]] == [runs[1], 0]))

        # Upstream in trouble, all models missing every start hour. The forecasts are out before the first
        # repair request, the stage keeps to its cap, no try is used up, and it recovers afterwards.
        keys = list(models)
        runs = [k(6 * j) for j in range(8)]
        new = k(48)
        for mode in ("hang", "429", "cut", "slow gone"):
            with data(f"trouble-{mode}", runs) as up:
                with mock.patch.object(ingest, "repair_pass", quiet):
                    one_pass(keys, 47)
                up.runs.add(new)
                up.bad, up.mode, seen = set(runs), mode, []

                def published():
                    mods = json.loads((ingest.DATA / "manifest.json").read_text())["models"]
                    seen.append((clock.now, all(mods[x]["hours"].get(new) == [new, 0] for x in keys)))

                up.on_bad = published
                stage = []
                for j in range(6):
                    one_pass(keys, 52 + j)
                    stage.append(clock.now - seen[0][0] if seen else 0.0)
                    ok_first = bool(seen) and all(o for _, o in seen) if j == 0 else ok_first and all(o for _, o in seen)
                    seen.clear()
                cap = {"hang": len(keys) * 31, "slow gone": ingest.REPAIR_BUDGET_S + 1}.get(mode, 5)
                res.append((f"upstream {mode}: forecasts come first, the repair stage ends in time "
                            f"({max(stage):.0f} s at most)", ok_first and max(stage) <= cap))
                if mode != "slow gone":
                    up.bad = set()
                    for j in range(6):
                        _, m, _ = one_pass(keys, 58 + j)
                    res.append((f"upstream {mode}: no try is used up, all start hours are repaired afterwards",
                                all(whole(m, x) for x in keys)))

        # A model that fails halfway keeps what it fetched, and the others get their turn.
        with data("halfway", runs) as up:
            with mock.patch.object(ingest, "repair_pass", quiet):
                one_pass(keys, 47)
            up.bad, up.mode = {k(0)}, "cut"  # the oldest start hour, so the last one asked for
            one_pass(keys, 47.25)
            _, m, _ = one_pass(keys, 47.5)
            left = [sum(map(met.precip_missing, list(dict(sorted(m["models"][x]["met"].items())).values())[1:])) for x in keys]
            res.append(("a cut-off download loses nothing fetched before it, nor the next model", left == [1, 1, 1]))

        # Coarser late leads: 1 h of precipitation at a 3 h spacing must not stand for all 3 hours.
        key = "hrdps"
        MODELS[key] = replace(models[key], cycles=(0, 12), leads=(*range(0, 7), *range(9, 25, 3)))
        with data("coarse", [k(0)]) as up:
            one_pass([key], 4)
            up.runs.add(k(12))
            rep, m, _ = one_pass([key], 16)
            res.append(("a rate over other hours than the gap is left out, without a request",
                        m["models"][key]["met"][k(12)] == [k(12), 0] and rep["precip"][key]["requests"] == 0))
            # ... and one that stops matching (here the hour before appears) is taken back.
            mm = m["models"][key]
            mm["met"][k(12)] = [k(12), 0, k(0)]
            res.append(("a stored rate that no longer matches the gap is taken back",
                        ingest.apply_precip(key, mm) == 1 and mm["met"][k(12)] == [k(12), 0]))
        MODELS[key] = models[key]

        # The manifest and the files it stands for (F1), as a browser would load them.
        def wrong():
            """What the manifest on disk promises and the files don't hold: series of another length, hours gone."""
            out = []
            root = ingest.DATA
            for x, mm in json.loads((root / "manifest.json").read_text())["models"].items():
                for kind, (field, pre, planes) in {"wind": ("hours", "", 4), "met": ("met", "m", 4),
                                                   "cloud": ("cloud", "c", 4), "gust": ("gust", "g", 1)}.items():
                    n = len(mm[field])
                    for b in ("0_0", "1_1") if n else ():
                        p = root / "series" / x / f"{pre}{b}.bin"
                        if not p.exists() or p.stat().st_size != n * 64 * planes * 2:
                            out.append(f"{x} {kind} series")
                    out += [f"{x} {kind} {h}" for h in mm[field] if not (root / kind / x / f"{h}.bin").exists()]
                out += [f"{x} tiles {h}" for h in mm["hours"] if not (root / "wind" / x / h / "o.bin").exists()]
            return out

        def files_of(kind, x):
            return {p.stem for p in (ingest.DATA / kind / x).glob("[0-9]*.bin")}

        @contextlib.contextmanager
        def steps(before):
            """Call before(name) ahead of every slow or visible step of a pass. "swap" is a rename that puts
            something live: a series directory, the manifest or its .gz."""
            def hook(name, f):
                def g_(*a, **kw):
                    if name not in ("rename", "replace"):
                        before(name)
                    elif name == "rename" or Path(a[1]).name.startswith("manifest.json") and Path(a[1]).parent == ingest.DATA:
                        before("swap")
                    return f(*a, **kw)
                return g_
            with contextlib.ExitStack() as hooks:
                for obj, name in ((series, "rebuild"), (snow, "build"), (ingest, "ingest_model"), (tiles, "migrate"),
                                  (stations, "update"), (ingest, "repair_pass"), (gap, "build"),
                                  (os, "rename"), (os, "replace")):
                    hooks.enter_context(mock.patch.object(obj, name, hook(name, getattr(obj, name))))
                yield

        keys, week = list(models), 7 * 24
        first, later = [k(0), k(6), k(12)], [k(week), k(week + 6), k(week + 12)]
        with data("in-step", first) as up:
            one_pass(keys, 16)
            seen = []

            def look(name):
                if name != "swap":  # between two swaps is the moment that is left
                    seen.extend(wrong())
            with steps(look):
                one_pass(keys, week + 7)   # only old hours to drop
                up.runs |= set(later)
                _, m, _ = one_pass(keys, week + 16)
            left = {p.stem for x in keys for p in (ingest.DATA / "wind" / x).glob("*.bin")}
            res.append((f"series files, hourly files and manifest agree at every step of a pass {sorted(set(seen), key=lambda x: ('series' not in x, x))[:2]}",
                        not seen and not wrong() and left == {h for x in keys for h in m["models"][x]["hours"]}))

        # A build that fails, or a model that fails halfway through its downloads, leaves that model as it was
        # (or shows what it got) and the next pass puts it right.
        # (The download fails on a pass that drops no old hour: that would hide hours stored but not built.)
        for what, new, h in (("series", later, week + 16), ("download", [k(24)], 28)):
            with data(f"fail-{what}", first) as up:
                _, m0, _ = one_pass(keys, 16)
                up.runs |= set(new)
                bad = mock.Mock(side_effect=OSError("disk full"))
                n = iter(range(10 ** 6))
                real_store, real_rebuild = ingest.store_hour, series.rebuild
                fail = (mock.patch.object(series, "rebuild",
                                          lambda x, *a, **kw: (bad if x == "rdps" else real_rebuild)(x, *a, **kw))
                        if what == "series" else
                        mock.patch.object(ingest, "store_hour",
                                          lambda x, *a: (bad if x == "rdps" and next(n) > 10 else real_store)(x, *a)))
                try:
                    with fail:
                        _, m1, _ = one_pass(keys, h)
                    ok = not wrong() and all(m1["models"][x]["hours"][new[-1]] == [new[-1], 0] for x in ("hrdps", "gdps"))
                    if what == "series":
                        ok = ok and m1["models"]["rdps"] == m0["models"]["rdps"]
                except OSError:
                    ok = False
                _, m2, _ = one_pass(keys, h + 0.25)
                res.append((f"a failed {what} leaves files and manifest in step, and the next pass completes it",
                            bad.called and ok and not wrong()
                            and len(m2["models"]["rdps"]["hours"]) == len(m2["models"]["gdps"]["hours"])))

        # Killed ahead of each step in turn, on the pass that drops old hours and gets new runs. Only a kill
        # between the swaps may leave them out of step, and only until the next start.
        # Two models: the second one's manifest has the same time as the first one's.
        two, at, ok, torn, done = ["hrdps", "rdps"], 0, True, 0, False
        while not done:
            with data(f"killed-{at}", first) as up:
                one_pass(two, 16)
                up.runs |= set(later)
                count = iter(range(10 ** 6))

                def kill(name):
                    if next(count) == at:
                        raise _Killed(name)
                try:
                    with steps(kill):
                        one_pass(two, week + 16)
                    done = True
                except _Killed as e:
                    off = bool(wrong())
                    torn += off
                    ok &= not off or str(e) == "swap"
                    ingest.finish_publish()  # the first thing a new process does
                    ok &= not wrong()
                _, m, _ = one_pass(two, week + 16.25)
                ok &= not wrong() and all(k(week + 12) in m["models"][x]["hours"] for x in two)
                ok &= not list((ingest.DATA / "state" / "publish").glob("*"))
            at += 1
        res.append((f"a pass killed at any of {at - 1} steps ({torn} between the swaps) is in step after a restart",
                    ok and at > 20 and torn >= 4))

        def killed_after_commit(keys, h):
            """A pass that dies between its first commit and the swap."""
            def kill(name):
                if name == "swap" and (ingest.DATA / "state" / "publish" / "next").exists():
                    raise _Killed(name)
            try:
                with steps(kill):
                    one_pass(keys, h)
            except _Killed:
                return True
            return False

        # A commit left behind by a killed pass, found again after another image has published for days.
        key = "hrdps"
        with data("rollback", first) as up:
            one_pass([key], 16)
            up.runs.add(k(24))
            ok = killed_after_commit([key], 28)
            nxt, away = ingest.DATA / "state" / "publish" / "next", ingest.DATA / "away"
            os.rename(nxt, away)  # the other image knows nothing of it
            up.runs |= {k(h) for h in range(30, 121, 6)}
            _, m0, _ = one_pass([key], 124)
            shutil.rmtree(nxt, ignore_errors=True)
            nxt.parent.mkdir(parents=True, exist_ok=True)
            os.rename(away, nxt)
            live = (ingest.DATA / "manifest.json").read_bytes()

            def killed_rmtree(p, *a, **kw):
                next(Path(p).rglob("*.bin")).unlink()
                raise _Killed("rmtree")
            try:  # killed again while it is being deleted: what is left of it must not pass for a commit
                with mock.patch.object(shutil, "rmtree", killed_rmtree):
                    ingest.finish_publish()
                ok = False
            except _Killed:
                ok &= not list(nxt.glob("manifest.json*")) and not wrong()
            ingest.finish_publish()
            ok &= (ingest.DATA / "manifest.json").read_bytes() == live and not wrong() and not nxt.exists()
            _, m1, _ = one_pass([key], 124.25)
            res.append(("a commit older than the live manifest is dropped, and no hour is lost",
                        ok and not wrong() and m1["models"][key]["hours"] == m0["models"][key]["hours"]))

        # shfs with a file of every replaced directory held open: it can be emptied but not deleted.
        real_rmtree = shutil.rmtree

        def held_rmtree(p, ignore_errors=False, *a, **kw):
            p = Path(p)
            if "publish" not in p.parts or not p.exists():
                return real_rmtree(p, ignore_errors, *a, **kw)
            for d, _, files in os.walk(p):
                for x in files:
                    os.unlink(Path(d) / x)
                if files:
                    (Path(d) / ".fuse_hidden0001").touch()
            if not ignore_errors:
                raise OSError(errno.ENOTEMPTY, "Directory not empty", str(p))

        with data("held", first) as up:
            one_pass(keys, 16)
            ok = []
            with mock.patch.object(shutil, "rmtree", held_rmtree):
                for h in (24, 30, 36):  # the swap itself, then passes that find the directories of the last one
                    up.runs.add(k(h))
                    try:
                        _, m, _ = one_pass(keys, h + 4)
                        ok.append(not wrong() and all(m["models"][x]["hours"][k(h)] == [k(h), 0] for x in keys
                                                      if (day + timedelta(hours=h)).hour in models[x].cycles))
                    except OSError:
                        ok.append(False)
                up.runs.add(k(48))
                try:  # a kill, start-up recovery, then the rest of the pass
                    ok.append(killed_after_commit(keys, 52))
                    ingest.finish_publish()
                    ok.append(not wrong())
                    _, m, _ = one_pass(keys, 52.25)
                    ok.append(not wrong() and all(m["models"][x]["hours"][k(48)] == [k(48), 0] for x in keys))
                except OSError:
                    ok.append(False)
            for p in list((ingest.DATA / "state" / "publish").rglob(".fuse_hidden*")):
                p.unlink()  # closed again
            one_pass(keys, 52.5)
            ok.append(not list((ingest.DATA / "state" / "publish").glob("*")))
            res.append((f"directories that can't be deleted hold up no model, pass or restart, and go later {ok}",
                        len(ok) == 7 and all(ok)))

        # A build killed halfway, then a disk too full for a new directory (and with files held open, for a
        # rename): the build's space is freed, and passes still get to the end.
        real_mkdir, real_rename = os.mkdir, os.rename

        def full_mkdir(p, *a, **kw):
            if "publish" in Path(p).parts and not Path(p).exists():
                raise OSError(errno.ENOSPC, "No space left on device", str(p))
            return real_mkdir(p, *a, **kw)

        def full_rename(a, b, **kw):
            if "publish" in Path(b).parts:
                raise OSError(errno.ENOSPC, "No space left on device", str(b))
            return real_rename(a, b, **kw)

        with data("full", first) as up:
            one_pass(keys, 16)
            up.runs.add(k(24))
            try:
                with mock.patch.object(snow, "build", mock.Mock(side_effect=_Killed("snow"))):
                    one_pass(keys, 28)
            except _Killed:
                pass
            build, ok = ingest.DATA / "state" / "publish" / "build", []
            ok.append(any(build.rglob("*.bin")))
            try:
                with mock.patch.object(os, "mkdir", full_mkdir), mock.patch.object(os, "rename", full_rename):
                    with mock.patch.object(shutil, "rmtree", held_rmtree):
                        one_pass(keys, 28.25)
                    ok.append(not wrong())
                    for p in build.rglob(".fuse_hidden*"):
                        p.unlink()  # closed again
                    one_pass(keys, 28.5)
                    ok.append(not wrong() and not build.exists())
            except OSError:
                ok.append(False)
            try:
                _, m, _ = one_pass(keys, 28.75)  # there is space again
                ok.append(not wrong() and all(m["models"][x]["hours"][k(24)] == [k(24), 0] for x in keys))
            except OSError:
                ok.append(False)
            res.append((f"on a full disk a dead build is cleared and no pass is stopped {ok}", len(ok) == 4 and all(ok)))

        # F2: without new data, old hours wait until one is more than PRUNE_LATE_H past the limit.
        with data("prune", first) as up:
            one_pass(keys, 16)
            built, ok = dict.fromkeys(keys, 0), True
            for h in range(week, week + 24):
                _, m, b = one_pass(keys, h)
                for x in keys:
                    built[x] += b[x]
                    ok &= min(min(m["models"][x][f]) for f in ("hours", "met", "cloud", "gust")) >= k(h - week - ingest.PRUNE_LATE_H)
                ok &= not wrong()
            res.append((f"a day without new data: rebuilds {built}, no hour over {ingest.PRUNE_LATE_H} h past the limit",
                        ok and all(1 <= n <= 4 for n in built.values())))
            one_pass(keys, week + 24)
            up.runs.add(k(week + 24))
            _, m, b = one_pass(keys, week + 28)
            res.append(("new data drops every old hour in the same single rebuild", not wrong() and all(
                b[x] == 1 and min(m["models"][x]["hours"]) >= k(28) and min(files_of("wind", x)) >= k(28) for x in keys)))

        # A leftover next that can't be cleared: nothing is built that couldn't be committed.
        with data("stuck", first) as up:
            one_pass(keys, 16)
            nxt = ingest.DATA / "state" / "publish" / "next"
            nxt.mkdir()
            (nxt / "held").touch()
            up.runs.add(k(24))
            with mock.patch.object(shutil, "rmtree", held_rmtree), mock.patch.object(os, "rename", full_rename), \
                    mock.patch.object(series, "stage", wraps=series.stage) as stage:
                one_pass(keys, 28)
            ok = nxt.exists() and not stage.called and not wrong()
            shutil.rmtree(nxt)  # closed again
            _, m, _ = one_pass(keys, 28.25)
            res.append(("a next that can't be cleared stops the building, not the pass",
                        ok and not wrong() and all(m["models"][x]["hours"][k(24)] == [k(24), 0] for x in keys)))
        # F3: a failed snow build is tried again next pass, though nothing else is due.
        with data("snow-retry", first) as up:
            one_pass(keys, 16)
            up.runs.add(k(24))

            def snow_gaps(m):
                return {x for x in keys for h in m["models"][x]["hours"]
                        if not (ingest.DATA / "snow" / x / h / "o.bin").exists()}
            fail = mock.Mock(side_effect=OSError("disk full"))
            with mock.patch.object(snow, "build", fail):
                _, m1, _ = one_pass(keys, 28)
            ok = fail.called and bool(snow_gaps(m1)) and all((ingest.DATA / "snow" / x / k(12) / "o.bin").exists() for x in keys)
            _, m2, b = one_pass(keys, 28.25)
            ok &= not snow_gaps(m2) and not any(b.values())
            with mock.patch.object(snow, "build", wraps=snow.build) as again:
                one_pass(keys, 28.5)
            res.append(("a failed snow build is made up for on the next pass, once, and keeps its old tiles",
                        ok and not again.called and not wrong()))
        res += snow_rewrite_selfcheck()

        # A damaged manifest.json, then no manifest at all: hours upstream no longer has must not go.
        def files(kind="wind"):
            return files_of(kind, key)

        with data("lost", first) as up:
            _, m0, _ = one_pass([key], 16)
            up.runs.clear()
            (ingest.DATA / "manifest.json").write_bytes(b'{"models": {"hr')
            _, m1, _ = one_pass([key], 16.25)
            res.append(("a damaged manifest.json is replaced from its .gz",
                        m1["models"].get(key, {}).get("hours") == m0["models"][key]["hours"] and not wrong()))
            before = files()
            for name in ("manifest.json", "manifest.json.gz"):
                (ingest.DATA / name).unlink()
            up.runs.add(k(24))
            one_pass([key], 28)
            kept = before <= files() and len(before) > 24
            one_pass([key], week + 10)
            res.append(("without a manifest the stored hours stay until they are too old",
                        kept and files() and min(files()) == k(10)))
            with mock.patch.object(ingest, "NO_GUST", {key}):
                one_pass([key], week + 10.25)
            res.append(("gusts that are switched off are deleted", not files("gust") and bool(files()) and not wrong()))
    return res


# ---------------------------------------------------------------- calibration load and missing series hours

def calib_selfcheck() -> list[tuple[str, bool]]:
    """Offline: the gap fit reads only the rows it can pair; a calibration that is killed waits an hour before the
    next try; and one publish reads the hourly pairs once, with the same pairs.json as a read of its own."""
    import json
    import sqlite3
    import tempfile
    import time
    from pathlib import Path
    from unittest import mock

    from . import axis, calib, verify

    res = []
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        (root / "gap").mkdir()
        (root / "gap" / "sites.json").write_text(json.dumps({"sites": {
            "st:v": {"kind": "valley", "chan": "yes"}, "st:r": {"kind": "ridge"}, "st:o": {"kind": "pass", "chan": "open"}}}))
        db = sqlite3.connect(":memory:")
        db.execute("CREATE TABLE gap(model TEXT, t INTEGER, station TEXT, dp REAL, dpf REAL)")
        db.executemany("INSERT INTO gap VALUES ('m', ?, ?, 2.0, 3.0)", [(t, s) for t in (3600, 7200, 10800) for s in "vro"])
        read = []

        class Seen:
            def execute(self, sql, args):
                got = db.execute(sql, args).fetchall()
                read.extend(got)
                return got

        rows = [("m", s, t, 0, 3.0, 4.0, 3.0, 4.0, None, 20.0, None, 270.0) for s in "vro" for t in (7200, 10800)]
        with mock.patch.object(calib, "DATA", root):
            a = calib._gap_rows(rows, Seen())
        db.close()
        res.append(("the gap fit reads only the channelled stations, from the oldest model row on",
                    sorted((r[0], r[1]) for r in read) == [(7200, "v"), (10800, "v")] and list(a["st"]) == ["v", "v"]
                    and list(a["dp"]) == [2.0, 2.0]))

    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        clock = _Clock()
        clock.now = time.time() // 3600 * 3600
        state = root / "state" / "calib.json"
        state.parent.mkdir()
        with mock.patch.object(calib, "DATA", root), mock.patch.object(calib, "STATE", state), \
                mock.patch.object(calib, "time", clock), mock.patch.object(verify, "DATA", root), \
                mock.patch.object(verify, "DB", root / "v.sqlite"), mock.patch.object(calib, "station_tpi", lambda meta: {}), \
                mock.patch.object(axis, "axes", lambda pts: {}), mock.patch.object(axis, "publish", lambda *a: None):
            with closing(verify.connect()) as c, c:
                c.execute("INSERT INTO station(id, name, lat, lng, elev, network) VALUES ('a', 'A', 51, -115, 2000, 'n')")
                for h in [*range(1, 49), *range(24 * 35, 24 * 35 + 48)]:  # the last two days, and two beyond the pairs' window
                    t = int(clock.now) - 3600 * h
                    c.execute("INSERT INTO obs(station, t, spd, gust, dir) VALUES ('a', ?, ?, 40, 270)", (t, 10.0 + h % 9))
                    c.execute("INSERT INTO fc_arch(model, t, station, u10, v10, u7, v7) VALUES ('m', ?, 'a', 3, 1, 9, 2)", (t,))

            def attempt() -> str:
                try:
                    return "not due" if calib.publish() is None else "done"
                except _Killed:
                    return "killed"

            with mock.patch.object(calib, "calibrate", side_effect=_Killed):
                got = [attempt()]
                for wait in (60, 3000, 600):
                    clock.now += wait
                    got.append(attempt())
                res.append(("a killed calibration is not started again for an hour",
                            got == ["killed", "not due", "not due", "killed"]))
                state.write_text('{"last": 0}')
                res.append(('a hand-written {"last": 0} forces a run', attempt() == "killed"))
            state.write_text('{"last": 0}')
            with mock.patch.object(verify, "hourly_pairs", wraps=verify.hourly_pairs) as hp:
                first = attempt()
                n = hp.call_count
            out = json.loads((root / "verify" / "pairs.json").read_text())
            alone = json.loads(json.dumps(calib.export_pairs()))
            res.append(("one publish reads the hourly pairs once", first == "done" and n == 1))
            res.append(("pairs.json from that read equals one from a read of its own, its 30 days only",
                        {**out, "generated": 0} == {**alone, "generated": 0} and len(out["obs"]["a"]["h"]) == 48))
            clock.now += calib.EVERY_H * 3600 - 60
            early = attempt()
            clock.now += 120
            res.append((f"a finished calibration is next due after {calib.EVERY_H:g} h", early == "not due" and attempt() == "done"))
    return res


def series_selfcheck() -> list[tuple[str, bool]]:
    """Offline: a missing or damaged hour is marked in the series files, and no stored value can look like the mark."""
    import tempfile
    from datetime import datetime, timezone
    from pathlib import Path
    from unittest import mock

    from . import ingest, met, series, tiles
    from . import grid as G
    from .store import write_bin

    g = G.Grid(0, 0, 1, 1, 10, 9)  # two blocks each way, the far ones with cells past the edge
    keys = ["2026121000", "2026121001", "2026121002"]
    res = []
    with tempfile.TemporaryDirectory() as d:
        data = Path(d)
        for kind, fill in (("wind", tiles.MISSING), ("met", tiles.MISSING), ("cloud", -1), ("gust", -1)):
            planes = 1 if kind == "gust" else 4
            for k, short in ((keys[0], 0), (keys[2], 3)):  # keys[1] is missing, keys[2] is cut short
                write_bin(data / kind / "m" / f"{k}.bin", np.full(g.ny * g.nx * planes - short, 7, "<i2").tobytes())
            out = data / "out" / kind
            series.rebuild("m", keys, kind, g=g, data=data, out=out)
            blocks = [np.fromfile(p, "<i2").reshape(3, 8, 8, planes) for p in sorted(out.glob("*.bin"))]
            pad = -1 if kind == "gust" else 0  # a good hour's cells past the edge
            # wind and met: the whole block, cells past the edge too; cloud and gust: as before, the grid's cells
            gone = blocks if fill == tiles.MISSING else blocks[:1]
            res.append((f"a missing or damaged {kind} hour is {fill} in every plane, a good one unchanged",
                        len(blocks) == 4 and all((b[1:] == fill).all() for b in gone)
                        and all(np.isin(b[0], (7, pad)).all() for b in blocks)
                        and (blocks[0][0] == 7).all()))
        far = np.full((g.ny, g.nx), -1e9)
        with mock.patch.object(ingest, "DATA", data), mock.patch.object(tiles, "DATA", data):
            ingest.store_hour("low", datetime(2026, 12, 10, tzinfo=timezone.utc), far, far, far, far)
        with mock.patch.object(met, "_field", lambda p: far), mock.patch.object(met, "_celsius", lambda a: a):
            a = met.load({"t2": "", "t700": "", "z700": ""})
        w = np.fromfile(data / "wind" / "low" / "2026121000.bin", "<i2")
        res.append(("the lowest wind and weather values are stored above the missing mark",
                    w.min() == w.max() == -32767 and a[..., :3].min() == a[..., :3].max() == -32767))
    return res
