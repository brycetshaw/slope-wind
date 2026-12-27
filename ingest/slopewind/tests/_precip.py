"""Whole ingest passes over steady rain, and what a browser sees while they fail. One part per precip*.py
module, so that they run at the same time."""

from __future__ import annotations

import numpy as np

from .. import verify
from ._fakes import _Clock, _Killed, _Upstream

def run(part: str) -> list[tuple[str, bool]]:
    """Offline: whole ingest passes over steady rain, for hourly and 3-hourly models, summed as
    web/src/lib/met.ts does (each rate covers the time since the frame before). Then what a browser
    sees while passes run, fail and are killed."""
    import contextlib
    import json
    import errno
    import logging
    import os
    import shutil
    import tempfile
    import urllib.request
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from pathlib import Path
    from unittest import mock

    from .. import archive, calib, gap, grib, ingest, met, series, snow, sources, stations, tiles
    from .. import grid as G
    from ..sources import MODELS

    g = G.Grid(0, 0, 1, 1, 10, 9)
    day = datetime(2026, 12, 10, tzinfo=timezone.utc)
    res, clock = [], _Clock()

    def k(h):
        return (day + timedelta(hours=h)).strftime(ingest.FMT)

    def number(path):
        try:
            return float(path)
        except ValueError:
            return float(Path(path).read_text())

    def warp(path, *_):
        return np.full((g.ny, g.nx), number(path), np.float32), ""

    def uv(*_):
        return np.full((g.ny, g.nx), 12.0), np.zeros((g.ny, g.nx)), {}

    @contextlib.contextmanager
    def data(name, runs=()):
        """An empty data directory and an upstream with these runs."""
        up = _Upstream(clock, runs)
        root = Path(tmp) / name
        (root / "series").mkdir(parents=True)
        with contextlib.ExitStack() as st:
            for mod in (ingest, met, tiles, series, snow):
                st.enter_context(mock.patch.object(mod, "DATA", root))
            st.enter_context(mock.patch.object(urllib.request, "urlopen", up))
            yield up

    def one_pass(keys, h):
        """(report, manifest, met rebuilds per model) of a whole ingest pass at hour h."""
        with mock.patch.object(ingest, "utcnow", lambda: day + timedelta(hours=h)), \
                mock.patch.object(series, "rebuild", wraps=series.rebuild) as rb:
            rep = ingest.run_once(list(keys))
        built = [c.args[0] for c in rb.call_args_list if c.kwargs.get("kind") == "met"]
        return rep, ingest.load_manifest(), {x: built.count(x) for x in keys}

    def total(m, key):
        """(mm summed from the point series, hours from the first frame to the last, hours missing)."""
        mh = m["models"][key]["met"]
        ks = sorted(mh)
        s = np.frombuffer((ingest.DATA / "series" / key / "m0_0.bin").read_bytes(), "<i2").reshape(len(ks), 8, 8, 4)
        mm = gone = 0
        for i in range(1, len(ks)):
            dt = ingest._hours_between(ks[i - 1], ks[i])
            mm += max(0, s[i, 4, 4, 3]) / met.SCALE_P * dt
            gone += dt * met.precip_missing(mh[ks[i]])
        return mm, ingest._hours_between(ks[0], ks[-1]), gone

    def whole(m, key):
        mm, hours, gone = total(m, key)
        return abs(mm - hours) < 1e-6 and gone == 0 and hours > 48

    def quiet(*_, **__):
        return None

    models = {"hrdps": replace(MODELS["hrdps"], cycles=(0, 6, 12, 18), leads=tuple(range(0, 25)), latency_h=3),
              "rdps": replace(MODELS["rdps"], cycles=(0, 12), leads=tuple(range(0, 37, 3)), latency_h=3),
              "gdps": replace(MODELS["gdps"], cycles=(0, 12), leads=tuple(range(0, 37, 3)), latency_h=3)}
    level = logging.root.manager.disable
    logging.disable(logging.CRITICAL)  # the failures here are meant
    with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as st:
        st.callback(logging.disable, level)
        st.enter_context(mock.patch.dict(MODELS, models))
        for obj, name, new in (
                (G, "WIND", g), (grib, "warp", warp), (grib, "load_uv", uv), (sources, "time", clock), (ingest, "time", clock),
                (sources, "ECCC_HOSTS", ["https://a.test", "https://b.test"]),
                (ingest, "NO_GUST", set()), (ingest, "LOOKBACK_H", 72), (ingest, "HISTORY_DAYS", 7.0),
                (met, "dem_height", lambda km: np.full((g.ny, g.nx), 1500.0)),
                (verify.Sampler, "from_disk", classmethod(quiet)), (verify, "publish", quiet), (verify, "prune_fc", quiet),
                (verify, "connect", lambda: __import__("sqlite3").connect(":memory:")),
                (stations, "update", quiet), (archive, "update", quiet), (gap, "build", quiet), (calib, "publish", quiet)):
            st.enter_context(mock.patch.object(obj, name, new))

        if part == "rain":
            for key in ("hrdps", "rdps"):
                every = models[key].interval
                runs = [k(every * j) for j in range(48 // every)]
                starts = runs[1:]  # nothing is summed before the first frame

                # Runs arriving one by one: each start hour keeps the rate of the run before it.
                with data(f"{key}-live") as up:
                    asked = []
                    for j, r in enumerate(runs):
                        up.runs.add(r)
                        rep, m, _ = one_pass([key], every * j + 4)
                        asked.append("precip" in rep)
                    mh = m["models"][key]["met"]
                    res.append((f"{key}: steady rain over {len(runs)} runs sums to 1 mm/h, nothing fetched twice",
                                whole(m, key) and not any(asked)
                                and all(mh[r] == [r, 0, runs[j]] for j, r in enumerate(starts))))
                    res.append((f"{key}: later leads are untouched", all(e == [runs[-1], e[1]] and e[1] > 0
                                for q, e in mh.items() if q > runs[-1])))

                # Everything at once, newest run first: no older frame to copy, so it is fetched.
                with data(f"{key}-late", runs):
                    rep, m, b1 = one_pass([key], 48)
                    early = total(m, key)[2] > 0
                    _, m, b2 = one_pass([key], 48.25)
                    _, _, b3 = one_pass([key], 48.5)
                    st1 = rep["precip"][key]
                    res.append((f"{key}: after an outage the older runs fill in by the next pass, one request each, one rebuild a pass",
                                early and whole(m, key) and st1["fetched"] == st1["requests"] == len(starts)
                                and (b1[key], b2[key], b3[key]) == (1, 1, 0)))

                # The older runs are gone: missing, never dry, and not asked for again at once.
                with data(f"{key}-gone", runs) as up:
                    with mock.patch.object(ingest, "repair_pass", quiet):
                        one_pass([key], 48)
                    up.bad = set(runs)
                    first = one_pass([key], 48.25)[0]["precip"][key]
                    rep, m, _ = one_pass([key], 48.5)
                    again, mh = rep["precip"][key], m["models"][key]["met"]
                    res.append((f"{key}: missing stays missing, with no retry the next pass",
                                all(mh[r] == [r, 0] and (met.read(key, r)[..., 3] == met.MISSING_P).all() for r in starts)
                                and first["missing"] == len(starts) and first["requests"] > 0 and again["requests"] == 0))

                    # Snow transport: missing snowfall is not a dry step.
                    def snow_at_end(prate, entry):
                        for r in starts:
                            a = met.read(key, r)
                            a[..., 3] = prate
                            met.store(key, r, a)
                            mh[r] = [r, 0, *entry]
                        snow.build(key, m["models"][key])
                        return (ingest.DATA / "snow" / key / f"{k(24)}.bin").read_bytes()
                    missing, dry, real = snow_at_end(met.MISSING_P, []), snow_at_end(0, ["x"]), snow_at_end(met.SCALE_P, ["x"])
                    res.append((f"{key}: snow transport doesn't read missing precipitation as dry", missing == real != dry))

                # A dry lead-0 file left under the older run's entry by an interrupted pass is no evidence.
                with data(f"{key}-crash", runs[:1]) as up:
                    one_pass([key], 4)
                    a = met.read(key, runs[1])
                    a[..., 3] = 0
                    met.store(key, runs[1], a)
                    up.runs.add(runs[1])
                    up.bad.add(runs[0])
                    _, m, _ = one_pass([key], every + 4)
                    res.append((f"{key}: a dry file from an interrupted pass isn't taken as real",
                                m["models"][key]["met"][runs[1]] == [runs[1], 0]))

        if part == "trouble":
            # Upstream in trouble, all models missing every start hour. The forecasts are out before the first
            # repair request, the stage keeps to its cap, no try is used up, and it recovers afterwards.
            keys = list(models)
            runs = [k(6 * j) for j in range(8)]
            new = k(48)
            for mode in ("hang", "429", "cut", "slow gone"):
                with data(f"trouble-{mode}", runs) as up:
                    with mock.patch.object(ingest, "repair_pass", quiet):
                        one_pass(keys, 47)
                    up.runs.add(new)
                    up.bad, up.mode, seen = set(runs), mode, []

                    def published():
                        mods = json.loads((ingest.DATA / "manifest.json").read_text())["models"]
                        seen.append((clock.now, all(mods[x]["hours"].get(new) == [new, 0] for x in keys)))

                    up.on_bad = published
                    stage = []
                    for j in range(6):
                        one_pass(keys, 52 + j)
                        stage.append(clock.now - seen[0][0] if seen else 0.0)
                        ok_first = bool(seen) and all(o for _, o in seen) if j == 0 else ok_first and all(o for _, o in seen)
                        seen.clear()
                    cap = {"hang": len(keys) * 31, "slow gone": ingest.REPAIR_BUDGET_S + 1}.get(mode, 5)
                    res.append((f"upstream {mode}: forecasts come first, the repair stage ends in time "
                                f"({max(stage):.0f} s at most)", ok_first and max(stage) <= cap))
                    if mode != "slow gone":
                        up.bad = set()
                        for j in range(6):
                            _, m, _ = one_pass(keys, 58 + j)
                        res.append((f"upstream {mode}: no try is used up, all start hours are repaired afterwards",
                                    all(whole(m, x) for x in keys)))

            # A model that fails halfway keeps what it fetched, and the others get their turn.
            with data("halfway", runs) as up:
                with mock.patch.object(ingest, "repair_pass", quiet):
                    one_pass(keys, 47)
                up.bad, up.mode = {k(0)}, "cut"  # the oldest start hour, so the last one asked for
                one_pass(keys, 47.25)
                _, m, _ = one_pass(keys, 47.5)
                left = [sum(map(met.precip_missing, list(dict(sorted(m["models"][x]["met"].items())).values())[1:])) for x in keys]
                res.append(("a cut-off download loses nothing fetched before it, nor the next model", left == [1, 1, 1]))

            # Coarser late leads: 1 h of precipitation at a 3 h spacing must not stand for all 3 hours.
            key = "hrdps"
            MODELS[key] = replace(models[key], cycles=(0, 12), leads=(*range(0, 7), *range(9, 25, 3)))
            with data("coarse", [k(0)]) as up:
                one_pass([key], 4)
                up.runs.add(k(12))
                rep, m, _ = one_pass([key], 16)
                res.append(("a rate over other hours than the gap is left out, without a request",
                            m["models"][key]["met"][k(12)] == [k(12), 0] and rep["precip"][key]["requests"] == 0))
                # ... and one that stops matching (here the hour before appears) is taken back.
                mm = m["models"][key]
                mm["met"][k(12)] = [k(12), 0, k(0)]
                res.append(("a stored rate that no longer matches the gap is taken back",
                            ingest.apply_precip(key, mm) == 1 and mm["met"][k(12)] == [k(12), 0]))
            MODELS[key] = models[key]

        # The manifest and the files it stands for (F1), as a browser would load them.
        def wrong():
            """What the manifest on disk promises and the files don't hold: series of another length, hours gone."""
            out = []
            root = ingest.DATA
            for x, mm in json.loads((root / "manifest.json").read_text())["models"].items():
                for kind, (field, pre, planes) in {"wind": ("hours", "", 4), "met": ("met", "m", 4),
                                                   "cloud": ("cloud", "c", 4), "gust": ("gust", "g", 1)}.items():
                    n = len(mm[field])
                    for b in ("0_0", "1_1") if n else ():
                        p = root / "series" / x / f"{pre}{b}.bin"
                        if not p.exists() or p.stat().st_size != n * 64 * planes * 2:
                            out.append(f"{x} {kind} series")
                    out += [f"{x} {kind} {h}" for h in mm[field] if not (root / kind / x / f"{h}.bin").exists()]
                out += [f"{x} tiles {h}" for h in mm["hours"] if not (root / "wind" / x / h / "o.bin").exists()]
            return out

        def files_of(kind, x):
            return {p.stem for p in (ingest.DATA / kind / x).glob("[0-9]*.bin")}

        @contextlib.contextmanager
        def steps(before):
            """Call before(name) ahead of every slow or visible step of a pass. "swap" is a rename that puts
            something live: a series directory, the manifest or its .gz."""
            def hook(name, f):
                def g_(*a, **kw):
                    if name not in ("rename", "replace"):
                        before(name)
                    elif name == "rename" or Path(a[1]).name.startswith("manifest.json") and Path(a[1]).parent == ingest.DATA:
                        before("swap")
                    return f(*a, **kw)
                return g_
            with contextlib.ExitStack() as hooks:
                for obj, name in ((series, "rebuild"), (snow, "build"), (ingest, "ingest_model"), (tiles, "migrate"),
                                  (stations, "update"), (ingest, "repair_pass"), (gap, "build"),
                                  (os, "rename"), (os, "replace")):
                    hooks.enter_context(mock.patch.object(obj, name, hook(name, getattr(obj, name))))
                yield

        keys, week = list(models), 7 * 24
        first, later = [k(0), k(6), k(12)], [k(week), k(week + 6), k(week + 12)]
        if part == "steps":
            with data("in-step", first) as up:
                one_pass(keys, 16)
                seen = []

                def look(name):
                    if name != "swap":  # between two swaps is the moment that is left
                        seen.extend(wrong())
                with steps(look):
                    one_pass(keys, week + 7)   # only old hours to drop
                    up.runs |= set(later)
                    _, m, _ = one_pass(keys, week + 16)
                left = {p.stem for x in keys for p in (ingest.DATA / "wind" / x).glob("*.bin")}
                res.append((f"series files, hourly files and manifest agree at every step of a pass {sorted(set(seen), key=lambda x: ('series' not in x, x))[:2]}",
                            not seen and not wrong() and left == {h for x in keys for h in m["models"][x]["hours"]}))

            # A build that fails, or a model that fails halfway through its downloads, leaves that model as it was
            # (or shows what it got) and the next pass puts it right.
            # (The download fails on a pass that drops no old hour: that would hide hours stored but not built.)
            for what, new, h in (("series", later, week + 16), ("download", [k(24)], 28)):
                with data(f"fail-{what}", first) as up:
                    _, m0, _ = one_pass(keys, 16)
                    up.runs |= set(new)
                    bad = mock.Mock(side_effect=OSError("disk full"))
                    n = iter(range(10 ** 6))
                    real_store, real_rebuild = ingest.store_hour, series.rebuild
                    fail = (mock.patch.object(series, "rebuild",
                                              lambda x, *a, **kw: (bad if x == "rdps" else real_rebuild)(x, *a, **kw))
                            if what == "series" else
                            mock.patch.object(ingest, "store_hour",
                                              lambda x, *a: (bad if x == "rdps" and next(n) > 10 else real_store)(x, *a)))
                    try:
                        with fail:
                            _, m1, _ = one_pass(keys, h)
                        ok = not wrong() and all(m1["models"][x]["hours"][new[-1]] == [new[-1], 0] for x in ("hrdps", "gdps"))
                        if what == "series":
                            ok = ok and m1["models"]["rdps"] == m0["models"]["rdps"]
                    except OSError:
                        ok = False
                    _, m2, _ = one_pass(keys, h + 0.25)
                    res.append((f"a failed {what} leaves files and manifest in step, and the next pass completes it",
                                bad.called and ok and not wrong()
                                and len(m2["models"]["rdps"]["hours"]) == len(m2["models"]["gdps"]["hours"])))

        if part == "kill":
            # Killed ahead of each step in turn, on the pass that drops old hours and gets new runs. Only a kill
            # between the swaps may leave them out of step, and only until the next start.
            # Two models: the second one's manifest has the same time as the first one's.
            two, at, ok, torn, done = ["hrdps", "rdps"], 0, True, 0, False
            while not done:
                with data(f"killed-{at}", first) as up:
                    one_pass(two, 16)
                    up.runs |= set(later)
                    count = iter(range(10 ** 6))

                    def kill(name):
                        if next(count) == at:
                            raise _Killed(name)
                    try:
                        with steps(kill):
                            one_pass(two, week + 16)
                        done = True
                    except _Killed as e:
                        off = bool(wrong())
                        torn += off
                        ok &= not off or str(e) == "swap"
                        ingest.finish_publish()  # the first thing a new process does
                        ok &= not wrong()
                    _, m, _ = one_pass(two, week + 16.25)
                    ok &= not wrong() and all(k(week + 12) in m["models"][x]["hours"] for x in two)
                    ok &= not list((ingest.DATA / "state" / "publish").glob("*"))
                at += 1
            res.append((f"a pass killed at any of {at - 1} steps ({torn} between the swaps) is in step after a restart",
                        ok and at > 20 and torn >= 4))

        def killed_after_commit(keys, h):
            """A pass that dies between its first commit and the swap."""
            def kill(name):
                if name == "swap" and (ingest.DATA / "state" / "publish" / "next").exists():
                    raise _Killed(name)
            try:
                with steps(kill):
                    one_pass(keys, h)
            except _Killed:
                return True
            return False

        if part == "after":
            # A commit left behind by a killed pass, found again after another image has published for days.
            key = "hrdps"
            with data("rollback", first) as up:
                one_pass([key], 16)
                up.runs.add(k(24))
                ok = killed_after_commit([key], 28)
                nxt, away = ingest.DATA / "state" / "publish" / "next", ingest.DATA / "away"
                os.rename(nxt, away)  # the other image knows nothing of it
                up.runs |= {k(h) for h in range(30, 121, 6)}
                _, m0, _ = one_pass([key], 124)
                shutil.rmtree(nxt, ignore_errors=True)
                nxt.parent.mkdir(parents=True, exist_ok=True)
                os.rename(away, nxt)
                live = (ingest.DATA / "manifest.json").read_bytes()

                def killed_rmtree(p, *a, **kw):
                    next(Path(p).rglob("*.bin")).unlink()
                    raise _Killed("rmtree")
                try:  # killed again while it is being deleted: what is left of it must not pass for a commit
                    with mock.patch.object(shutil, "rmtree", killed_rmtree):
                        ingest.finish_publish()
                    ok = False
                except _Killed:
                    ok &= not list(nxt.glob("manifest.json*")) and not wrong()
                ingest.finish_publish()
                ok &= (ingest.DATA / "manifest.json").read_bytes() == live and not wrong() and not nxt.exists()
                _, m1, _ = one_pass([key], 124.25)
                res.append(("a commit older than the live manifest is dropped, and no hour is lost",
                            ok and not wrong() and m1["models"][key]["hours"] == m0["models"][key]["hours"]))

            # shfs with a file of every replaced directory held open: it can be emptied but not deleted.
            real_rmtree = shutil.rmtree

            def held_rmtree(p, ignore_errors=False, *a, **kw):
                p = Path(p)
                if "publish" not in p.parts or not p.exists():
                    return real_rmtree(p, ignore_errors, *a, **kw)
                for d, _, files in os.walk(p):
                    for x in files:
                        os.unlink(Path(d) / x)
                    if files:
                        (Path(d) / ".fuse_hidden0001").touch()
                if not ignore_errors:
                    raise OSError(errno.ENOTEMPTY, "Directory not empty", str(p))

            with data("held", first) as up:
                one_pass(keys, 16)
                ok = []
                with mock.patch.object(shutil, "rmtree", held_rmtree):
                    for h in (24, 30, 36):  # the swap itself, then passes that find the directories of the last one
                        up.runs.add(k(h))
                        try:
                            _, m, _ = one_pass(keys, h + 4)
                            ok.append(not wrong() and all(m["models"][x]["hours"][k(h)] == [k(h), 0] for x in keys
                                                          if (day + timedelta(hours=h)).hour in models[x].cycles))
                        except OSError:
                            ok.append(False)
                    up.runs.add(k(48))
                    try:  # a kill, start-up recovery, then the rest of the pass
                        ok.append(killed_after_commit(keys, 52))
                        ingest.finish_publish()
                        ok.append(not wrong())
                        _, m, _ = one_pass(keys, 52.25)
                        ok.append(not wrong() and all(m["models"][x]["hours"][k(48)] == [k(48), 0] for x in keys))
                    except OSError:
                        ok.append(False)
                for p in list((ingest.DATA / "state" / "publish").rglob(".fuse_hidden*")):
                    p.unlink()  # closed again
                one_pass(keys, 52.5)
                ok.append(not list((ingest.DATA / "state" / "publish").glob("*")))
                res.append((f"directories that can't be deleted hold up no model, pass or restart, and go later {ok}",
                            len(ok) == 7 and all(ok)))

            # A build killed halfway, then a disk too full for a new directory (and with files held open, for a
            # rename): the build's space is freed, and passes still get to the end.
            real_mkdir, real_rename = os.mkdir, os.rename

            def full_mkdir(p, *a, **kw):
                if "publish" in Path(p).parts and not Path(p).exists():
                    raise OSError(errno.ENOSPC, "No space left on device", str(p))
                return real_mkdir(p, *a, **kw)

            def full_rename(a, b, **kw):
                if "publish" in Path(b).parts:
                    raise OSError(errno.ENOSPC, "No space left on device", str(b))
                return real_rename(a, b, **kw)

            with data("full", first) as up:
                one_pass(keys, 16)
                up.runs.add(k(24))
                try:
                    with mock.patch.object(snow, "build", mock.Mock(side_effect=_Killed("snow"))):
                        one_pass(keys, 28)
                except _Killed:
                    pass
                build, ok = ingest.DATA / "state" / "publish" / "build", []
                ok.append(any(build.rglob("*.bin")))
                try:
                    with mock.patch.object(os, "mkdir", full_mkdir), mock.patch.object(os, "rename", full_rename):
                        with mock.patch.object(shutil, "rmtree", held_rmtree):
                            one_pass(keys, 28.25)
                        ok.append(not wrong())
                        for p in build.rglob(".fuse_hidden*"):
                            p.unlink()  # closed again
                        one_pass(keys, 28.5)
                        ok.append(not wrong() and not build.exists())
                except OSError:
                    ok.append(False)
                try:
                    _, m, _ = one_pass(keys, 28.75)  # there is space again
                    ok.append(not wrong() and all(m["models"][x]["hours"][k(24)] == [k(24), 0] for x in keys))
                except OSError:
                    ok.append(False)
                res.append((f"on a full disk a dead build is cleared and no pass is stopped {ok}", len(ok) == 4 and all(ok)))

            # F2: without new data, old hours wait until one is more than PRUNE_LATE_H past the limit.
            with data("prune", first) as up:
                one_pass(keys, 16)
                built, ok = dict.fromkeys(keys, 0), True
                for h in range(week, week + 24):
                    _, m, b = one_pass(keys, h)
                    for x in keys:
                        built[x] += b[x]
                        ok &= min(min(m["models"][x][f]) for f in ("hours", "met", "cloud", "gust")) >= k(h - week - ingest.PRUNE_LATE_H)
                    ok &= not wrong()
                res.append((f"a day without new data: rebuilds {built}, no hour over {ingest.PRUNE_LATE_H} h past the limit",
                            ok and all(1 <= n <= 4 for n in built.values())))
                one_pass(keys, week + 24)
                up.runs.add(k(week + 24))
                _, m, b = one_pass(keys, week + 28)
                res.append(("new data drops every old hour in the same single rebuild", not wrong() and all(
                    b[x] == 1 and min(m["models"][x]["hours"]) >= k(28) and min(files_of("wind", x)) >= k(28) for x in keys)))

            # A leftover next that can't be cleared: nothing is built that couldn't be committed.
            with data("stuck", first) as up:
                one_pass(keys, 16)
                nxt = ingest.DATA / "state" / "publish" / "next"
                nxt.mkdir()
                (nxt / "held").touch()
                up.runs.add(k(24))
                with mock.patch.object(shutil, "rmtree", held_rmtree), mock.patch.object(os, "rename", full_rename), \
                        mock.patch.object(series, "stage", wraps=series.stage) as stage:
                    one_pass(keys, 28)
                ok = nxt.exists() and not stage.called and not wrong()
                shutil.rmtree(nxt)  # closed again
                _, m, _ = one_pass(keys, 28.25)
                res.append(("a next that can't be cleared stops the building, not the pass",
                            ok and not wrong() and all(m["models"][x]["hours"][k(24)] == [k(24), 0] for x in keys)))
            # F3: a failed snow build is tried again next pass, though nothing else is due.
            with data("snow-retry", first) as up:
                one_pass(keys, 16)
                up.runs.add(k(24))

                def snow_gaps(m):
                    return {x for x in keys for h in m["models"][x]["hours"]
                            if not (ingest.DATA / "snow" / x / h / "o.bin").exists()}
                fail = mock.Mock(side_effect=OSError("disk full"))
                with mock.patch.object(snow, "build", fail):
                    _, m1, _ = one_pass(keys, 28)
                ok = fail.called and bool(snow_gaps(m1)) and all((ingest.DATA / "snow" / x / k(12) / "o.bin").exists() for x in keys)
                _, m2, b = one_pass(keys, 28.25)
                ok &= not snow_gaps(m2) and not any(b.values())
                with mock.patch.object(snow, "build", wraps=snow.build) as again:
                    one_pass(keys, 28.5)
                res.append(("a failed snow build is made up for on the next pass, once, and keeps its old tiles",
                            ok and not again.called and not wrong()))

            # A damaged manifest.json, then no manifest at all: hours upstream no longer has must not go.
            def files(kind="wind"):
                return files_of(kind, key)

            with data("lost", first) as up:
                _, m0, _ = one_pass([key], 16)
                up.runs.clear()
                (ingest.DATA / "manifest.json").write_bytes(b'{"models": {"hr')
                _, m1, _ = one_pass([key], 16.25)
                res.append(("a damaged manifest.json is replaced from its .gz",
                            m1["models"].get(key, {}).get("hours") == m0["models"][key]["hours"] and not wrong()))
                before = files()
                for name in ("manifest.json", "manifest.json.gz"):
                    (ingest.DATA / name).unlink()
                up.runs.add(k(24))
                one_pass([key], 28)
                kept = before <= files() and len(before) > 24
                one_pass([key], week + 10)
                res.append(("without a manifest the stored hours stay until they are too old",
                            kept and files() and min(files()) == k(10)))
                with mock.patch.object(ingest, "NO_GUST", {key}):
                    one_pass([key], week + 10.25)
                res.append(("gusts that are switched off are deleted", not files("gust") and bool(files()) and not wrong()))

    return res
