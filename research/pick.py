"""Which stations get forecast downloads: enough valid hours in the winter and not dropped whole by QC."""
from __future__ import annotations

import sqlite3
from datetime import datetime, timezone

import numpy as np

from common import HIST_DB, WINTERS, load_qc


def window(winter: str) -> tuple[int, int]:
    a, b = WINTERS[winter]
    ts = lambda s: int(datetime.fromisoformat(s).replace(tzinfo=timezone.utc).timestamp())   # noqa: E731
    return ts(a), ts(b) + 86400


MIN_HOURS = 1000   # about 6 weeks of hourly wind in the winter


DUP_KM = 0.6   # as the product: a station this close to one we already have is the same site on another feed
ORDER = {"avcan": 0, "eccc-climate": 1, "bcws-datamart": 2}


def dedupe() -> int:
    """Mark stations within DUP_KM of a higher-priority station (spike id first, then avcan > eccc > bcws) as duplicates."""
    c = sqlite3.connect(HIST_DB)
    st = c.execute("select id,lat,lng,src,spike_id from station where lat is not null").fetchall()
    st.sort(key=lambda r: (r[4] is None, ORDER.get(r[3], 9), r[0]))
    kept, n = [], 0
    for sid, lat, lng, src, sp in st:
        dup = None
        for k, la, lo in kept:
            dy, dx = (lat - la) * 111.2, (lng - lo) * 111.2 * np.cos(np.radians(lat))
            if dx * dx + dy * dy < DUP_KM ** 2:
                dup = k; break
        if dup:
            c.execute("update station set note=? where id=?", ("dup of " + dup, sid)); n += 1
        else:
            kept.append((sid, lat, lng)); c.execute("update station set note=null where id=?", (sid,))
    c.commit()
    return n


def good_stations(winter: str, min_hours: int = MIN_HOURS) -> list[str]:
    """Stations with >= min_hours of wind readings in the winter that survive the product's own sensor
    limits (ingest/slopewind/qc.py, obs-only: the stuck-at-zero test needs model wind and runs later)."""
    qc = load_qc()
    c = sqlite3.connect(HIST_DB)
    dedupe()
    a, b = window(winter)
    rows = c.execute("select o.station,o.t,o.spd,o.gust,o.dir from obs o join station s on s.id=o.station "
                     "where o.t>=? and o.t<? and o.spd is not null and s.note is null", (a, b)).fetchall()
    by: dict = {}
    for s, t, spd, g, d in rows:
        by.setdefault(s, []).append(("x", s, t, -1, None, None, None, None, None, spd, g, d))
    fl = qc.flags([r for v in by.values() for r in v])
    out = []
    for s, v in by.items():
        f = fl.get(s, [])
        if any(x[2] in ("unreliable sensor", "dead") for x in f):
            continue
        t = np.array([r[2] for r in v]); bad = qc.mask(np.array([s] * len(t)), t, {s: f}) if f else np.zeros(len(t), bool)
        if (~bad).sum() >= min_hours:
            out.append(s)
    return sorted(out)


if __name__ == "__main__":
    for w in WINTERS:
        print(w, len(good_stations(w)))
