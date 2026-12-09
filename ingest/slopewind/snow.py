"""Wind-transported snow indicator (v2). Not an avalanche forecast.

For every stored hour of a model, snow/{model}/{YYYYMMDDHH}.bin is int16 [ny][nx][8], x SCALE
(plus its tiles for the browser, snow/{model}/{YYYYMMDDHH}/, see tiles.py):
    0-3  transport over the 24 h ending at that hour: x/y (east/north) of the 10 m wind, x/y of 700 hPa
    4-7  the same over the 7 days before that (the "prior" pattern, for reverse loading)
The vector points where the snow went (downwind); its length is a relative transport amount:
one unit = one hour of 50 km/h wind over plenty of loose snow.

Per model sample (weighted by the hours it stands for):
    rate      = (max(0, U - 15) / 35)^3, U = wind speed in km/h (nothing below ~15 km/h, rising
                steeply; above ~75 km/h snow is carried far down the lee, which the browser notes)
    available = 0.15 + 0.85 * min(1, new_snow / 15 cm), where new_snow is the model's snowfall at
                ridge height (~2200 m) decaying over ~2 days, and halved per warm hour (> 0 °C:
                wet or crusted snow doesn't drift). The 0.15 floor stands for old snow that still moves.
The browser blends the 10 m and 700 hPa vectors by elevation like the wind, and compares each
30 m slope's downslope direction with the transport direction: lee = loading, side = cross-loading,
windward = scouring. Reverse loading = loading now on a slope the prior week scoured.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

import numpy as np

import shutil

from . import grid as G
from . import tiles
from .store import DATA, WIND_SCALE, remove, write_bin

log = logging.getLogger(__name__)

SCALE = 100.0
U0, U1 = 15.0, 35.0         # km/h: threshold, and the excess that makes one unit at 50 km/h
RIDGE_M = 2200.0            # where we judge snowfall and temperature
NEW_SNOW_FULL_CM = 15.0
DECAY_H = 48.0
WINDOW_H, PRIOR_H = 24, 168
MAX_STEP_H = 6.0
FMT = "%Y%m%d%H"


def _t(k: str) -> float:
    return datetime.strptime(k, FMT).replace(tzinfo=timezone.utc).timestamp() / 3600


def rate(u, v):
    """Transport rate per hour, per unit snow availability, for wind (u, v) in m/s."""
    U = np.hypot(u, v) * 3.6
    return (np.maximum(0.0, U - U0) / U1) ** 3


def _met(model: str, key: str, hgt):
    """(temperature °C at RIDGE_M, snowfall cm/h) from a met frame, or None."""
    try:
        a = np.frombuffer((DATA / "met" / model / f"{key}.bin").read_bytes(), "<i2").reshape(G.WIND.ny, G.WIND.nx, 4)
    except (FileNotFoundError, ValueError):
        return None
    t2, t7, z7, pr = a[..., 0] / 100.0, a[..., 1] / 100.0, a[..., 2].astype(float), a[..., 3] / 100.0
    f = np.clip((RIDGE_M - hgt) / np.maximum(z7 - hgt, 100.0), 0.0, 1.5)
    temp = t2 + (t7 - t2) * f
    snow_frac = np.clip((1.5 - temp) / 2.0, 0.0, 1.0)  # all snow <= -0.5 °C, all rain >= 1.5 °C (as met.ts)
    return temp, pr * snow_frac  # mm water/h ~ cm snow/h at 10:1


def build(model: str, mm: dict) -> int:
    """Rewrite snow/{model}/*.bin (and its tiles) for every stored wind hour; returns the number changed."""
    keys = sorted(mm.get("hours", {}))
    if not keys:
        return 0
    g = G.WIND
    try:
        hgt = np.frombuffer((DATA / "met" / model / "hgt.bin").read_bytes(), "<i2").reshape(g.ny, g.nx).astype(float)
    except (FileNotFoundError, ValueError):
        hgt = np.full((g.ny, g.nx), 1500.0)
    met_keys = sorted(mm.get("met", {}))
    met_t = np.array([_t(k) for k in met_keys])
    ts = np.array([_t(k) for k in keys])
    n = len(keys)
    flux = np.zeros((n + 1, g.ny, g.nx, 4), np.float32)  # cumulative, flux[i+1] = sum up to sample i
    new_snow = np.zeros((g.ny, g.nx))
    last_met, met = None, None
    for i, k in enumerate(keys):
        dt = 1.0 if i == 0 else float(min(ts[i] - ts[i - 1], MAX_STEP_H))
        if met_keys:
            j = int(np.searchsorted(met_t, ts[i], side="right")) - 1
            if j >= 0 and ts[i] - met_t[j] <= MAX_STEP_H and met_keys[j] != last_met:
                last_met, met = met_keys[j], _met(model, met_keys[j], hgt)
        if met is not None:
            temp, snow = met
            new_snow = new_snow * np.exp(-dt / DECAY_H) + snow * dt
            new_snow = np.where(temp > 0.0, new_snow * 0.5 ** dt, new_snow)
        avail = 0.15 + 0.85 * np.minimum(1.0, new_snow / NEW_SNOW_FULL_CM)
        try:
            w = np.frombuffer((DATA / "wind" / model / f"{k}.bin").read_bytes(), "<i2").reshape(g.ny, g.nx, 4) / WIND_SCALE
        except (FileNotFoundError, ValueError):
            flux[i + 1] = flux[i]
            continue
        step = np.zeros((g.ny, g.nx, 4))
        for lv in (0, 2):
            u, v = w[..., lv], w[..., lv + 1]
            spd = np.maximum(np.hypot(u, v), 1e-6)
            q = rate(u, v) * avail * dt
            step[..., lv], step[..., lv + 1] = q * u / spd, q * v / spd
        flux[i + 1] = flux[i] + step
    out = DATA / "snow" / model
    written = 0
    for i, k in enumerate(keys):
        a = int(np.searchsorted(ts, ts[i] - WINDOW_H, side="right"))   # samples in (t-24h, t]
        b = int(np.searchsorted(ts, ts[i] - WINDOW_H - PRIOR_H, side="right"))
        win = flux[i + 1] - flux[a]
        prior = flux[a] - flux[b]
        q = np.clip(np.rint(np.concatenate([win, prior], axis=-1) * SCALE), -32767, 32767).astype("<i2")
        data = q.tobytes()
        try:  # most hours come out the same each pass: leave those files (and their ETags) alone
            same = (out / f"{k}.bin").read_bytes() == data and (out / k / "o.bin").exists()
        except FileNotFoundError:
            same = False
        if same:
            continue
        write_bin(out / f"{k}.bin", data)
        tiles.store("snow", model, k, q)  # what the browser loads
        written += 1
    keep = set(keys)
    if out.exists():
        for p in out.glob("*.bin"):
            if p.stem not in keep:
                remove(p)
        for d in out.iterdir():
            if d.is_dir() and d.name not in keep:
                shutil.rmtree(d, ignore_errors=True)
    log.info("snow %s: %d hours, %d rewritten", model, len(keys), written)
    return written
