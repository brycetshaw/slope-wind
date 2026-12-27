"""Ground-truth calibration of the wind against the stations (first pass, v0.17).

What we correct, and why this shape: the app's wind at a spot is a vector blend of the model's 10 m
and 700 hPa wind, with the 700 hPa share rising with elevation (a guessed 1600-2600 m smoothstep
until now). Verification shows the blend runs high on ridges and 10 m runs low, so the two
things worth fitting are *how much 700 hPa wind to mix in* and *an overall speed scale*:

    wind = scale * | V10 + w * (V700 - V10) | * exp(c * clip(tpi, +-TPI_CLIP) / 100)

- Global, per model: w follows the elevation smoothstep from `lo` to `hi`, topping out at `wmax`
  (ridge stations may never see the full free wind), and one `scale`. Fitted on the *open*
  stations only, each station weighted equally: many avalanche stations are snow-study plots in
  sheltered clearings that see a third of the model's wind, and the global fit is what the map
  uses at kite spots, which are open. A station is open when its observed mean wind over the
  window is at least OPEN_KMH (7 km/h: in Dec 2026 the windy ridge and valley stations averaged
  7-35, the sheltered plots 0.3-6). `exposure` in calib.json is observed / model 10 m mean, for reference.

  Choosing stations by the quantity being predicted biases the fit (a ridge with a calm month drops
  out), so 0.21 tested the alternative from the December review: fit *all* stations with a terrain
  exposure term, exp(c * clip(tpi, +-150 m) / 100), tpi = how far a station sits above the mean
  ground within 600 m (terrain.tpi_at). Result (45 days, Dec 2026): tpi explains the spread between
  stations well (r ~ +0.67 with log(obs / model 10 m)), but the all-station fit was worse at the open
  stations (hidden-week MAE 8.1-8.7 vs 6.3-7.0 km/h) and the term improved it by only 0.1-0.2 km/h;
  on the open stations the fit chose c = 0 (the elevation-dependent 700 hPa share already carries
  it). The sheltered plots are sheltered by trees, which the 30 m land cover doesn't resolve either.
  So the open rule stays; `python -m slopewind exposure` re-runs the comparison as data grows
  (SW_CALIB_FIT=all and SW_CALIB_EXPOSURE=1 switch the variants on in the regular calibration).
- Per station, per model: its own `w` and `scale`, optionally on WindNinja's terrain-adjusted
  10 m wind where the station has a table. With little data these are pulled toward the global
  fit: weight n / (n + N0), n = observed hours, N0 = 72 h by default (so 3 days of data is a
  50/50 mix). As the archive grows the station's own fit takes over; nothing to retune.

Fitting: everything minimises the mean absolute error (kite decisions care about typical misses,
not squared outliers): for each w on a 0.02 grid the scale is the one with the lowest MAE (a
weighted median of observed / model), and the w with the lowest MAE wins.
Honesty check: cross-validation by whole weeks (weather regimes last 2-5 days, so alternate days
leak: an odd day is rarely independent of the even days around it). Weeks are dealt into up to
CV_FOLDS folds; each fold is scored by a fit made without it. `ready` is set only where the fit
beats what it replaces out of sample by at least MARGIN km/h (a fit that only ties is noise).

0.31 (Andrew's review, plan of 10 Dec 2026):
- Station QC first (qc.py): dead and stuck sensors' hours are dropped everywhere; < 0.5 m/s is zero.
- Open = at least OPEN_SHARE (2 %) of QC-clean hours reach WINDY (20 km/h), over >= OPEN_MIN_H hours,
  from the observations alone (the same stations for every model).
- The gate scores windy hours (>= 20 km/h observed or forecast) against the better of the plain 10 m
  wind and the fixed blend, with a guard: no more than MARGIN worse on all hours. The map falls back
  to that opponent. "Kiteable or not" (10-60 km/h) is reported beside it.
- A physics baseline with no tuning (700 hPa share = height above the model's ground over the depth to
  700 hPa) is scored beside it; the map can't draw it yet.
- Hidden stations: stations dealt into GROUPS, each predicted by a fit made without it; their windy-hour
  errors, by elevation and distance to the nearest open station, give the typical miss at pins (err).

0.32 (station extras, experiments 8 and 9 of the 0.31 plan), each on the same hidden weeks:
- Speed: the plain station scale must beat the global fit there (windy hours by MARGIN, all-hours guard).
  A power law (a * S0 * (s / S0)^b) or an arrow fit (observed vector = c(theta) * V, c complex from the
  1st and 2nd harmonics of the model direction, ridge-shrunk toward (scale, no turn)) replaces it only
  if it beats the plain scale the same way. st["speed"] = scale | pow | arrow | None.
- Direction: the arrow's angle turns the wind where it cuts the median direction error (hours >= DIR_KMH)
  by TURN_MARGIN degrees with >= MIN_DIR_H hours, and the station isn't on WindNinja's wind (st["turn"],
  st["z"], st["dir"]). Speed is untouched by the turn.

0.33: pin_turn() tests whether a place without a station gains from the nearest station's turn (each
station standing in for a pin, its neighbour's turn fitted on other weeks). A rule is published only if it
wins; on 10 Dec 2026 none did (turns are local to their site).

Observed direction (answered 10 Dec 2026): stations are taken to log an R.M. Young 05103 propeller vane the
way Campbell's manual recommends: 5 s scans, a 60 min table, WindVector output option 0 = scalar mean speed,
unit-vector mean direction (every sample counts the same whatever its speed, so no 0/360 wrap-around error),
and the Yamartino standard deviation. The propeller starts at 1.0 m/s, and a slow hour's direction leans
toward where the vane pointed most often, not where the air went, hence FIT_DIR_KMH / DIR_KMH. The hourly
value is the mean of the hour *ending* at its time stamp; the models' wind is the instant at the hour.

Data: verify.hourly_pairs, one forecast per model, station and observed hour (our runs at
0-24 h lead, else Open-Meteo's archive). Output DATA/verify/calib.json (read by the map and
the /skill page) and DATA/verify/pairs.json (the hourly pairs, for the /skill page's tuning).
"""

from __future__ import annotations

import json
import logging
import math
import os
import time
import zlib
from contextlib import closing
from datetime import datetime, timezone

import numpy as np

from . import nowcast, qc, verify
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

N0 = float(os.environ.get("SW_CALIB_N0", "72"))
DAYS = float(os.environ.get("SW_CALIB_DAYS", "45"))
PAIRS_DAYS = float(os.environ.get("SW_PAIRS_DAYS", "30"))
EVERY_H = float(os.environ.get("SW_CALIB_EVERY_H", "3"))
STATE = DATA / "state" / "calib.json"
RETRY_H = 1  # after an attempt that didn't finish (killed, or it raised)
WGRID = np.round(np.linspace(0, 1, 51), 2)
DEFAULT = {"lo": 1600.0, "hi": 2600.0, "wmax": 1.0, "scale": 1.0}  # the app before calibration
MIN_GLOBAL_H = 240   # observed station-hours before the global fit may replace the default
MIN_STATION_H = 48   # and before a station's own fit is used at all
OPEN_KMH = float(os.environ.get("SW_CALIB_OPEN_KMH", "7"))  # before 0.31; kept in calib.json for reference
# 0.31 open-station rule: on QC-cleaned hours, at least OPEN_SHARE of them reach WINDY, over OPEN_MIN_H hours
OPEN_SHARE = float(os.environ.get("SW_CALIB_OPEN_SHARE", "0.02"))
OPEN_MIN_H = 72
MARGIN = float(os.environ.get("SW_CALIB_MARGIN", "0.3"))  # km/h a fit must win by, out of sample
CV_FOLDS = int(os.environ.get("SW_CALIB_FOLDS", "4"))
WEEK = 7 * 86400
FIT_ON = os.environ.get("SW_CALIB_FIT", "open")            # "open" stations, or "all"
EXPOSURE = os.environ.get("SW_CALIB_EXPOSURE", "0") == "1"  # also try the terrain exposure term
TPI_CLIP = 150.0     # m: the exposure term stops growing beyond this (few stations sit further out)
CGRID = np.round(np.arange(0, 1.501, 0.05), 2)  # exposure c, per 100 m of tpi
WINDY = 20.0         # km/h (0.31, was 15): the headline score and the gate use hours with this much observed or forecast
KITE = (10.0, 60.0)  # km/h: kiteable; "kiteable or not" is scored beside the error
# Fits can weight hours by forecast speed squared ("speed2"). Tested 10 Dec 2026: no better on windy hours
# out of sample (ECMWF 14.4 vs 14.1, RDPS 19.7 vs 19.4 km/h), so hours count equally.
WEIGHT = os.environ.get("SW_CALIB_WEIGHT", "none")
Z700 = 3000.0        # m: typical 700 hPa height, for the physics baseline
GROUPS = 4           # stations dealt into this many groups for the hidden-station score
ELEV_BANDS = (1000.0, 1500.0, 2000.0, 2500.0)
# 0.32 station extras (experiments 8 and 9 of the 0.31 plan)
S0 = 25.0                                    # km/h: the power law's scale is the factor at this speed
BGRID = np.round(np.arange(0.6, 1.401, 0.1), 2)
WGRID_POW = np.round(np.arange(0, 1.001, 0.04), 2)
FIT_DIR_KMH = 10.0   # observed direction is fitted only where the wind is at least this
DIR_KMH = 15.0       # and scored where it is at least this
TURN_MARGIN = 3.0    # degrees: a station's turn must beat the model's direction by this (median, hidden weeks)
MIN_DIR_H = 24
DIST_BANDS = (15.0, 40.0)  # km to the nearest open station


def smooth(elev: np.ndarray, lo: float, hi: float, wmax: float) -> np.ndarray:
    k = np.clip((elev - lo) / max(hi - lo, 1.0), 0, 1)
    return wmax * k * k * (3 - 2 * k)


def _mae(a, b, wt=None):
    if not len(a):
        return float("nan")
    return float(np.average(np.abs(a - b), weights=wt))


def mae_scale(s, o, wt=None):
    """The speed scale b minimising sum(wt * |b*s - o|) = sum(wt*s * |b - o/s|): the weighted
    median of o/s with weights wt*s (hours with no forecast wind can't be scaled and drop out)."""
    wt = np.ones(len(s)) if wt is None else wt
    m = s > 0
    if not m.any():
        return 1.0
    r, ww = o[m] / s[m], (wt * s)[m]
    i = np.argsort(r)
    c = np.cumsum(ww[i])
    b = float(r[i][np.searchsorted(c, c[-1] / 2)])
    return float(np.clip(b, 0.15, 3.0))


class Data:
    """Hourly pairs of one model as arrays; speeds precomputed for every w on the grid."""

    def __init__(self, rows: list[tuple], elev: dict, wn: dict, model: str = "", tpi: dict | None = None,
                 zg: dict | None = None, coords: dict | None = None):
        c = list(zip(*rows)) if rows else [[]] * len(verify.HOURLY_COLS)
        self.station = np.array(c[1], dtype=object)
        self.t = np.array(c[2], dtype=np.int64)
        f = lambda i: np.array([np.nan if v is None else v for v in c[i]], float)  # noqa: E731
        self.u10, self.v10, self.u7, self.v7 = f(4), f(5), f(6), f(7)
        self.obs = f(9)
        self.odir = f(11)
        self.elev = np.array([elev.get(s, np.nan) for s in self.station], float)
        self.zg = np.array([(zg or {}).get(s, np.nan) for s in self.station], float)  # model ground height
        self.coords = coords or {}
        tp = np.array([(tpi or {}).get(s, 0.0) for s in self.station], float)
        self.tpi = np.clip(tp, -TPI_CLIP, TPI_CLIP) / 100
        wk = self.t // WEEK
        self.fold = (wk - (wk.min() if len(wk) else 0)) % CV_FOLDS  # whole weeks dealt into folds
        self.S = self._speeds(self.u10, self.v10)
        # WindNinja-adjusted 10 m wind where the station has a table
        self.has_wn = np.zeros(len(self.t), bool)
        uw, vw = self.u10.copy(), self.v10.copy()
        frm = verify._dir_from(self.u10, self.v10)
        for i, sid in enumerate(self.station):
            tab = verify.wn_for(wn, sid, model)
            if tab:
                ratio, turn = verify.wn_lookup(tab, frm[i])
                sp = np.hypot(self.u10[i], self.v10[i]) * ratio
                d = np.radians(frm[i] + turn)
                uw[i], vw[i] = -sp * np.sin(d), -sp * np.cos(d)
                self.has_wn[i] = True
        self.uw, self.vw = uw, vw
        self.Swn = self._speeds(uw, vw)

    def folds(self):
        """Test masks, one per fold that has data."""
        return [self.fold == k for k in range(CV_FOLDS) if (self.fold == k).any()]

    def _speeds(self, u10, v10):
        return np.stack([np.hypot(u10 + w * (self.u7 - u10), v10 + w * (self.v7 - v10)) * 3.6 for w in WGRID])

    def at(self, w: np.ndarray, m: np.ndarray, wn=False) -> np.ndarray:
        """Blended speed (km/h) for rows m with per-row weights w (snapped to the grid)."""
        idx = np.clip(np.rint(w * (len(WGRID) - 1)).astype(int), 0, len(WGRID) - 1)
        return (self.Swn if wn else self.S)[idx, np.nonzero(m)[0]]


def _fit_structure(d: Data, m: np.ndarray, wt, c: float):
    """Best lo/hi/wmax/scale on rows m for a fixed exposure c."""
    best = None
    o, e = d.obs[m], d.elev[m]
    ex = np.exp(c * d.tpi[m])
    for lo in np.arange(600, 3401, 200):  # coarse on purpose: ~1000 combinations, ~10 s per model on cube
        for hi in np.arange(lo + 400, lo + 2801, 400):
            k = np.clip((e - lo) / (hi - lo), 0, 1)
            base = k * k * (3 - 2 * k)
            for wmax in np.arange(0.1, 1.01, 0.1):
                s = d.at(base * wmax, m) * ex
                b = mae_scale(s, o, wt)
                err = _mae(b * s, o, wt)
                if best is None or err < best[0]:
                    best = (err, float(lo), float(hi), round(float(wmax), 2), round(b, 3))
    return best


def _fit_c(d: Data, m: np.ndarray, wt, lo: float, hi: float, wmax: float):
    """Best exposure c (and its scale) for a fixed blend structure."""
    s0, best = d.at(smooth(d.elev[m], lo, hi, wmax), m), None
    for c in CGRID:
        s = s0 * np.exp(c * d.tpi[m])
        b = mae_scale(s, d.obs[m], wt)
        err = _mae(b * s, d.obs[m], wt)
        if best is None or err < best[0]:
            best = (err, float(c), round(b, 3))
    return best


def fit_global(d: Data, m: np.ndarray, wt: np.ndarray | None = None, exposure: bool = False) -> dict:
    """Best lo/hi/wmax/scale (and exposure c) on rows m (row weights wt: equal weight per station).
    With exposure, alternate: structure at c, then c at that structure (twice; it settles fast)."""
    wt = None if wt is None else wt[m]
    err, lo, hi, wmax, b = _fit_structure(d, m, wt, 0.0)
    c = 0.0
    if exposure:
        for _ in range(2):
            _, c, _ = _fit_c(d, m, wt, lo, hi, wmax)
            err, lo, hi, wmax, b = _fit_structure(d, m, wt, c)
    return {"lo": lo, "hi": hi, "wmax": wmax, "scale": b, "exp_c": c}


def global_pred(d: Data, m: np.ndarray, g: dict) -> np.ndarray:
    return g["scale"] * d.at(smooth(d.elev[m], g["lo"], g["hi"], g["wmax"]), m) * np.exp(g.get("exp_c", 0.0) * d.tpi[m])


def fit_station(d: Data, m: np.ndarray, wn: bool, wt: np.ndarray | None = None) -> tuple[float, float]:
    """Best (w, scale) for one station's rows m (row weights wt over all rows, or equal)."""
    o, best = d.obs[m], None
    ww = None if wt is None else wt[m]
    for j, w in enumerate(WGRID):
        s = (d.Swn if wn else d.S)[j, np.nonzero(m)[0]]
        b = mae_scale(s, o, ww)
        err = _mae(b * s, o, ww)
        if best is None or err < best[0]:
            best = (err, float(w), b)
    return best[1], best[2]


def shrink(n: int, w_s: float, b_s: float, w_g: float, b_g: float) -> tuple[float, float, float]:
    """Station fit pulled toward the global one: weight n / (n + N0). Scale is mixed in log space."""
    a = n / (n + N0)
    return (a * w_s + (1 - a) * w_g, float(np.exp(a * np.log(b_s) + (1 - a) * np.log(b_g))), a)


def station_pred(d: Data, m: np.ndarray, p: dict) -> np.ndarray:
    return p["scale"] * d.at(np.full(int(m.sum()), p["w"]), m, wn=p.get("wn", False))


def prior_scale(d: Data, m: np.ndarray, g: dict) -> float:
    """The global fit's scale at a station (rows m), its exposure factor included."""
    return float(g["scale"] * np.exp(g.get("exp_c", 0.0) * d.tpi[m][0]))


def station_vec(d: Data, m: np.ndarray, w: float, wn: bool = False) -> np.ndarray:
    """The blended wind vector (m/s, complex u + iv) for rows m at a constant 700 hPa share w."""
    u10, v10 = (d.uw, d.vw) if wn else (d.u10, d.v10)
    return (u10[m] + w * (d.u7[m] - u10[m])) + 1j * (v10[m] + w * (d.v7[m] - v10[m]))


def _feats(th: np.ndarray) -> np.ndarray:
    return np.stack([np.ones_like(th), np.cos(th), np.sin(th), np.cos(2 * th), np.sin(2 * th)], 1)


def fit_arrow(d: Data, m: np.ndarray, w: float, wn: bool, scale: float) -> np.ndarray:
    """Experiment 8 of the 0.31 plan: observed vector ~ c(theta) * V, c complex = constant + 1st and 2nd
    harmonics of the model wind's direction theta, least squares on hours with at least FIT_DIR_KMH observed
    (so each hour's ratio O/V counts by |V|^2). A ridge pulls it toward (scale, no turn): the constant gets the
    n / (n + N0) mix, the harmonics (direction-dependent turn and stretch) stay near zero where few hours
    came from that direction. Returns the 5 complex coefficients."""
    o, od = d.obs[m], d.odir[m]
    V = station_vec(d, m, w, wn)
    fm = (o >= FIT_DIR_KMH) & ~np.isnan(od) & (np.abs(V) > 0.1)
    prior = np.array([scale, 0, 0, 0, 0], complex)
    if fm.sum() < 3:
        return prior
    O = (-o[fm] * np.sin(np.radians(od[fm])) - 1j * o[fm] * np.cos(np.radians(od[fm]))) / 3.6
    X = _feats(np.angle(V[fm])) * V[fm][:, None]
    lam = N0 * np.mean(np.abs(V[fm]) ** 2) * np.array([1, .5, .5, .5, .5])
    return np.linalg.solve(X.conj().T @ X + np.diag(lam), X.conj().T @ O + lam * prior)


def arrow_apply(z: np.ndarray, V: np.ndarray) -> np.ndarray:
    """c(theta) * V for coefficients z (complex)."""
    return (_feats(np.angle(V)) @ z) * V


def pow_speed(s: np.ndarray, a: float, b: float) -> np.ndarray:
    """Experiment 9: a speed-dependent scale, a * S0 * (s / S0)^b (km/h)."""
    return a * S0 * (np.maximum(s, 0) / S0) ** b


def fit_pow(d: Data, m: np.ndarray, g: dict, elev: float) -> dict:
    """Station power law (w, a, b), shrunk toward the global fit (w_g, its scale, b = 1) with n / (n + N0)."""
    o, idx, best = d.obs[m], np.nonzero(m)[0], None
    for w in WGRID_POW:
        s = d.S[int(round(w * (len(WGRID) - 1))), idx]
        for b in BGRID:
            x = pow_speed(s, 1.0, b)
            a = mae_scale(x, o)
            e = _mae(a * x, o)
            if best is None or e < best[0]:
                best = (e, float(w), float(a), float(b))
    n = int(m.sum())
    al = n / (n + N0)
    w_g = float(smooth(np.array([elev]), g["lo"], g["hi"], g["wmax"])[0])
    return {"w": al * best[1] + (1 - al) * w_g, "a": float(np.exp(al * np.log(best[2]) + (1 - al) * np.log(prior_scale(d, m, g)))),
            "b": al * best[3] + (1 - al) * 1.0}


def pow_pred(d: Data, m: np.ndarray, p: dict) -> np.ndarray:
    return pow_speed(d.at(np.full(int(m.sum()), p["w"]), m), p["a"], p["b"])


def _angdiff(a, b):
    return np.abs((a - b + 180) % 360 - 180)


def phys_w(d: Data, m: np.ndarray) -> np.ndarray:
    """Physics baseline (0.31), no station tuning: the 700 hPa share is how far the spot rises from the
    model's own ground toward the 700 hPa level, clip((elev - ground) / (Z700 - ground), 0, 1)."""
    zg = np.nan_to_num(d.zg[m], nan=0.0)
    return np.nan_to_num(np.clip((d.elev[m] - zg) / np.maximum(Z700 - zg, 300.0), 0, 1))


def _station_params(d: Data, m: np.ndarray, g: dict, elev: float, wt: np.ndarray | None = None) -> dict:
    """Shrunk station parameters fitted on rows m (WindNinja base only if the station has a table)."""
    n = int(m.sum())
    w_g = float(smooth(np.array([elev]), g["lo"], g["hi"], g["wmax"])[0])
    w_s, b_s = fit_station(d, m, False, wt)
    w, b, a = shrink(n, w_s, b_s, w_g, prior_scale(d, m, g))
    return {"w": round(w, 3), "scale": round(b, 3), "wn": False, "w_fit": w_s, "scale_fit": round(b_s, 3), "weight": round(a, 2)}


def _km(a, b) -> float:
    (la1, lo1), (la2, lo2) = a, b
    x = math.radians(lo2 - lo1) * math.cos(math.radians((la1 + la2) / 2))
    return 6371.0 * math.hypot(x, math.radians(la2 - la1))


def _band(v: float, edges) -> int:
    return int(np.searchsorted(np.asarray(edges), v, side="right"))


def open_stations(rows: list[tuple]) -> dict:
    """{station: open?} from the (QC-cleaned) observations, the same for every model: at least
    OPEN_MIN_H observed hours, of which at least OPEN_SHARE reach WINDY."""
    obs = {(r[1], r[2]): r[9] for r in rows if r[9] is not None}
    n, w = {}, {}
    for (sid, _), v in obs.items():
        n[sid] = n.get(sid, 0) + 1
        w[sid] = w.get(sid, 0) + (v >= WINDY)
    return {sid: n[sid] >= OPEN_MIN_H and w[sid] / n[sid] >= OPEN_SHARE for sid in n}


def calibrate_model(d: Data, exposure: bool | None = None, fit_on: str | None = None, open_ids: dict | None = None) -> dict:
    exposure = EXPOSURE if exposure is None else exposure
    fit_on = fit_on or FIT_ON
    allm = ~np.isnan(d.obs) & ~np.isnan(d.elev)
    out = {"n": int(allm.sum())}
    if out["n"] < 24:
        return {**out, "global": {**DEFAULT, "ready": False}, "stations": {}}
    o = d.obs
    one = np.ones(len(o), bool)
    raw = d.at(smooth(d.elev, DEFAULT["lo"], DEFAULT["hi"], 1.0), one)   # the fixed blend
    s10 = d.S[0]
    phys = d.at(phys_w(d, one), one)
    windy = allm & ((o >= WINDY) | (raw >= WINDY) | (s10 >= WINDY))     # same hours for every candidate
    # Weights. wt: each station counts equally (scores). fw: the same, and within a station each hour by
    # its forecast speed squared (fits: the hours that matter for kiting carry the fit).
    exposure_r, obs_mean, share, nst = {}, {}, {}, {}
    wt, fw = np.zeros(len(o)), np.zeros(len(o))
    f2 = np.maximum(raw, 5.0) ** 2
    for sid in set(d.station[allm]):
        ms = allm & (d.station == sid)
        m10 = float(s10[ms].mean())
        exposure_r[sid] = round(float(o[ms].mean()) / m10, 2) if m10 > 0 else 0.0
        obs_mean[sid] = float(o[ms].mean())
        share[sid] = float((o[ms] >= WINDY).mean())
        nst[sid] = int(ms.sum())
        wt[ms] = 1.0 / ms.sum()
        fw[ms] = f2[ms] / f2[ms].sum() if WEIGHT == "speed2" else 1.0 / ms.sum()
    is_open = open_ids if open_ids is not None else {sid: nst[sid] >= OPEN_MIN_H and share[sid] >= OPEN_SHARE for sid in nst}
    openm = allm & np.array([is_open.get(sid, False) for sid in d.station])
    fitm = openm if fit_on == "open" and openm.sum() >= 24 else allm

    def score(pred, m):
        """MAE over rows m (where pred exists), each station counting equally."""
        m = m & ~np.isnan(pred)
        if not m.any():
            return None
        _, inv, cnt = np.unique(d.station[m], return_inverse=True, return_counts=True)
        return round(_mae(pred[m], o[m], 1.0 / cnt[inv]), 2)

    def kite(pred, m):
        m = m & ~np.isnan(pred)
        if not m.any():
            return None
        _, inv, cnt = np.unique(d.station[m], return_inverse=True, return_counts=True)
        agree = ((pred[m] >= KITE[0]) & (pred[m] <= KITE[1])) == ((o[m] >= KITE[0]) & (o[m] <= KITE[1]))
        return round(float(np.average(agree, weights=1.0 / cnt[inv])), 3)

    def scores(pred, m):
        return {"all": score(pred, m), "windy": score(pred, m & windy), "kite": kite(pred, m)}

    def cv_pred(exposure_on: bool) -> np.ndarray:
        """Each row predicted by a global fit made without its block of weeks (nan where not scored)."""
        p = np.full(len(o), np.nan)
        for test in d.folds():
            tr, te = fitm & ~test, fitm & test
            if tr.sum() < 24 or te.sum() < 24:
                continue
            p[te] = global_pred(d, te, fit_global(d, tr, fw, exposure_on))
        return p

    def wmae(pred, m):
        m = m & ~np.isnan(pred)
        return round(_mae(pred[m], o[m], wt[m]), 2) if m.any() else None

    g0, cv0 = fit_global(d, fitm, fw, False), cv_pred(False)
    g1, cv1 = (fit_global(d, fitm, fw, True), cv_pred(True)) if exposure else ({**g0, "exp_c": 0.0}, cv0)
    e0, e1 = score(cv0, fitm & windy), score(cv1, fitm & windy)
    use_exp = e0 is not None and e1 is not None and e1 < e0 - MARGIN and g1["exp_c"] > 0
    g, cvp = (g1, cv1) if use_exp else ({**g0, "exp_c": 0.0}, cv0)
    gm = np.full(len(o), np.nan)
    gm[allm] = global_pred(d, allm, g)

    # Hidden stations (0.31): stations dealt into GROUPS by id; each group predicted by a fit made
    # without it, so the score says how good the map is where there is no station.
    grp = np.array([zlib.crc32(str(s).encode()) % GROUPS for s in d.station])
    hid = np.full(len(o), np.nan)
    for k in range(GROUPS):
        tr, te = fitm & (grp != k), allm & (grp == k)
        if tr.sum() >= 24 and te.any():
            hid[te] = global_pred(d, te, fit_global(d, tr, fw, use_exp))

    scored = fitm & ~np.isnan(cvp)
    opp = {"10m": s10, "blend": raw, "phys": phys}
    sc = {"hidden_weeks": {"fit": scores(cvp, scored), **{k: scores(v, scored) for k, v in opp.items()}},
          "hidden_stations": {"fit": scores(hid, openm), **{k: scores(v, openm & ~np.isnan(hid)) for k, v in opp.items()}},
          "rows": {"scored": int(scored.sum()), "windy": int((scored & windy).sum())}}
    hw = sc["hidden_weeks"]
    # The opponent is what the map shows without the fit: the better of the plain 10 m wind and the
    # fixed blend. The physics baseline is scored beside them but the map can't draw it yet (it needs
    # the model's ground height in the shader): a fit that loses to it needs a better structure.
    best = min(("10m", "blend"), key=lambda k: hw[k]["windy"] if hw[k]["windy"] is not None else 1e9)
    sc["opponent"] = sc["fallback"] = best
    sc["phys_beats_fit"] = bool(None not in (hw["phys"]["windy"], hw["fit"]["windy"]) and hw["phys"]["windy"] < hw["fit"]["windy"])

    glob = {**g, "exposure": use_exp, "exp_clip": TPI_CLIP, "exp_fit": g1["exp_c"] if exposure else None, "fit_on": fit_on,
            "n": int(fitm.sum()), "stations_fit": int(len(set(d.station[fitm]))),
            "stations_open": int(len(set(d.station[openm]))), "open_kmh": OPEN_KMH, "open_share": OPEN_SHARE,
            "weight": WEIGHT, "score": sc,
            "mae": {"10m": wmae(s10, fitm), "raw": wmae(raw, fitm), "cal": wmae(gm, fitm), "phys": wmae(phys, fitm),
                    "raw_windy": score(raw, fitm & windy), "cal_windy": score(gm, fitm & windy),
                    "raw_open": wmae(raw, openm), "cal_open": wmae(gm, openm),
                    "cv_noexp": e0, "cv_exp": e1 if exposure else None},
            "bias": {"raw": round(float(np.average(raw[fitm] - o[fitm], weights=wt[fitm])), 2),
                     "cal": round(float(np.average(gm[fitm] - o[fitm], weights=wt[fitm])), 2)}}
    if scored.any():
        glob["mae"]["cv_raw"] = wmae(raw, scored)
        glob["mae"]["cv_cal"] = wmae(cvp, scored)
        glob["mae"]["cv_raw_open"] = wmae(raw, scored & openm)
        glob["mae"]["cv_cal_open"] = wmae(cvp, scored & openm)
        glob["mae"]["cv_windy"] = hw["fit"]["windy"]
        glob["mae"]["cv_opp_windy"] = hw[best]["windy"]
    # Gate: win on windy hours by MARGIN against the best opponent, without losing more than MARGIN on
    # all hours (the guard: a fit tuned for wind mustn't make calm days much worse).
    f_, b_ = hw["fit"], hw[best]
    glob["ready"] = bool(glob["n"] >= MIN_GLOBAL_H and scored.any() and None not in (f_["windy"], b_["windy"], f_["all"], b_["all"])
                         and f_["windy"] < b_["windy"] - MARGIN and f_["all"] <= b_["all"] + MARGIN)
    glob["err"] = _err_table(d, hid, openm, windy, is_open, grp)
    out["global"] = glob
    # The prior for stations is the global fit if it's ready, else the app's default.
    prior = g if glob["ready"] else DEFAULT
    stations = {}
    oof = np.full(len(o), np.nan)  # 0.38: the station prediction the app would show, out of sample (for the nowcast)
    for sid in sorted(set(d.station[allm])):
        ms = allm & (d.station == sid)
        n = int(ms.sum())
        elev = float(d.elev[ms][0])
        p = _station_params(d, ms, prior, elev, fw)
        haswn = bool(d.has_wn[ms].all())
        if haswn:  # try WindNinja's 10 m as the surface wind; keep it only if it scores better out of sample
            pw = dict(p, wn=True)
            w_s, b_s = fit_station(d, ms, True, fw)
            w_g = float(smooth(np.array([elev]), prior["lo"], prior["hi"], prior["wmax"])[0])
            pw["w"], pw["scale"], pw["weight"] = (round(x, 3) for x in shrink(n, w_s, b_s, w_g, prior_scale(d, ms, prior)))
            pw["w_fit"], pw["scale_fit"] = w_s, round(b_s, 3)
        rawm, prm = raw[ms], global_pred(d, ms, prior)
        st = {"n": n, "elev": elev, "first": int(d.t[ms].min()), "last": int(d.t[ms].max()),
              "mae": {"raw": round(_mae(rawm, o[ms]), 2), "global": round(_mae(prm, o[ms]), 2),
                      "10m": round(_mae(s10[ms], o[ms]), 2),
                      "700": round(_mae(d.S[-1, np.nonzero(ms)[0]], o[ms]), 2)},
              "bias": {"raw": round(float(np.mean(rawm - o[ms])), 2), "global": round(float(np.mean(prm - o[ms])), 2)},
              "obs_mean": round(float(np.mean(o[ms])), 1), "share_windy": round(share.get(sid, 0.0), 3),
              "exposure": exposure_r.get(sid), "open": bool(is_open.get(sid, False))}
        # out-of-sample: station params fitted on the other weeks; scored on windy hours and all hours.
        # 0.32: also the power law, the arrow's speed and the arrow's turn, fitted on the same weeks.
        ps, pg, pwn, ppow, parr, d0, dt = (np.full(len(o), np.nan) for _ in range(7))
        for test in d.folds():
            tr, te = ms & ~test, ms & test
            if tr.sum() < 6 or te.sum() < 6:
                continue
            pt = _station_params(d, tr, prior, elev, fw)
            ps[te] = station_pred(d, te, pt)
            pg[te] = global_pred(d, te, prior)
            if haswn:
                w_s, b_s = fit_station(d, tr, True, fw)
                w_g = float(smooth(np.array([elev]), prior["lo"], prior["hi"], prior["wmax"])[0])
                w, b, _ = shrink(int(tr.sum()), w_s, b_s, w_g, prior_scale(d, ms, prior))
                pwn[te] = station_pred(d, te, {"w": w, "scale": b, "wn": True})
            ppow[te] = pow_pred(d, te, fit_pow(d, tr, prior, elev))
            V = station_vec(d, te, pt["w"])
            cv = arrow_apply(fit_arrow(d, tr, pt["w"], False, pt["scale"]), V)
            parr[te] = np.abs(cv) * 3.6
            d0[te], dt[te] = verify._dir_from(V.real, V.imag), verify._dir_from(cv.real, cv.imag)
        cvm = ms & ~np.isnan(ps)
        e = lambda p_, m_: round(float(np.abs(p_[m_] - o[m_]).mean()), 2) if m_.any() else None  # noqa: E731
        speed = None
        if cvm.any():
            wm = cvm & windy
            st["mae"].update(cv_global=e(pg, cvm), cv_station=e(ps, cvm), cv_global_windy=e(pg, wm),
                             cv_station_windy=e(ps, wm), cv_n_windy=int(wm.sum()),
                             cv_pow=e(ppow, cvm), cv_pow_windy=e(ppow, wm), cv_arrow=e(parr, cvm), cv_arrow_windy=e(parr, wm))
            if haswn and (~np.isnan(pwn) & cvm).any():
                wn_all, wn_w = e(pwn, cvm), e(pwn, wm)
                key = "cv_station_windy" if wm.any() else "cv_station"
                cand = wn_w if wm.any() else wn_all
                if cand is not None and cand < st["mae"][key] - MARGIN and wn_all <= st["mae"]["cv_station"] + MARGIN:
                    p = pw
                    st["mae"]["cv_station"], st["mae"]["cv_station_windy"] = wn_all, wn_w
            mm = st["mae"]
            # Step-wise, simplest first. The plain station scale must beat the global fit at this station on
            # its windy hours by MARGIN without losing more than MARGIN on all hours (with under 24 windy hours:
            # on all hours by MARGIN). The power law or the arrow replaces it only if it beats the plain scale
            # the same way, so picking the best of three on the same hidden weeks can't flatter a station.
            enough = mm["cv_n_windy"] >= 24

            def beats(kw, ka, rw, ra):
                if mm.get(ka) is None or mm.get(ra) is None:
                    return False
                if enough:
                    return mm[kw] < mm[rw] - MARGIN and mm[ka] <= mm[ra] + MARGIN
                return mm[ka] < mm[ra] - MARGIN
            if beats("cv_station_windy", "cv_station", "cv_global_windy", "cv_global"):
                speed, rw, ra = "scale", "cv_station_windy", "cv_station"
                ups = [(k, kw, ka) for k, kw, ka in (("pow", "cv_pow_windy", "cv_pow"), ("arrow", "cv_arrow_windy", "cv_arrow"))
                       if not p.get("wn") and beats(kw, ka, rw, ra)]
                if ups:
                    speed = min(ups, key=lambda x: mm[x[1] if enough else x[2]])[0]
            if n < MIN_STATION_H:
                speed = None
        oof[ms] = {"scale": pwn if p.get("wn") else ps, "pow": ppow, "arrow": parr}.get(speed, pg)[ms]
        # direction: the arrow's turn, against the model's own direction, on hours with DIR_KMH or more
        dm = cvm & (o >= DIR_KMH) & ~np.isnan(d.odir) & ~np.isnan(dt)
        nd = int(dm.sum())
        turn = False
        if nd:
            m0, mt = float(np.median(_angdiff(d0[dm], d.odir[dm]))), float(np.median(_angdiff(dt[dm], d.odir[dm])))
            st["dir"] = {"n": nd, "model": round(m0, 1), "turned": round(mt, 1)}
            # not on WindNinja's surface wind, which already turns it by the terrain
            turn = nd >= MIN_DIR_H and mt < m0 - TURN_MARGIN and not p.get("wn")
        sp = station_pred(d, ms, p)
        st["mae"]["station"] = round(_mae(sp, o[ms]), 2)
        st["bias"]["station"] = round(float(np.mean(sp - o[ms])), 2)
        st.update(p)
        st["speed"] = speed
        if speed == "pow":
            pp = fit_pow(d, ms, prior, elev)
            st.update(w=round(pp["w"], 3), scale=round(pp["a"], 3), b=round(pp["b"], 3), wn=False)
        if speed == "arrow" or turn:
            p0 = _station_params(d, ms, prior, elev, fw)
            z = fit_arrow(d, ms, p0["w"], False, p0["scale"])
            st["z"] = [round(float(x), 4) for c in z for x in (c.real, c.imag)]
            st["z_w"] = p0["w"]  # the share the arrow was fitted on
            if speed == "arrow":
                st.update(w=p0["w"], scale=round(float(abs(z[0])), 3), wn=False, arrow=True)
        st["turn"] = bool(turn)
        st["ready"] = speed is not None
        stations[str(sid)] = st
    out["stations"] = stations
    try:  # 0.38: next hours at a station from its latest reading (nowcast.py)
        out["nowcast"] = nowcast.fit(d.station, d.t, o, oof, d.fold, d.coords, windy)
    except Exception:  # never let the experiment break the calibration
        log.exception("nowcast")
    out["pin_turn"] = pin_turn(d, allm, prior, stations)
    try:
        out["valley_turn"] = valley_turn(d, allm, prior)
    except Exception:  # never let the experiment break the calibration
        log.exception("valley turn")
    return out


def valley_turn(d: Data, allm: np.ndarray, prior: dict) -> dict | None:
    """0.36: does turning the model's direction toward the DEM's valley axis help where there's no station?
    (axis.py; each station stands in for a pin: the global fit's 700 hPa share at its elevation, no fit of
    its own, hours with at least DIR_KMH observed; below axis.MAX_ELEV, where pins use it.)"""
    from . import axis
    axes = getattr(d, "axes", None) or {}
    o, targets = d.obs, {}
    for sid in sorted(set(d.station[allm])):
        a = axes.get(str(sid))
        ms = allm & (d.station == sid) & (o >= DIR_KMH) & ~np.isnan(d.odir)
        if not a or ms.sum() < MIN_DIR_H or d.elev[ms][0] >= axis.MAX_ELEV:
            continue
        w_g = float(smooth(np.array([d.elev[ms][0]]), prior["lo"], prior["hi"], prior["wmax"])[0])
        V = station_vec(d, ms, w_g)
        targets[str(sid)] = (verify._dir_from(V.real, V.imag), d.odir[ms], a)
    return axis.valley_turn(targets, TURN_MARGIN, PIN_MIN_N, GROUPS) if targets else None


# 0.33: a pin borrows the turn of a nearby station. Rules tried: nearest station with a turn within
# max_km and max_dz (elevation difference), applying frac of its angle.
PIN_KM = (5.0, 10.0, 20.0, 35.0, 50.0)
PIN_DZ = (200.0, 400.0, 800.0, 1e9)
PIN_FRAC = (0.5, 1.0)
PIN_MIN_N = 15  # stations a rule must cover


def pin_turn(d: Data, allm: np.ndarray, prior: dict, stations: dict) -> dict:
    """Does a station's turn help a place near it? Each station with at least MIN_DIR_H direction hours
    stands in for a pin: no fit of its own, the global fit's 700 hPa share at its elevation, and the turn of
    the nearest *other* station whose turn passed, fitted on the other weeks (so neither the place nor the
    week scored was seen). For each rule (max distance, max elevation difference, share of the angle), the
    gain is each covered station's median direction error (hours >= DIR_KMH) borrowed minus as the model
    has it, averaged. The rule used is the one with the largest total gain whose mean gain is at least
    TURN_MARGIN degrees over at least PIN_MIN_N stations; none if no rule qualifies."""
    o = d.obs
    folds = d.folds()
    donors = {}
    for sid, st in stations.items():
        if not st.get("turn") or sid not in d.coords:
            continue
        ms = allm & (d.station == sid)
        zs = []
        for test in folds:
            tr = ms & ~test
            zs.append(fit_arrow(d, tr, st["z_w"], False, st["scale"]) if tr.sum() >= 6 else None)
        donors[sid] = (d.coords[sid], st["elev"], zs)
    res = {}  # (target, donor) -> (model median, borrowed median by frac)
    targets = []
    for sid, st in stations.items():
        if sid not in d.coords:
            continue
        ms = allm & (d.station == sid) & (o >= DIR_KMH) & ~np.isnan(d.odir)
        if ms.sum() < MIN_DIR_H:
            continue
        w_g = float(smooth(np.array([st["elev"]]), prior["lo"], prior["hi"], prior["wmax"])[0])
        near = [(a, _km(d.coords[sid], c), abs(st["elev"] - e)) for a, (c, e, _) in donors.items() if a != sid]
        near = sorted((x for x in near if x[1] <= PIN_KM[-1]), key=lambda x: x[1])
        if not near:
            targets.append((sid, []))
            continue
        V = station_vec(d, ms, w_g)
        od = d.odir[ms]
        e0 = float(np.median(_angdiff(verify._dir_from(V.real, V.imag), od)))
        fk = [test[ms] for test in folds]
        for a, km, dz in near:
            ang = np.full(len(V), np.nan)
            for k, sel in enumerate(fk):
                z = donors[a][2][k]
                if z is not None and sel.any():
                    ang[sel] = np.angle(arrow_apply(z, V[sel]) / V[sel])
            ok = ~np.isnan(ang)
            if ok.sum() < MIN_DIR_H:
                continue
            eb = {}
            for f in PIN_FRAC:
                Vr = V[ok] * np.exp(1j * f * ang[ok])
                eb[f] = float(np.median(_angdiff(verify._dir_from(Vr.real, Vr.imag), od[ok])))
            res[(sid, a)] = (e0, eb)
        targets.append((sid, [(a, km, dz) for a, km, dz in near if (sid, a) in res]))
    rules = []
    for km_ in PIN_KM:
        for dz_ in PIN_DZ:
            for f in PIN_FRAC:
                g = []
                for sid, near in targets:
                    hit = next((a for a, km, dz in near if km <= km_ and dz <= dz_), None)
                    if hit:
                        e0, eb = res[(sid, hit)]
                        g.append(eb[f] - e0)
                if g:
                    rules.append({"max_km": km_, "max_dz": None if dz_ >= 1e9 else dz_, "frac": f, "n": len(g),
                                  "gain": round(-float(np.mean(g)), 1), "worse": int(sum(x > 0 for x in g)),
                                  "total": -float(np.sum(g))})
    ok_rules = [r for r in rules if r["n"] >= PIN_MIN_N and r["gain"] >= TURN_MARGIN]
    best = max(ok_rules, key=lambda r: r["total"]) if ok_rules else None
    # by distance to the nearest station with a turn, whole angle, any elevation difference (for the course)
    bands = []
    for lo_, hi_ in ((0, 5), (5, 10), (10, 20), (20, 35), (35, 50)):
        g = []
        for sid, near in targets:
            if near and (lo_ < near[0][1] or lo_ == 0) and near[0][1] <= hi_:
                e0, eb = res[(sid, near[0][0])]
                g.append((e0, eb[1.0]))
        if g:
            bands.append({"km": [lo_, hi_], "n": len(g), "model": round(float(np.median([x[0] for x in g])), 1),
                          "borrowed": round(float(np.median([x[1] for x in g])), 1)})
    for r in rules:
        r.pop("total")
    return {"rule": best and {k: best[k] for k in ("max_km", "max_dz", "frac", "n", "gain", "worse")},
            "targets": len(targets), "donors": len(donors), "bands": bands}


def _err_table(d: Data, hid: np.ndarray, openm: np.ndarray, windy: np.ndarray, is_open: dict, grp: np.ndarray) -> dict:
    """Typical error of the global fit where there is no station (0.31, the error range at pins): from
    the hidden-station predictions at open stations, by elevation band and by distance from the held-out
    station to the nearest open station outside its group. Each cell: median and 80th percentile of the
    absolute error on windy hours, and how many stations it rests on."""
    m = openm & windy & ~np.isnan(hid)
    open_ids = [s for s, v in is_open.items() if v and s in d.coords]
    gid = {s: zlib.crc32(str(s).encode()) % GROUPS for s in open_ids}
    near = {}
    for s in set(d.station[m]):
        if s not in d.coords:
            continue
        ds = [_km(d.coords[s], d.coords[t]) for t in open_ids if gid[t] != gid.get(s, -1) and t != s]
        near[s] = min(ds) if ds else float("inf")
    cells: dict = {}
    for s, dist in near.items():
        ms = m & (d.station == s)
        err = np.abs(hid[ms] - d.obs[ms])
        eb, db = _band(float(d.elev[ms][0]), ELEV_BANDS), _band(dist, DIST_BANDS)
        for key in (f"{eb}:{db}", f"{eb}:*", "*:*"):
            c = cells.setdefault(key, {"err": [], "stations": 0})
            c["err"].append(err)
            c["stations"] += 1
    out = {"elev_bands": list(ELEV_BANDS), "dist_bands_km": list(DIST_BANDS), "windy_kmh": WINDY, "cells": {}}
    for key, c in cells.items():
        e = np.concatenate(c["err"])
        out["cells"][key] = {"p50": round(float(np.median(e)), 1), "p80": round(float(np.quantile(e, 0.8)), 1),
                             "n": int(len(e)), "stations": c["stations"]}
    return out


def _pairs(days: float):
    """Hourly pairs as stored and station metadata: (rows, meta)."""
    with closing(verify.connect()) as c:
        rows = verify.hourly_pairs(c, int(time.time() - days * 86400))
        meta = {sid: (name, elev, lat, lng, net) for sid, name, lat, lng, elev, net in
                c.execute("SELECT id, name, lat, lng, elev, network FROM station")}
    return rows, meta


def _load(days: float, clean: bool = True, loaded: tuple | None = None):
    """Hourly pairs and station metadata. clean (0.31): QC-flagged hours dropped (qc.py), readings
    under 0.5 m/s set to zero. loaded: _pairs(days) already read. Returns (rows, meta, flags)."""
    rows, meta = loaded or _pairs(days)
    fl = qc.flags(rows) if clean else {}
    if clean:
        bad = set()
        for sid, ranges in fl.items():
            ts = {r[2] for r in rows if r[1] == sid}
            bad |= {(sid, t) for t in ts for a, b, _ in ranges if a <= t <= b}
        rows = [r if r[9] is None or r[9] >= qc.ZERO_KMH else (*r[:9], 0.0, *r[10:])
                for r in rows if (r[1], r[2]) not in bad]
        rows = [r if r[10] is None or qc.sane_gust(r[10]) is not None else (*r[:10], None, *r[11:])
                for r in rows]  # an impossible gust is missing; the plausible mean stays
    return rows, meta, fl


def model_ground(model: str, meta: dict) -> dict:
    """The model's own ground height (m) at each station, from met/<model>/hgt.bin."""
    from . import grid as G, met
    pts = [{"id": sid, "lat": v[2], "lng": v[3]} for sid, v in meta.items() if v[2] is not None]
    try:
        z = np.frombuffer(met.hgt_path(model).read_bytes(), "<i2").reshape(G.WIND.ny, G.WIND.nx).astype(float)
    except (FileNotFoundError, ValueError):
        return {}
    smp = verify.Sampler(pts)
    return dict(zip(smp.ids, (float(v) for v in smp(z))))


KGRID = np.round(np.arange(0.02, 0.601, 0.01), 2)
MIN_GAP_H = 240


def _gap_rows(model_rows: list[tuple], conn) -> dict | None:
    """Hourly pairs at channelled valley/pass/basin stations joined with the gap table's pressure
    differences: arrays of station, t, model 10 m speed (km/h), observed, dp (MSLP), dpf (floor)."""
    from . import gap
    sites = read_json(DATA / "gap" / "sites.json", {}).get("sites", {})
    chan = {k[3:] for k, v in sites.items() if k.startswith("st:") and v.get("kind") in ("valley", "pass", "basin") and v.get("chan") != "open"}
    if not chan or not model_rows:
        return None
    model = model_rows[0][0]
    ids = sorted(chan)  # only what can pair: the table holds 400 days of every station, the rows cover DAYS
    gp = {(sid, t): (dp, dpf) for t, sid, dp, dpf in conn.execute(
        f"SELECT t, station, dp, dpf FROM gap WHERE model = ? AND t >= ? AND station IN ({','.join('?' * len(ids))})",
        (model, min(r[2] for r in model_rows), *ids))}
    out = {k: [] for k in ("st", "t", "s10", "obs", "dp", "dpf")}
    for m, sid, t, lead, u10, v10, u7, v7, g, ospd, og, od in model_rows:
        if sid not in chan or ospd is None or u10 is None or (sid, t) not in gp:
            continue
        dp, dpf = gp[(sid, t)]
        out["st"].append(sid); out["t"].append(t); out["s10"].append(math.hypot(u10, v10) * 3.6); out["obs"].append(ospd)
        out["dp"].append(np.nan if dp is None else dp); out["dpf"].append(np.nan if dpf is None else dpf)
    a = {k: np.array(v, dtype=object if k == "st" else float) for k, v in out.items()}
    a["ub"] = {"mslp": np.sqrt(2 * a["dp"] * 100 / gap.RHO) * 3.6, "floor": np.sqrt(2 * a["dpf"] * 100 / gap.RHO) * 3.6}
    return a


def fit_gap(model_rows: list[tuple], conn) -> dict:
    """k for the gap-flow estimate k * sqrt(2 dp / rho), and which pressure (sea-level or the
    valley-floor reduction), on the channelled valley, pass and basin stations.

    The question is whether the pressure difference adds anything the station fit doesn't: a
    station whose 10 m wind is simply too low is fixed by its scale, with no pressure needed. So the
    baseline is each station's 10 m wind times its own scale (MAE-fitted, the Fitted level's job),
    and the gap version is max(that, k x Bernoulli speed): the pressure difference as a floor.
    Both are fitted on training weeks and scored on hidden weeks (CV_FOLDS whole-week folds).
    Per model (pins use it): one k over all channelled stations, each counted equally.
    Per station: its own k. Either is `ready` (shown in the browser) only after a MARGIN win."""
    a = _gap_rows(model_rows, conn)
    if a is None or len(a["obs"]) < 24:
        return {"ready": False, "n": 0}
    both = ~np.isnan(a["dp"]) & ~np.isnan(a["dpf"])  # compare the two methods on the same hours
    if both.sum() < 24:
        return {"ready": False, "n": int(both.sum())}
    st, o, s10 = a["st"][both], a["obs"][both], a["s10"][both]
    sids = sorted(set(st))
    wt = np.zeros(len(o))
    for sid in sids:
        wt[st == sid] = 1.0 / (st == sid).sum()
    wk = a["t"][both].astype(np.int64) // WEEK
    fold = (wk - wk.min()) % CV_FOLDS

    def scaled(tr):
        """s10 times each station's scale fitted on the rows in tr."""
        out = s10.copy()
        for sid in sids:
            m = st == sid
            if (tr & m).sum() >= 24:
                out[m] = s10[m] * mae_scale(s10[tr & m], o[tr & m])
        return out

    def best_k(base, ub, m):
        errs = [_mae(np.fmax(base[m], k * ub[m]), o[m], wt[m]) for k in KGRID]
        return float(KGRID[int(np.argmin(errs))])

    folds = [(fold != f, fold == f) for f in range(CV_FOLDS) if (fold == f).sum() >= 12 and (fold != f).sum() >= 24]
    base_cv = np.full(len(o), np.nan)
    bases = []
    for tr, te in folds:
        b = scaled(tr)
        bases.append(b)
        base_cv[te] = b[te]
    sc = ~np.isnan(base_cv)
    if not sc.any():
        return {"ready": False, "n": int(both.sum())}
    res = {"n": int(both.sum()), "stations": len(sids),
           "mae": {"10m": round(_mae(s10, o, wt), 2), "cv_scaled": round(_mae(base_cv[sc], o[sc], wt[sc]), 2)}}
    cv, preds = {}, {}
    for name in ("mslp", "floor"):
        ub = a["ub"][name][both]
        pred = np.full(len(o), np.nan)
        for (tr, te), b in zip(folds, bases):
            pred[te] = np.fmax(b[te], best_k(b, ub, tr) * ub[te])
        preds[name] = pred
        cv[name] = round(_mae(pred[sc], o[sc], wt[sc]), 2)
        res[f"k_{name}"] = best_k(scaled(np.ones(len(o), bool)), ub, np.ones(len(o), bool))
        res["mae"][f"cv_{name}"] = cv[name]
    method = min(cv, key=cv.get)
    res.update(method=method, k=res[f"k_{method}"],
               ready=bool(res["n"] >= MIN_GAP_H and cv[method] < res["mae"]["cv_scaled"] - MARGIN))
    # Per station (the first week showed gap flow decides the wind at a few stations and not at most)
    ub = a["ub"][method][both]
    full = scaled(np.ones(len(o), bool))
    res["stations_fit"] = {}
    for sid in sids:
        ms = st == sid
        if ms.sum() < MIN_GAP_H // 2:
            continue
        pred = np.full(len(o), np.nan)
        for (tr, te), b in zip(folds, bases):
            if (tr & ms).sum() >= 24 and (te & ms).sum() >= 12:
                pred[te & ms] = np.fmax(b[te & ms], best_k(b, ub, tr & ms) * ub[te & ms])
        m = ms & ~np.isnan(pred) & sc
        if m.sum() < 24:
            continue
        a0, ag = _mae(base_cv[m], o[m]), _mae(pred[m], o[m])
        res["stations_fit"][sid] = {"n": int(ms.sum()), "k": best_k(full, ub, ms), "cv_scaled": round(a0, 2),
                                    "cv_10m": round(_mae(s10[m], o[m]), 2), "cv_gap": round(ag, 2),
                                    "ready": bool(ag < a0 - MARGIN)}
    return res


def station_tpi(meta: dict) -> dict:
    """Each station's terrain position index (m above the ground within 600 m), from the 30 m DEM."""
    from . import terrain
    try:
        return terrain.tpi_at({sid: (v[2], v[3]) for sid, v in meta.items() if v[2] is not None})
    except Exception as e:  # no DEM yet: no exposure term
        log.warning("station tpi unavailable: %s", e)
        return {}


def calibrate(days: float = DAYS, exposure: bool | None = None, fit_on: str | None = None,
              loaded: tuple | None = None) -> dict:
    rows, meta, fl = _load(days, loaded=loaded)
    elev = {k: v[1] for k, v in meta.items() if v[1] is not None}
    coords = {k: (v[2], v[3]) for k, v in meta.items() if v[2] is not None}
    wn = verify.wn_tables()
    tpi = station_tpi(meta)
    out = {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "days": days, "n0": N0,
           "default": DEFAULT, "min_station_h": MIN_STATION_H, "min_global_h": MIN_GLOBAL_H,
           "formula": "scale * |V10 + w (V700 - V10)| * exp(exp_c * clip(tpi, +-exp_clip) / 100); global w = wmax * smoothstep((elev - lo) / (hi - lo)); station fits have no exposure term (their scale holds it)",
           "open_kmh": OPEN_KMH, "open_share": OPEN_SHARE, "open_min_h": OPEN_MIN_H, "windy_kmh": WINDY,
           "kite_kmh": list(KITE), "weight": WEIGHT, "margin": MARGIN,
           "cv": f"whole weeks dealt into {CV_FOLDS} folds; hidden stations: {GROUPS} groups",
           "qc": qc.summary(fl), "_flags": fl, "sources": {}, "models": {}}
    by = {}
    for r in rows:
        by.setdefault(r[0], []).append(r)
    open_ids = open_stations(rows)
    out["open_stations"] = sum(open_ids.values())
    out["gap"] = {}
    with closing(verify.connect()) as conn:
        for mk, rs in sorted(by.items()):
            try:
                out["gap"][mk] = fit_gap(rs, conn)
            except Exception:  # never let the gap fit break the wind calibration
                log.exception("gap fit %s", mk)
    try:  # 0.36: the DEM valley axis at every station (cached in state/axis.json)
        from . import axis
        st_axes = axis.axes({str(k): v for k, v in coords.items()})
    except Exception:
        log.exception("station axes")
        st_axes = {}
    for mk, rs in sorted(by.items()):
        out["sources"][mk] = {"own": sum(r[3] >= 0 for r in rs), "archive": sum(r[3] < 0 for r in rs)}
        d = Data(rs, elev, wn, mk, tpi, model_ground(mk, meta), coords)
        d.axes = st_axes
        out["models"][mk] = calibrate_model(d, exposure, fit_on, open_ids)
        del d
    return out


def export_pairs(days: float = PAIRS_DAYS, loaded: tuple | None = None) -> dict:
    """Compact hourly pairs for the browser: per station its observations, per model and station the
    forecast's u/v (0.1 m/s) at the observed hours. Times are hours since `t0`."""
    rows, meta, _ = _load(days, loaded=loaded)
    t0 = int(time.time() - days * 86400) // 3600 * 3600
    obs, models = {}, {}
    for m, sid, t, lead, u10, v10, u7, v7, gust, ospd, ogust, odir in rows:
        h = (t - t0) // 3600
        ob = obs.setdefault(sid, {})
        ob[h] = (ospd, ogust, odir)
        d = models.setdefault(m, {}).setdefault(sid, {"h": [], "lead": [], "u10": [], "v10": [], "u7": [], "v7": [], "g": []})
        d["h"].append(h)
        d["lead"].append(lead)
        for k, v in (("u10", u10), ("v10", v10), ("u7", u7), ("v7", v7), ("g", gust)):
            d[k].append(None if v is None else int(round(v * 10)))
    ob_out = {}
    for sid, ob in obs.items():
        hs = sorted(ob)
        ob_out[sid] = {"h": hs, "spd": [ob[h][0] for h in hs], "gust": [ob[h][1] for h in hs], "dir": [ob[h][2] for h in hs]}
    tpi = station_tpi(meta)
    st = {sid: {"name": v[0], "elev": v[1], "lat": v[2], "lng": v[3], "network": v[4], "tpi": tpi.get(sid)} for sid, v in meta.items() if sid in obs}
    return {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "t0": t0, "days": days,
            "units": "h: hours since t0 (epoch s); u/v/g: 0.1 m/s (u east, v north); obs km/h, dir deg from; lead -1 = Open-Meteo archive",
            "stations": st, "obs": ob_out, "models": models}


def publish(force: bool = False) -> dict | None:
    state = read_json(STATE, {})
    last, tried = state.get("last", 0), state.get("tried", 0)
    if not force:
        if time.time() - last < EVERY_H * 3600:
            return None
        if tried > last and time.time() - tried < RETRY_H * 3600:
            return None
    t0 = time.time()
    # written before the work: a pass killed for memory must not start over at once, again and again
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"last": last, "tried": t0}))
    raw = _pairs(DAYS)
    cal = calibrate(loaded=raw)
    # the browser's pairs are the newest part of the same hours (read again only if they reach further back)
    recent = None
    if PAIRS_DAYS <= DAYS:
        since = int(time.time() - PAIRS_DAYS * 86400)
        recent = [r for r in raw[0] if r[2] >= since], raw[1]
    del raw
    flags = cal.pop("_flags", {})
    write_json(DATA / "verify" / "calib.json", cal)
    write_json(DATA / "verify" / "pairs.json", export_pairs(loaded=recent))
    del recent
    try:  # 0.36: the valley axis at every pin, for the point view
        from . import axis, stability
        axis.publish(cal, stability.pins())
    except Exception:
        log.exception("pin axes")
    write_json(DATA / "verify" / "qc.json", {"generated": cal["generated"], "zero_kmh": qc.ZERO_KMH, "run_h": qc.RUN_H,
                                             "flags": flags})
    STATE.write_text(json.dumps({"last": time.time()}))
    rep = {m: {"n": v["n"], "ready": v["global"].get("ready"), "stations_ready": sum(s["ready"] for s in v["stations"].values())}
           for m, v in cal["models"].items()}
    rep["seconds"] = round(time.time() - t0, 1)
    log.info("calibration: %s", rep)
    return rep


def report() -> str:
    cal = calibrate()
    lines = [f"Calibration, last {cal['days']:g} days (MAE km/h; raw = app default blend)"]
    for mk, v in cal["models"].items():
        g = v["global"]
        src = cal["sources"].get(mk, {})
        lines.append(f"{mk:6} n={v['n']:6} open stations {g.get('stations_open')} (own {src.get('own')}, archive {src.get('archive')})  global lo={g.get('lo')} hi={g.get('hi')} "
                     f"wmax={g.get('wmax')} scale={g.get('scale')} exp_c={g.get('exp_c')}{' (on)' if g.get('exposure') else ' (off)'}  MAE raw {g.get('mae', {}).get('raw')} -> {g.get('mae', {}).get('cal')} "
                     f"(cv {g.get('mae', {}).get('cv_raw')} -> {g.get('mae', {}).get('cv_cal')})  ready={g.get('ready')}")
        vt = v.get("valley_turn") or {}
        lines.append(f"       valley turn ({vt.get('r_km')} km): hidden-station gain {vt.get('gain')} deg over {vt.get('covered')} of "
                     f"{vt.get('targets')} (model median {vt.get('model_median')}), no ridge check: {vt.get('no_check')}  rule {vt.get('rule')}")
        for sid, s in sorted(v["stations"].items(), key=lambda kv: -kv[1]["elev"]):
            mm = s["mae"]
            lines.append(f"   {sid:20} {s['elev']:6.0f} m {'open' if s['open'] else 'shel'} {s['exposure']:4.2f} n={s['n']:4} w={s['w']:.2f} x{s['scale']:.2f}{' WN' if s['wn'] else '   '} "
                         f"(fit {s['w_fit']:.2f} x{s['scale_fit']:.2f}, weight {s['weight']:.2f})  raw {mm['raw']:5.1f} 10m {mm['10m']:5.1f} "
                         f"global {mm['global']:5.1f} station {mm['station']:5.1f}  cv g {mm.get('cv_global', '-')} s {mm.get('cv_station', '-')}"
                         f"{'  ready' if s['ready'] else ''}")
    return "\n".join(lines)


def exposure_report() -> str:
    """The 0.21 comparison: open-station vs all-station fits, with and without the terrain exposure
    term, scored on hidden weeks at all stations and at the open ones."""
    lines = ["Terrain exposure test (MAE km/h on hidden weeks; exp = with exp(c * tpi/100))"]
    for fit_on in ("open", "all"):
        cal = calibrate(exposure=True, fit_on=fit_on)
        for mk, v in cal["models"].items():
            g, mm = v["global"], v["global"].get("mae", {})
            lines.append(f"fit on {fit_on:4} {mk:6} stations {g.get('stations_fit')}: plain blend {mm.get('cv_raw')}, fit {mm.get('cv_noexp')}, "
                         f"fit+exp {mm.get('cv_exp')} (c {g.get('exp_fit')}); at open stations {mm.get('cv_raw_open')} -> {mm.get('cv_cal_open')}")
    rows, meta, _ = _load(DAYS)
    tpi = station_tpi(meta)
    lines.append("\nStation position (tpi, m above the ground within 600 m) and exposure (obs / model 10 m, HRDPS):")
    hr = calibrate_model(Data([r for r in rows if r[0] == "hrdps"], {k: v[1] for k, v in meta.items() if v[1] is not None},
                              verify.wn_tables(), "hrdps", tpi), exposure=False)
    for sid, s in sorted(hr["stations"].items(), key=lambda kv: kv[1].get("exposure") or 0):
        lines.append(f"  {meta[sid][0][:28]:28} {s['elev']:5.0f} m  tpi {tpi.get(sid, float('nan')):+6.0f}  exposure {s.get('exposure')}")
    return "\n".join(lines)
