"""Behavioural checks on the quota ledger: the cap holds across processes and two 429s in a row stop everything.
Run: python -m unittest research/test_quota.py  (from the repo root, or `python -m unittest` in research/)."""
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from common import Ledger, QuotaStop   # noqa: E402


class LedgerTest(unittest.TestCase):
    def setUp(self):
        self.p = Path(tempfile.mkdtemp()) / "l.sqlite"

    def test_cap_is_persisted(self):
        a = Ledger(self.p); a.log(200, 3900, "x")
        b = Ledger(self.p)   # another process / a restart
        with self.assertRaises(QuotaStop):
            b.check(150)
        b.check(100)

    def test_two_429_in_a_row_stop_until_cleared(self):
        a = Ledger(self.p); a.log(429, 1, "x"); a.check(1)
        a.log(200, 1, "y"); a.log(429, 1, "x"); a.check(1)   # not consecutive
        a.log(429, 1, "x")
        with self.assertRaises(QuotaStop):
            Ledger(self.p).check(1)
        a.clear_429(); a.check(1)

    def test_header_is_charged_and_formula_kept(self):
        a = Ledger(self.p); a.log(200, 80.0, "x", header=80.0, formula=200.0)
        self.assertEqual(a.used(), 80.0); self.assertEqual(a.used_formula(), 200.0)

    def test_expected_matches_published_rule(self):
        self.assertAlmostEqual(Ledger.expected(50, 56, 4), 80.0)   # header seen: 79.99996
        self.assertEqual(Ledger.expected(2, 14, 2), 2.0)           # header seen: 2.0 (minimum 1 per location)

    def test_formula(self):
        self.assertEqual(Ledger.formula(50, 56, 8), 200)
        self.assertEqual(Ledger.formula(10, 3, 12), 12)


if __name__ == "__main__":
    unittest.main()
