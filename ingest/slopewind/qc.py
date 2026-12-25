"""Station QC (0.31): hours whose observation can't be trusted, dropped from the fits, the scores, the
open-station rule and pairs.json, and shown as "sensor suspect" in the station view.

Rules, on hourly observations (the reading nearest each hour, as verify.hourly_pairs pairs them):
  - readings under ZERO_KMH (0.5 m/s, the usual standard) count as zero; not a flag by themselves
  - dead: no reading above zero in the whole window (e.g. Kakwa)
  - stuck at zero: zero for RUN_H hours or more while the models show at least 10 km/h at 10 m and
    30 km/h at 700 hPa (median over the run, mean of the models): a frozen or broken anemometer
  - stuck value: the same non-zero reading for RUN_H hours or more
  - impossible (0.37): mean over MAX_MEAN_KMH, below zero, a direction outside 0..360, or the mean
    above the hour's own gust (mean > gust * 1.1 + 2 km/h; a gust is only believed inside 0..MAX_GUST_KMH).
    The highest real hourly means in the archive are ~138 km/h (coastal storms), so those survive.
    A bad gust on its own is not a flag (the mean is kept; `sane_gust` turns it into missing).
  - unreliable sensor: a station with IMPOSSIBLE_SHARE or more of its hours impossible or carrying an
    impossible gust (garbage of every kind: negative speeds, five-digit gusts, directions of -4468:
    Kindakun Rocks, 4.1 %) is dropped whole, since its remaining readings can't be trusted either. A
    station with only "no reading" codes (Akamina Pass: 575 hours of -99999 and 27 of 1000, MISSING_CODES)
    loses just those hours: the logger works, the feed marks the gaps.
Rime (slow readings below 0 °C while it's windy around) is left for when there's winter data to test:
readings above 10 km/h aren't rimed (Andrew), so it can only ever touch slow hours.

Output: {station: [[start, end, reason], ...]} (unix s, inclusive), published as verify/qc.json.
"""

from __future__ import annotations

import math
import os
from collections import defaultdict

import numpy as np

ZERO_KMH = 1.8
RUN_H = int(os.environ.get("SW_QC_RUN_H", "12"))
GAP_H = 3               # a missing stretch of up to this many hours doesn't break a run
MODEL_10, MODEL_700 = 10.0, 30.0
MAX_MEAN_KMH = 200.0    # no real hourly mean in the archive is above ~140 (coastal storms)
MAX_GUST_KMH = 300.0
IMPOSSIBLE_SHARE = 0.03
MISSING_CODES = {999.0, 1000.0, 9999.0, 99999.0}   # +-: a feed's "no reading" marker, not a broken sensor
EXTEND_H = 6            # whole-station drops run this far past the last paired hour (two calibration passes)
MIN_IMPOSSIBLE_H = 5    # and at least this many hours, so a short record can't be dropped by one blip


def sane_gust(g):
    """A gust in 0..MAX_GUST_KMH, else None (missing)."""
    return g if g is not None and 0 <= g <= MAX_GUST_KMH else None


def impossible(spd, gust, wdir=None) -> bool:
    """The hour's mean can't be right: over MAX_MEAN_KMH, negative, direction out of range, or above its gust."""
    if spd is None:
        return False
    g = sane_gust(gust)
    return bool(spd > MAX_MEAN_KMH or spd < 0 or (wdir is not None and not 0 <= wdir <= 360)
                or (g is not None and spd > g * 1.1 + 2))


def _runs(ts: np.ndarray, same: np.ndarray):
    """[(i, j)] index ranges of consecutive rows where same[k] holds (and the hours stay close)."""
    out, i = [], None
    for k in range(len(ts)):
        if same[k] and (i is not None and ts[k] - ts[k - 1] <= GAP_H * 3600):
            continue
        if i is not None:
            out.append((i, k - 1))
            i = None
        if same[k]:
            i = k
    if i is not None:
        out.append((i, len(ts) - 1))
    return out


def _end(ts: np.ndarray, j: int) -> int:
    """End of a run that stops at row j. A run that reaches the last paired hour is still going, as far as anyone
    can tell (the newest readings aren't paired yet), so it stays open for EXTEND_H more hours, like a dead
    sensor. No pair lies beyond the last hour, so the fits and scores lose nothing; the web sees it (0.38)."""
    return int(ts[j]) + (EXTEND_H * 3600 if j == len(ts) - 1 else 0)


# Models that say nothing about a station or an hour yet: with them in the mean, other hours came out "stuck at zero".
# decouple.py leaves them out of its vote too.
NO_VOTE = frozenset({"aifs", "gfs"})


def flags(rows: list[tuple]) -> dict:
    """rows: verify.hourly_pairs rows of every model (any iterable, read once). Returns {station: [[start, end, reason]]}."""
    obs, mod = {}, {}   # mod[(station, hour)] = [sum of the models' 10 m km/h, sum at 700 hPa, count]
    bad, junk = defaultdict(set), defaultdict(set)   # impossible hours; hours with any impossible value
    for r in rows:
        if r[0] in NO_VOTE:
            continue
        sid, t = r[1], r[2]
        spd, gust, wdir = r[9], r[10], r[11] if len(r) > 11 else None
        if impossible(spd, gust, wdir):
            bad[sid].add(t)
        if spd is not None and abs(spd) not in MISSING_CODES and (spd > MAX_MEAN_KMH or spd < 0 or (wdir is not None and not 0 <= wdir <= 360)
                                or (gust is not None and sane_gust(gust) is None)):
            junk[sid].add(t)   # hard garbage only; the mean-vs-gust test alone doesn't count against a sensor
        obs[(sid, t)] = spd
        if None not in r[4:8]:
            a = mod.setdefault((sid, t), [0.0, 0.0, 0])
            a[0] += math.hypot(r[4], r[5]) * 3.6
            a[1] += math.hypot(r[6], r[7]) * 3.6
            a[2] += 1
    by = defaultdict(list)
    for (sid, t), o in obs.items():
        by[sid].append((t, o))
    out = {}
    for sid, ser in by.items():
        if len(junk[sid]) >= MIN_IMPOSSIBLE_H and len(junk[sid]) / len(ser) >= IMPOSSIBLE_SHARE:
            out[str(sid)] = [[min(t for t, _ in ser), max(t for t, _ in ser) + EXTEND_H * 3600, "unreliable sensor"]]
            continue
        ser.sort()
        ts = np.array([t for t, _ in ser], np.int64)
        o = np.array([v for _, v in ser], float)
        zero = o < ZERO_KMH
        fl = []
        if zero.all():
            fl.append([int(ts[0]), int(ts[-1]) + EXTEND_H * 3600, "dead"])
        else:
            for i, j in _runs(ts, zero):
                if ts[j] - ts[i] < (RUN_H - 1) * 3600:
                    continue
                ms = [mod[(sid, t)] for t in ts[i:j + 1] if (sid, t) in mod]
                a, b = [m[0] / m[2] for m in ms], [m[1] / m[2] for m in ms]
                if a and np.median(a) >= MODEL_10 and np.median(b) >= MODEL_700:
                    fl.append([int(ts[i]), _end(ts, j), "stuck at zero"])
            same = np.r_[False, (np.abs(np.diff(o)) < 1e-6) & (o[1:] >= ZERO_KMH)]
            for i, j in _runs(ts, same):  # run of repeats starts one row earlier (the first copy)
                i = max(i - 1, 0)
                if ts[j] - ts[i] >= (RUN_H - 1) * 3600:
                    fl.append([int(ts[i]), _end(ts, j), "stuck value"])
        fl += [[int(t), int(t), "impossible"] for t in sorted(bad[sid])]
        if fl:
            out[str(sid)] = sorted(fl)
    return out


def mask(station, t, fl: dict) -> np.ndarray:
    """True for rows (station[k], t[k]) inside a flagged range."""
    bad = np.zeros(len(t), bool)
    for sid, ranges in fl.items():
        m = station == sid
        if not m.any():
            continue
        for a, b, _ in ranges:
            bad |= m & (t >= a) & (t <= b)
    return bad


def summary(fl: dict) -> dict:
    hours: dict = {}
    for ranges in fl.values():
        for a, b, why in ranges:
            hours[why] = hours.get(why, 0) + (b - a) // 3600 + 1
    return {"stations": len(fl), "hours": hours, "zero_kmh": ZERO_KMH, "run_h": RUN_H}
