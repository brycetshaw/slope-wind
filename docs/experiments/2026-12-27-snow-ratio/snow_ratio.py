#!/usr/bin/env python3
"""Plan block B15: new snow from FORECAST water, scored against measured depth. Rules: README.md beside this file.

    python snow_ratio.py stations AUDIT DL   # the station choice (observations only)
    python snow_ratio.py fetch    AUDIT DL   # download what is missing from Open-Meteo into DL (--probe: 2 calls)
    python snow_ratio.py score    AUDIT DL   # print every number in the README, from the saved files

AUDIT holds snoweval/ (BC station CSVs and snow.json, read only); DL is this test's download folder. Needs numpy.
"""
from __future__ import annotations

import csv
import hashlib
import json
import math
import sys
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np

URL = "https://previous-runs-api.open-meteo.com/v1/forecast"
UA = "research-script/1.0"
MODELS = {"hrdps": "gem_hrdps_continental", "ecmwf": "ecmwf_ifs025"}
LEADS = (0, 1, 2, 3)
VARS = [v + (f"_previous_day{n}" if n else "") for v in ("precipitation", "temperature_2m") for n in LEADS]
CAP, BATCH, PAUSE_S = 1500.0, 5, 15
# season: (first and last window end, request dates, days a station needs)
SEASONS = {"fit": ("2025-10-02T16:00", "2026-04-30T16:00", "2025-10-01", "2026-04-30", 145),
           "score": ("2026-10-02T16:00", "2026-12-26T16:00", "2026-10-01", "2026-12-26", 60)}
N_FIT, N_FIT_ROCKIES, N_SCORE = 20, 6, 64
DRAWS = 2000


def hour(s: str) -> int:
    return int(datetime.fromisoformat(s + "+00:00").timestamp()) // 3600


# ---- observations --------------------------------------------------------------------------------

def load(audit: Path, v: str) -> dict:
    """{station: {hour: value}} from the archive tail and the current file."""
    out: dict = {}
    for name in (f"{v}_ar.csv", f"{v}.csv"):
        with open(audit / "snoweval" / "dl" / name, encoding="utf-8", errors="replace") as f:
            rd = csv.reader(f)
            ids = [h.split()[0] if h.strip() else "" for h in next(rd)]
            for r in rd:
                if len(r[0]) != 16 or not r[0].endswith(":00"):
                    continue
                h = hour(r[0].replace(" ", "T"))
                for i, x in zip(ids[1:], r[1:]):
                    if x and i:
                        try:
                            out.setdefault(i, {})[h] = float(x)
                        except ValueError:
                            pass
    return out


def med(v):
    s = sorted(v)
    k = len(s) // 2
    return s[k] if len(s) % 2 else (s[k - 1] + s[k]) / 2


def new_snow(sd: dict, h0: int, h1: int, floor: float = 1.5):
    """The web app's `newSnow` (web/src/lib/stations.ts) for hourly data over (h0, h1]."""
    raw = {h: (sd[h] if h in sd and 0 <= sd[h] <= 500 else None) for h in range(h0 - 6, h1 + 1)}
    if sum(raw[h] is not None for h in range(h0 + 1, h1 + 1)) < 0.8 * (h1 - h0):
        return None
    kept = {}
    for h in raw:
        w = [raw[k] for k in range(h - 2, h + 3) if raw.get(k) is not None]
        kept[h] = raw[h] if raw[h] is not None and len(w) >= 3 and abs(raw[h] - med(w)) <= 10 else None
    base, total = None, 0.0
    for h in range(h0 - 3, h1 + 1):
        w = [kept[k] for k in (h - 1, h, h + 1) if kept.get(k) is not None]
        if raw[h] is None or not w:
            continue
        x = med(w)
        if base is None or x < base:
            base = x
        elif x - base > floor:
            if h > h0:
                total += x - base
            base = x
    return total


def jump(sd: dict, h1: int, length: int) -> bool:
    """The app gives no number for a window holding a depth change too large to be snow (`depthChange`)."""
    for n in (24, 48, 72):
        a, b = near(sd, h1 - n), near(sd, h1)
        if n <= length and a is not None and b is not None and not -40 * math.sqrt(n / 24) <= b - a <= 80 * math.sqrt(n / 24):
            return True
    return False


def near(d: dict, h: int):
    v = [d[k] for k in (h - 1, h, h + 1) if k in d]
    return med(v) if v else None


def windows(obs: dict, season: str, length: int):
    """Truth rows of one station for non-overlapping windows of `length` hours ending 16:00 UTC."""
    first, last = SEASONS[season][:2]
    sd, sw, ta, pc = obs["SD"], obs["SW"], obs["TA"], obs["PC"]
    out = {}
    for h1 in range(hour(first) + length - 24, hour(last) + 1, length):
        h0 = h1 - length
        hn = new_snow(sd, h0, h1)
        t = [ta[k] for k in range(h0 + 1, h1 + 1) if k in ta and -50 < ta[k] < 35]
        if hn is None or len(t) < 0.8 * length or jump(sd, h1, length):
            continue
        q0, q1 = near(sw, h0), near(sw, h1)
        dq = None if q0 is None or q1 is None or abs(q1 - q0) >= 150 else q1 - q0
        d0, d1 = near(sd, h0), near(sd, h1)
        net = None if d0 is None or d1 is None else max(0.0, d1 - d0)
        gauge = pc[h1] - pc[h0] if h0 in pc and h1 in pc and -3 <= pc[h1] - pc[h0] < 150 else None
        out[h1] = {"hn": hn, "dq": dq, "t": float(np.mean(t)), "net": net,
                   "hn25": new_snow(sd, h0, h1, 2.5), "gauge": gauge}
    return out


def observations(audit: Path):
    """(station metadata, {station: {season: {24: rows, 72: rows}}})"""
    meta = {s["id"]: s for s in json.load(open(audit / "snoweval" / "snow.json"))["stations"]}
    raw = {v: load(audit, v) for v in ("SD", "SW", "TA", "PC")}
    truth = {}
    for s in sorted(meta):
        if s not in raw["SD"] or s not in raw["SW"] or s not in raw["TA"]:
            continue
        one = {v: raw[v].get(s, {}) for v in raw}
        truth[s] = {k: {n: windows(one, k, n) for n in (24, 72)} for k in SEASONS}
    return meta, truth


def rockies(m: dict) -> bool:
    cx = math.cos(math.radians(51.5)) * 111.0
    ax, ay, bx, by = -120 * cx, 53.8 * 111, -114.1 * cx, 49 * 111
    px, py = m["lng"] * cx, m["lat"] * 111
    t = max(0.0, min(1.0, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)))
    return m["region"] == "columbia_kootenay" or math.hypot(px - ax - t * (bx - ax), py - ay - t * (by - ay)) < 150


def choose(meta: dict, truth: dict):
    def ok(s, k):
        return sum(r["dq"] is not None for r in truth[s][k][24].values()) >= SEASONS[k][4]
    order = sorted(truth, key=lambda s: hashlib.sha1(s.encode()).hexdigest())
    fitable = [s for s in order if ok(s, "fit")]
    fit = [s for s in fitable if rockies(meta[s])][:N_FIT_ROCKIES]
    fit += [s for s in fitable if not rockies(meta[s])][:N_FIT - len(fit)]
    rest = [s for s in order if ok(s, "score") and s not in fit]
    rest.sort(key=lambda s: not rockies(meta[s]))  # stable: Rockies first, each in hash order
    return fit, rest[:N_SCORE]


# ---- download ------------------------------------------------------------------------------------

def request(dl: Path, name: str, model: str, sites: list, meta: dict, start: str, end: str, state: dict) -> None:
    path = dl / f"{name}.json"
    if path.exists():
        return
    days = (date.fromisoformat(end) - date.fromisoformat(start)).days + 1
    weight = len(sites) * max(1.0, days / 14) * max(1.0, len(VARS) / 10)
    ledger = dl / "calls.json"
    used = json.loads(ledger.read_text()) if ledger.exists() else []
    if sum(u["weight"] for u in used) + weight > CAP:
        sys.exit(f"stopping: {name} would pass the cap of {CAP} weighted calls")
    q = (f"latitude={','.join('%.4f' % meta[s]['lat'] for s in sites)}"
         f"&longitude={','.join('%.4f' % meta[s]['lng'] for s in sites)}"
         f"&elevation={','.join('%d' % round(meta[s]['elev']) for s in sites)}"
         f"&start_date={start}&end_date={end}&hourly={','.join(VARS)}&models={MODELS[model]}"
         f"&timeformat=unixtime&timezone=GMT")
    used.append({"name": name, "weight": round(weight, 1), "status": "sent"})
    ledger.write_text(json.dumps(used))
    try:
        with urllib.request.urlopen(urllib.request.Request(f"{URL}?{q}", headers={"User-Agent": UA}), timeout=120) as r:
            d = json.loads(r.read())
        path.write_text(json.dumps({"sites": sites, "model": model, "data": d if isinstance(d, list) else [d]}))
        used[-1]["status"], state["limited"] = "ok", 0
    except urllib.error.HTTPError as e:
        used[-1]["status"] = str(e.code)
        print(name, "HTTP", e.code, e.read()[:200])
        if e.code == 429:
            state["limited"] += 1
    except (OSError, ValueError) as e:
        used[-1]["status"] = "error"
        print(name, e)
    ledger.write_text(json.dumps(used))
    print(f"{name}: {used[-1]['status']}, {sum(u['weight'] for u in used):.0f} weighted used", flush=True)
    if state["limited"] >= 2:
        sys.exit("stopping: two 429s in a row")
    time.sleep(PAUSE_S)


def fetch(audit: Path, dl: Path, probe: bool) -> None:
    meta, truth = observations(audit)
    fit, score = choose(meta, truth)
    dl.mkdir(parents=True, exist_ok=True)
    state = {"limited": 0}
    if probe:
        for m in MODELS:
            request(dl, f"probe-{m}", m, fit[:1], meta, "2025-10-01", "2025-10-14", state)
        return
    for season, sites in (("score", score), ("fit", fit)):
        for m in MODELS:
            for i in range(0, len(sites), BATCH):
                request(dl, f"{season}-{m}-{i // BATCH:02d}", m, sites[i:i + BATCH], meta, *SEASONS[season][2:4], state)


def forecasts(dl: Path) -> dict:
    """{(season, model, station, lead): {hour: (mm, °C)}}"""
    out = {}
    for p in sorted(dl.glob("*.json")):
        season = p.name.split("-")[0]
        if season not in SEASONS:
            continue
        d = json.loads(p.read_text())
        for s, loc in zip(d["sites"], d["data"]):
            h = loc["hourly"]
            for n in LEADS:
                suf = f"_previous_day{n}" if n else ""
                pr, t = h.get("precipitation" + suf), h.get("temperature_2m" + suf)
                if pr is None or t is None:
                    continue
                out[season, d["model"], s, n] = {int(u) // 3600: (a, b) for u, a, b in zip(h["time"], pr, t)
                                                 if a is not None and b is not None}
    return out


# ---- what the app would show ---------------------------------------------------------------------

def frac(t: float) -> float:
    return min(1.0, max(0.0, (1.5 - t) / 2.0))


def water(f: dict, h1: int, length: int):
    """(snow water mm, all water mm) the app would get over the window, or None."""
    v = [f[k] for k in range(h1 - length + 1, h1 + 1) if k in f]
    if len(v) < math.ceil(length * 23 / 24):
        return None
    return sum(a * frac(t) for a, t in v), sum(a for a, _ in v)


def stepped(f: dict, h1: int, length: int, step: int, interpolate: bool):
    """Snow water with the hourly water summed into `step`-hour steps; needs every hour."""
    if any(k not in f for k in range(h1 - length, h1 + 1)):
        return None
    total = 0.0
    for end in range(h1 - length + step, h1 + 1, step):
        mm = sum(f[k][0] for k in range(end - step + 1, end + 1))
        t0, t1 = f[end - step][1], f[end][1]
        total += mm * (sum(frac(t0 + (t1 - t0) * j / step) for j in range(1, step + 1)) / step if interpolate
                       else frac(t1))
    return total


def on_model_hours(f: dict, h1: int, length: int, step: int, interpolate: bool):
    """As `stepped`, with steps ending at 00, step, 2 x step ... UTC; a step cut by the window counts pro rata."""
    total = 0.0
    for k in range(h1 - length + 1, h1 + 1):
        end = -(-k // step) * step
        hours = range(end - step, end + 1)
        if any(h not in f for h in hours):
            return None
        t0, t1 = f[end - step][1], f[end][1]
        mm = sum(f[h][0] for h in hours[1:]) / step
        total += mm * (sum(frac(t0 + (t1 - t0) * j / step) for j in range(1, step + 1)) / step if interpolate
                       else frac(t1))
    return total


# ---- scoring -------------------------------------------------------------------------------------

def best_ratio(x, y) -> float:
    """The c minimising sum |c x - y|: the median of y/x weighted by x."""
    x, y = np.asarray(x, float), np.asarray(y, float)
    k = x > 0
    r, w = y[k] / x[k], x[k]
    o = np.argsort(r)
    return float(r[o][np.searchsorted(np.cumsum(w[o]), w.sum() / 2)])


def interval(rows: list, diff) -> tuple:
    """95 % interval of the mean of diff, stations and calendar weeks resampled independently."""
    _, s = np.unique([r["s"] for r in rows], return_inverse=True)
    _, w = np.unique([r["h"] // 168 for r in rows], return_inverse=True)
    ns, nw = s.max() + 1, w.max() + 1
    cell, n = np.zeros((ns, nw)), np.zeros((ns, nw))
    np.add.at(cell, (s, w), diff)
    np.add.at(n, (s, w), 1)
    rng = np.random.default_rng(1)
    a = rng.multinomial(ns, [1 / ns] * ns, DRAWS).astype(float)
    b = rng.multinomial(nw, [1 / nw] * nw, DRAWS).astype(float)
    m = ((a @ cell) * b).sum(1) / np.maximum(((a @ n) * b).sum(1), 1)
    return tuple(np.percentile(m, [2.5, 97.5]))


def rows_for(truth, fc, season, model, sites, lead=0, length=24):
    out = []
    for s in sites:
        f = fc.get((season, model, s, lead))
        if not f:
            continue
        for h1, r in truth[s][season][length].items():
            w = water(f, h1, length)
            if w:
                out.append({**r, "s": s, "h": h1, "w": w[0], "all": w[1], "f": f})
    return out


def event(r, length=24, key="hn"):
    return r["w"] >= (2 if length == 24 else 5) or (r[key] is not None and r[key] >= 5)


def compare(rows, base, cand):
    """n, baseline MAE, candidate MAE, gain and its interval; base and cand give the shown cm for a row."""
    y = np.array([r["hn"] for r in rows])
    eb = np.abs(np.array([base(r) for r in rows]) - y)
    ec = np.abs(np.array([cand(r) for r in rows]) - y)
    lo, hi = interval(rows, eb - ec)
    return {"n": len(rows), "st": len({r["s"] for r in rows}), "base": eb.mean(), "cand": ec.mean(),
            "gain": (eb - ec).mean(), "lo": lo, "hi": hi}


def show(label, c):
    print(f"  {label:34s} n={c['n']:5d} st={c['st']:2d}  error {c['base']:.2f} -> {c['cand']:.2f} cm"
          f"  gain {c['gain']:+.2f} [{c['lo']:+.2f}, {c['hi']:+.2f}]")


def verdict(name, checks):
    print(f"  {name}: " + ("SHIP" if all(ok for _, ok in checks) else "DON'T SHIP") + "  ("
          + "; ".join(f"{lab} {'pass' if ok else 'FAIL'}" for lab, ok in checks) + ")")
    return all(ok for _, ok in checks)


def q(x):
    return "25-75 %% %.2f-%.2f, median %.2f, n=%d" % (*np.percentile(x, [25, 75]), np.median(x), len(x))


def score(audit: Path, dl: Path) -> None:
    meta, truth = observations(audit)
    fit, sc = choose(meta, truth)
    fc = forecasts(dl)
    east = {s for s in sc if rockies(meta[s])}
    used = json.loads((dl / "calls.json").read_text())
    print(f"stations: fit {len(fit)} ({sum(rockies(meta[s]) for s in fit)} Rockies), score {len(sc)} ({len(east)} Rockies)")
    print(f"weighted Open-Meteo calls {sum(u['weight'] for u in used):.0f} in {len(used)} requests,"
          f" not ok: {[u['status'] for u in used if u['status'] != 'ok']}")
    missing = [(k, m, s) for k, sites in (("fit", fit), ("score", sc)) for m in MODELS for s in sites
               if not fc.get((k, m, s, 0))]
    print("station-models without forecast:", missing)

    # ---- fit ----
    dry = [r for s in truth if s not in sc for r in truth[s]["fit"][24].values()
           if r["dq"] is not None and r["dq"] >= 5 and r["t"] < -0.5]
    M = best_ratio([r["dq"] for r in dry], [r["hn"] for r in dry])
    fitted = {m: [r for r in rows_for(truth, fc, "fit", m, fit) if event(r)] for m in MODELS}
    F = best_ratio([r["w"] for r in fitted["hrdps"]], [r["hn"] for r in fitted["hrdps"]])
    Fe = best_ratio([r["w"] for r in fitted["ecmwf"]], [r["hn"] for r in fitted["ecmwf"]])
    print(f"\nfitted on 2025-26 (cm per mm): M measured water {M:.2f} (n={len(dry)}, "
          f"{len({s for s in truth if s not in sc})} stations); F forecast water HRDPS {F:.2f} (n={len(fitted['hrdps'])});"
          f" same with ECMWF {Fe:.2f} (n={len(fitted['ecmwf'])}, report only)")

    def times(c):
        return lambda r: c * r["w"]

    print("\n== RATIO, lead 0, scored 2026-27 at held-out stations (baseline 1.0) ==")
    for name, c in (("M", M), ("F", F)):
        checks = []
        for m in MODELS:
            d = [r for r in rows_for(truth, fc, "score", m, sc) if event(r)]
            d3 = [r for r in rows_for(truth, fc, "score", m, sc, length=72) if event(r, 72)]
            dr = [r for r in d if r["s"] in east]
            a, b, e = (compare(x, times(1.0), times(c)) for x in (d, d3, dr))
            show(f"{name}={c:.2f} {m} 24 h", a)
            show(f"{name}={c:.2f} {m} 3 days", b)
            show(f"{name}={c:.2f} {m} 24 h Rockies", e)
            checks += ([("24 h interval", a["lo"] > 0)] if m == "hrdps" else [("ecmwf 24 h", a["gain"] >= 0)])
            checks += [(f"{m} 3 days", b["gain"] >= 0), (f"{m} Rockies", e["gain"] >= 0)]
        verdict(f"candidate {name} ({c:.2f} cm/mm)", checks)
    for m in MODELS:
        d = [r for r in rows_for(truth, fc, "score", m, sc) if event(r)]
        show(f"F against M, {m} 24 h (gain = F)", compare(d, times(M), times(F)))

    print("\n== total shown / total measured, every complete day, 2026-27 ==")
    for m in MODELS:
        d = rows_for(truth, fc, "score", m, sc)
        for lab, x in (("all", d), ("Rockies", [r for r in d if r["s"] in east])):
            y = sum(r["hn"] for r in x)
            ev = [r for r in x if event(r)]
            print(f"  {m} {lab:7s} n={len(x)}  " + "  ".join(
                f"{c:.2f}: total {c * sum(r['w'] for r in x) / y:.2f}, event-day bias "
                f"{np.mean([c * r['w'] - r['hn'] for r in ev]):+.2f}" for c in (1.0, M, F)))
        big = [r for r in d if r["hn"] >= 15]
        print(f"  {m} days with >= 15 cm measured n={len(big)}: mean measured {np.mean([r['hn'] for r in big]):.1f}, "
              + ", ".join(f"shown at {c:.2f} {c * np.mean([r['w'] for r in big]):.1f}" for c in (1.0, M, F)))

    print("\n== measured cm per mm ==")
    for season in SEASONS:
        x = [r["hn"] / r["dq"] for s in truth for r in truth[s][season][24].values()
             if r["dq"] is not None and r["dq"] >= 5 and r["t"] < -0.5]
        print(f"  measured water {season}: {q(x)}")
        x = [r["hn"] / r["dq"] for s in truth if rockies(meta[s]) for r in truth[s][season][24].values()
             if r["dq"] is not None and r["dq"] >= 5 and r["t"] < -0.5]
        print(f"  measured water {season} Rockies: {q(x)}")
    for season, sites in (("fit", fit), ("score", sc)):
        for m in MODELS:
            x = [r["hn"] / r["w"] for r in rows_for(truth, fc, season, m, sites) if r["w"] >= 5]
            print(f"  forecast {m} snow water, {season} stations: {q(x)}")
    for season, sites in (("fit", fit), ("score", sc)):
        for m in MODELS:
            x = [r for r in rows_for(truth, fc, season, m, sites)
                 if r["dq"] is not None and r["t"] < -0.5]
            print(f"  {m} water / pillow water, cold days, {season}: {sum(r['all'] for r in x) / sum(r['dq'] for r in x):.2f}")

    print("\n== by lead, 2026-27, same days for every lead the archive has ==")
    for m in MODELS:
        by = {n: {(r["s"], r["h"]): r for r in rows_for(truth, fc, "score", m, sc, lead=n)} for n in LEADS}
        counts = {n: len(v) for n, v in by.items()}
        have = [n for n in LEADS if counts[n] > 0.8 * counts[0]]
        keys = sorted(set.intersection(*[set(by[n]) for n in have]))
        keys = [k for k in keys if event(by[0][k])]
        print(f"  {m}: days available by lead {counts}")
        for n in have:
            d = [by[n][k] for k in keys]
            print(f"    day {n} n={len(d)}  " + "  ".join(
                f"{c:.2f}: error {np.mean([abs(c * r['w'] - r['hn']) for r in d]):.2f}"
                f" bias {np.mean([c * r['w'] - r['hn'] for r in d]):+.2f}" for c in (1.0, M, F)))

    print("\n== other truths, HRDPS lead 0, 24 h (ratio refitted on the fit stations for F) ==")
    for key, lab in (("net", "net depth rise"), ("hn25", "newSnow with a 2.5 cm floor")):
        def swap(rows):
            return [{**r, "hn": r[key]} for r in rows if r[key] is not None]
        m_ = best_ratio([r["dq"] for r in swap(dry)], [r["hn"] for r in swap(dry)])
        ft = [r for r in swap(rows_for(truth, fc, "fit", "hrdps", fit)) if event(r)]
        f_ = best_ratio([r["w"] for r in ft], [r["hn"] for r in ft])
        d = [r for r in swap(rows_for(truth, fc, "score", "hrdps", sc)) if event(r)]
        print(f"  {lab}: refitted M {m_:.2f}, F {f_:.2f}")
        for name, c in (("M", M), ("F", F)):
            show(f"  {lab}, {name}={c:.2f}", compare(d, times(1.0), times(c)))

    print("\n== sensor noise: cold days, gauge 0, |pillow change| <= 1 mm ==")
    for season in SEASONS:
        x = np.array([r["hn"] for s in truth for r in truth[s][season][24].values()
                      if r["gauge"] is not None and r["gauge"] <= 0 and r["dq"] is not None and abs(r["dq"]) <= 1
                      and r["t"] < -0.5])
        print(f"  {season}: n={len(x)}, mean false new snow {x.mean():.2f} cm/day, share > 0 {np.mean(x > 0):.0%},"
              f" share >= 3 cm {np.mean(x >= 3):.0%}")

    print("\n== temperature inside 3 and 6 h steps (ratio 1.0), measured day-mean -3..+4 C ==")

    def step_rows(season, m, sites, step, length=24):
        out = []
        for r in rows_for(truth, fc, season, m, sites, length=length):
            if not (-3 <= r["t"] <= 4 and r["all"] >= 1):
                continue
            end, cand = (stepped(r["f"], r["h"], length, step, i) for i in (False, True))
            ref = sum(a * frac(t) for a, t in (r["f"][k] for k in range(r["h"] - length + 1, r["h"] + 1)) ) \
                if end is not None else None
            if end is not None:
                out.append({**r, "end": end, "int": cand, "ref": ref})
        return out

    for season, sites in (("score", sc), ("fit", fit)):
        print(f" {season} stations" + ("" if season == "score" else " (2025-26, extra: not part of the rules)"))
        checks = []
        for step in (3, 6):
            for m in MODELS:
                d = step_rows(season, m, sites, step)
                d3 = step_rows(season, m, sites, step, 72)
                dr = [r for r in d if rockies(meta[r["s"]])]
                base, cand = (lambda r: r["end"]), (lambda r: r["int"])
                a, b, e = (compare(x, base, cand) for x in (d, d3, dr))
                show(f"{m} {step} h steps, 24 h", a)
                show(f"{m} {step} h steps, 3 days", b)
                show(f"{m} {step} h steps, 24 h Rockies", e)
                ref = np.array([r["ref"] for r in d])
                eb, ec = (np.abs(np.array([r[k] for r in d]) - ref) for k in ("end", "int"))
                lo, hi = interval(d, eb - ec)
                print(f"    against hourly steps: {eb.mean():.2f} -> {ec.mean():.2f} mm, gain {(eb - ec).mean():+.2f}"
                      f" [{lo:+.2f}, {hi:+.2f}]; days off by >= 3 mm {np.mean(eb >= 3):.1%} -> {np.mean(ec >= 3):.1%}")
                checks += ([(f"{step}h 24 h interval", a["lo"] > 0)] if m == "hrdps"
                           else [(f"{step}h ecmwf 24 h", a["gain"] >= 0)])
                checks += [(f"{step}h {m} 3 days", b["gain"] >= 0), (f"{step}h {m} Rockies", e["gain"] >= 0)]
        if season == "score":
            verdict("candidate step interpolation", checks)

    print("\n== added after scoring: not part of the rules ==")
    x = [r["hn"] / r["dq"] for r in dry if r["hn"] > 0]
    print(f"  the audit's way (days with a rise only, plain median), 2025-26 measured water: {np.median(x):.2f}")
    for m in MODELS:
        every = rows_for(truth, fc, "score", m, sc)
        d = [r for r in every if event(r)]
        d3 = [r for r in rows_for(truth, fc, "score", m, sc, length=72) if event(r, 72)]
        for lab, v in (("24 h", d), ("3 days", d3), ("24 h Rockies", [r for r in d if r["s"] in east])):
            show(f"0.72 {m} {lab}", compare(v, times(1.0), times(0.72)))
        for key in ("hn25", "net"):
            v = [r for r in every if r[key] is not None]
            print(f"  {m} 10:1 total shown / total {key}: {sum(r['w'] for r in v) / sum(r[key] for r in v):.2f}")

    review(audit, meta, truth, fc, fit, sc, east, dry, M)


def review(audit, meta, truth, fc, fit, sc, east, dry, M):
    """Checks asked for in review. Added after scoring; the rules do not use them."""
    print("\n== after scoring: review checks ==")
    quiet = {k: np.mean([r["hn"] for s in truth for r in truth[s][k][24].values()
                         if r["gauge"] is not None and r["gauge"] <= 0 and r["dq"] is not None and abs(r["dq"]) <= 1
                         and r["t"] < -0.5]) for k in SEASONS}
    for m in MODELS:
        every = rows_for(truth, fc, "score", m, sc)

        def total(v, c=1.0, noise=0.0):
            return c * sum(r["w"] for r in v) / sum(r["hn"] - noise for r in v)

        cold = [r for r in every if r["t"] < -0.5]
        wet = [r for r in every if r["dq"] is not None and r["dq"] >= 5]
        print(f"  {m} 10:1 shown / measured: event days {total([r for r in every if event(r)]):.2f}, other days "
              f"{total([r for r in every if not event(r)]):.2f}, pillow gain >= 5 mm {total(wet):.2f} (n={len(wet)}), "
              f"cold days {total(cold):.2f}, cold days less the quiet-day mean {total(cold, noise=quiet['score']):.2f} "
              f"(n={len(cold)}), all days less it {total(every, noise=quiet['score']):.2f}")
        for lab, big in (("forecast snow water >= 15 mm", [r for r in every if r["w"] >= 15]),
                         ("measured >= 15 cm", [r for r in every if r["hn"] >= 15])):
            print(f"  {m} days chosen by {lab}: n={len(big)}, mean measured {np.mean([r['hn'] for r in big]):.1f}, shown "
                  + ", ".join(f"{c:.2f}: {c * np.mean([r['w'] for r in big]):.1f}" for c in (1.0, M, 0.72)))

    print("  depth per water, sum over sum, days with 5 mm or more (measured water also below -0.5 C):")
    for season, sites in (("fit", fit), ("score", sc)):
        x = [r for s in truth for r in truth[s][season][24].values()
             if r["dq"] is not None and r["dq"] >= 5 and r["t"] < -0.5]
        print(f"    {season} measured water {sum(r['hn'] for r in x) / sum(r['dq'] for r in x):.2f}", end="")
        for m in MODELS:
            x = [r for r in rows_for(truth, fc, season, m, sites) if r["w"] >= 5]
            print(f", {m} {sum(r['hn'] for r in x) / sum(r['w'] for r in x):.2f}", end="")
        print()

    for key, lab in (("hn", "station rule"), ("hn25", "2.5 cm floor"), ("net", "net depth rise")):
        checks = []
        for m in MODELS:
            def swap(length):
                return [{**r, "hn": r[key]} for r in rows_for(truth, fc, "score", m, sc, length=length)
                        if r[key] is not None]
            d = [r for r in swap(24) if event(r)]
            d3 = [r for r in swap(72) if event(r, 72)]
            for name, v in (("24 h", d), ("3 days", d3), ("24 h Rockies", [r for r in d if r["s"] in east])):
                c = compare(v, lambda r: r["w"], lambda r: M * r["w"])
                show(f"truth {lab}: {m} {name}", c)
                checks.append((f"{m} {name}", c["lo"] > 0 if (m, name) == ("hrdps", "24 h") else c["gain"] >= 0))
        verdict(f"{M:.2f} by the rules, truth = {lab}", checks)

    eligible = [s for s in truth if s not in sc
                and sum(r["dq"] is not None for r in truth[s]["fit"][24].values()) >= SEASONS["fit"][4]]
    x = [r for s in eligible for r in truth[s]["fit"][24].values()
         if r["dq"] is not None and r["dq"] >= 5 and r["t"] < -0.5]
    print(f"  M on eligible stations only: {best_ratio([r['dq'] for r in x], [r['hn'] for r in x]):.2f} "
          f"(n={len(x)}, {len(eligible)} stations)")

    print("  step test with steps on the models' own hours (ending 00, 03, ... UTC), HRDPS 24 h then ECMWF:")
    for step in (3, 6):
        for m in MODELS:
            out = {24: [], 72: []}
            for length in out:
                for r in rows_for(truth, fc, "score", m, sc, length=length):
                    if not (-3 <= r["t"] <= 4 and r["all"] >= 1):
                        continue
                    end, cand = (on_model_hours(r["f"], r["h"], length, step, i) for i in (False, True))
                    if end is not None:
                        out[length].append({**r, "end": end, "int": cand})
            dr = [r for r in out[24] if r["s"] in east]
            for name, v in (("24 h", out[24]), ("3 days", out[72]), ("24 h Rockies", dr)):
                show(f"  {m} {step} h {name}", compare(v, lambda r: r["end"], lambda r: r["int"]))


if __name__ == "__main__":
    cmd, audit, dl = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
    if cmd == "stations":
        meta, truth = observations(audit)
        for name, sites in zip(("fit", "score"), choose(meta, truth)):
            print(name, len(sites), "Rockies", sum(rockies(meta[s]) for s in sites), " ".join(sites))
    elif cmd == "fetch":
        fetch(audit, dl, "--probe" in sys.argv)
    elif cmd == "score":
        score(audit, dl)
    else:
        sys.exit(__doc__)
