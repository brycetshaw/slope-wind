"""Next hours at a station from its latest reading (0.38, block B5).

At a weather station the app corrects the first hours of each model's (already station-fitted) wind with
the station's latest reading:

    speed(t) = fit(t) + a(h) * (reading - fit(reading time)),   h = hours ahead of the moment you look

The error of the fit at the last reading is carried forward, shrunk by a(h), which falls with lead. a(h) is
fitted here, per model, on the fit's own out-of-sample predictions (calib.calibrate_model's cross-validated
station predictions, whole weeks held out), on the app's windy hours, each station counting equally. Time is
counted from the reading: the newest reading is assumed to be A_H = 1 h old when you look (it is hour-ending,
published ~30 min late, fetched every 30 min), so "h hours ahead" is h + A_H hours after the reading. The web
app uses the same convention.

Where a wrong correction would hurt most, it errs toward none:
- Iced / dead sensors. A reading near zero (< qc.ZERO_KMH) while the plain fit is >= ICE_FIT_KMH, or near zero
  for ICE_RUN_H hours while the fit was >= ICE_FIT_RUN_KMH, is not a reading (QC's stuck-at-zero rule misses
  long rime-like runs). Such rows are left out of the fit and the gate, as readings and as targets; the web
  applies the same rule to the newest reading, against every model's fit.
- Partly iced: a reading under PART_KMH while a fit says PART_FIT_KMH or more is refused the same way.
- A rising forecast. Where the model itself forecasts a rise of RISE_KMH or more from the reading's hour to the
  target hour, the correction is multiplied by a share fitted on training weeks only: rise_down where the reading
  is below the fit, rise_up where it is above (0 when there is too little evidence that it helps). On the rows
  where the forecast rises, the shipped correction may not be worse than the plain fit by more than MARGIN; where
  it is, the upward share is set to 0 (then the downward one too).
- a(h) is capped at CAP until enough of our own true-lead runs exist (the archive is short-lead; own runs
  support about 0.90 / 0.80 / 0.75 at 1 / 3 / 6 h). Refit on own runs once 4 weeks of them exist.

A lead gets a(h) > 0 only if it passes the gate (tested out of sample on the same weeks, one vote per
station): the corrected forecast beats the plain station fit by at least MARGIN km/h on windy hours with the
block-bootstrap 95 % interval below zero, and is no worse than MARGIN on all hours. The correction runs through
the last lead L (end_h) for which leads 1..L all pass, and it must reach MIN_END_H to be used (ready). If it
reaches 6 h it fades to nothing at TAPER_H; if it stops earlier it stops there.
Output (calib.json, models[m]["nowcast"]): ready, a [a(1)..a(6)], rise_down [...], rise_kmh, end_h, taper_h,
age_h, max_age_h, ice {...}, gate {lead: {...}}.
Research: research/nowcast/ and README "Next hours at a station".
"""

from __future__ import annotations

import numpy as np

from . import qc

A_H = 1                 # assumed age (h) of the newest reading when the user looks
MAX_AGE_H = 2           # no correction from a reading older than this when you look
LEADS = (1, 2, 3, 4, 5, 6)
MIN_END_H = 3           # the gate must pass at every lead up to here, else the model gets no correction
TAPER_H = 9             # after a full 6 h range, a(h) falls linearly from a(6) to 0 at this lead
WINDY = 20.0            # km/h; only where the caller gives no windy mask
MARGIN = 0.3
MIN_WINDY = 10          # windy hours a station needs to count in a score
GRID = np.round(np.arange(0, 1.001, 0.05), 2)
CAP = (0.9, 0.85, 0.8, 0.8, 0.8, 0.8)   # until >= 4 weeks of own true-lead runs exist
RISE_KMH = 10.0
MIN_RISE_ROWS = 30
ICE_FIT_KMH, ICE_RUN_H, ICE_FIT_RUN_KMH = 20.0, 3, 15.0
PART_KMH, PART_FIT_KMH = 5.0, 30.0   # partly iced: a slow reading while a fit says a gale
BOOT = 300


def _back(sid, t, k):
    """Index of the row of the same station k hours earlier, or -1."""
    key = sid.astype(np.int64) * 10**7 + (t // 3600 - int(t.min() // 3600))
    order = np.argsort(key)
    ks = key[order]
    q = key - k
    pos = np.minimum(np.searchsorted(ks, q), len(ks) - 1)
    return np.where(ks[pos] == q, order[pos], -1)


def iced(sid, t, o, p):
    """Rows whose reading looks like an iced or dead sensor: near zero while the plain fit says it is windy."""
    near = o < qc.ZERO_KMH
    j1, j2 = _back(sid, t, 1), _back(sid, t, 2)
    at = lambda a, j: np.where(j >= 0, a[np.maximum(j, 0)], np.nan)  # noqa: E731
    now = (near & (p >= ICE_FIT_KMH)) | ((o < PART_KMH) & (p >= PART_FIT_KMH))
    run = near & (j1 >= 0) & (j2 >= 0) & (at(o, j1) < qc.ZERO_KMH) & (at(o, j2) < qc.ZERO_KMH)
    top = np.fmax(np.fmax(p, at(p, j1)), at(p, j2))
    return now | (run & (top >= ICE_FIT_RUN_KMH))


def _pairs(sid, t, o, p, k):
    """Indices (target i, reading j) of rows k hours apart at one station, both with obs and prediction."""
    j = _back(sid, t, k)
    ok = (j >= 0) & ~(np.isnan(o) | np.isnan(p))
    ok &= ~(np.isnan(o[j]) | np.isnan(p[j]))
    i = np.flatnonzero(ok)
    return i, j[i]


def _apply(pt, e, a, d, u, rise):
    """Corrected speed: a * e added, where the forecast rises a downward correction is scaled by d and an upward one by u."""
    return np.maximum(pt + a * np.where(rise, np.where(e < 0, d, u), 1.0) * e, 0)


def _wavg(err, sid):
    _, inv, cnt = np.unique(sid, return_inverse=True, return_counts=True)
    return float((err / cnt[inv]).sum())


def _fit_ad(ot, pt, orr, pr, sid, w, cap):
    """(a, d, u): a in [0, cap] with the lowest station-weighted MAE over the windy rows; then the shares d (reading
    below the fit) and u (above it) in [0, 1] of the correction where the forecast itself rises RISE_KMH or more
    (0 if too few rows)."""
    if w.sum() < 50:
        return 0.0, 0.0, 0.0
    e = orr - pr
    tg, bs, ee, ss = ot[w], pt[w], e[w], sid[w]
    a = float(min(GRID[:int(np.searchsorted(GRID, cap, side="right"))], key=lambda x: _wavg(np.abs(np.maximum(bs + x * ee, 0) - tg), ss)))
    rise = (pt - pr) >= RISE_KMH
    out = [a]
    for sub in (rise & (e < 0) & w, rise & (e > 0) & w):
        if sub.sum() < MIN_RISE_ROWS or a == 0:
            out.append(0.0)
        else:
            out.append(float(min(GRID, key=lambda x: _wavg(np.abs(np.maximum(pt[sub] + a * x * e[sub], 0) - ot[sub]), sid[sub]))))
    return tuple(out)


def _station_mae(err, sid, mask):
    out = {}
    for s in np.unique(sid[mask]):
        m = mask & (sid == s)
        if m.sum() >= MIN_WINDY:
            out[int(s)] = float(err[m].mean())
    return out


def _boot(delta, blocks, rng):
    ub = np.unique(blocks)
    idx = [np.flatnonzero(blocks == b) for b in ub]
    res = [delta[np.concatenate([idx[i] for i in rng.integers(0, len(ub), len(ub))])].mean() for _ in range(BOOT)]
    return float(np.percentile(res, 2.5)), float(np.percentile(res, 97.5))


def evaluate(L, sid, t, o, p, fold, windy, blk, rng, detail=False):
    """The gate at lead L (hours ahead of the look; the reading is L + A_H hours before the target), out of sample:
    each fold corrected with a, d and u fitted on the other folds. Rows `o` already exclude iced readings.
    Returns the gate numbers, the full-data (a, d, u) and, with detail, persistence, the median station and the
    rising-forecast subsets (for the research report)."""
    i, j = _pairs(sid, t, o, p, L + A_H)
    if len(i) < 200:
        return None
    ot, pt, orr, pr, s_, f_ = o[i], p[i], o[j], p[j], sid[i], fold[i]
    wi = windy[i]
    cap = CAP[L - 1]
    e = orr - pr
    rise = (pt - pr) >= RISE_KMH

    def cross(keep_u, keep_d):
        cv = np.full(len(i), np.nan)
        for f in np.unique(f_):
            te = f_ == f
            tr = ~te
            a, d, u = _fit_ad(ot[tr], pt[tr], orr[tr], pr[tr], s_[tr], wi[tr], cap)
            cv[te] = _apply(pt[te], e[te], a, d * keep_d, u * keep_u, rise[te])
        return cv

    # on the rows where the forecast rises, the shipped correction may not be worse than the plain fit by MARGIN:
    # else no upward share there, and if that is not enough no downward share either
    sub = wi & rise
    for keep_u, keep_d in ((1.0, 1.0), (0.0, 1.0), (0.0, 0.0)):
        cv = cross(keep_u, keep_d)
        if not sub.any() or np.abs(cv - ot)[sub].mean() - np.abs(pt - ot)[sub].mean() <= MARGIN:
            break
    a_full, d_full, u_full = _fit_ad(ot, pt, orr, pr, s_, wi, cap)
    d_full, u_full = d_full * keep_d, u_full * keep_u
    ok = ~np.isnan(cv)
    res = {"a": a_full, "d": d_full, "u": u_full, "pairs": int(len(i))}
    w_ = ok & wi
    out = {}
    for nm, m in (("windy", w_), ("all", ok)):
        b = _station_mae(np.abs(pt - ot), s_, m)
        c = _station_mae(np.abs(cv - ot), s_, m)
        ss = sorted(set(b) & set(c))
        out[nm] = (ss, np.array([b[s] for s in ss]), np.array([c[s] for s in ss]))
    ss, b, c = out["windy"]
    sa, ba, ca = out["all"]
    if len(ss) < 5:
        return None
    dw = c - b
    lo, hi = _boot(dw, np.array([blk[s] for s in ss]), rng)
    da = (ca - ba).mean() if len(sa) else float("nan")
    res.update(windy=float(dw.mean()), ci=(lo, hi), all=float(da), stations=len(ss), base=float(b.mean()), corr=float(c.mean()),
               passed=bool(dw.mean() <= -MARGIN and hi < 0 and len(sa) and da <= MARGIN))
    if detail:
        sp = _station_mae(np.abs(orr - ot), s_, w_)
        res["pers"] = float(np.mean([sp[s] for s in ss if s in sp]))
        res["median_station"] = float(np.median(dw)); res["worse"] = int((dw > 0).sum())
        plain = np.full(len(i), np.nan)   # the correction with no rising-wind shares at all, same folds
        for f in np.unique(f_):
            te = f_ == f
            a, _, _ = _fit_ad(ot[~te], pt[~te], orr[~te], pr[~te], s_[~te], wi[~te], cap)
            plain[te] = np.maximum(pt[te] + a * e[te], 0)
        subs = {}
        for nm, m in (("down", rise & (e < 0)), ("up", rise & (e > 0)), ("all", rise)):
            m = w_ & m
            subs[nm] = {"rows": int(m.sum())} | ({} if not m.any() else {"base": float(np.abs(pt - ot)[m].mean()), "plain": float(np.abs(plain - ot)[m].mean()),
                                                                         "shipped": float(np.abs(cv - ot)[m].mean())})
        res["rise"] = subs
        res["keep"] = (keep_u, keep_d)
    return res


def prepare(station, t, obs, pred, windy=None):
    """Station ids as ints, observations with the iced rows blanked, the windy mask."""
    station, t = np.asarray(station), np.asarray(t, np.int64)
    ids, sid = np.unique(station, return_inverse=True)
    o = np.asarray(obs, float).copy()
    o[iced(sid, t, np.nan_to_num(o, nan=99.0), np.nan_to_num(np.asarray(pred, float), nan=0.0))] = np.nan
    if windy is None:
        windy = (o >= WINDY) | (np.asarray(pred) >= WINDY)
    return ids, sid, t, o, np.asarray(windy, bool)


def fit(station, t, obs, pred, fold, coords: dict | None = None, windy=None) -> dict:
    """a(h) for h = 1..6 from out-of-sample station predictions `pred` (km/h, nan where none) of rows with
    observed `obs`, at hours `t` (epoch s); `fold` = the cross-validation fold of each row; `windy` = the app's
    windy-hour mask (default: observed or predicted >= WINDY); `coords` = {station: (lat, lng)} for the ~100 km
    blocks of the bootstrap (else one block per station)."""
    out = {"ready": False, "a": [0.0] * len(LEADS), "rise_down": [0.0] * len(LEADS), "rise_up": [0.0] * len(LEADS), "rise_kmh": RISE_KMH, "end_h": 0, "taper_h": 0,
           "age_h": A_H, "max_age_h": MAX_AGE_H, "margin": MARGIN, "cap": list(CAP), "gate": {}, "stations": 0, "pairs": 0,
           "ice": {"zero_kmh": qc.ZERO_KMH, "fit_now_kmh": ICE_FIT_KMH, "run_h": ICE_RUN_H, "fit_run_kmh": ICE_FIT_RUN_KMH,
                   "part_kmh": PART_KMH, "part_fit_kmh": PART_FIT_KMH}}
    t = np.asarray(t, np.int64)
    pred = np.asarray(pred, float)
    if len(t) < 500 or np.isnan(pred).all():
        return out
    ids, sid, t, o, windy = prepare(station, t, obs, pred, windy)
    fold = np.asarray(fold)
    blk = np.array([f"{int(np.floor(coords[s][0]))}_{int(np.floor(coords[s][1] / 1.5))}" if coords and s in coords else str(s) for s in ids])
    rng = np.random.default_rng(0)
    a, d, u, end = [], [], [], 0
    run_ok = True
    for L in LEADS:
        r = evaluate(L, sid, t, o, pred, fold, windy, blk, rng)
        if r is None:
            run_ok = False
            a.append(0.0); d.append(0.0); u.append(0.0)
            continue
        out["gate"][str(L)] = {"windy": round(r["windy"], 2), "ci": [round(r["ci"][0], 2), round(r["ci"][1], 2)], "all": round(r["all"], 2),
                               "stations": r["stations"], "base": round(r["base"], 2), "corr": round(r["corr"], 2), "pass": r["passed"]}
        out["stations"] = max(out["stations"], r["stations"])
        out["pairs"] = max(out["pairs"], r["pairs"])
        run_ok = run_ok and r["passed"]
        if run_ok:
            end = L
        a.append(round(r["a"], 2) if run_ok else 0.0)
        d.append(round(r["d"], 2) if run_ok else 0.0)
        u.append(round(r["u"], 2) if run_ok else 0.0)
    out["ready"] = end >= MIN_END_H
    if out["ready"]:
        out["a"], out["rise_down"], out["rise_up"], out["end_h"] = a, d, u, end
        out["taper_h"] = TAPER_H if end == LEADS[-1] else end
    return out


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks for `slopewind selftest`: persistent errors are carried forward, noise is left alone,
    an iced sensor (zero in a storm) is not a reading."""
    rng = np.random.default_rng(1)
    n_st, n_h = 12, 24 * 28
    t = np.tile(np.arange(n_h) * 3600 + 1_700_000_000 // 3600 * 3600, n_st)
    station = np.repeat([f"s{i}" for i in range(n_st)], n_h)
    fold = (t // (7 * 86400)) % 4
    wind = np.tile(25 + 10 * np.sin(np.arange(n_h) / 9.0), n_st)
    # a bias that drifts slowly (persistent: the reading says where the forecast is going wrong) ...
    drift = np.concatenate([np.cumsum(rng.normal(0, 0.6, n_h)) * 0.5 for _ in range(n_st)])
    persistent = fit(station, t, wind + drift, wind.copy(), fold)
    # ... against errors that are fresh every hour (nothing to carry forward)
    noise = fit(station, t, wind + rng.normal(0, 5, len(t)), wind.copy(), fold)
    # an iced sensor: reads zero for days while the forecast says 40
    sid = np.repeat(np.arange(2), 50)
    tt = np.tile(np.arange(50) * 3600, 2)
    o = np.concatenate([np.zeros(50), np.full(50, 30.0)])
    p = np.full(100, 40.0)
    ic = iced(sid, tt, o, p)
    calm = iced(sid, tt, np.zeros(100), np.full(100, 3.0))
    part = iced(sid, tt, np.full(100, 3.0), np.concatenate([np.full(50, 45.0), np.full(50, 25.0)]))
    # a stuck sensor that is still stuck at the last paired hour stays flagged past it
    rows = [("m", "x", 3600 * h, -1, 5.0, 0.0, 10.0, 0.0, None, 12.3, None, None) for h in range(30)]
    fl = qc.flags(rows)
    return [("a stuck run that reaches the last paired hour stays open", fl.get("x", [[0, 0, ""]])[0][1] > 3600 * 29),
            ("persistent error is carried forward (gate passes, a(1) capped, a falls with lead)",
             persistent["ready"] and 0.7 <= persistent["a"][0] <= CAP[0] and persistent["a"][0] >= persistent["a"][-1]),
            ("independent noise gets no correction", not noise["ready"] and not any(noise["a"])),
            ("zero reading while the fit says 40 is an iced sensor, not a reading; a real calm is kept", ic[:50].all() and not ic[50:].any() and not calm.any()),
            ("a slow reading (3 km/h) while a fit says 45 is refused, while the fit says 25 it is kept", part[:50].all() and not part[50:].any())]
