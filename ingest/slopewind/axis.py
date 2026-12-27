"""Valley axis from the DEM, and a turn toward it at pins (0.36).

Answer 2 of the review (11 Dec 2026): instead of hand-drawing each station's valley, take the axis from the
terrain. At a point, the horizon angle is measured in 72 directions out to R_M (15 km) on the 90 m DEM; the axis
is the direction of the lowest horizon (second harmonic, so it is a line, not an arrow: mod 180), `amp` its
amplitude in degrees (how clearly the land channels), `hmean` the mean horizon angle (above 0: the point sits
below its surroundings, in a valley or basin; below 0: on a ridge or summit, where the wind flows over and
the lowest horizon lies *across* the ridge, so an unchecked rule would turn ridge winds to cross the crest).

The rule (valley_turn): the model's direction theta turns toward the nearer end of the axis by
frac = k * min(1, amp / s0) of the angle between them (less from FADE_FROM deg off the axis, nothing at 90: a wind
square to the valley has no nearer end, and a degree either way used to swing it to opposite ends), and only where hmean >= hmin (the ridge check; hmin =
None: everywhere). k, s0 and hmin are chosen on three quarters of the stations and scored on the hidden
quarter (calib.GROUPS); a rule is published only if the hidden stations it covers gain TURN_MARGIN (3 deg)
of median direction error on average, over at least PIN_MIN_N (15) of them. It is re-tested every calibration.
Only pins use it (the map's uphill/downhill colours would need it in the shader, and it is untested on
terrain without stations); a station uses its own turn.

Test of 11 Dec (45 days, scales 2-15 km): observed windy axes within 20 deg of the DEM axis at ~half the
stations (chance 22 %); hidden-station gain at 15 km ECMWF 4.6, RDPS 3.6, GDPS 3.0, HRDPS 2.0 deg.
Test of 27 Dec (30 days, docs/experiments/2026-12-27-valley-crosswind): without the fade, hours 75 deg or more off
the axis got worse than unturned for six of seven models; with it, for none, at a similar mean gain.
Same day (docs/experiments/2026-12-27-valley-turn-height): at the 19-22 stations from MAX_ELEV up no model has a
gain clear of zero (means -1.0 to +2.5 deg), so stations and pins up there are left out.
"""

from __future__ import annotations

import json
import logging
import math
import zlib

import numpy as np

from . import grid as G
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

R_M = 15000.0
AZ = np.arange(0, 360, 5.0)
MIN_D = 300.0
SENSOR_M = 10.0
CACHE = DATA / "state" / "axis.json"
OUT = DATA / "verify" / "axis.json"
K_GRID = np.round(np.arange(0.2, 1.01, 0.1), 2)
S0_Q = (None, 0.25, 0.5, 0.75)
HMIN = (None, -2.0, 0.0, 2.0)
MAX_ELEV = 1900.0  # m: from here up the turn has not won, so it is neither fitted nor applied; calib.ts has the same
FADE_FROM = 45.0  # deg off the axis where the turn starts to fade; pipeline.ts towardAxis has the same


def _horizon(z: np.ndarray, halo: int, res: float) -> dict | None:
    z0 = z[halo, halo]
    if not np.isfinite(z0):
        return None
    d = np.arange(MIN_D, R_M + res, res)
    d = d[d <= R_M]
    hz = np.empty(len(AZ))
    for j, az in enumerate(AZ):
        x = np.rint(halo + np.sin(np.radians(az)) * d / res).astype(int)
        y = np.rint(halo - np.cos(np.radians(az)) * d / res).astype(int)
        ang = np.degrees(np.arctan((z[y, x] - z0 - SENSOR_M) / d))
        if not np.isfinite(ang).any():
            return None
        hz[j] = np.nanmax(ang)
    c2 = np.sum(hz * np.exp(2j * np.radians(AZ))) * 2 / len(AZ)
    return {"axis": round(float((np.degrees(np.angle(c2)) / 2 + 90.0) % 180.0), 1),
            "amp": round(float(abs(c2)), 2), "hmean": round(float(hz.mean()), 2)}


def compute(points: dict) -> dict:
    """{key: (lat, lng)} -> {key: {axis, amp, hmean}} from DATA/terrain/dem90.tif (missing: {})."""
    from osgeo import gdal
    path = DATA / "terrain" / "dem90.tif"
    if not path.exists() or not points:
        return {}
    ds = gdal.Open(str(path))
    gt, band, out = ds.GetGeoTransform(), ds.GetRasterBand(1), {}
    for k, (lat, lng) in points.items():
        res = gt[1] * math.cos(math.radians(lat))
        halo = int(R_M / res) + 2
        cx = int((math.radians(lng) * G.R - gt[0]) / gt[1])
        cy = int((G.R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) - gt[3]) / gt[5])
        if not (halo <= cx < ds.RasterXSize - halo and halo <= cy < ds.RasterYSize - halo):
            continue
        z = band.ReadAsArray(cx - halo, cy - halo, 2 * halo + 1, 2 * halo + 1).astype(np.float64)
        z[z < -1000] = np.nan
        h = _horizon(z, halo, res)
        if h:
            out[k] = h
    return out


def axes(points: dict) -> dict:
    """Cached compute(): a point is recomputed only when it is new or has moved."""
    cache = read_json(CACHE, {})
    key = lambda lat, lng: f"{lat:.5f},{lng:.5f}"  # noqa: E731
    todo = {k: v for k, v in points.items() if (cache.get(k) or {}).get("at") != key(*v)}
    if todo:
        for k, h in compute(todo).items():
            cache[k] = {**h, "at": key(*todo[k])}
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        CACHE.write_text(json.dumps(cache))
    return {k: cache[k] for k in points if k in cache}


# ---------- the rule ----------
def toward(theta: np.ndarray, axis: float, frac: float) -> np.ndarray:
    """From-directions theta (deg) turned by frac of the signed angle to the nearer of axis, axis + 180,
    fading from FADE_FROM off the axis to nothing square to it."""
    d1 = (axis - theta + 180.0) % 360.0 - 180.0
    d2 = (axis + 180.0 - theta + 180.0) % 360.0 - 180.0
    d = np.where(np.abs(d1) <= np.abs(d2), d1, d2)
    return (theta + frac * np.clip((90.0 - np.abs(d)) / (90.0 - FADE_FROM), 0.0, 1.0) * d) % 360.0


def frac_of(rule: dict, a: dict) -> float:
    return rule["k"] if rule.get("s0") is None else rule["k"] * min(1.0, a["amp"] / rule["s0"])


def covers(rule: dict, a: dict) -> bool:
    return rule.get("hmin") is None or a["hmean"] >= rule["hmin"]


def valley_turn(targets: dict, margin: float, min_n: int, groups: int) -> dict:
    """targets: {station: (theta[], observed dir[], axis dict)}, hours with enough wind. Returns the test
    and the rule (None unless it passes on hidden stations)."""
    from .calib import _angdiff
    ids = sorted(targets)
    if len(ids) < min_n:
        return {"rule": None, "targets": len(ids), "r_km": R_M / 1000}
    amps = np.array([targets[s][2]["amp"] for s in ids])
    s0s = [None if q is None else round(float(np.quantile(amps, q)), 2) for q in S0_Q]
    base = {s: float(np.median(_angdiff(targets[s][0], targets[s][1]))) for s in ids}
    err = {}  # (s, k, s0) -> median error turned
    for s in ids:
        th, od, a = targets[s]
        for k in K_GRID:
            for s0 in s0s:
                f = k if s0 is None else k * min(1.0, a["amp"] / s0)
                err[(s, float(k), s0)] = float(np.median(_angdiff(toward(th, a["axis"], f), od)))

    def gain(s, r):  # degrees better; 0 where the rule doesn't cover the station
        return base[s] - err[(s, r["k"], r["s0"])] if covers(r, targets[s][2]) else 0.0

    rules = [{"k": float(k), "s0": s0, "hmin": h} for k in K_GRID for s0 in s0s for h in HMIN]

    def best(on, hmins=HMIN):
        return max((r for r in rules if r["hmin"] in hmins), key=lambda r: sum(gain(s, r) for s in on))

    grp = {s: zlib.crc32(str(s).encode()) % groups for s in ids}
    hidden, hidden_free = {}, {}
    for g in range(groups):
        tr, te = [s for s in ids if grp[s] != g], [s for s in ids if grp[s] == g]
        if not tr or not te:
            continue
        r, rf = best(tr), best(tr, (None,))  # chosen rule, and the same without the ridge check
        for s in te:
            hidden[s] = (gain(s, r), covers(r, targets[s][2]))
            hidden_free[s] = gain(s, rf)
    cov = [s for s in hidden if hidden[s][1]]
    g_cov = np.array([hidden[s][0] for s in cov]) if cov else np.array([])
    ridge = [s for s in hidden_free if targets[s][2]["hmean"] < 0]
    valley = [s for s in hidden_free if targets[s][2]["hmean"] >= 0]
    mean = lambda xs: round(float(np.mean(xs)), 2) if len(xs) else None  # noqa: E731
    test = {"targets": len(ids), "r_km": R_M / 1000, "covered": len(cov), "gain": mean(g_cov),
            "worse": int((g_cov < 0).sum()) if len(g_cov) else 0,
            "model_median": round(float(np.median(list(base.values()))), 1),
            # the ridge check: the rule without it, on hidden ridge-top (mean horizon < 0) and valley stations
            "no_check": {"ridge": {"n": len(ridge), "gain": mean([hidden_free[s] for s in ridge])},
                         "valley": {"n": len(valley), "gain": mean([hidden_free[s] for s in valley])}}}
    passes = len(cov) >= min_n and test["gain"] is not None and test["gain"] >= margin
    rule = best(ids) if passes else None
    if rule and not any(covers(rule, targets[s][2]) for s in ids):
        rule = None
    return {**test, "rule": rule and {**rule, "gain": test["gain"], "n": len(cov), "worse": test["worse"]}}


def publish(cal: dict, pins: list[dict]) -> None:
    """verify/axis.json: the axis at every pin, for the point view, and each model's rule (or None)."""
    pts = {f"pin:{p['id'].removeprefix('pin:')}": (p["lat"], p["lng"]) for p in pins}
    got = axes(pts)
    write_json(OUT, {"generated": cal.get("generated"), "r_km": R_M / 1000,
                     "pins": {k.removeprefix("pin:"): v for k, v in got.items()},
                     "rules": {m: (v.get("valley_turn") or {}).get("rule") for m, v in cal.get("models", {}).items()}})
