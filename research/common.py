"""Shared paths, a polite HTTP client and the Open-Meteo quota ledger for the research scripts.

Nothing here touches the product (ingest/, web/). Large files live in DATA_DIR, never in Git.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
# large files, never in Git: SW_RESEARCH_DATA, default a sibling folder of the repo checkout (../slope-wind-data)
DATA_DIR = Path(os.environ.get("SW_RESEARCH_DATA", str(REPO.parent / "slope-wind-data")))
DATA_DIR.mkdir(parents=True, exist_ok=True)
UA = "wind-research/0.1 (offline analysis; non-commercial)"
HIST_DB = DATA_DIR / "obs_hist.sqlite"       # station history (all sources)
FC_DB = DATA_DIR / "fc_hist.sqlite"           # Open-Meteo forecast history + quota ledger
GIS_PQ = DATA_DIR / "gis.parquet"
SPIKE_DB = DATA_DIR / "spike_v.sqlite"         # the 45-day spike's database (read-only copy)
DEM = DATA_DIR / "dem90.tif"

# winters: Oct 1 .. Apr 30 (UTC dates)
WINTERS = {"2023-24": ("2023-10-01", "2024-04-30"), "2024-25": ("2024-10-01", "2025-04-30"),
           "2025-26": ("2025-10-01", "2026-04-30")}


def load_qc():
    """ingest/slopewind/qc.py loaded by path (importing the package would pull in the whole service)."""
    spec = importlib.util.spec_from_file_location("sw_qc", REPO / "ingest" / "slopewind" / "qc.py")
    m = importlib.util.module_from_spec(spec)
    sys.modules["sw_qc"] = m
    spec.loader.exec_module(m)
    return m


def utc_day() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


class Http:
    """GET with a minimum gap between calls, retries on 5xx/timeouts, Retry-After on 429."""

    def __init__(self, gap: float = 0.5, tries: int = 4, timeout: int = 90):
        self.gap, self.tries, self.timeout, self._last = gap, tries, timeout, 0.0
        self.on_retry = None   # callable(status, note) for every failed attempt (5xx, timeouts): the ledger logs them

    def get(self, url: str) -> tuple[int, bytes, dict]:
        err = None
        for k in range(self.tries):
            wait = self.gap - (time.time() - self._last)
            if wait > 0:
                time.sleep(wait)
            self._last = time.time()
            try:
                req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Encoding": "identity"})
                with urllib.request.urlopen(req, timeout=self.timeout) as r:
                    return r.status, r.read(), dict(r.headers)
            except urllib.error.HTTPError as e:
                body = e.read()
                if e.code in (400, 404):
                    return e.code, body, dict(e.headers)
                if e.code == 429:
                    return 429, body, dict(e.headers)
                err = e
                if self.on_retry:
                    self.on_retry(e.code, f"retry {k + 1}: HTTP {e.code}")
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                err = e
                if self.on_retry:
                    self.on_retry(0, f"retry {k + 1}: {type(e).__name__}")
            time.sleep(min(60, 3 * 2 ** k))
        raise RuntimeError(f"GET failed after {self.tries} tries: {url[:120]} ({err})")


class QuotaStop(Exception):
    pass


class Ledger:
    """Persisted Open-Meteo usage. Every call (also probes, errors and retries) is logged.

    Charged weight = the X-RateLimit-Cost header (Open-Meteo's own count, see README "Quota"); the brief's formula
    sites * max(1, days/14) * max(1, vars/10) is stored beside it (column `formula`) and is what is charged when a
    call has no header (errors, retries after a timeout), so those are never under-counted.
    DAILY_CAP is per UTC day. Two 429s in a row stop the run (state kept in the db until `--clear-429`).
    """

    DAILY_CAP = 4000.0

    def __init__(self, path: Path = FC_DB, now=time.time):
        self.now = now   # injectable clock (tests)
        self.c = sqlite3.connect(path, timeout=60)
        self.c.executescript("""create table if not exists ledger(id integer primary key, ts text, day text,
            status integer, weight real, note text);
            create table if not exists kv(k text primary key, v text);""")
        cols = {r[1] for r in self.c.execute("pragma table_info(ledger)")}
        if "header" not in cols:   # migrate the first version (weight was max(formula, header))
            import re
            with self.c:
                self.c.execute("alter table ledger add column header real")
                self.c.execute("alter table ledger add column formula real")
                for i, w, note in self.c.execute("select id,weight,note from ledger").fetchall():
                    m = re.search(r"cost-hdr ([0-9.]+)", note or "")
                    h = float(m.group(1)) if m else w
                    self.c.execute("update ledger set header=?, formula=?, weight=? where id=?", (h, w, h, i))

    @staticmethod
    def formula(sites: int, days: int, nvars: int) -> float:
        """The brief's conservative estimate."""
        return sites * max(1.0, days / 14) * max(1.0, nvars / 10)

    @staticmethod
    def expected(sites: int, days: int, nvars: int) -> float:
        """Open-Meteo's published rule, as the header reports it: per location max(1, vars * days / 140)."""
        return sites * max(1.0, nvars * days / 140)

    def _day(self) -> str:
        return datetime.fromtimestamp(self.now(), timezone.utc).strftime("%Y-%m-%d")

    def used(self, day: str | None = None) -> float:
        return self.c.execute("select coalesce(sum(weight),0) from ledger where day=?", (day or self._day(),)).fetchone()[0]

    def last_hour(self, now: float) -> list:
        """[(unix time, charged weight)] of the calls in the hour before `now` (persisted, so restarts count)."""
        lo = datetime.fromtimestamp(now - 3600, timezone.utc).isoformat(timespec="seconds")
        out = []
        for ts, w in self.c.execute("select ts,weight from ledger where ts>=?", (lo,)):
            out.append((datetime.fromisoformat(ts).timestamp(), w))
        return out

    def used_formula(self, day: str | None = None) -> float:
        return self.c.execute("select coalesce(sum(formula),0) from ledger where day=?", (day or self._day(),)).fetchone()[0]

    def check(self, planned: float):
        if self.c.execute("select v from kv where k='stop429'").fetchone():
            raise QuotaStop("two 429s in a row earlier: stopped. Look at the ledger, then run with --clear-429")
        if self.used() + planned > self.DAILY_CAP:
            raise QuotaStop(f"daily cap: used {self.used():.0f} + planned {planned:.0f} > {self.DAILY_CAP:.0f} (UTC day {utc_day()})")

    def log(self, status: int, weight: float, note: str, header: float | None = None, formula: float | None = None):
        """weight = what is charged. For a call with a header: header; without: the formula (or the given weight)."""
        with self.c:
            self.c.execute("insert into ledger(ts,day,status,weight,note,header,formula) values(?,?,?,?,?,?,?)",
                           (datetime.fromtimestamp(self.now(), timezone.utc).isoformat(timespec="seconds"), self._day(), status, weight, note[:200], header,
                            weight if formula is None else formula))
            if status == 429:
                last = self.c.execute("select status from ledger order by id desc limit 2").fetchall()
                if len(last) == 2 and all(s[0] == 429 for s in last):
                    self.c.execute("insert or replace into kv values('stop429','1')")

    def clear_429(self):
        with self.c:
            self.c.execute("delete from kv where k='stop429'")


class Pacer:
    """Keeps a run polite on the per-minute allowance shared with other users of the same address, and under an hourly budget.

    * after every reply, remember X-RateLimit-Remaining / -Reset; before the next call, if Remaining < MIN_REMAINING or the header
      was missing, wait until X-RateLimit-Reset (+ a second; a full minute when Reset is missing or already past);
    * never let the charged cost of the last hour (from the persisted ledger, so a restart counts too) plus the planned call
      pass HOURLY_CAP: wait until enough of it has left the hour.
    `sleep` and `now` are injectable for tests."""

    MIN_REMAINING = 250
    HOURLY_CAP = 2000.0

    def __init__(self, ledger: "Ledger", sleep=time.sleep, now=time.time):
        self.L, self.sleep, self.now = ledger, sleep, now
        self.remaining, self.reset, self.seen = None, None, False

    def update(self, headers: dict):
        self.seen = True
        try:
            self.remaining = float(headers.get("X-RateLimit-Remaining"))
        except (TypeError, ValueError):
            self.remaining = None
        try:
            self.reset = float(headers.get("X-RateLimit-Reset"))
        except (TypeError, ValueError):
            self.reset = None

    def wait(self, planned: float):
        if self.seen and (self.remaining is None or self.remaining < self.MIN_REMAINING):
            t = self.now()
            d = (self.reset - t + 1.0) if self.reset and self.reset > t else 61.0
            self.sleep(min(max(d, 1.0), 125.0))
            self.remaining = None if self.remaining is None else self.MIN_REMAINING   # the window has rolled over
            self.seen = False
        # hourly budget
        for _ in range(100):
            rows = self.L.last_hour(self.now())
            used = sum(w for _, w in rows)
            if used + planned <= self.HOURLY_CAP or not rows:
                return
            oldest = min(t for t, _ in rows)
            self.sleep(max(1.0, oldest + 3600 - self.now() + 1.0))
