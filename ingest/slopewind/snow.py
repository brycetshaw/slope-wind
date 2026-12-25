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
Where a met frame's precipitation is missing (see met.py), its snowfall is unknown, not zero: the
last known snowfall rate carries on.
The browser blends the 10 m and 700 hPa vectors by elevation like the wind, and compares each
30 m slope's downslope direction with the transport direction: lee = loading, side = cross-loading,
windward = scouring. Reverse loading = loading now on a slope the prior week scoured.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

import shutil
from pathlib import Path

import numpy as np

from . import grid as G
from . import met as M
from . import tiles
from .store import DATA, WIND_SCALE, read_rows, remove, write_bin

log = logging.getLogger(__name__)

SCALE = 100.0
U0, U1 = 15.0, 35.0         # km/h: threshold, and the excess that makes one unit at 50 km/h
RIDGE_M = 2200.0            # where we judge snowfall and temperature
NEW_SNOW_FULL_CM = 15.0
DECAY_H = 48.0
WINDOW_H, PRIOR_H = 24, 168
MAX_STEP_H = 6.0
TILES_LATE_S = 300          # tiles this much older than their hour's full file are not made from it
FMT = "%Y%m%d%H"


def _t(k: str) -> float:
    return datetime.strptime(k, FMT).replace(tzinfo=timezone.utc).timestamp() / 3600


def rate(u, v):
    """Transport rate per hour, per unit snow availability, for wind (u, v) in m/s."""
    U = np.hypot(u, v) * 3.6
    return (np.maximum(0.0, U - U0) / U1) ** 3


def _met(path, hgt, nx: int, r0: int, h: int, missing: bool = False):
    """(temperature °C at RIDGE_M, snowfall cm/h) for rows [r0, r0 + h) of a met frame, or None.
    Snowfall is NaN where the frame has no precipitation (missing: the manifest says so for all of it)."""
    a = read_rows(path, nx, 4, r0, h)
    if a is None:
        return None
    t2, t7, z7, pr = a[..., 0] / 100.0, a[..., 1] / 100.0, a[..., 2].astype(float), a[..., 3] / 100.0
    f = np.clip((RIDGE_M - hgt) / np.maximum(z7 - hgt, 100.0), 0.0, 1.5)
    temp = t2 + (t7 - t2) * f
    snow_frac = np.clip((1.5 - temp) / 2.0, 0.0, 1.0)  # all snow <= -0.5 °C, all rain >= 1.5 °C (as met.ts)
    if missing:
        pr = np.full_like(pr, np.nan)
    return temp, np.where(pr < 0, np.nan, pr) * snow_frac  # mm water/h ~ cm snow/h at 10:1


# Rows of the grid per pass: memory is ~(hours + 1) x BAND x nx x 16 bytes (the running sums), so
# ~100 MB for a week of hourly HRDPS at BC + Alberta's 950 columns. Every cell is independent, so
# the output doesn't depend on the band size (selftest checks that).
BAND = 32


def _band(model, keys, ts, met_keys, met_t, g, data, r0, h, no_pr=frozenset()):
    """Cumulative transport float32 [n + 1][h][nx][4] for rows [r0, r0 + h): flux[i+1] = sum up to sample i."""
    nx = g.nx
    hgt = read_rows(data / "met" / model / "hgt.bin", nx, 1, r0, h)
    hgt = hgt[..., 0].astype(float) if hgt is not None else np.full((h, nx), 1500.0)
    n = len(keys)
    flux = np.zeros((n + 1, h, nx, 4), np.float32)
    new_snow = np.zeros((h, nx))
    last_met, met = None, None
    snowing = np.zeros((h, nx))  # the last known snowfall rate
    for i, k in enumerate(keys):
        dt = 1.0 if i == 0 else float(min(ts[i] - ts[i - 1], MAX_STEP_H))
        if met_keys:
            j = int(np.searchsorted(met_t, ts[i], side="right")) - 1
            if j >= 0 and ts[i] - met_t[j] <= MAX_STEP_H and met_keys[j] != last_met:
                last_met, met = met_keys[j], _met(data / "met" / model / f"{met_keys[j]}.bin", hgt, nx, r0, h,
                                                   met_keys[j] in no_pr)
        if met is not None:
            temp, snow = met
            snowing = snow = np.where(np.isnan(snow), snowing, snow)
            new_snow = new_snow * np.exp(-dt / DECAY_H) + snow * dt
            new_snow = np.where(temp > 0.0, new_snow * 0.5 ** dt, new_snow)
        avail = 0.15 + 0.85 * np.minimum(1.0, new_snow / NEW_SNOW_FULL_CM)
        w = read_rows(data / "wind" / model / f"{k}.bin", nx, 4, r0, h)
        if w is None:
            flux[i + 1] = flux[i]
            continue
        w = w / WIND_SCALE
        step = np.zeros((h, nx, 4))
        for lv in (0, 2):
            u, v = w[..., lv], w[..., lv + 1]
            spd = np.maximum(np.hypot(u, v), 1e-6)
            q = rate(u, v) * avail * dt
            step[..., lv], step[..., lv + 1] = q * u / spd, q * v / spd
        flux[i + 1] = flux[i] + step
    return flux


def build(model: str, mm: dict, g: G.Grid | None = None, data: Path | None = None, band: int | None = None) -> int:
    """Rewrite snow/{model}/*.bin (and its tiles) for every stored wind hour; returns the number changed.

    Works through the grid BAND rows at a time; each hour's rows go to a staging file on disk
    (snow/{model}/.stage, hours x the whole grid), then each hour is compared with what's stored.

    New hours at the end leave the earlier ones alone. Dropping the oldest hour really changes nearly all of
    them: it was part of the prior window of every hour up to 8 days after it, and the loose snow it brought
    fades over days (measured on live HRDPS and GDPS: 34-45 % and 12-24 % of the values)."""
    keys = sorted(mm.get("hours", {}))
    if not keys:
        return 0
    g = g or G.WIND
    data = data or DATA
    band = band or BAND
    met_keys = sorted(mm.get("met", {}))
    met_t = np.array([_t(k) for k in met_keys])
    no_pr = {k for k in met_keys if M.precip_missing(mm["met"][k])}
    ts = np.array([_t(k) for k in keys])
    out = data / "snow" / model
    out.mkdir(parents=True, exist_ok=True)
    row = g.nx * 8 * 2
    size = g.ny * row
    stage = out / ".stage"
    written = 0
    try:
        with open(stage, "w+b") as st:
            st.truncate(len(keys) * size)
            for r0 in range(0, g.ny, band):
                h = min(band, g.ny - r0)
                flux = _band(model, keys, ts, met_keys, met_t, g, data, r0, h, no_pr)
                for i in range(len(keys)):
                    a = int(np.searchsorted(ts, ts[i] - WINDOW_H, side="right"))   # samples in (t-24h, t]
                    b = int(np.searchsorted(ts, ts[i] - WINDOW_H - PRIOR_H, side="right"))
                    win = flux[i + 1] - flux[a]
                    prior = flux[a] - flux[b]
                    q = np.clip(np.rint(np.concatenate([win, prior], axis=-1) * SCALE), -32767, 32767).astype("<i2")
                    st.seek(i * size + r0 * row)
                    st.write(q.tobytes())
                del flux
            for i, k in enumerate(keys):
                st.seek(i * size)
                buf = st.read(size)
                try:  # most hours come out the same each pass: leave those files (and their ETags) alone
                    full, last = out / f"{k}.bin", out / k / "o.bin"
                    # until 0.60 the full file came first, and a pass killed there left the old tiles beside it
                    same = full.stat().st_mtime - last.stat().st_mtime < TILES_LATE_S and full.read_bytes() == buf
                except FileNotFoundError:
                    same = False
                if same:
                    continue
                tiles.write(out / k, np.frombuffer(buf, "<i2").reshape(g.ny, g.nx, 8))  # what the browser loads
                write_bin(out / f"{k}.bin", buf)  # last: a killed pass must not leave it standing for old tiles
                written += 1
    finally:
        stage.unlink(missing_ok=True)
    keep = set(keys)
    for p in out.glob("*.bin"):
        if p.stem not in keep:
            remove(p)
    for d in out.iterdir():
        if d.is_dir() and d.name not in keep:
            shutil.rmtree(d, ignore_errors=True)
    log.info("snow %s: %d hours, %d rewritten", model, len(keys), written)
    return written
