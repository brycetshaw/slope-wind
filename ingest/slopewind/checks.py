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
