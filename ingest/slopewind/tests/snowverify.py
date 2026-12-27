"""The snow scoreboard, end to end against a stand-in world."""

from __future__ import annotations

import json
import time
from contextlib import closing
from datetime import date, datetime, timedelta, timezone

import numpy as np

from .. import snowverify as SV
from ..snowverify import (ASWS, MAX_ATTEMPTS, RATIO_MIN_PILLOWS, Http, backed_off, block, connect, coverage, daily, in_season,
                          metrics, note_failure, parse_pillow_csv, publish, quartiles, region, score, update)

GROUP = "snowverify: "


class _World:
    """Stand-in for BC's pillow files, the station list and Open-Meteo, for selfcheck and for end-to-end runs offline.
    Everything is a function of the date, so any sequence of runs can be compared with a one-go fetch."""

    def __init__(self, n: int = 24, origin: date = date(2024, 1, 1)):
        self.ids = [f"1A{i:02d}P" for i in range(n)]
        self.origin, self.requests = origin, 0
        self.until = date(2025, 10, 1)          # last day the current-season file has
        self.now = 0.0                          # Open-Meteo has issued hours up to this epoch second
        self.drop: set = set()                  # pillows missing from SW.csv
        self.header_only = self.null = False
        self.fail = ""
        self.fail_if = None                     # optional: fail the requests whose query this accepts
        self.ends: list = []
        self._swe: dict = {}

    def at(self, day: date) -> None:
        self.until, self.now = day, datetime(day.year, day.month, day.day, 23, tzinfo=timezone.utc).timestamp()

    def swe(self, i: int, d: date) -> float:
        if i not in self._swe:
            v, out, day = 200.0, [], self.origin
            while day <= date(2027, 1, 1):
                v += (day.toordinal() * 7 + i * 3) % 11 - 3
                out.append(v)
                day += timedelta(days=1)
            self._swe[i] = out
        return self._swe[i][(d - self.origin).days]

    def csv(self, f: str) -> str:
        cols = [(i, x) for i, x in enumerate(self.ids) if not (f == "SW.csv" and x in self.drop)]
        out = ["DATE(UTC)," + ",".join(f"{x} Pillow {x}" for _, x in cols)]
        if f == "SW.csv" and self.header_only:
            return out[0] + "\n"
        d, last = (self.origin, date(2025, 9, 30)) if f != "SW.csv" else (date(2025, 10, 1), self.until)
        while d <= last:
            out.append(f"{d} 00:00," + "," * (len(cols) - 1))
            out.append(f"{d} 16:00," + ",".join(f"{self.swe(i, d):.0f}" for i, _ in cols))
            d += timedelta(days=1)
        return "\n".join(out) + "\n"

    def _refuse(self, url: str, code: int):
        """Raise what Http raises for this status: the real Http, on a urlopen that answers it (no waiting)."""
        import urllib.error
        import urllib.request
        from email.message import Message
        from unittest import mock

        def urlopen(req, timeout):
            raise urllib.error.HTTPError(req.full_url, code, "refused", Message(), None)

        with mock.patch.object(urllib.request, "urlopen", urlopen), mock.patch.object(time, "sleep"):
            Http().get(url)

    def get(self, url, *a, **k):
        from urllib.parse import parse_qs, urlparse
        if url.startswith(ASWS):
            return self.csv(url.rsplit("/", 1)[1]).encode()
        if url.startswith("https://openmaps"):
            return json.dumps({"features": [{"properties": {"LOCATION_ID": x, "ELEVATION": 1500},
                                             "geometry": {"coordinates": [-120.0, 49.0 + i * 0.1]}} for i, x in enumerate(self.ids)]}).encode()
        self.requests += 1
        if self.fail:
            self._refuse(url, int(self.fail))
        q = {k_: v[0] for k_, v in parse_qs(urlparse(url).query).items()}
        self.ends.append(q["end_date"])
        if self.fail_if and self.fail_if(q):
            self._refuse(url, 500)
        t0 = int(datetime.fromisoformat(q["start_date"]).replace(tzinfo=timezone.utc).timestamp())
        t1 = int(datetime.fromisoformat(q["end_date"]).replace(tzinfo=timezone.utc).timestamp()) + 86400
        ts = list(range(t0, t1, 3600))
        ok = [t <= self.now and not self.null for t in ts]
        locs = []
        for lat in q["latitude"].split(","):
            f = float(lat)
            locs.append({"hourly": {"time": ts, "precipitation": [((t // 3600) % 7) * 0.3 + f / 50 if o else None for t, o in zip(ts, ok)],
                                    "temperature_2m": [-4.0 - (t // 3600) % 5 if o else None for t, o in zip(ts, ok)],
                                    "relative_humidity_2m": [80.0 if o else None for o in ok]}})
        return json.dumps(locs).encode()


def _step(w: "_World", day: date, **kw) -> dict:
    """One run of the daily step on `day` (the provider has issued everything up to 23:00 that day)."""
    flags = {k: kw.pop(k) for k in ("drop", "header_only", "null", "fail") if k in kw}
    w.at(day)
    w.drop, w.header_only, w.null, w.fail = flags.get("drop", w.drop), flags.get("header_only", False), flags.get("null", False), flags.get("fail", "")
    return update(http=w, pause=0, today=day, **kw)


def _tables(c, skip: str = "") -> tuple:
    return (sorted(c.execute("SELECT model, stn, day, pr, snw, t, n FROM fc WHERE stn != ?", (skip,))),
            sorted(c.execute("SELECT * FROM pillow WHERE stn != ?", (skip,))))


def sequence(td, messy: bool = True) -> tuple:
    """Run the whole life of the step offline: first loop, a capped backfill, a header-only pillow file, all-null and
    failing Open-Meteo days, a pillow dropping out of SW.csv, and several daily runs (messy), or the same final state
    in one go. Returns the fc and pillow tables (without the pillow that dropped out) and the last run's report."""
    from pathlib import Path
    g = vars(SV)
    saved = {k: g[k] for k in ("DB", "OUT", "STATE")}
    tag = "messy" if messy else "clean"
    g["DB"], g["OUT"], g["STATE"] = Path(td) / f"{tag}.sqlite", Path(td) / f"{tag}.json", Path(td) / f"{tag}-state.json"
    try:
        w, bf, dr = _World(), (date(2024, 11, 1), date(2024, 12, 10)), {"1A03P"}
        notes: dict = {}
        if messy:
            _step(w, date(2025, 12, 1))                                           # first loop
            r = _step(w, date(2025, 12, 2), backfill=bf, cap=60)                  # a backfill that the cap interrupts
            notes["capped"] = r["forecast"]["capped"]
            with closing(connect()) as c:
                notes["pending"] = c.execute("SELECT count(*) FROM kv WHERE k = 'backfill'").fetchone()[0]
                n0 = c.execute("SELECT count(*) FROM stn").fetchone()[0]
            r = _step(w, date(2025, 12, 3), header_only=True, cap=0)                   # SW.csv with only a header
            notes["pillow_error"] = "pillow_error" in r
            with closing(connect()) as c:
                notes["stn_kept"] = c.execute("SELECT count(*) FROM stn").fetchone()[0] == n0
                notes["pending_kept"] = c.execute("SELECT count(*) FROM kv WHERE k = 'backfill'").fetchone()[0] == 1
            _step(w, date(2025, 12, 4), null=True)                                # ten or more all-null answers, one day
            r = _step(w, date(2025, 12, 5), fail="429")                           # rate limited
            notes["rate_limited"] = r["forecast"]["rate_limited"]
            _step(w, date(2025, 12, 6), drop=dr)                                  # a pillow drops out of SW.csv
            for i in range(7, 13):
                r = _step(w, date(2025, 12, i), drop=dr)
        else:
            r = _step(w, date(2025, 12, 12), backfill=bf, drop=dr)
        with closing(connect()) as c:
            notes["pending_end"] = c.execute("SELECT count(*) FROM kv WHERE k = 'backfill'").fetchone()[0]
            if messy:
                c.execute("DELETE FROM stn WHERE id = '1A03P'")                   # score() must cope with an unknown station
                res = score(c, date(2025, 12, 12))
                notes["unknown_station_ok"] = any(s["id"] == "1A03P" for s in res["stations"])
            t = _tables(c, "1A03P")
            notes["dropped_rows_kept"] = c.execute("SELECT count(*) FROM fc WHERE stn = '1A03P'").fetchone()[0] > 0 if messy else True
        return t, r, notes
    finally:
        g.update(saved)


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks of the parsing, the day window, the resumable fetching, the pillow list and the scoring."""
    import tempfile
    from pathlib import Path
    out = []
    ck = lambda name, cond: out.append((name, bool(cond)))
    rows = parse_pillow_csv("DATE(UTC),1A01P Lake One,2B02P Two\n2026-01-01 00:00,,\n2026-01-01 16:00,5,x\n2026-01-02 16:00,,9\n")
    ck("pillow csv: 16:00 rows, blanks and junk skipped", rows == [("1A01P", "2026-01-01", 5.0), ("2B02P", "2026-01-02", 9.0)])
    t = np.arange(datetime(2026, 1, 1, tzinfo=timezone.utc).timestamp(), datetime(2026, 1, 3, tzinfo=timezone.utc).timestamp(), 3600)
    pr = np.where(np.arange(len(t)) == 16, 4.0, 0.0)          # 16:00 on 1 Jan belongs to 1 Jan; 17:00 to 2 Jan
    pr[17] = 1.0
    d = {x[0]: x for x in daily(t, pr, np.full(len(t), -10.0), np.full(len(t), 80.0))}
    ck("24 h window ends at 16:00", d["2026-01-01"][1] == 4.0 and d["2026-01-02"][1] == 1.0)
    ck("cold air is all snow, warm air none", abs(d["2026-01-01"][2] - 4.0) < 1e-6
       and daily(t, pr, np.full(len(t), 8.0), np.full(len(t), 80.0))[0][2] == 0.0)
    rh = np.full(len(t), 80.0)
    rh[20] = np.nan
    ck("a missing humidity makes the hour missing, not dry", daily(t, pr, np.full(len(t), -10.0), rh)[1][4] == 23)
    ck("metrics: perfect forecast", metrics(np.array([0, 3.0] + [12.0] * 12), np.array([0, 3.0] + [12.0] * 12))["csi"] == 1.0)
    thin = metrics(np.array([0, 12.0, 3]), np.array([0, 12.0, 3]))
    ck("metrics: 1 event day gives no hit rate, false alarm or CSI, but still the MAE", thin["hit"] is None and thin["csi"] is None
       and thin["false_alarm"] is None and thin["mae"] == 0.0)
    ck("regions: 2F Okanagan, 1D with the coast, 2A Columbia", [region("2F05P"), region("1D06P"), region("2A01P")]
       == ["okanagan", "coast", "columbia_kootenay"])
    ck("October to April only", in_season("2025-10-01") and in_season("2026-04-30") and not in_season("2025-07-15") and not in_season("2026-05-01"))
    with tempfile.TemporaryDirectory() as td:
        # the whole life of the step, offline: messy sequence must end equal to a one-go fetch
        (a, pa), r, notes = sequence(td, True)
        (b, pb), r2, _ = sequence(td, False)
        ck("capped backfill stays pending, the cap is reported", notes["capped"] and notes["pending"] == 1)
        ck("a header-only pillow file changes nothing (stations and pending backfill kept)", notes["pillow_error"] and notes["stn_kept"] and notes["pending_kept"])
        ck("two 429s in a row stop the run", notes["rate_limited"])
        ck("a pillow that drops out keeps its rows and score() copes without its station", notes["dropped_rows_kept"] and notes["unknown_station_ok"])
        ck("after failures, null answers, a dropped pillow and daily runs the data equals a one-go fetch",
           len(a) > 2000 and a == b and pa == pb and all(x[6] == 24 for x in a))
        ck("the backfill is cleared once every range is stored", notes["pending_end"] == 0)
        # days given up on after four null days are missing, not stored; --backfill resets and recovers them
        g = vars(SV)
        saved = {k: g[k] for k in ("DB", "OUT", "STATE")}
        g["DB"], g["OUT"], g["STATE"] = Path(td) / "n.sqlite", Path(td) / "n.json", Path(td) / "n-state.json"
        try:
            w = _World()
            for i in range(1, 5):
                _step(w, date(2025, 12, i), null=True)
            _step(w, date(2025, 12, 5))
            with closing(connect()) as c:
                old = c.execute("SELECT count(*) FROM fc WHERE day = '2025-11-20'").fetchone()[0]
                cov = coverage(c, date(2025, 12, 5))
                gave = c.execute("SELECT count(*) FROM attempts WHERE n >= ?", (MAX_ATTEMPTS,)).fetchone()[0]
            ck("four null days: given up on, counted as missing in coverage, never stored", old == 0 and gave > 0 and cov[0]["given_up"] > 0
               and all(v < cov[0]["expected_days"] for v in cov[0]["days_present"].values()))
            _step(w, date(2025, 12, 6), backfill=(date(2025, 10, 1), date(2025, 12, 4)))
            with closing(connect()) as c:
                got = [r for r in _tables(c, "1A03P")[0] if "2025-10-01" <= r[2] <= "2025-12-04"]
            ck("--backfill resets the attempts and recovers them (equal to a clean fetch)",
               len(got) > 500 and got == [r for r in b if "2025-10-01" <= r[2] <= "2025-12-04"])
        finally:
            g.update(saved)
        # scoring: eligibility per winter, the cold rule, October-April
        c = connect(Path(td) / "s.sqlite")
        days = [date(2025, 10, 1) + timedelta(i) for i in range(92)]                 # 1 Oct to 31 Dec
        c.executemany("INSERT INTO stn VALUES (?,?,?,?,?)", [(f"1A0{i}P", "x", 50.0, -120.0, 1500.0) for i in range(4)])
        c.executemany("INSERT INTO pillow VALUES (?,?,?)", [(f"1A0{i}P", str(d), 100.0 + j) for i in range(4) for j, d in enumerate([date(2025, 9, 30)] + days)]
                      + [(f"1A0{i}P", "2025-07-15", 1.0) for i in range(4)] + [(f"1A0{i}P", "2025-07-14", 0.0) for i in range(4)])
        fc = lambda m, ds, t: [(m, f"1A0{i}P", str(d), 0.0, 1.0, t(d), 24) for i in range(4) for d in ds]
        rows = fc("hrdps", days, lambda d: -5.0) + [("hrdps", f"1A0{i}P", "2025-07-15", 0, 1.0, -5.0, 24) for i in range(4)]
        rows += fc("rdps", days[:10], lambda d: -5.0) + fc("gdps", days[:10], lambda d: -5.0) + fc("ecmwf", days[:10], lambda d: -5.0)
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", rows)
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", [("hrdps", f"1A0{i}P", "2025-10-01", 0, 0, -5, 24) for i in range(0)])
        TODAY = date(2026, 1, 2)                                                      # days expected so far: to 31 Dec
        r1 = score(c, TODAY)
        w = r1["winters"][0]
        ck("HRDPS complete, the others at 10 days: only HRDPS is compared, the rest listed with their days",
           w["eligible"] == ["hrdps"] and {x["model"]: x["days_present"] for x in w["excluded"]} == {"rdps": 10, "gdps": 10, "ecmwf": 10}
           and w["partial"] and list(r1["models"]) == ["hrdps"] and w["reason"] is None)
        ck("only October to April is scored (the July day is left out)", r1["models"]["hrdps"]["scores"][w["id"]]["regions"]["all"]["days"] == 4 * 92 and w["scored_days"] == 4 * 92)
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", fc("ecmwf", days[10:], lambda d: 2.0 if d.day % 10 == 0 else -5.0))
        r2_ = score(c, TODAY)
        w2 = r2_["winters"][0]
        warm = sum(1 for d in days[10:] if d.day % 10 == 0)
        ck("a day counts only when every compared model calls it cold",
           w2["eligible"] == ["hrdps", "ecmwf"] and w2["scored_days"] == 4 * (92 - warm) and abs(w2["cold_filter"]["dropped_days"] - warm / 92) < 1e-3
           and r2_["models"]["hrdps"]["scores"][w2["id"]]["regions"]["all"]["days"] == 4 * (92 - warm))
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", [("hrdps", "1A00P", str(date(2024, 10, 1) + timedelta(i)), 0, 1.0, -5.0, 24) for i in range(3)])
        c.executemany("INSERT INTO pillow VALUES (?,?,?)", [("1A00P", str(date(2024, 9, 30) + timedelta(i)), 100.0 + i) for i in range(4)])
        r3 = score(c, TODAY)
        ck("a winter no model covers is listed with the reason it has no scores", r3["winters"][0]["id"] == "2024-25" and r3["winters"][0]["reason"]
           and r3["winters"][1]["reason"] is None)
        r4 = score(c, date(2026, 1, 20))
        w4 = r4["winters"][1]
        ck("expected days run to today minus the lag, not to the last stored day: a stalled feed is partial, with the stall named",
           w4["expected_days"] == (date(2026, 1, 18) - date(2025, 10, 1)).days + 1 and w4["partial"]
           and {x["what"] for x in r4["freshness"]["stalled"]} == {"pillows", "hrdps", "rdps", "gdps", "ecmwf"}
           and next(x for x in r4["freshness"]["stalled"] if x["what"] == "hrdps")["since"] == "2025-12-31"
           and r4["freshness"]["expected_to"] == "2026-01-18" and {x["what"] for x in score(c, TODAY)["freshness"]["stalled"]} == {"rdps", "gdps"})
        c.close()
        _checks_thin(ck)
        _checks_eligibility(ck, td)
        _checks_order_and_failures(ck, td)
    return out


def _checks_thin(ck) -> None:
    rng = np.random.default_rng(1)
    ck("quartiles: 9 values give a count and no median, 10 give one",
       quartiles(range(9), RATIO_MIN_PILLOWS) == {"n": 9, "median": None, "q1": None, "q3": None}
       and quartiles(range(10), RATIO_MIN_PILLOWS)["median"] == 4.5 and quartiles([]) == {"n": 0})
    one = {"stn": np.array(["1A01P"] * 60), "day": np.array([str(date(2025, 11, 1) + timedelta(i)) for i in range(60)]),
           "m": rng.uniform(0, 12, 60), "net": rng.uniform(0, 12, 60)}
    b = block(one)
    ck("one pillow: the season ratio is null with its count, the region row has counts only",
       b["season_ratio"] == {"n": 1, "median": None, "q1": None, "q3": None} and b["regions"]["all"] == {"stations": 1, "days": 60, "thin": True}
       and b["regions"]["fraser_interior"]["thin"])
    many = {k: np.concatenate([v] * 10) for k, v in one.items()}
    many["stn"] = np.array([f"1A{i:02d}P" for i in range(10) for _ in range(60)])
    b = block(many)
    ck("ten pillows and 600 station-days: the ratio and the region metrics are published",
       b["season_ratio"]["n"] == 10 and b["season_ratio"]["median"] is not None and "bias" in b["regions"]["all"]
       and "thin" not in b["regions"]["all"])


def _checks_eligibility(ck, td) -> None:
    from pathlib import Path
    c = connect(Path(td) / "e.sqlite")
    days = [date(2025, 10, 1) + timedelta(i) for i in range(30)]
    c.executemany("INSERT INTO stn VALUES (?,?,?,?,?)", [(f"1A{i:02d}P", "x", 50.0, -120.0, 1500.0) for i in range(10)])
    c.executemany("INSERT INTO pillow VALUES (?,?,?)", [(f"1A{i:02d}P", str(d), 100.0 + j) for i in range(10) for j, d in enumerate([date(2025, 9, 30)] + days)])
    for m, n in (("hrdps", 10), ("rdps", 9), ("gdps", 6), ("ecmwf", 3)):
        c.executemany("INSERT INTO fc VALUES (?,?,?,?,?,?,?)", [(m, f"1A{i:02d}P", str(d), 0.0, 1.0, -5.0, 24) for i in range(n) for d in days])
    w = score(c, date(2025, 11, 2))["winters"][0]
    ck("a model at 6 or 3 of 10 pillows is not compared and stores no day; 9 of 10 is",
       w["eligible"] == ["hrdps", "rdps"] and {x["model"]: x["pillows"] for x in w["excluded"]} == {"gdps": 6, "ecmwf": 3}
       and w["pillows"] == 10 and w["days_present"].get("gdps", 0) == 0 and w["days_present"].get("ecmwf", 0) == 0)
    # uneven: 10 pillows for the first 10 days, then 6 (60%): no day after the tenth counts as covered
    c.executemany("INSERT OR REPLACE INTO fc VALUES (?,?,?,?,?,?,?)", [("gdps", f"1A{i:02d}P", str(d), 0.0, 1.0, -5.0, 24) for i in range(10) for d in days[:10]])
    w = score(c, date(2025, 11, 2))["winters"][0]
    ck("the 80% rules are one: a model with all pillows for 10 days and 6 of 10 after that has 10 of 30 days, so it is left out",
       w["days_present"]["gdps"] == 10 and w["pillows_present"]["gdps"] == 10 and "gdps" not in w["eligible"])
    c.close()


class _scratch:
    """Point DB, OUT and STATE at fresh files in td for a with-block."""

    def __init__(self, td, name):
        from pathlib import Path
        self.new = {"DB": Path(td) / f"{name}.sqlite", "OUT": Path(td) / f"{name}.json", "STATE": Path(td) / f"{name}-state.json"}

    def __enter__(self):
        self.g = vars(SV)
        self.saved = {k: self.g[k] for k in self.new}
        self.g.update(self.new)
        return self

    def __exit__(self, *a):
        self.g.update(self.saved)


def _checks_order_and_failures(ck, td) -> None:
    import sqlite3 as sq
    bf = (date(2024, 11, 1), date(2024, 12, 10))
    # 2: the season's last days come before a queued backfill, whatever the cap leaves
    with _scratch(td, "order"):
        w = _World()
        r = _step(w, date(2025, 12, 12), backfill=bf, cap=110)
        with closing(connect()) as c:
            d0, d1 = c.execute("SELECT min(day), max(day) FROM fc").fetchone()
            nfc = c.execute("SELECT count(*) FROM fc").fetchone()[0]
        ck("a queued backfill does not starve this season's last days: the cap runs out after the last 14 days, none of the backfill is fetched",
           r["forecast"]["capped"] and d0 == "2025-11-29" and d1 == "2025-12-12" and nfc > 1000)
        _step(w, date(2025, 12, 13), cap=110)
        with closing(connect()) as c:
            ck("the next day tops up the new day first, again before the older season and the backfill",
               c.execute("SELECT max(day) FROM fc").fetchone()[0] == "2025-12-13" and c.execute("SELECT min(day) FROM fc").fetchone()[0] == "2025-11-29")
    # 5: an HTTP error that always comes back is retried less and less, and never costs a day
    with _scratch(td, "fail"):
        w = _World()
        per = []
        for day in range(1, 11):
            n0 = w.requests
            _step(w, date(2025, 12, day), fail="500", cap=10000)
            first = w.requests - n0
            n1 = w.requests
            _step(w, date(2025, 12, day), fail="500", cap=10000)
            per.append((first, w.requests - n1))
        with closing(connect()) as c:
            att = c.execute("SELECT count(*) FROM attempts").fetchone()[0]
            nfc = c.execute("SELECT count(*) FROM fc").fetchone()[0]
        ck("an always-failing batch is asked once a day for 3 days, then every 2, 4 and 7 days, never twice in a day",
           [x > 0 for x, _ in per] == [True, True, True, True, False, True, False, False, False, True] and all(y == 0 for _, y in per))
        ck("failed answers are not attempts: no day is given up on, nothing is stored", att == 0 and nfc == 0)
    # ... and a short outage loses nothing: the data equals a clean run
    with _scratch(td, "outage"):
        w = _World()
        _step(w, date(2025, 12, 1), fail="503")
        _step(w, date(2025, 12, 2), fail="503")
        _step(w, date(2025, 12, 3))
        with closing(connect()) as c:
            a = _tables(c)
            att = c.execute("SELECT count(*) FROM attempts WHERE n >= ?", (MAX_ATTEMPTS,)).fetchone()[0]
    with _scratch(td, "outage-clean"):
        _step(_World(), date(2025, 12, 3))
        with closing(connect()) as c:
            b = _tables(c)
    ck("a two-day outage costs nothing: the next run fetches everything, equal to a clean run, no day given up", len(a[0]) > 1000 and a == b and att == 0)
    # 2: failures are kept per batch and month; other months' successes don't reset them; a shifted batch starts afresh
    with _scratch(td, "months"):
        with closing(connect()) as c:
            t = date(2025, 12, 1)
            for _ in range(2):
                note_failure(c, "hrdps", "A..B/10", "2025-10", date(2025, 11, 30) if _ == 0 else t)
            ck("failures are per model, batch and month: October backed off, November and another batch are not",
               backed_off(c, "hrdps", "A..B/10", "2025-10", t) and not backed_off(c, "hrdps", "A..B/10", "2025-11", t)
               and not backed_off(c, "hrdps", "A..C/10", "2025-10", t) and not backed_off(c, "rdps", "A..B/10", "2025-10", t))
            note_failure(c, "hrdps", "OLD..Z/10", "2025-10", date(2024, 1, 1))
            note_failure(c, "hrdps", "X..Y/10", "2025-10", t)                  # a later failure drops the stale row
            ck("stale counts are pruned", c.execute("SELECT count(*) FROM fails WHERE last < '2025-01-01'").fetchone()[0] == 0)
    with _scratch(td, "month-e2e"):
        w = _World()
        w.fail_if = lambda q: q["end_date"] < "2025-11-01"                 # October always errors, November and December answer
        per = []
        for day in range(1, 7):
            n0 = len(w.ends)
            _step(w, date(2025, 12, day), cap=10000)
            per.append(sum(1 for e in w.ends[n0:] if e == "2025-10-31"))
        with closing(connect()) as c:
            nov = c.execute("SELECT count(*) FROM fc WHERE day BETWEEN '2025-11-01' AND '2025-11-17'").fetchone()[0]
        ck("an always-failing October is backed off although the same batches succeed for November: tried on days 1-4 and 6, not 5",
           [x > 0 for x in per] == [True, True, True, True, False, True] and nov > 1000)
    # an existing snow.sqlite (schema as on main, pending backfill, no fails table) opens and carries on
    with _scratch(td, "old"):
        old = sq.connect(SV.DB)
        old.executescript("""
        CREATE TABLE stn(id TEXT PRIMARY KEY, name TEXT, lat REAL, lng REAL, elev REAL);
        CREATE TABLE pillow(stn TEXT, day TEXT, swe REAL, PRIMARY KEY(stn, day));
        CREATE TABLE fc(model TEXT, stn TEXT, day TEXT, pr REAL, snw REAL, t REAL, n INTEGER, PRIMARY KEY(model, stn, day));
        CREATE TABLE budget(day TEXT PRIMARY KEY, used REAL);
        CREATE TABLE attempts(model TEXT, stn TEXT, day TEXT, n INTEGER, last TEXT, PRIMARY KEY(model, stn, day));
        CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT);
        INSERT INTO kv VALUES ('backfill', '2024-11-01,2024-12-10');
        INSERT INTO fc VALUES ('hrdps', '9Z99P', '2025-11-30', 1.0, 1.0, -5.0, 24);
        INSERT INTO attempts VALUES ('hrdps', '9Z99P', '2025-10-05', 2, '2025-12-01');
        INSERT INTO budget VALUES ('2025-12-12', 5.0);""")
        old.commit()
        old.close()
        w = _World()
        r = _step(w, date(2025, 12, 12), cap=110)
        with closing(connect()) as c:
            kept = (c.execute("SELECT count(*) FROM fc WHERE stn = '9Z99P'").fetchone()[0] == 1 and
                    c.execute("SELECT n FROM attempts WHERE stn = '9Z99P'").fetchone()[0] == 2 and
                    c.execute("SELECT v FROM kv WHERE k = 'backfill'").fetchone() is not None)
            ck("an old snow.sqlite (no fails table, pending backfill) opens, keeps its rows and goes on",
               kept and c.execute("SELECT count(*) FROM fails").fetchone()[0] == 0 and r["forecast"]["requests"] > 0)
    # 6: nothing stored at all publishes a file the page can say so from
    with _scratch(td, "empty"):
        with closing(connect()) as c:
            res = publish(c, date(2025, 12, 12))
        ck("with no forecasts stored the file has no winters, no window and a stall note", res["winters"] == [] and res["window"] == {"first": None, "last": None}
           and res["models"] == {} and res["freshness"]["stalled"])
