"""Stability at the stations and pins, collected from every model run (0.30.3: collect only, no map change).

What is stored (table `stab` in verify.sqlite), per model, run, lead and point, for leads up to
SW_STAB_MAX_LEAD (48 h):
  - from the fields every run already downloads: model ground height, 2 m and 700 hPa temperature,
    700 hPa height (and, at pins, the 10 m and 700 hPa wind; stations have theirs in `fc`)
  - HRDPS and RDPS boundary-layer height as published, every 3 h
  - with SW_STAB_HUMID=1 (off: no use for at least six months, decided 2026-12-10): 2 m dewpoint,
    700 hPa humidity, 500 hPa temperature and humidity, every 3 h. ~+0.5 GB/day.

The derived values are not stored: derive() computes them the same way for every model, so a change
of method applies to all history at once:
  - bulk Richardson number from the ground to 700 hPa (virtual temperature when humidity is there)
  - lapse rate ground to 700 hPa, and 700 to 500 hPa
  - surface-based lifted index (2 m parcel to 500 hPa)
  - high-elevation Haines index (700-500 hPa)
Ground pressure is not fetched: it comes from the 700 hPa height by the hypsometric equation, so it
is the same method for every model and for Open-Meteo's archive.
"""

from __future__ import annotations

import json
import logging
import os
import time
import urllib.request

import numpy as np

log = logging.getLogger(__name__)

ON = os.environ.get("SW_STAB", "1") != "0"
HUMID = os.environ.get("SW_STAB_HUMID", "0") == "1"
MAX_LEAD = int(os.environ.get("SW_STAB_MAX_LEAD", "48"))
EXTRA_STEP = 3          # boundary-layer height and humidity: every 3 h of lead
PINS_URL = os.environ.get("SW_PINS_URL", "http://pins:8080/api/pins")

G0, RD, CP, LV, EPS = 9.81, 287.04, 1004.6, 2.501e6, 0.622
KAPPA = RD / CP
K = 273.15
MIN_DEPTH = 200.0       # m: ground within this of 700 hPa gives no layer to measure
SHEAR_FLOOR = 1.0       # m/s: Richardson number divides by at least this wind difference, squared

COLS = ("hgt", "t2", "t7", "z7", "pbl", "td2", "rh7", "t5", "rh5", "u10", "v10", "u7", "v7")
SCHEMA = ("CREATE TABLE IF NOT EXISTS stab(model TEXT, run INTEGER, lead INTEGER, station TEXT, "
          + ", ".join(f"{c} REAL" for c in COLS)
          + ", PRIMARY KEY(model, run, lead, station)) WITHOUT ROWID;")


def extra_due(lead: int) -> bool:
    return ON and lead <= MAX_LEAD and lead % EXTRA_STEP == 0


# ---------- points ----------
_pins: tuple[float, list[dict]] = (0.0, [])


def pins() -> list[dict]:
    """Live pins from the pins API as sampler points ({id: 'pin:<id>', lat, lng}); cached for an hour,
    and an empty list if the API can't be reached (stations still get collected)."""
    global _pins
    if time.time() - _pins[0] < 3600:
        return _pins[1]
    try:
        with urllib.request.urlopen(PINS_URL, timeout=10) as r:
            got = [{"id": f"pin:{p['id']}", "lat": float(p["lat"]), "lng": float(p["lng"])} for p in json.load(r)]
    except Exception as e:  # noqa: BLE001 - pins are a bonus
        log.warning("pins: %s", e)
        got = _pins[1]
    _pins = (time.time(), got)
    return got


# ---------- recording ----------
def record(conn, sampler, model: str, run, lead: int, **fields) -> int:
    """Upsert the given columns (grids on the wind grid, or None) at the sampler's points."""
    fields = {k: v for k, v in fields.items() if v is not None}
    if not fields or not sampler or not sampler.ids:
        return 0
    cols = list(fields)
    vals = [sampler(np.asarray(fields[c], float)) for c in cols]
    r = int(run.timestamp())
    sql = (f"INSERT INTO stab(model, run, lead, station, {', '.join(cols)}) VALUES (?,?,?,?{',?' * len(cols)}) "
           f"ON CONFLICT(model, run, lead, station) DO UPDATE SET "
           + ", ".join(f"{c}=excluded.{c}" for c in cols))
    conn.executemany(sql, [(model, r, lead, sid, *(round(float(v[i]), 2) if np.isfinite(v[i]) else None for v in vals))
                           for i, sid in enumerate(sampler.ids)])
    return len(sampler.ids)


def percent(a: np.ndarray) -> np.ndarray:
    """Relative humidity in %, whether the file has % or a fraction."""
    return a * 100.0 if np.nanmax(a) <= 1.5 else a


# ---------- derived values (one method for every model) ----------
def _es(tc):
    """Saturation vapour pressure over water, hPa (Bolton 1980)."""
    return 6.112 * np.exp(17.67 * tc / (tc + 243.5))


def _q(e, p):
    return EPS * e / (p - (1 - EPS) * e)


def dewpoint(tc, rh):
    lr = np.log(np.maximum(rh, 0.1) / 100.0 * _es(tc) / 6.112)
    return 243.5 * lr / (17.67 - lr)


def ground_pressure(t2, t7, z7, hgt):
    """hPa at the model ground from the 700 hPa height and the layer's mean temperature."""
    return 700.0 * np.exp(G0 * (z7 - hgt) / (RD * ((t2 + t7) / 2 + K)))


def lapse(t_lo, t_hi, dz):
    """°C per km, positive when it cools with height; None for a layer thinner than MIN_DEPTH."""
    return None if dz is None or dz < MIN_DEPTH else (t_lo - t_hi) / dz * 1000.0


def bulk_ri(t2, t7, z7, hgt, u10, v10, u7, v7, td2=None, rh7=None):
    """Bulk Richardson number from the ground to 700 hPa. Above ~0.25 the layer is stable enough that
    the 700 hPa wind can stay decoupled from the surface; below 0 it overturns."""
    dz = z7 - hgt - 2.0
    if dz < MIN_DEPTH or None in (u10, v10, u7, v7):
        return None
    ps = ground_pressure(t2, t7, z7, hgt)
    th2 = (t2 + K) * (1000.0 / ps) ** KAPPA
    th7 = (t7 + K) * (1000.0 / 700.0) ** KAPPA
    if td2 is not None and rh7 is not None:  # virtual potential temperature
        th2 *= 1 + 0.608 * _q(_es(td2), ps)
        th7 *= 1 + 0.608 * _q(rh7 / 100.0 * _es(t7), 700.0)
    shear2 = max((u7 - u10) ** 2 + (v7 - v10) ** 2, SHEAR_FLOOR ** 2)
    return G0 / ((th2 + th7) / 2) * (th7 - th2) * dz / shear2


def thickness_700_500(t7, t5, rh7=None, rh5=None):
    tv7, tv5 = t7 + K, t5 + K
    if rh7 is not None and rh5 is not None:
        tv7 *= 1 + 0.608 * _q(rh7 / 100.0 * _es(t7), 700.0)
        tv5 *= 1 + 0.608 * _q(rh5 / 100.0 * _es(t5), 500.0)
    return RD * (tv7 + tv5) / 2 / G0 * np.log(700.0 / 500.0)


def lifted_index(t2, td2, ps, t5, steps: int = 60):
    """Surface-based lifted index: 500 hPa temperature minus that of a 2 m parcel lifted to 500 hPa
    (dry to its condensation level, then pseudo-adiabatic). Negative is unstable; None if the ground
    is above 500 hPa."""
    if ps <= 500.0:
        return None
    tk, tdk = t2 + K, min(td2, t2) + K
    t_lcl = 1.0 / (1.0 / (tdk - 56.0) + np.log(tk / tdk) / 800.0) + 56.0   # Bolton (1980) eq. 15
    p_lcl = ps * (t_lcl / tk) ** (1.0 / KAPPA)
    if p_lcl <= 500.0:
        return t5 + K - tk * (500.0 / ps) ** KAPPA
    def dtdp(t, p):
        rs = _q(_es(t - K), p)
        return (RD * t + LV * rs) / (p * (CP + LV * LV * rs * EPS / (RD * t * t)))
    t, p = t_lcl, p_lcl
    dp = (500.0 - p_lcl) / steps
    for _ in range(steps):  # RK2
        k1 = dtdp(t, p)
        k2 = dtdp(t + dp * k1, p + dp)
        t, p = t + dp * (k1 + k2) / 2, p + dp
    return t5 + K - t


def haines_high(t7, t5, rh7):
    """High-elevation Haines index (700-500 hPa), 2 (moist, stable) to 6 (dry, unstable)."""
    a = t7 - t5
    b = t7 - dewpoint(t7, rh7)
    return (1 if a < 17.5 else 2 if a < 21.5 else 3) + (1 if b < 14.5 else 2 if b < 20.5 else 3)


def derive(r: dict) -> dict:
    """Derived values for one row with the COLS keys (missing or None where not collected)."""
    g = lambda k: r.get(k)  # noqa: E731
    out = {"ri": None, "lapse_g7": None, "lapse_75": None, "li": None, "haines": None, "pbl": g("pbl")}
    t2, t7, z7, hgt = g("t2"), g("t7"), g("z7"), g("hgt")
    if None in (t2, t7, z7, hgt):
        return out
    humid = g("td2") is not None and g("rh7") is not None
    out["ri"] = bulk_ri(t2, t7, z7, hgt, g("u10"), g("v10"), g("u7"), g("v7"),
                        g("td2") if humid else None, g("rh7") if humid else None)
    out["lapse_g7"] = lapse(t2, t7, z7 - hgt - 2.0)
    if g("t5") is not None:
        out["lapse_75"] = lapse(t7, g("t5"), float(thickness_700_500(t7, g("t5"), g("rh7"), g("rh5"))))
        if g("td2") is not None:
            out["li"] = lifted_index(t2, g("td2"), float(ground_pressure(t2, t7, z7, hgt)), g("t5"))
        if g("rh7") is not None:
            out["haines"] = haines_high(t7, g("t5"), g("rh7"))
    return {k: (None if v is None else round(float(v), 3)) for k, v in out.items()}


def rows(conn, since: int, max_lead: int = MAX_LEAD) -> list[dict]:
    """Collected rows from `since` (valid time), winds from `fc` at stations, with derive() applied."""
    q = (f"SELECT s.model, s.run, s.lead, s.station, "
         + ", ".join(f"COALESCE(s.{c}, f.{c})" if c in ("u10", "v10", "u7", "v7") else f"s.{c}" for c in COLS)
         + " FROM stab s LEFT JOIN fc f ON f.model = s.model AND f.run = s.run AND f.lead = s.lead"
           " AND f.station = s.station WHERE s.run + s.lead*3600 >= ? AND s.lead <= ?")
    out = []
    for row in conn.execute(q, (since, max_lead)):
        d = dict(zip(("model", "run", "lead", "station") + COLS, row))
        d.update(derive(d))
        out.append(d)
    return out


def summary(days: float = 2) -> dict:
    """What has been collected, per model (the `stab` command)."""
    from contextlib import closing
    from . import verify
    with closing(verify.connect()) as c:
        rs = rows(c, int(time.time() - days * 86400))
    rep = {"humidity_on": HUMID}
    for m in sorted({r["model"] for r in rs}):
        sub = [r for r in rs if r["model"] == m]
        ri = np.array([r["ri"] for r in sub if r["ri"] is not None])
        lr = np.array([r["lapse_g7"] for r in sub if r["lapse_g7"] is not None])
        rep[m] = {"rows": len(sub), "runs": len({r["run"] for r in sub}),
                  "points": len({r["station"] for r in sub}),
                  "pins": len({r["station"] for r in sub if r["station"].startswith("pin:")}),
                  "with_ri": len(ri), "ri_above_0.25": round(float((ri > 0.25).mean()), 3) if len(ri) else None,
                  "ri_median": round(float(np.median(ri)), 2) if len(ri) else None,
                  "lapse_median_c_per_km": round(float(np.median(lr)), 2) if len(lr) else None,
                  "with_pbl": sum(r["pbl"] is not None for r in sub),
                  "with_li": sum(r["li"] is not None for r in sub)}
    return rep
