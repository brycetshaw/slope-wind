"""What calibration reads, and when it runs again."""

from __future__ import annotations

from contextlib import closing


from ._fakes import _Clock, _Killed

GROUP = "calib: "


def selfcheck() -> list[tuple[str, bool]]:
    """Offline: the gap fit reads only the rows it can pair; a calibration that is killed waits an hour before the
    next try; and one publish reads the hourly pairs once, with the same pairs.json as a read of its own."""
    import json
    import sqlite3
    import tempfile
    import time
    from pathlib import Path
    from unittest import mock

    from .. import axis, calib, verify

    res = []
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        (root / "gap").mkdir()
        (root / "gap" / "sites.json").write_text(json.dumps({"sites": {
            "st:v": {"kind": "valley", "chan": "yes"}, "st:r": {"kind": "ridge"}, "st:o": {"kind": "pass", "chan": "open"}}}))
        db = sqlite3.connect(":memory:")
        db.execute("CREATE TABLE gap(model TEXT, t INTEGER, station TEXT, dp REAL, dpf REAL)")
        db.executemany("INSERT INTO gap VALUES ('m', ?, ?, 2.0, 3.0)", [(t, s) for t in (3600, 7200, 10800) for s in "vro"])
        read = []

        class Seen:
            def execute(self, sql, args):
                got = db.execute(sql, args).fetchall()
                read.extend(got)
                return got

        rows = [("m", s, t, 0, 3.0, 4.0, 3.0, 4.0, None, 20.0, None, 270.0) for s in "vro" for t in (7200, 10800)]
        with mock.patch.object(calib, "DATA", root):
            a = calib._gap_rows(rows, Seen())
        db.close()
        res.append(("the gap fit reads only the channelled stations, from the oldest model row on",
                    sorted((r[0], r[1]) for r in read) == [(7200, "v"), (10800, "v")] and list(a["st"]) == ["v", "v"]
                    and list(a["dp"]) == [2.0, 2.0]))

    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        clock = _Clock()
        clock.now = time.time() // 3600 * 3600
        state = root / "state" / "calib.json"
        state.parent.mkdir()
        with mock.patch.object(calib, "DATA", root), mock.patch.object(calib, "STATE", state), \
                mock.patch.object(calib, "time", clock), mock.patch.object(verify, "DATA", root), \
                mock.patch.object(verify, "DB", root / "v.sqlite"), mock.patch.object(calib, "station_tpi", lambda meta: {}), \
                mock.patch.object(axis, "axes", lambda pts: {}), mock.patch.object(axis, "publish", lambda *a: None):
            with closing(verify.connect()) as c, c:
                c.execute("INSERT INTO station(id, name, lat, lng, elev, network) VALUES ('a', 'A', 51, -115, 2000, 'n')")
                for h in [*range(1, 49), *range(24 * 35, 24 * 35 + 48)]:  # the last two days, and two beyond the pairs' window
                    t = int(clock.now) - 3600 * h
                    c.execute("INSERT INTO obs(station, t, spd, gust, dir) VALUES ('a', ?, ?, 40, 270)", (t, 10.0 + h % 9))
                    c.execute("INSERT INTO fc_arch(model, t, station, u10, v10, u7, v7) VALUES ('m', ?, 'a', 3, 1, 9, 2)", (t,))

            def attempt() -> str:
                try:
                    return "not due" if calib.publish() is None else "done"
                except _Killed:
                    return "killed"

            with mock.patch.object(calib, "calibrate", side_effect=_Killed):
                got = [attempt()]
                for wait in (60, 3000, 600):
                    clock.now += wait
                    got.append(attempt())
                res.append(("a killed calibration is not started again for an hour",
                            got == ["killed", "not due", "not due", "killed"]))
                state.write_text('{"last": 0}')
                res.append(('a hand-written {"last": 0} forces a run', attempt() == "killed"))
            state.write_text('{"last": 0}')
            with mock.patch.object(verify, "hourly_pairs", wraps=verify.hourly_pairs) as hp:
                first = attempt()
                n = hp.call_count
            out = json.loads((root / "verify" / "pairs.json").read_text())
            alone = json.loads(json.dumps(calib.export_pairs()))
            res.append(("one publish reads the hourly pairs once", first == "done" and n == 1))
            res.append(("pairs.json from that read equals one from a read of its own, its 30 days only",
                        {**out, "generated": 0} == {**alone, "generated": 0} and len(out["obs"]["a"]["h"]) == 48))
            clock.now += calib.EVERY_H * 3600 - 60
            early = attempt()
            clock.now += 120
            res.append((f"a finished calibration is next due after {calib.EVERY_H:g} h", early == "not due" and attempt() == "done"))
    return res
