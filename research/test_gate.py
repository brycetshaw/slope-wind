"""B3 gate: synthetic data with known answers, and one forced failure per condition.
Run: python -m unittest test_gate   (from research/)."""
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
import gate   # noqa: E402
import score  # noqa: E402

W1, W2 = gate.WINTERS


def tables(seed=0, n=160, nblk=40, gain=(-0.12, -0.12), spread=0.04, mod=None):
    """info + E per direction. Station i: blk, tree500, elev, open; no ~ 10; gis = no*(1+gain+noise); fit = no*1.1."""
    r = np.random.RandomState(seed)
    info = pd.DataFrame({"blk": [f"b{i % nblk}" for i in range(n)], "tree500": r.uniform(0, 1, n), "elev": r.uniform(100, 2800, n),
                         "open": r.uniform(0, 1, n) < 0.5, "both": True}, index=[f"s{i}" for i in range(n)])
    E = {}
    for w, g in zip((W1, W2), gain):
        no = r.uniform(8, 14, n)
        E[w] = pd.DataFrame({"no": no, "gis": no * (1 + g + r.normal(0, spread, n)), "fit": no * 1.1, "nwindy": 500.0}, index=info.index)
    short = {w: pd.DataFrame({"fit": E[w].fit, "gis": E[w].gis * 0.95}) for w in E}
    if mod:
        info, E, short = mod(info, E, short)
    return info, E, short


def verdict(**kw):
    info, E, short = tables(**kw.pop("t", {}), **{}) if False else kw.pop("tbl")
    lines = []
    ok, fails = gate.decide(E, info, short, out=lines.append)
    return ok, fails, lines


class DecideTest(unittest.TestCase):
    def run_case(self, **t):
        mod = t.pop("short_override", None)
        info, E, short = tables(**t)
        if mod == "none":
            short = None
        elif mod == "worse":
            short = {w: pd.DataFrame({"fit": E[w].fit, "gis": E[w].fit * 1.02}) for w in E}
        lines = []
        ok, fails = gate.decide(E, info, short, out=lines.append)
        return ok, fails, "\n".join(lines)

    def test_clean_pass(self):
        ok, fails, txt = self.run_case()
        self.assertTrue(ok, fails)
        self.assertIn("1500-2200 m", txt)   # on its own line
        self.assertIn("sensitivity", txt)

    def test_fail_1_one_direction_interval_not_below_zero(self):
        ok, fails, _ = self.run_case(gain=(-0.20, 0.0))
        self.assertFalse(ok); self.assertTrue(any(f.startswith("1:") for f in fails))

    def test_fail_1_average_below_five_percent_although_both_intervals_below_zero(self):
        ok, fails, _ = self.run_case(gain=(-0.06, -0.02), spread=0.01)
        self.assertEqual(fails, ["1: average of the two directions is not 5 % lower"])

    def test_fail_2_open_stations_worse(self):
        def mod(info, E, short):
            for w in E:
                E[w].loc[info.open, "gis"] = E[w].loc[info.open, "no"] * 1.03
            return info, E, short
        info, E, short = tables(gain=(-0.30, -0.30), mod=mod)
        ok, fails = gate.decide(E, info, short, out=lambda *_: None)
        self.assertEqual([f[:2] for f in fails], ["2:", "2:"])

    def test_fail_3_forest_class_clearly_worse(self):
        def mod(info, E, short):
            f = info.tree500 > 0.6
            for w in E:
                E[w].loc[f, "gis"] = E[w].loc[f, "no"] * 1.15
            return info, E, short
        info, E, short = tables(gain=(-0.30, -0.30), mod=mod)
        ok, fails = gate.decide(E, info, short, out=lambda *_: None)
        self.assertTrue(fails and all(f.startswith("3: trees > 60 %") for f in fails), fails)

    def test_fail_3b_one_elevation_band_clearly_worse(self):
        def mod(info, E, short):
            f = (info.elev > 1500) & (info.elev <= 2200)
            for w in E:
                E[w].loc[f, "gis"] = E[w].loc[f, "no"] * 1.15
            return info, E, short
        info, E, short = tables(gain=(-0.30, -0.30), mod=mod)
        ok, fails = gate.decide(E, info, short, out=lambda *_: None)
        self.assertTrue(fails and all(f.startswith("3b: elevation 1500-2200 m") for f in fails), fails)

    def test_fail_4_missing_or_failed_short_lead(self):
        ok, fails, _ = self.run_case(short_override="none")
        self.assertEqual(fails, ["4: short-lead check missing"]); self.assertFalse(ok)
        ok, fails, _ = self.run_case(short_override="worse")
        self.assertFalse(ok); self.assertTrue(all(f.startswith("4:") for f in fails))

    def test_main_result_uses_stations_in_both_winters_only(self):
        def mod(info, E, short):   # the gain sits only in stations present in one winter: all-stations look great, main result must fail
            only = np.arange(len(info)) % 2 == 0
            info["both"] = ~only
            for w in E:
                E[w].loc[only, "gis"] = E[w].loc[only, "no"] * 0.7
                E[w].loc[~only, "gis"] = E[w].loc[~only, "no"] * 1.0
            return info, E, short
        info, E, short = tables(mod=mod, spread=0.01)
        ok, fails = gate.decide(E, info, short, out=lambda *_: None)
        self.assertTrue(any(f.startswith("1:") for f in fails), fails)

    def test_24_hour_minimum_is_a_sensitivity_only(self):
        def mod(info, E, short):
            for w in E:
                E[w].loc[E[w].index[:10], "nwindy"] = 3.0
                E[w].loc[E[w].index[:10], "gis"] = E[w].loc[E[w].index[:10], "no"] * 1.5   # bad, but few windy hours: still votes
            return info, E, short
        info, E, short = tables(mod=mod, gain=(-0.25, -0.25))
        lines = []
        ok, fails = gate.decide(E, info, short, out=lines.append)
        self.assertTrue(ok, fails)   # they vote in the main result
        self.assertTrue(any("sensitivity" in l for l in lines))


class CompletenessTest(unittest.TestCase):
    def setUp(self):
        import om
        self.om = om
        d = Path(tempfile.mkdtemp())
        om.FC_DB = d / "fc.sqlite"
        self.c = om.db()
        for w in gate.WINTERS:
            self.c.executemany("insert into selr values(?,?,?,?,?)", [(w, f"s{i}", 50.0, -120.0, i) for i in range(60)])
        self.c.commit()
        self.pairs = d / "pairs.parquet"
        self.slices = gate.day_ahead_slices()

    def finish(self, skip=0):
        om = self.om
        n = 0
        for sl in self.slices:
            for a, e, st in om.tasks(self.c, sl):
                n += 1
                if n <= skip:
                    continue
                self.c.execute("insert or replace into task values(?,?,?,?,?,?)", (om.name(sl), f"{a}", st[0][0], 1, 1.0, "2026-12-12T10:00:00+00:00"))
        self.c.commit()

    def test_missing_tasks_refuse(self):
        self.finish(skip=3); self.pairs.write_text("x")
        why = gate.completeness(self.slices, self.pairs, self.c)
        self.assertTrue(why and "tasks" in why[0])

    def test_pairs_older_than_downloads_refuse(self):
        self.finish(); self.pairs.write_text("x")
        t = datetime(2026, 12, 11, tzinfo=timezone.utc).timestamp(); os.utime(self.pairs, (t, t))
        why = gate.completeness(self.slices, self.pairs, self.c)
        self.assertTrue(any("older" in w for w in why))

    def test_complete_and_fresh(self):
        self.finish(); self.pairs.write_text("x")
        self.assertEqual(gate.completeness(self.slices, self.pairs, self.c), [])

    def test_four_slices_only(self):
        self.assertEqual(len(self.slices), 4)


class WeightsTest(unittest.TestCase):
    def test_training_weights_use_training_rows_only(self):
        D = score.Data.__new__(score.Data)
        D.train_w = True; D.st = np.array(["a"] * 100 + ["b"] * 10 + ["a"] * 100); D.wt = 1.0 / np.array([200] * 100 + [10] * 10 + [200] * 100)
        tr = np.arange(110)   # a: 100 training rows, b: 10
        w = D.wtr(tr)
        self.assertAlmostEqual(w[0], 1 / 100); self.assertAlmostEqual(w[105], 1 / 10)
        D.train_w = False
        self.assertAlmostEqual(D.wtr(tr)[0], 1 / 200)   # spike reproduction keeps the all-rows weight


# ---- end to end on synthetic pairs: a known site factor that terrain can (or cannot) explain
def synth(learnable: bool, seed=1, n=64, weeks=4):
    r = np.random.RandomState(seed)
    az = np.arange(0, 360, 10)
    rows = []
    st = pd.DataFrame({"station": [f"s{i}" for i in range(n)], "lat": r.uniform(49, 58, n), "lng": r.uniform(-124, -112, n),
                       "elev": r.uniform(300, 2200, n), "tpi600": r.normal(0, 1, n), "tree500": r.uniform(0, 1, n)})
    for wi, (w, t0) in enumerate(zip(gate.WINTERS, (1727740800, 1759276800))):
        z = st.tpi600.values if (learnable or wi == 0) else r.normal(0, 1, n)   # unlearnable: winter 2's factor is unrelated to terrain
        fac = np.exp(0.5 * z)
        T = weeks * 7 * 24
        for i in range(n):
            t = t0 + 3600 * np.arange(T)
            s10 = r.lognormal(np.log(6), 0.45, T); ang = r.uniform(0, 2 * np.pi, T)
            u, v = -s10 * np.sin(ang), -s10 * np.cos(ang)
            obs = s10 * 3.6 * fac[i] * r.lognormal(0, 0.15, T)
            f = pd.DataFrame({"station": st.station[i], "t": t, "spd": obs, "ogust": np.nan, "lat": st.lat[i], "lng": st.lng[i],
                              "elev": st.elev[i], "dem": st.elev[i], "hrdps_u10": u, "hrdps_v10": v, "hrdps_u7": u * 1.3, "hrdps_v7": v * 1.3,
                              "hrdps_gust": s10 * 1.4, "hrdps_t2": -5.0, "hrdps_t7": -12.0, "hrdps_z7": 3000.0, "ground_hrdps": st.elev[i],
                              "open": True, "winter": w, "tree500": st.tree500[i]})
            rows.append(f)
    d = pd.concat(rows, ignore_index=True)
    s = st.set_index("station").loc[d.station]
    for q in (300, 600, 1200, 2500, 5000, 10000, 20000):
        d[f"tpi{q}"] = s.tpi600.values * (1 if q == 600 else 0.2) if q in (300, 600) else r.normal(0, 1, len(d.station.unique())).repeat(len(d) // n)[: len(d)] * 0 + 0.0
        d[f"sd{q}"] = 1.0; d[f"pct{q}"] = 0.5
    d["dzdx"] = 0.0; d["dzdy"] = 0.0
    for l in "nmfx":
        for a in az:
            d[f"hz_{l}_{a}"] = 5.0
    for c_ in (50, 150, 500, 2000):
        d[f"tree{c_}"] = d.tree500; d[f"water{c_}"] = 0.0; d[f"open{c_}"] = 1 - d.tree500
    for k in range(8):
        d[f"tsec{k}"] = d.tree500; d[f"wsec{k}"] = 0.0
    return d


class EndToEndTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.res = {}
        for learnable in (True, False):
            d = synth(learnable)
            D = score.Data(d, ["hrdps"], use_dem=True, train_weights=True)
            E, worse = gate.predictions(D)
            cls.res[learnable] = (gate.decide(E, gate.station_frame(D), None, out=lambda *_: None), E)

    def test_learnable_site_factor_is_found_in_both_directions(self):
        (ok, fails), E = self.res[True]
        self.assertFalse(any(f.startswith("1:") for f in fails), fails)   # only the missing short-lead check may fail
        self.assertIn("4: short-lead check missing", fails)
        for w in E:
            self.assertLess(E[w].gis.mean(), 0.95 * E[w].no.mean())

    def test_unlearnable_second_winter_fails_condition_1(self):
        (ok, fails), E = self.res[False]
        self.assertTrue(any(f.startswith("1:") for f in fails), fails)


if __name__ == "__main__":
    unittest.main()
