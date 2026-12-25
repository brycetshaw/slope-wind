"""Decoupled hours (0.35): when the surface wind at a station has come loose from the flow the model mixes down.

The rule (Bryce and Andrew, 10 Dec 2026): an hour is decoupled when
  1. the model and the station disagree a lot, AND
  2. there is an isothermal or inverted layer somewhere between the surface and 700 hPa.

1. Disagree, against the station's own correction fitted on all its hours (so a sheltered station that always
   reads a third of the model isn't "disagreeing"; only hours unlike its usual are):
   - speed: off by at least DIS_KMH (10 km/h) AND by a factor of DIS_RATIO (2) either way, or
   - direction: both at least DIR_KMH (10 km/h) and DIS_DEG (90 degrees) apart, after the station's turn
     (fitted here for every station, gated or not, so steady valley channelling doesn't count).
2. The layer: temperature profile from the surface up to 700 hPa, every layer at least MIN_LAYER (200 m)
   thick; a layer cooling by less than ISO_C_PER_KM (1 °C per km) with height, or warming, counts.
   - "observed" profile: the station's own thermometer at its elevation, then the model's pressure levels
     above both the station and the model's ground (Open-Meteo archive, fc_arch.tp*), then 700 hPa.
     This is the one the rule uses, because valley cold pools are often too shallow for the model to see.
   - "model" profile: the model's 2 m temperature at its own ground, then the same levels. This is the
     part that can be forecast; its hit rate on decoupled hours is reported (`forecast`).
   Pressure-level heights come from the 700 hPa height by the hypsometric equation (layer mean temperature,
   no humidity: within ~10 m), so only one height per hour is fetched.

Uses here: verify/decouple.json (flags per station for the station view, shares per model and station),
and two tests on hidden weeks against the 0.3 km/h margin (`python -m slopewind decouple`):
  - coupled-only fit: a station's plain scale fitted on its coupled hours only;
  - inversion factor: a station's scale times a factor k fitted on the hours the MODEL profile shows a
    stable layer (what a forecast could use), shrunk toward 1 with n / (n + N0).
Neither changes the map unless it passes; the map has no profile below 700 hPa outside the windgram.
"""

from __future__ import annotations

import gc
import logging
import math
import os
import time
from contextlib import closing
from datetime import datetime, timezone

import numpy as np

from . import calib, qc, verify
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

DIS_KMH = 10.0
DIS_RATIO = 2.0
DIS_DEG = 90.0
DIR_KMH = 10.0
ISO_C_PER_KM = 1.0
MIN_LAYER = 200.0
ABOVE = 50.0          # m: a pressure level must clear the ground by this to count
G0, RD, K = 9.81, 287.04, 273.15
LEVELS = verify.PROF_LEVELS
OUT = DATA / "verify" / "decouple.json"
ON = os.environ.get("SW_DECOUPLE", "1") != "0"   # run after each calibration (ingest loop)
LOCAL_UTC = -7       # hours: night/day split in Mountain Standard Time


# ---------- the profile ----------
def level_heights(t7: float, z7: float, tp: dict) -> dict:
    """{p: (z m, T °C)} for the levels below 700 hPa with a temperature, z from 700 hPa downward."""
    out, z, t_up, p_up = {}, z7, t7, 700
    for p in sorted(p for p in tp if tp[p] is not None and p > 700):  # 750, 800, ... downward in height
        tm = (t_up + tp[p]) / 2 + K
        z = z - RD / G0 * tm * math.log(p / p_up)
        out[p] = (z, tp[p])
        t_up, p_up = tp[p], p
    return out


def stable_layer(points: list[tuple[float, float]], iso: float = ISO_C_PER_KM, min_layer: float = MIN_LAYER):
    """points: (z m, T °C) from the surface up. Walks up in layers at least min_layer thick (a thinner step is
    merged into the next). Returns (found, the smallest lapse rate seen in °C/km, its base height above the
    surface in m) or (None, None, None) when the profile is shorter than one layer."""
    if len(points) < 2:
        return None, None, None
    z0 = points[0][0]
    lo, best, base = points[0], None, None
    for z, t in points[1:]:
        dz = z - lo[0]
        if dz < min_layer:
            continue
        lr = (lo[1] - t) / dz * 1000.0
        if best is None or lr < best:
            best, base = lr, lo[0] - z0
        lo = (z, t)
    if best is None:
        return None, None, None
    return best <= iso, round(best, 2), round(base)


def profile(surface: tuple[float, float] | None, ground: float, levels: dict, top: tuple[float, float]):
    """Points from the surface up: the surface, the levels clearing both it and the model ground, 700 hPa."""
    if surface is None or None in surface:
        return []
    floor = max(surface[0], ground if ground == ground else surface[0]) + ABOVE
    pts = [surface] + [(z, t) for z, t in sorted(levels.values()) if z > floor and z < top[0] - ABOVE]
    if top[0] > surface[0] + ABOVE:
        pts.append(top)
    return pts


# ---------- data ----------
def _obs_temp(conn, since: int) -> dict:
    """{(station, hour): °C}, the reading nearest each hour (within 30 min)."""
    best = {}
    for sid, t, temp in conn.execute("SELECT station, t, temp FROM obs WHERE t >= ? AND temp IS NOT NULL", (since - 1800,)):
        h = int(round(t / 3600) * 3600)
        if abs(t - h) <= 1800 and ((sid, h) not in best or abs(t - h) < best[(sid, h)][0]):
            best[(sid, h)] = (abs(t - h), temp)
    return {k: v[1] for k, v in best.items()}


def _prof(conn, since: int, model: str, d: "calib.Data") -> np.ndarray:
    """The archive's t2, t7, z7 and level temperatures (LEVELS order) for each of d's rows, nan where missing.
    One model at a time, as arrays: a dict per station-hour for every model took ~1.5 GB (0.35.0 was OOM-killed
    in the ingest container's 2 GB)."""
    idx = {(s, int(t)): i for i, (s, t) in enumerate(zip(d.station, d.t))}
    P = np.full((len(d.t), 3 + len(LEVELS)), np.nan)
    cols = ", ".join(f"tp{p}" for p in LEVELS)
    for r in conn.execute(f"SELECT station, t, t2, t7, z7, {cols} FROM fc_arch WHERE model = ? AND t >= ?"
                          " AND t7 IS NOT NULL AND z7 IS NOT NULL", (model, since)):
        i = idx.get((r[0], r[1]))
        if i is not None:
            P[i] = [np.nan if v is None else v for v in r[2:]]
    return P


def _row(P: np.ndarray, i: int):
    """(t2, t7, z7, {p: T}) for row i, or None without a 700 hPa temperature and height."""
    r = P[i]
    if np.isnan(r[1]) or np.isnan(r[2]):
        return None
    return (None if np.isnan(r[0]) else float(r[0]), float(r[1]), float(r[2]),
            {p: float(v) for p, v in zip(LEVELS, r[3:]) if not np.isnan(v)})


class Hours:
    """One model's hourly pairs with the decoupling labels."""

    def __init__(self, d: "calib.Data", glob: dict, temps: dict, P: np.ndarray):
        self.d = d
        n = len(d.t)
        o = d.obs
        self.pred, self.pdir = np.full(n, np.nan), np.full(n, np.nan)
        allm = ~np.isnan(o) & ~np.isnan(d.elev)
        prior = glob if glob.get("ready") else calib.DEFAULT
        self.params = {}
        for sid in set(d.station[allm]):
            ms = allm & (d.station == sid)
            p = calib._station_params(d, ms, prior, float(d.elev[ms][0]))
            self.params[sid] = p
            self.pred[ms] = calib.station_pred(d, ms, p)
            V = calib.station_vec(d, ms, p["w"])
            cv = calib.arrow_apply(calib.fit_arrow(d, ms, p["w"], False, p["scale"]), V)
            self.pdir[ms] = verify._dir_from(cv.real, cv.imag)
        self.allm = allm
        lo, hi = np.minimum(self.pred, o), np.maximum(self.pred, o)
        self.dis_spd = allm & (hi - lo >= DIS_KMH) & (hi >= DIS_RATIO * lo)
        self.dis_dir = allm & (o >= DIR_KMH) & (self.pred >= DIR_KMH) & ~np.isnan(d.odir) & \
            (calib._angdiff(self.pdir, np.nan_to_num(d.odir)) >= DIS_DEG)
        self.disagree = self.dis_spd | self.dis_dir
        # profiles
        self.inv_obs = np.full(n, np.nan)   # 1 / 0 / nan (no profile)
        self.inv_mod = np.full(n, np.nan)
        self.lapse_obs = np.full(n, np.nan)
        self.levels = np.zeros(n, bool)     # the pressure levels below 700 hPa were there (not just 700 hPa)
        for i in range(n):
            if not allm[i]:
                continue
            sid, t = d.station[i], int(d.t[i])
            pr = _row(P, i)
            if pr is None:
                continue
            t2, t7, z7, tp = pr
            levels = level_heights(t7, z7, tp)
            self.levels[i] = bool(tp)
            zg = d.zg[i]
            tobs = temps.get((sid, t))
            if tobs is not None:
                f, lr, _ = stable_layer(profile((float(d.elev[i]), tobs), zg, levels, (z7, t7)))
                if f is not None:
                    self.inv_obs[i], self.lapse_obs[i] = float(f), lr
            if t2 is not None and zg == zg:
                f, _, _ = stable_layer(profile((float(zg), t2), zg, levels, (z7, t7)))
                if f is not None:
                    self.inv_mod[i] = float(f)
        inv = np.where(np.isnan(self.inv_obs), self.inv_mod, self.inv_obs)
        self.has_prof = ~np.isnan(inv) & self.levels
        self.inv = self.has_prof & (inv == 1)
        self.decoupled = self.disagree & self.inv
        self.night = ((d.t // 3600 + LOCAL_UTC) % 24 < 7) | ((d.t // 3600 + LOCAL_UTC) % 24 >= 19)


def _share(a, m):
    return round(float(a[m].mean()), 3) if m.any() else None


def _p(a, m):
    return {"share": _share(a, m), "n": int(m.sum())}


def summarise(h: Hours) -> dict:
    d, o, m = h.d, h.d.obs, h.allm & h.has_prof
    io, im = ~np.isnan(h.inv_obs) & m, ~np.isnan(h.inv_mod) & m
    out = {"hours": int(m.sum()),
           "stable_layer": {"observed": _share(h.inv_obs == 1, io), "model": _share(h.inv_mod == 1, im)},
           "disagree": _share(h.disagree, m), "disagree_speed": _share(h.dis_spd, m), "disagree_dir": _share(h.dis_dir, m),
           "decoupled": _share(h.decoupled, m),
           "decoupled_night": _share(h.decoupled, m & h.night), "decoupled_day": _share(h.decoupled, m & ~h.night),
           # of the decoupled hours: the station reads under the model (calm under the layer) vs over it
           "decoupled_obs_low": _share(o < h.pred, m & h.decoupled & h.dis_spd)}
    # Does a stable layer make a big disagreement more likely? (lift = P(disagree | layer) / P(disagree | none))
    for key, inv in (("observed", h.inv_obs), ("model", h.inv_mod)):
        mm = m & ~np.isnan(inv)
        a, b = _share(h.disagree, mm & (inv == 1)), _share(h.disagree, mm & (inv == 0))
        out[f"p_disagree_{key}"] = {"layer": a, "none": b, "lift": round(a / b, 2) if a and b else None}
        # the same on windy hours only (station fit or observation >= 20 km/h): stable hours are calmer, and a
        # calm hour can't miss by 10 km/h, so the all-hours lift is biased low
        w = mm & ((h.pred >= calib.WINDY) | (o >= calib.WINDY))
        a, b = _share(h.disagree, w & (inv == 1)), _share(h.disagree, w & (inv == 0))
        out[f"p_disagree_{key}_windy"] = {"layer": a, "none": b, "lift": round(a / b, 2) if a and b else None}
    both = m & ~np.isnan(h.inv_obs) & ~np.isnan(h.inv_mod)
    if both.any():
        out["model_sees_observed_layer"] = _share(h.inv_mod == 1, both & (h.inv_obs == 1))
        # forecastable: of the decoupled hours, how many the model's own profile flagged
        out["forecast"] = {"hit": _share(h.inv_mod == 1, both & h.decoupled),
                           "false_alarm": _share(~h.disagree, both & (h.inv_mod == 1))}
    e = np.abs(h.pred - o)
    out["mae_station_fit"] = {"coupled": round(float(e[m & ~h.decoupled].mean()), 2) if (m & ~h.decoupled).any() else None,
                              "decoupled": round(float(e[m & h.decoupled].mean()), 2) if (m & h.decoupled).any() else None}
    return out


def sensitivity(h: Hours, d: "calib.Data", temps: dict, P: np.ndarray) -> dict:
    """Share decoupled at other thresholds for 'isothermal' (°C per km)."""
    out = {}
    global ISO_C_PER_KM
    keep = ISO_C_PER_KM
    try:
        for iso in (0.0, 2.0, 4.0):
            ISO_C_PER_KM = iso
            # only the observed profile matters for the label; recompute it quickly
            dec = np.zeros(len(d.t), bool)
            for i in np.nonzero(h.disagree & h.has_prof)[0]:
                pr = _row(P, i)
                tobs = temps.get((d.station[i], int(d.t[i])))
                if pr is None:
                    continue
                t2, t7, z7, tp = pr
                lv = level_heights(t7, z7, tp)
                pts = profile((float(d.elev[i]), tobs), d.zg[i], lv, (z7, t7)) if tobs is not None else \
                    profile((float(d.zg[i]), t2), d.zg[i], lv, (z7, t7))
                f, _, _ = stable_layer(pts, iso)
                dec[i] = bool(f)
            out[f"{iso:g}"] = _share(dec, h.allm & h.has_prof)
    finally:
        ISO_C_PER_KM = keep
    return out


# ---------- tests on hidden weeks ----------
def experiments(h: Hours, open_ids: dict, glob: dict) -> dict:
    """Coupled-only station scale, and an inversion factor on the model-profile hours, against the plain
    station scale; hidden weeks, windy hours and all hours, open stations each counting equally."""
    d, o = h.d, h.d.obs
    prior = glob if glob.get("ready") else calib.DEFAULT
    base, cpl, fac = (np.full(len(o), np.nan) for _ in range(3))
    ks = []
    invm = h.inv_mod == 1
    for sid in set(d.station[h.allm]):
        if not open_ids.get(sid):
            continue
        ms = h.allm & (d.station == sid)
        elev = float(d.elev[ms][0])
        for test in d.folds():
            tr, te = ms & ~test, ms & test
            if tr.sum() < 24 or te.sum() < 6:
                continue
            p = calib._station_params(d, tr, prior, elev)
            base[te] = calib.station_pred(d, te, p)
            trc = tr & ~h.decoupled
            pc = calib._station_params(d, trc, prior, elev) if trc.sum() >= 24 else p
            cpl[te] = calib.station_pred(d, te, pc)
            # factor on model-stable-layer hours: weighted median of obs / pred there, shrunk toward 1
            ti = tr & invm
            k = 1.0
            if ti.sum() >= 6:
                pr = calib.station_pred(d, ti, p)
                k_s = calib.mae_scale(pr, o[ti])
                a = ti.sum() / (ti.sum() + calib.N0)
                k = float(np.exp(a * np.log(max(k_s, 0.05))))
                ks.append(k)
            pf = base[te].copy()
            pf[invm[te]] *= k
            fac[te] = pf
    scm = ~np.isnan(base)
    windy = (o >= calib.WINDY) | (base >= calib.WINDY)

    def sc(pred, m):
        m = m & ~np.isnan(pred)
        if not m.any():
            return None
        _, inv, cnt = np.unique(d.station[m], return_inverse=True, return_counts=True)
        return round(calib._mae(pred[m], o[m], 1.0 / cnt[inv]), 2)
    res = {}
    for k, pred in (("station_scale", base), ("coupled_only", cpl), ("inversion_factor", fac)):
        res[k] = {"all": sc(pred, scm), "windy": sc(pred, scm & windy),
                  "model_layer_hours": sc(pred, scm & invm), "decoupled_hours": sc(pred, scm & h.decoupled)}
    for k in ("coupled_only", "inversion_factor"):
        r, b = res[k], res["station_scale"]
        res[k]["passes"] = bool(None not in (r["windy"], b["windy"], r["all"], b["all"]) and
                                r["windy"] < b["windy"] - calib.MARGIN and r["all"] <= b["all"] + calib.MARGIN)
    if ks:
        res["inversion_factor"]["k_median"] = round(float(np.median(ks)), 2)
    res["stations"] = len({s for s in d.station[scm]})
    return res


# ---------- flags for the station view ----------
def ranges(ts: list[int]) -> list[list[int]]:
    out = []
    for t in sorted(ts):
        if out and t - out[-1][1] <= 3600:
            out[-1][1] = t
        else:
            out.append([t, t])
    return out


def run(days: float = calib.DAYS, tests: bool = True, sens: bool = False) -> dict:
    t0 = time.time()
    rows, meta, _ = calib._load(days)
    elev = {k: v[1] for k, v in meta.items() if v[1] is not None}
    coords = {k: (v[2], v[3]) for k, v in meta.items() if v[2] is not None}
    since = int(time.time() - days * 86400)
    with closing(verify.connect()) as c:
        temps = _obs_temp(c, since)
    cal = read_json(DATA / "verify" / "calib.json", {})
    open_ids = calib.open_stations(rows)
    by = {}
    for r in rows:
        by.setdefault(r[0], []).append(r)
    del rows
    out = {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "days": days,
           "rule": {"disagree_kmh": DIS_KMH, "disagree_ratio": DIS_RATIO, "disagree_deg": DIS_DEG, "dir_kmh": DIR_KMH,
                    "iso_c_per_km": ISO_C_PER_KM, "min_layer_m": MIN_LAYER,
                    "text": "decoupled = the station is >= 10 km/h and 2x off its usual correction (or >= 90 deg off "
                            "with both >= 10 km/h) AND a layer >= 200 m thick between the surface and 700 hPa cools by "
                            "< 1 C/km or warms (station thermometer at the bottom, model pressure levels above)"},
           "models": {}, "stations": {}, "flags": {}}
    votes: dict = {}
    for mk in sorted(set(by) - qc.NO_VOTE):
        rs = by.pop(mk)  # one model in memory at a time
        d = calib.Data(rs, elev, {}, mk, None, calib.model_ground(mk, meta), coords)
        glob = (cal.get("models", {}).get(mk) or {}).get("global") or {}
        with closing(verify.connect()) as c:
            P = _prof(c, since, mk, d)
        h = Hours(d, glob, temps, P)
        s = summarise(h)
        if sens:
            s["sensitivity_iso"] = sensitivity(h, d, temps, P)
        if tests:
            s["tests"] = experiments(h, open_ids, glob)
        out["models"][mk] = s
        m = h.allm & h.has_prof
        for sid in set(d.station[m]):
            ms = m & (d.station == sid)
            out["stations"].setdefault(str(sid), {})[mk] = round(float(h.decoupled[ms].mean()), 3)
        for i in np.nonzero(m)[0]:
            v = votes.setdefault((str(d.station[i]), int(d.t[i])), [0, 0])
            v[0] += int(h.decoupled[i])
            v[1] += 1
        del d, h, P, rs
        gc.collect()
    # the station view's flag: an hour most models call decoupled
    flagged: dict = {}
    for (sid, t), (k, n) in votes.items():
        if 2 * k > n:
            flagged.setdefault(sid, []).append(t)
    out["flags"] = {sid: ranges(ts) for sid, ts in sorted(flagged.items())}
    out["seconds"] = round(time.time() - t0, 1)
    return out


def publish_child(timeout: int = 1800) -> dict:
    """publish() in a child process (0.35.1): it peaks at ~1.4 GB, and the ingest loop's own heap after a
    calibration is ~1 GB, so together they could reach the container's 2 GB. A child gives its memory back,
    and if it is killed the loop goes on."""
    import subprocess
    import sys
    r = subprocess.run([sys.executable, "-m", "slopewind", "decouple", "--days", str(calib.DAYS)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=timeout)
    if r.returncode != 0:
        log.warning("decoupling child exited %s: %s", r.returncode, r.stderr[-500:].decode(errors="replace"))
        return {"error": r.returncode}
    return {"ok": True}


def publish() -> dict:
    out = run()
    write_json(OUT, out)
    rep = {m: {"decoupled": v["decoupled"], "stations_flagged": len(out["flags"])} for m, v in out["models"].items()}
    log.info("decoupled: %s", rep)
    return rep
