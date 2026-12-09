"""Ground-truth calibration of the wind against the stations (first pass, v0.17).

What we correct, and why this shape: the app's wind at a spot is a vector blend of the model's 10 m
and 700 hPa wind, with the 700 hPa share rising with elevation (a guessed 1600-2600 m smoothstep
until now). Verification shows the blend runs high on ridges and 10 m runs low, so the two
things worth fitting are *how much 700 hPa wind to mix in* and *an overall speed scale*:

    wind = scale * | V10 + w * (V700 - V10) |

- Global, per model: w follows the elevation smoothstep from `lo` to `hi`, topping out at `wmax`
  (ridge stations may never see the full free wind), and one `scale`. Fitted on the *open*
  stations only, each station weighted equally: many avalanche stations are snow-study plots in
  sheltered clearings that see a third of the model's wind, and the global fit is what the map
  uses at kite spots, which are open. A station is open when its observed mean wind over the
  window is at least OPEN_KMH (7 km/h: in Dec 2026 the windy ridge and valley stations averaged
  7-35, the sheltered plots 0.3-6). `exposure` in calib.json is observed / model 10 m mean, for reference.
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

Data: verify.hourly_pairs, one forecast per model, station and observed hour (our runs at
0-24 h lead, else Open-Meteo's archive). Output DATA/verify/calib.json (read by the map and
the /skill page) and DATA/verify/pairs.json (the hourly pairs, for the /skill page's tuning).
"""

from __future__ import annotations

import logging
import os
import time
from contextlib import closing
from datetime import datetime, timezone

import numpy as np

from . import verify
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

N0 = float(os.environ.get("SW_CALIB_N0", "72"))
DAYS = float(os.environ.get("SW_CALIB_DAYS", "45"))
PAIRS_DAYS = float(os.environ.get("SW_PAIRS_DAYS", "30"))
EVERY_H = float(os.environ.get("SW_CALIB_EVERY_H", "3"))
STATE = DATA / "state" / "calib.json"
WGRID = np.round(np.linspace(0, 1, 51), 2)
DEFAULT = {"lo": 1600.0, "hi": 2600.0, "wmax": 1.0, "scale": 1.0}  # the app before calibration
MIN_GLOBAL_H = 240   # observed station-hours before the global fit may replace the default
MIN_STATION_H = 48   # and before a station's own fit is used at all
OPEN_KMH = float(os.environ.get("SW_CALIB_OPEN_KMH", "7"))
MARGIN = float(os.environ.get("SW_CALIB_MARGIN", "0.3"))  # km/h a fit must win by, out of sample
CV_FOLDS = int(os.environ.get("SW_CALIB_FOLDS", "4"))
WEEK = 7 * 86400
WINDY = 15.0         # km/h: errors reported separately where observed or forecast wind is at least this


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

    def __init__(self, rows: list[tuple], elev: dict, wn: dict, model: str = ""):
        c = list(zip(*rows)) if rows else [[]] * len(verify.HOURLY_COLS)
        self.station = np.array(c[1], dtype=object)
        self.t = np.array(c[2], dtype=np.int64)
        f = lambda i: np.array([np.nan if v is None else v for v in c[i]], float)  # noqa: E731
        self.u10, self.v10, self.u7, self.v7 = f(4), f(5), f(6), f(7)
        self.obs = f(9)
        self.elev = np.array([elev.get(s, np.nan) for s in self.station], float)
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


def fit_global(d: Data, m: np.ndarray, wt: np.ndarray | None = None) -> dict:
    """Best lo/hi/wmax/scale on rows m (row weights wt: equal weight per station)."""
    best = None
    o, e = d.obs[m], d.elev[m]
    wt = None if wt is None else wt[m]
    for lo in np.arange(600, 3401, 200):  # coarse on purpose: ~1000 combinations, ~10 s per model on cube
        for hi in np.arange(lo + 400, lo + 2801, 400):
            k = np.clip((e - lo) / (hi - lo), 0, 1)
            base = k * k * (3 - 2 * k)
            for wmax in np.arange(0.1, 1.01, 0.1):
                s = d.at(base * wmax, m)
                b = mae_scale(s, o, wt)
                err = _mae(b * s, o, wt)
                if best is None or err < best[0]:
                    best = (err, float(lo), float(hi), round(float(wmax), 2), round(b, 3))
    _, lo, hi, wmax, b = best
    return {"lo": lo, "hi": hi, "wmax": wmax, "scale": b}


def global_pred(d: Data, m: np.ndarray, g: dict) -> np.ndarray:
    return g["scale"] * d.at(smooth(d.elev[m], g["lo"], g["hi"], g["wmax"]), m)


def fit_station(d: Data, m: np.ndarray, wn: bool) -> tuple[float, float]:
    """Best (w, scale) for one station's rows m."""
    o, best = d.obs[m], None
    for j, w in enumerate(WGRID):
        s = (d.Swn if wn else d.S)[j, np.nonzero(m)[0]]
        b = mae_scale(s, o)
        err = _mae(b * s, o)
        if best is None or err < best[0]:
            best = (err, float(w), b)
    return best[1], best[2]


def shrink(n: int, w_s: float, b_s: float, w_g: float, b_g: float) -> tuple[float, float, float]:
    """Station fit pulled toward the global one: weight n / (n + N0). Scale is mixed in log space."""
    a = n / (n + N0)
    return (a * w_s + (1 - a) * w_g, float(np.exp(a * np.log(b_s) + (1 - a) * np.log(b_g))), a)


def station_pred(d: Data, m: np.ndarray, p: dict) -> np.ndarray:
    return p["scale"] * d.at(np.full(int(m.sum()), p["w"]), m, wn=p.get("wn", False))


def _station_params(d: Data, m: np.ndarray, g: dict, elev: float) -> dict:
    """Shrunk station parameters fitted on rows m (WindNinja base only if the station has a table)."""
    n = int(m.sum())
    w_g = float(smooth(np.array([elev]), g["lo"], g["hi"], g["wmax"])[0])
    w_s, b_s = fit_station(d, m, False)
    w, b, a = shrink(n, w_s, b_s, w_g, g["scale"])
    return {"w": round(w, 3), "scale": round(b, 3), "wn": False, "w_fit": w_s, "scale_fit": round(b_s, 3), "weight": round(a, 2)}


def calibrate_model(d: Data) -> dict:
    allm = ~np.isnan(d.obs) & ~np.isnan(d.elev)
    out = {"n": int(allm.sum())}
    if out["n"] < 24:
        return {**out, "global": {**DEFAULT, "ready": False}, "stations": {}}
    o = d.obs
    raw = d.at(smooth(d.elev, DEFAULT["lo"], DEFAULT["hi"], 1.0), np.ones(len(o), bool))
    # exposure per station: observed mean / model 10 m mean; open stations carry the global fit
    exposure, wt = {}, np.zeros(len(o))
    for sid in set(d.station[allm]):
        ms = allm & (d.station == sid)
        m10 = float(d.S[0, np.nonzero(ms)[0]].mean())
        exposure[sid] = round(float(o[ms].mean()) / m10, 2) if m10 > 0 else 0.0
        wt[ms] = 1.0 / ms.sum()
    obs_mean = {sid: float(o[allm & (d.station == sid)].mean()) for sid in exposure}
    openm = allm & np.array([obs_mean.get(sid, 0) >= OPEN_KMH for sid in d.station])
    if openm.sum() < 24:
        openm = allm
    g = fit_global(d, openm, wt)
    # cross-validation by blocks of whole weeks, on the open stations
    cv_raw, cv_g, cw = [], [], []
    for test in d.folds():
        tr, te = openm & ~test, openm & test
        if tr.sum() < 24 or te.sum() < 24:
            continue
        gf = fit_global(d, tr, wt)
        cv_raw.append(np.abs(raw[te] - o[te]))
        cv_g.append(np.abs(global_pred(d, te, gf) - o[te]))
        cw.append(wt[te])
    gm = global_pred(d, openm, g)
    windy = openm & ((o >= WINDY) | (raw >= WINDY))
    gp_full = np.full(len(o), np.nan)
    gp_full[openm] = gm
    w_open = wt[openm]
    glob = {**g, "n": int(openm.sum()), "stations_open": int(len({s for s in d.station[openm]})), "open_kmh": OPEN_KMH,
            "mae": {"10m": round(_mae(d.S[0, np.nonzero(openm)[0]], o[openm], w_open), 2),
                    "raw": round(_mae(raw[openm], o[openm], w_open), 2), "cal": round(_mae(gm, o[openm], w_open), 2),
                    "raw_windy": round(_mae(raw[windy], o[windy]), 2), "cal_windy": round(_mae(gp_full[windy], o[windy]), 2)},
            "bias": {"raw": round(float(np.average(raw[openm] - o[openm], weights=w_open)), 2),
                     "cal": round(float(np.average(gm - o[openm], weights=w_open)), 2)}}
    if cv_g:
        cwa = np.concatenate(cw)
        glob["mae"]["cv_raw"] = round(float(np.average(np.concatenate(cv_raw), weights=cwa)), 2)
        glob["mae"]["cv_cal"] = round(float(np.average(np.concatenate(cv_g), weights=cwa)), 2)
    glob["ready"] = bool(glob["n"] >= MIN_GLOBAL_H and cv_g and glob["mae"]["cv_cal"] < glob["mae"]["cv_raw"] - MARGIN)
    out["global"] = glob
    # The prior for stations is the global fit if it's ready, else the app's default.
    prior = g if glob["ready"] else DEFAULT
    stations = {}
    for sid in sorted(set(d.station[allm])):
        ms = allm & (d.station == sid)
        n = int(ms.sum())
        elev = float(d.elev[ms][0])
        p = _station_params(d, ms, prior, elev)
        haswn = bool(d.has_wn[ms].all())
        if haswn:  # try WindNinja's 10 m as the surface wind; keep it only if it scores better out of sample
            pw = dict(p, wn=True)
            w_s, b_s = fit_station(d, ms, True)
            w_g = float(smooth(np.array([elev]), prior["lo"], prior["hi"], prior["wmax"])[0])
            pw["w"], pw["scale"], pw["weight"] = (round(x, 3) for x in shrink(n, w_s, b_s, w_g, prior["scale"]))
            pw["w_fit"], pw["scale_fit"] = w_s, round(b_s, 3)
        rawm, prm = raw[ms], global_pred(d, ms, prior)
        st = {"n": n, "elev": elev, "first": int(d.t[ms].min()), "last": int(d.t[ms].max()),
              "mae": {"raw": round(_mae(rawm, o[ms]), 2), "global": round(_mae(prm, o[ms]), 2),
                      "10m": round(_mae(d.S[0, np.nonzero(ms)[0]], o[ms]), 2),
                      "700": round(_mae(d.S[-1, np.nonzero(ms)[0]], o[ms]), 2)},
              "bias": {"raw": round(float(np.mean(rawm - o[ms])), 2), "global": round(float(np.mean(prm - o[ms])), 2)},
              "obs_mean": round(float(np.mean(o[ms])), 1), "exposure": exposure.get(sid), "open": obs_mean.get(sid, 0) >= OPEN_KMH}
        # out-of-sample: station params fitted on the other days
        cvs, cvg, cvw = [], [], []
        for test in d.folds():
            tr, te = ms & ~test, ms & test
            if tr.sum() < 6 or te.sum() < 6:
                continue
            pt = _station_params(d, tr, prior, elev)
            cvs.append(np.abs(station_pred(d, te, pt) - o[te]))
            cvg.append(np.abs(global_pred(d, te, prior) - o[te]))
            if haswn:
                w_s, b_s = fit_station(d, tr, True)
                w_g = float(smooth(np.array([elev]), prior["lo"], prior["hi"], prior["wmax"])[0])
                w, b, _ = shrink(int(tr.sum()), w_s, b_s, w_g, prior["scale"])
                cvw.append(np.abs(station_pred(d, te, {"w": w, "scale": b, "wn": True}) - o[te]))
        if cvs:
            st["mae"]["cv_global"] = round(float(np.concatenate(cvg).mean()), 2)
            st["mae"]["cv_station"] = round(float(np.concatenate(cvs).mean()), 2)
            if cvw and float(np.concatenate(cvw).mean()) < st["mae"]["cv_station"] - MARGIN:
                p = pw
                st["mae"]["cv_station"] = round(float(np.concatenate(cvw).mean()), 2)
        sp = station_pred(d, ms, p)
        st["mae"]["station"] = round(_mae(sp, o[ms]), 2)
        st["bias"]["station"] = round(float(np.mean(sp - o[ms])), 2)
        st.update(p)
        st["ready"] = bool(n >= MIN_STATION_H and "cv_station" in st["mae"] and st["mae"]["cv_station"] < st["mae"]["cv_global"] - MARGIN)
        stations[str(sid)] = st
    out["stations"] = stations
    return out


def _load(days: float):
    with closing(verify.connect()) as c:
        rows = verify.hourly_pairs(c, int(time.time() - days * 86400))
        meta = {sid: (name, elev, lat, lng, net) for sid, name, lat, lng, elev, net in
                c.execute("SELECT id, name, lat, lng, elev, network FROM station")}
    return rows, meta


def calibrate(days: float = DAYS) -> dict:
    rows, meta = _load(days)
    elev = {k: v[1] for k, v in meta.items() if v[1] is not None}
    wn = verify.wn_tables()
    out = {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "days": days, "n0": N0,
           "default": DEFAULT, "min_station_h": MIN_STATION_H, "min_global_h": MIN_GLOBAL_H,
           "formula": "scale * |V10 + w (V700 - V10)|; global w = wmax * smoothstep((elev - lo) / (hi - lo))",
           "open_kmh": OPEN_KMH, "margin": MARGIN, "cv": f"whole weeks dealt into {CV_FOLDS} folds",
           "sources": {}, "models": {}}
    by = {}
    for r in rows:
        by.setdefault(r[0], []).append(r)
    for mk, rs in sorted(by.items()):
        out["sources"][mk] = {"own": sum(r[3] >= 0 for r in rs), "archive": sum(r[3] < 0 for r in rs)}
        out["models"][mk] = calibrate_model(Data(rs, elev, wn, mk))
    return out


def export_pairs(days: float = PAIRS_DAYS) -> dict:
    """Compact hourly pairs for the browser: per station its observations, per model and station the
    forecast's u/v (0.1 m/s) at the observed hours. Times are hours since `t0`."""
    rows, meta = _load(days)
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
    st = {sid: {"name": v[0], "elev": v[1], "lat": v[2], "lng": v[3], "network": v[4]} for sid, v in meta.items() if sid in obs}
    return {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "t0": t0, "days": days,
            "units": "h: hours since t0 (epoch s); u/v/g: 0.1 m/s (u east, v north); obs km/h, dir deg from; lead -1 = Open-Meteo archive",
            "stations": st, "obs": ob_out, "models": models}


def publish(force: bool = False) -> dict | None:
    state = read_json(STATE, {})
    if not force and time.time() - state.get("last", 0) < EVERY_H * 3600:
        return None
    t0 = time.time()
    cal = calibrate()
    write_json(DATA / "verify" / "calib.json", cal)
    write_json(DATA / "verify" / "pairs.json", export_pairs())
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(__import__("json").dumps({"last": time.time()}))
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
                     f"wmax={g.get('wmax')} scale={g.get('scale')}  MAE raw {g.get('mae', {}).get('raw')} -> {g.get('mae', {}).get('cal')} "
                     f"(cv {g.get('mae', {}).get('cv_raw')} -> {g.get('mae', {}).get('cv_cal')})  ready={g.get('ready')}")
        for sid, s in sorted(v["stations"].items(), key=lambda kv: -kv[1]["elev"]):
            mm = s["mae"]
            lines.append(f"   {sid:20} {s['elev']:6.0f} m {'open' if s['open'] else 'shel'} {s['exposure']:4.2f} n={s['n']:4} w={s['w']:.2f} x{s['scale']:.2f}{' WN' if s['wn'] else '   '} "
                         f"(fit {s['w_fit']:.2f} x{s['scale_fit']:.2f}, weight {s['weight']:.2f})  raw {mm['raw']:5.1f} 10m {mm['10m']:5.1f} "
                         f"global {mm['global']:5.1f} station {mm['station']:5.1f}  cv g {mm.get('cv_global', '-')} s {mm.get('cv_station', '-')}"
                         f"{'  ready' if s['ready'] else ''}")
    return "\n".join(lines)
