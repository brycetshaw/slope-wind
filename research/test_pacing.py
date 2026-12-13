"""Pacing of om.py against a stub server: waits for X-RateLimit-Reset when Remaining < 250 or the header is missing,
and stays under 2,000 charged cost per hour. Nothing touches the network or the real data directory."""
import json
import sqlite3
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import common   # noqa: E402
import om       # noqa: E402


class Clock:
    def __init__(self): self.t = 1_800_000_000.0; self.slept = []
    def now(self): return self.t
    def sleep(self, s): self.slept.append(s); self.t += s


class Stub:
    """Shared bucket of 600 per 60 s window; someone else is also draining it (`other` per call). Cost 80 per call."""
    def __init__(self, clock, other=0, drop_header_at=None):
        self.clock, self.other, self.drop_header_at, self.n, self.rem, self.reset, self.bad = clock, other, drop_header_at, 0, 600, clock.t + 60, 0
        self.on_retry = None
    def get(self, url):
        c = self.clock
        if c.t >= self.reset:
            self.rem, self.reset = 600, c.t + 60
        self.rem -= 80 + self.other; self.n += 1
        if self.rem < 0:
            self.bad += 1
            return 429, b"{}", {}
        h = {"X-RateLimit-Cost": "80", "X-RateLimit-Remaining": str(self.rem), "X-RateLimit-Reset": str(int(self.reset))}
        if self.n == self.drop_header_at:
            h = {"X-RateLimit-Cost": "80"}
        body = json.dumps([{"hourly": {"time": [1, 2], "wind_speed_10m_previous_day1": [1.0, 2.0], "wind_direction_10m_previous_day1": [1.0, 2.0],
                                       "wind_gusts_10m_previous_day1": [1.0, 2.0], "temperature_2m_previous_day1": [1.0, 2.0]}, "elevation": 5}] * 50).encode()
        return 200, body, h


class PacingTest(unittest.TestCase):
    def run_om(self, n_tasks, **kw):
        d = Path(tempfile.mkdtemp())
        common.FC_DB = d / "fc.sqlite"
        clock = Clock(); stub = Stub(clock, **kw)
        L = common.Ledger(d / "fc.sqlite", now=clock.now)
        c = sqlite3.connect(d / "fc.sqlite")
        c.executescript("""create table if not exists fc(kind,model,station,t,ws10,wd10,gust,t2,ws7,wd7,t7,z7,primary key(kind,model,station,t));
            create table if not exists task(slice,chunk,batch,nrows,weight,ts,primary key(slice,chunk,batch));
            create table if not exists ground(kind,model,station,elev,primary key(kind,model,station));""")
        st = [(f"s{i}", 50.0, -120.0) for i in range(50)]
        self.addCleanup(setattr, om, 'tasks', om.tasks); self.addCleanup(setattr, om, 'SLICES', om.SLICES); self.addCleanup(setattr, common, 'FC_DB', common.FC_DB)
        om.tasks = lambda c_, sl: [(date(2025, 10, 1 + k), date(2025, 10, 1 + k), [(f"b{k}{x[0]}", x[1], x[2]) for x in st]) for k in range(n_tasks)]
        om.SLICES = [("hrdps", "prev1", "2025-26", "A")]
        pacer = common.Pacer(L, sleep=clock.sleep, now=clock.now)
        om.run(c, http=stub, pacer=pacer, ledger=L)
        return clock, stub, L

    def test_waits_for_reset_and_no_429_when_bucket_is_shared(self):
        # another user takes 150 per call from the same bucket: without pacing 600/(80+150) would hit 0 after ~2 calls
        clock, stub, L = self.run_om(12, other=150)
        self.assertEqual(stub.bad, 0)
        self.assertTrue(clock.slept, "it must have waited for the window")
        self.assertTrue(all(w >= 1 for w in clock.slept))

    def test_missing_header_waits_a_minute(self):
        clock, stub, L = self.run_om(4, drop_header_at=2)
        self.assertTrue(any(55 <= s <= 125 for s in clock.slept))

    def test_hourly_budget(self):
        clock, stub, L = self.run_om(30)   # 30 x 80 = 2,400 charged: more than one hour's budget, so it must wait
        calls = sorted(_all(L))
        self.assertGreater(clock.t - 1_800_000_000, 0.3 * 3600)
        for t0, _ in calls:   # no hour starting at a call holds more than 2,000
            self.assertLessEqual(sum(w for t, w in calls if t0 <= t < t0 + 3600), 2000 + 1e-6)
        self.assertEqual(stub.bad, 0)


def _all(L):
    from datetime import datetime
    return [(datetime.fromisoformat(ts).timestamp(), w) for ts, w in L.c.execute("select ts,weight from ledger")]


if __name__ == "__main__":
    unittest.main()
