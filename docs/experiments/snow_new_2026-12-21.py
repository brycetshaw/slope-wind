"""New snow from a settling snow-depth (HS) series: four estimators on real Avalanche Canada data.

Usage: python3 docs/experiments/snow_new_2026-12-21.py <cache-dir> [end-iso]
Fetches 15 days of hourly measurements per station from the public Avalanche Canada API into <cache-dir>
(read-only GETs, skipped if the file is there) and prints, per station, the app's current depthChange and
the new snow each estimator finds over 24/48/72/168 h up to end (default: the newest reading).
See docs/snow-new-snow.md.
"""
import json
import math
import os
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

API = "https://weather.prod.avalanche.ca/stations"
STATIONS = {110: "Bosworth Lower", 112: "Bow Summit", 122: "Sunshine", 93: "Fidelity", 1: "Burstall Pass"}
HOUR = 3600e3
WINDOWS = (24, 48, 72, 168)


def load(cache, sid, end):
    path = os.path.join(cache, f"m{sid}.json")
    if not os.path.exists(path):
        start = end - timedelta(days=15)
        q = f"fromDate={start:%Y-%m-%dT%H:00:00Z}&toDate={end:%Y-%m-%dT%H:00:00Z}"
        with urllib.request.urlopen(f"{API}/{sid}/measurements?{q}", timeout=60) as r:
            open(path, "wb").write(r.read())
    rows = sorted(json.load(open(path)), key=lambda x: x["measurementDateTime"])
    out = []
    for x in rows:
        t = datetime.fromisoformat(x["measurementDateTime"].replace("Z", "+00:00")).timestamp() * 1000
        out.append((t, x.get("snowHeight"), x.get("newSnow"), x.get("hourlyPrecip")))
    return out


def median(v):
    s = sorted(v); k = len(s) // 2
    return s[k] if len(s) % 2 else (s[k - 1] + s[k]) / 2


def depth_change(ts, hs, hours, end):
    """Port of web/src/lib/stations.ts depthChange for hourly feeds: median of the 3 readings nearest each end."""
    def near(at, span):
        v = sorted((abs(t - at), h) for t, h in zip(ts, hs) if h is not None and t <= end and abs(t - at) <= 9 * HOUR)
        v = [h for k, (d, h) in enumerate(v) if k < 3 or d <= span]
        return (median(v), v) if len(v) >= 3 else (None, v)
    was, wv = near(end - hours * HOUR, HOUR / 2)
    now, nv = near(end, HOUR)
    if was is None or now is None:
        return None, None, None
    d = now - was; k = math.sqrt(hours / 24)
    return ("jump" if d > 80 * k or d < -40 * k else round(d, 1)), was, now


def clean(hs):
    """Drop impossible values and single spikes (>10 cm off the 5-reading median), then a centred 3 h median."""
    v = [h if h is not None and 0 <= h <= 500 else None for h in hs]
    out = []
    for i, h in enumerate(v):
        w = [x for x in v[max(0, i - 2): i + 3] if x is not None]
        out.append(h if h is not None and len(w) >= 3 and abs(h - median(w)) <= 10 else None)
    sm = []
    for i in range(len(out)):
        w = [x for x in out[max(0, i - 1): i + 2] if x is not None]
        sm.append(median(w) if w else None)
    return sm


def est_deadband(s, floor=1.0):
    """(a) Hourly new snow: rises of the smoothed series past a ratchet. The base follows the series down at once
    and up only once it is `floor` cm above, so slow snowfall still counts and sub-floor jitter does not."""
    base, out = None, []
    for h in s:
        add = 0.0
        if h is not None:
            if base is None or h < base:
                base = h
            elif h - base >= floor:
                add, base = h - base, h
        out.append(add)
    return out


def est_storm(s, quiet=12):
    """(b) Rise from the running minimum: a storm starts at the lowest depth before a rise and ends after `quiet` hours
    without a new high. Its total is high - prior low; returns per-hour amounts (each new high adds its step)."""
    low = high = None; since = 0; out = []
    for h in s:
        add = 0.0
        if h is not None:
            if low is None:
                low = high = h
            elif h > high:
                add, high, since = h - high, h, 0
            else:
                since += 1
                if since >= quiet or h < low:  # settled: the next storm starts from here
                    low = high = min(h, high) if since >= quiet else h
        out.append(add)
    return out


def est_settle(s, k_day, f, floor=1.0):
    """(c) Settlement-adjusted: (a), plus the settling hidden inside the rising hours. Each counted rise makes f*rise
    of settleable new snow, which sinks at k per day. In hours with no rise the sinking shows in the series and
    (a)'s ratchet already follows it down; in an hour with a rise it is hidden, so it is added to that hour's rise.
    Nothing is added in hours without a rise, so settling alone never reads as snow."""
    k = k_day / 24; pend = 0.0; out = []
    for add in est_deadband(s, floor):
        sink = k * pend
        pend += f * add - sink
        out.append(add + sink if add > 0 else 0.0)
    return out


def fit_k(ts, s, t0, t1):
    """Settling rate of a new layer, 1/day: fit HS(t) = base + N0*exp(-k t) by grid search over a quiet stretch."""
    pts = [((t - t0) / (24 * HOUR), h) for t, h in zip(ts, s) if h is not None and t0 <= t <= t1]
    best = None
    for kk in [x / 100 for x in range(5, 120)]:
        e = [math.exp(-kk * d) for d, _ in pts]; y = [h for _, h in pts]
        n = len(pts); me, my = sum(e) / n, sum(y) / n
        b1 = sum((a - me) * (c - my) for a, c in zip(e, y)) / sum((a - me) ** 2 for a in e)
        b0 = my - b1 * me
        sse = sum((b0 + b1 * a - c) ** 2 for a, c in zip(e, y))
        if best is None or sse < best[0]:
            best = (sse, kk, b0, b1)
    return best[1], best[2], best[3]


def window(ts, per_hour, end, hours):
    return round(sum(v for t, v in zip(ts, per_hour) if end - hours * HOUR < t <= end), 1)


def main():
    cache = sys.argv[1]
    end_dt = datetime.fromisoformat(sys.argv[2]) if len(sys.argv) > 2 else datetime.now(timezone.utc)
    os.makedirs(cache, exist_ok=True)
    if len(sys.argv) > 3:  # the app's stations.json: the ECCC gauge at Yoho Park, 1.5 km from Bosworth Lower
        st = next(x for x in json.load(open(sys.argv[3]))["stations"] if x["id"] == "eccc-WYL")
        end = max(st["times"])
        print("Yoho Park precip mm up to %s: " % datetime.fromtimestamp(end / 1000, timezone.utc).strftime("%d %b %H") +
              ", ".join(f"{h} h {window(st['times'], [p or 0 for p in st['pcp']], end, h)}" for h in WINDOWS))
    # k from Bosworth Lower's settling after the 11 Dec storm (12 Dec 02Z - 15 Dec 16Z, no snow)
    rows = load(cache, 110, end_dt)
    ts = [r[0] for r in rows]; s = clean([r[1] for r in rows])
    t0 = datetime(2026, 12, 12, 2, tzinfo=timezone.utc).timestamp() * 1000
    k, base, n0 = fit_k(ts, s, t0, t0 + 86 * HOUR)
    pre = min(h for t, h in zip(ts, s) if h is not None and t0 - 36 * HOUR <= t <= t0 - 20 * HOUR)  # before the storm
    peak = max(h for t, h in zip(ts, s) if h is not None and t0 - 20 * HOUR <= t <= t0)
    f = n0 / (peak - pre)
    print(f"fit (Bosworth Lower, 12-15 Dec): HS = {base:.1f} + {n0:.1f}*exp(-{k:.2f}/day * t); storm {pre:.1f} -> {peak:.1f}, "
          f"settleable share f = {f:.2f}")
    for sid, name in STATIONS.items():
        rows = load(cache, sid, end_dt)
        ts = [r[0] for r in rows]; hs = [r[1] for r in rows]
        end = max(t for t, h in zip(ts, hs) if h is not None)
        s = clean(hs)
        ests = {"a deadband 1cm": est_deadband(s), "b storm rise": est_storm(s), "c settle-adjusted": est_settle(s, k, f),
                "d AvCan newSnow": [r[2] or 0 for r in rows], "raw +steps": [max(0, b - a) if a is not None and b is not None else 0 for a, b in zip([None] + hs, hs)]}
        print(f"\n{name} ({sid}) up to {datetime.fromtimestamp(end / 1000, timezone.utc):%d %b %H}Z, HS {hs[ts.index(end)]}")
        for hrs in WINDOWS:
            d, was, now = depth_change(ts, hs, hrs, end)
            print(f"  depthChange {hrs:>3} h: {d} ({was} -> {now})")
        print("  estimator          " + "".join(f"{h:>7} h" for h in WINDOWS))
        for label, ph in ests.items():
            print(f"  {label:<18} " + "".join(f"{window(ts, ph, end, h):>9}" for h in WINDOWS))
        if any(r[3] is not None for r in rows):
            print("  gauge mm           " + "".join(f"{window(ts, [r[3] or 0 for r in rows], end, h):>9}" for h in WINDOWS))
        days = {}
        for i, t in enumerate(ts):
            day = datetime.fromtimestamp((t - 7 * HOUR) / 1000, timezone.utc).strftime("%d")  # local (MST) day
            d = days.setdefault(day, {"hs": None, **{lb: 0.0 for lb in ests}})
            d["hs"] = s[i] if s[i] is not None else d["hs"]
            for lb in ests:
                d[lb] += ests[lb][i]
        print("  MST day  HS-end  " + "  ".join(lb.split()[0] for lb in ests))
        for day, d in sorted(days.items())[-8:]:
            print(f"  {day}      {d['hs'] if d['hs'] is None else round(d['hs'], 1):>6}  " + "  ".join(f"{d[lb]:.0f}" for lb in ests))

if __name__ == "__main__":
    main()
