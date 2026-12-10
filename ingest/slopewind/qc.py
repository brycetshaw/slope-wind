"""Station QC (0.31): hours whose observation can't be trusted, dropped from the fits, the scores, the
open-station rule and pairs.json, and shown as "sensor suspect" in the station view.

Rules, on hourly observations (the reading nearest each hour, as verify.hourly_pairs pairs them):
  - readings under ZERO_KMH (0.5 m/s, the usual standard) count as zero; not a flag by themselves
  - dead: no reading above zero in the whole window (e.g. Kakwa)
  - stuck at zero: zero for RUN_H hours or more while the models show at least 10 km/h at 10 m and
    30 km/h at 700 hPa (median over the run, mean of the models): a frozen or broken anemometer
  - stuck value: the same non-zero reading for RUN_H hours or more
Rime (slow readings below 0 °C while it's windy around) is left for when there's winter data to test:
readings above 10 km/h aren't rimed (Andrew), so it can only ever touch slow hours.

Output: {station: [[start, end, reason], ...]} (unix s, inclusive), published as verify/qc.json.
"""

from __future__ import annotations

import os
from collections import defaultdict

import numpy as np

ZERO_KMH = 1.8
RUN_H = int(os.environ.get("SW_QC_RUN_H", "12"))
GAP_H = 3               # a missing stretch of up to this many hours doesn't break a run
MODEL_10, MODEL_700 = 10.0, 30.0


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


def flags(rows: list[tuple]) -> dict:
    """rows: verify.hourly_pairs rows of every model. Returns {station: [[start, end, reason]]}."""
    obs, m10, m7 = {}, defaultdict(list), defaultdict(list)
    for r in rows:
        sid, t = r[1], r[2]
        obs[(sid, t)] = r[9]
        if None not in r[4:8]:
            m10[(sid, t)].append(np.hypot(r[4], r[5]) * 3.6)
            m7[(sid, t)].append(np.hypot(r[6], r[7]) * 3.6)
    by = defaultdict(list)
    for (sid, t), o in obs.items():
        by[sid].append((t, o))
    out = {}
    for sid, ser in by.items():
        ser.sort()
        ts = np.array([t for t, _ in ser], np.int64)
        o = np.array([v for _, v in ser], float)
        zero = o < ZERO_KMH
        fl = []
        if zero.all():
            fl.append([int(ts[0]), int(ts[-1]), "dead"])
        else:
            for i, j in _runs(ts, zero):
                if ts[j] - ts[i] < (RUN_H - 1) * 3600:
                    continue
                a = [np.mean(m10[(sid, t)]) for t in ts[i:j + 1] if m10.get((sid, t))]
                b = [np.mean(m7[(sid, t)]) for t in ts[i:j + 1] if m7.get((sid, t))]
                if a and np.median(a) >= MODEL_10 and np.median(b) >= MODEL_700:
                    fl.append([int(ts[i]), int(ts[j]), "stuck at zero"])
            same = np.r_[False, (np.abs(np.diff(o)) < 1e-6) & (o[1:] >= ZERO_KMH)]
            for i, j in _runs(ts, same):  # run of repeats starts one row earlier (the first copy)
                i = max(i - 1, 0)
                if ts[j] - ts[i] >= (RUN_H - 1) * 3600:
                    fl.append([int(ts[i]), int(ts[j]), "stuck value"])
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
