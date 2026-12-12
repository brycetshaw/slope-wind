"""Next hours at a station from its latest reading (0.38, block B5).

At a weather station the app corrects the first hours of each model's (already station-fitted) wind with
the station's latest reading:

    speed(t) = fit(t) + a(h) * (reading - fit(reading time)),   h = hours ahead of the moment you look

The error of the fit at the last reading is carried forward, shrunk by a(h), which falls with lead. a(h) is
fitted here, per model, on the fit's own out-of-sample predictions (calib.calibrate_model's cross-validated
station predictions, whole weeks held out), on windy hours (observed or predicted >= WINDY), each station
counting equally. Where it is not the user's Date.now(), time is counted from the reading: the newest reading
is assumed to be A_H = 1 h old when you look (it is hour-ending, published ~30 min late, fetched every 30 min),
so "h hours ahead" is h + A_H hours after the reading. The web app uses the same convention.

A lead gets a(h) > 0 only if it passes the gate (tested out of sample on the same weeks, one vote per
station): the corrected forecast beats the plain station fit by at least MARGIN km/h on windy hours with the
block-bootstrap 95 % interval below zero, and is no worse than MARGIN on all hours. All gate leads (1, 3, 6 h)
must pass, else the model gets no correction. Output (calib.json, models[m]["nowcast"]):
    {"ready", "a": [a(1) .. a(6)], "taper_h", "age_h", "max_age_h", "gate": {lead: {...}}, "stations", "pairs"}
The research behind it (archive and own runs, the 4 models): research/nowcast/ and README "Next hours at a station".
"""

from __future__ import annotations

import numpy as np

A_H = 1                 # assumed age (h) of the newest reading when the user looks
MAX_AGE_H = 2           # no correction from a reading older than this when you look
LEADS = (1, 2, 3, 4, 5, 6)
GATE_LEADS = (1, 3, 6)
TAPER_H = 9             # a(h) falls linearly from a(6) to 0 at this lead (only the tested range is used at full strength)
WINDY = 20.0
MARGIN = 0.3
MIN_WINDY = 10          # windy hours a station needs to count in a score
GRID = np.round(np.arange(0, 1.001, 0.05), 2)
BOOT = 300


def _pairs(sid: np.ndarray, t: np.ndarray, o: np.ndarray, p: np.ndarray, k: int):
    """Indices (target i, reading j) of hourly rows k hours apart at one station, both with obs and prediction."""
    key = sid.astype(np.int64) * 10**7 + (t // 3600 - int(t.min() // 3600))
    order = np.argsort(key)
    ks = key[order]
    q = key - k
    pos = np.minimum(np.searchsorted(ks, q), len(ks) - 1)
    j = order[pos]
    ok = (ks[pos] == q) & ~(np.isnan(o) | np.isnan(p)) & ~(np.isnan(o[j]) | np.isnan(p[j]))
    i = np.flatnonzero(ok)
    return i, j[i]


def _fit_a(ot, pt, orr, pr, sid) -> float:
    """The a in [0, 1] with the lowest station-weighted MAE over windy hours (target obs or fit >= WINDY)."""
    w = (ot >= WINDY) | (pt >= WINDY)
    if w.sum() < 50:
        return 0.0
    _, inv, cnt = np.unique(sid[w], return_inverse=True, return_counts=True)
    wt = 1.0 / cnt[inv]
    e = (orr - pr)[w]
    base, tgt = pt[w], ot[w]
    cost = [float((wt * np.abs(np.maximum(base + a * e, 0) - tgt)).sum()) for a in GRID]
    return float(GRID[int(np.argmin(cost))])


def _station_mae(err, sid, mask):
    out = {}
    for s in np.unique(sid[mask]):
        m = mask & (sid == s)
        if m.sum() >= MIN_WINDY:
            out[int(s)] = float(err[m].mean())
    return out


def _boot(delta: np.ndarray, blocks: np.ndarray, rng) -> tuple[float, float]:
    ub = np.unique(blocks)
    idx = [np.flatnonzero(blocks == b) for b in ub]
    res = [delta[np.concatenate([idx[i] for i in rng.integers(0, len(ub), len(ub))])].mean() for _ in range(BOOT)]
    return float(np.percentile(res, 2.5)), float(np.percentile(res, 97.5))


def fit(station, t, obs, pred, fold, coords: dict | None = None) -> dict:
    """a(h) for h = 1..6 from out-of-sample station predictions `pred` (km/h, nan where none) of rows with
    observed `obs`, at hours `t` (epoch s); `fold` = the cross-validation fold of each row; `coords` =
    {station: (lat, lng)} for the ~100 km blocks of the bootstrap (else one block per station)."""
    station, t = np.asarray(station), np.asarray(t, np.int64)
    out = {"ready": False, "a": [0.0] * len(LEADS), "taper_h": TAPER_H, "age_h": A_H, "max_age_h": MAX_AGE_H,
           "margin": MARGIN, "gate": {}, "stations": 0, "pairs": 0}
    if len(t) < 500 or np.isnan(pred).all():
        return out
    ids, sid = np.unique(station, return_inverse=True)
    blk = np.array([f"{int(np.floor(coords[s][0]))}_{int(np.floor(coords[s][1] / 1.5))}" if coords and s in coords else str(s) for s in ids])
    rng = np.random.default_rng(0)
    folds = np.unique(fold)
    a_full, passed = [], {}
    for L in LEADS:
        i, j = _pairs(sid, t, obs, pred, L + A_H)
        if len(i) < 200:
            a_full.append(0.0)
            continue
        ot, pt, orr, pr, s_, f_ = obs[i], pred[i], obs[j], pred[j], sid[i], fold[i]
        a_full.append(_fit_a(ot, pt, orr, pr, s_))
        if L not in GATE_LEADS:
            continue
        cv = np.full(len(i), np.nan)
        for f in folds:
            te = f_ == f
            tr = ~te
            a = _fit_a(ot[tr], pt[tr], orr[tr], pr[tr], s_[tr])
            cv[te] = np.maximum(pt[te] + a * (orr[te] - pr[te]), 0)
        ok = ~np.isnan(cv)
        windy = ok & ((ot >= WINDY) | (pt >= WINDY))
        res = {}
        for nm, m in (("windy", windy), ("all", ok)):
            b = _station_mae(np.abs(pt - ot), s_, m)
            c = _station_mae(np.abs(cv - ot), s_, m)
            ss = sorted(set(b) & set(c))
            res[nm] = (np.array([c[s] - b[s] for s in ss]), np.array([blk[s] for s in ss]))
        dw, bw = res["windy"]
        da, _ = res["all"]
        if len(dw) < 5:
            passed[L] = False
            continue
        lo, hi = _boot(dw, bw, rng)
        passed[L] = bool(dw.mean() <= -MARGIN and hi < 0 and len(da) and da.mean() <= MARGIN)
        out["gate"][str(L)] = {"windy": round(float(dw.mean()), 2), "ci": [round(lo, 2), round(hi, 2)],
                               "all": round(float(da.mean()), 2) if len(da) else None, "stations": int(len(dw)), "pass": passed[L]}
        out["stations"] = max(out["stations"], int(len(dw)))
        out["pairs"] = max(out["pairs"], int(len(i)))
    ready = all(passed.get(L) for L in GATE_LEADS)
    out["ready"] = bool(ready)
    out["a"] = [round(a, 2) for a in a_full] if ready else [0.0] * len(LEADS)
    return out


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks for `slopewind selftest`: persistent errors are carried forward, noise is left alone."""
    rng = np.random.default_rng(1)
    n_st, n_h = 12, 24 * 28
    t = np.tile(np.arange(n_h) * 3600 + 1_700_000_000 // 3600 * 3600, n_st)
    station = np.repeat([f"s{i}" for i in range(n_st)], n_h)
    fold = (t // (7 * 86400)) % 4
    wind = 25 + 10 * np.sin(np.arange(n_h) / 9.0)
    wind = np.tile(wind, n_st)
    # a bias that drifts slowly (persistent: the reading says where the forecast is going wrong) ...
    drift = np.concatenate([np.cumsum(rng.normal(0, 0.6, n_h)) * 0.5 for _ in range(n_st)])
    persistent = fit(station, t, wind + drift, wind.copy(), fold)
    # ... against errors that are fresh every hour (nothing to carry forward)
    noise = fit(station, t, wind + rng.normal(0, 5, len(t)), wind.copy(), fold)
    return [("persistent error is carried forward (gate passes, a(1) large, a falls with lead)",
             persistent["ready"] and persistent["a"][0] >= 0.7 and persistent["a"][0] >= persistent["a"][-1]),
            ("independent noise gets no correction", not noise["ready"] and not any(noise["a"]))]
