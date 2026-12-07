"""Where each model's wind files live and how to fetch one (run, lead, level).

Paths confirmed by the spike probe on 2026-12-06:
  HRDPS  https://dd.weather.gc.ca/YYYYMMDD/WXO-DD/model_hrdps/continental/2.5km/HH/hhh/
         ...{run}_MSC_HRDPS_{UGRD|VGRD}_{AGL-10m|ISBL_0700}_RLatLon0.0225_PT{hhh}H.grib2
         (hpfx.collab.science.gc.ca mirrors the same tree with ~50 days of history)
  GDPS   .../model_gdps/15km/HH/hhh/{run}_MSC_GDPS_{WindU|WindV}_{AGL-10m|IsbL-0700}_LatLon0.15_PT{hhh}H.grib2
  RRFS   https://nomads.ncep.noaa.gov/pub/data/nccf/com/rrfs/prod/rrfs.YYYYMMDD/HH/
         10 m:   rrfs.tHHz.2dfld_awipsubset.3km.fhhh.na.grib2 (3-hourly to f072)
         700 mb: rrfs.tHHz.prslev.13km.fhhh.na.grib2
         single fields fetched with .idx byte ranges
  HRDPS West (1 km) is not on the public Datamart, so it is not in v1.
NOMADS sends a malformed HTTP/2 content-length; urllib speaks HTTP/1.1, which is fine.
"""

from __future__ import annotations

import logging
import os
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

log = logging.getLogger(__name__)

UA = "slope-wind/1.0 (open-data wind ingest)"
ECCC_HOSTS = [h for h in os.environ.get(
    "SW_ECCC_HOSTS", "https://dd.weather.gc.ca,https://hpfx.collab.science.gc.ca").split(",") if h]
NOMADS = os.environ.get("SW_NOMADS", "https://nomads.ncep.noaa.gov/pub/data/nccf/com/rrfs/prod")

LEVELS = ("10m", "700")


class NotAvailable(Exception):
    pass


@dataclass
class Http:
    bytes: int = 0
    requests: int = 0
    _last: dict = field(default_factory=dict)

    def _wait(self, url: str):
        host = url.split("/")[2]
        gap = 1.0 if "nomads" in host else 0.5 if "avalanche.ca" in host else 0.1  # NOMADS asks for <= ~1 req/s
        dt = time.time() - self._last.get(host, 0)
        if dt < gap:
            time.sleep(gap - dt)
        self._last[host] = time.time()

    def get(self, url: str, rng: tuple[int, int | None] | None = None, head=False) -> bytes:
        for attempt in range(4):
            self._wait(url)
            req = urllib.request.Request(url, headers={"User-Agent": UA}, method="HEAD" if head else "GET")
            if rng:
                req.add_header("Range", f"bytes={rng[0]}-{'' if rng[1] is None else rng[1]}")
            try:
                self.requests += 1
                with urllib.request.urlopen(req, timeout=60) as r:
                    data = b"" if head else r.read()
                self.bytes += len(data)
                return data
            except urllib.error.HTTPError as e:
                if e.code in (403, 404):
                    raise NotAvailable(url) from None
                err = e
            except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
                err = e
            time.sleep(2 ** attempt)
        raise NotAvailable(f"{url}: {err}")

    def exists(self, url: str) -> bool:
        try:
            self.get(url, head=True)
            return True
        except NotAvailable:
            return False


@dataclass(frozen=True)
class Model:
    key: str
    label: str
    cycles: tuple[int, ...]     # run hours UTC
    leads: tuple[int, ...]      # forecast hours fetched per run
    latency_h: float            # earliest a run is worth checking for
    grid_note: str

    @property
    def interval(self) -> int:
        return 24 // len(self.cycles)

    def recent_runs(self, now: datetime, lookback_h: int) -> list[datetime]:
        """Run times (newest first) between now - lookback and now - latency."""
        out = []
        t = now.replace(minute=0, second=0, microsecond=0)
        end = now - timedelta(hours=self.latency_h)
        start = now - timedelta(hours=lookback_h)
        while t >= start:
            if t.hour in self.cycles and t <= end:
                out.append(t)
            t -= timedelta(hours=1)
        return out

    # implemented per model ------------------------------------------------
    def complete(self, http: Http, run: datetime) -> bool:
        raise NotImplementedError

    def fetch(self, http: Http, run: datetime, lead: int, level: str, tmp: Path) -> tuple[Path, Path]:
        raise NotImplementedError


class _Eccc(Model):
    path: str = ""
    names: dict = {}

    def url(self, host: str, run: datetime, lead: int, comp: str, level: str) -> str:
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        var, lev = self.names[comp], self.names[level]
        return (f"{host}/{d}/WXO-DD/{self.path}/{hh}/{lead:03d}/"
                f"{d}T{hh}Z_MSC_{self.tag}_{var}_{lev}_{self.grid}_PT{lead:03d}H.grib2")

    def _get(self, http: Http, run, lead, comp, level) -> bytes:
        last = None
        for host in ECCC_HOSTS:
            try:
                return http.get(self.url(host, run, lead, comp, level))
            except NotAvailable as e:
                last = e
        raise last

    def complete(self, http: Http, run: datetime) -> bool:
        return any(http.exists(self.url(h, run, self.leads[-1], "v", "700")) for h in ECCC_HOSTS)

    def fetch(self, http, run, lead, level, tmp):
        paths = []
        for comp in ("u", "v"):
            p = tmp / f"{self.key}_{comp}_{level}.grib2"
            p.write_bytes(self._get(http, run, lead, comp, level))
            paths.append(p)
        return paths[0], paths[1]


class Hrdps(_Eccc):
    path, tag, grid = "model_hrdps/continental/2.5km", "HRDPS", "RLatLon0.0225"
    names = {"u": "UGRD", "v": "VGRD", "10m": "AGL-10m", "700": "ISBL_0700"}

    def wdir_url(self, host, run, lead):
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        return (f"{host}/{d}/WXO-DD/{self.path}/{hh}/{lead:03d}/"
                f"{d}T{hh}Z_MSC_HRDPS-WEonG_WDIR_Sfc_{self.grid}_PT{lead:03d}H.grib2")


class Gdps(_Eccc):
    path, tag, grid = "model_gdps/15km", "GDPS", "LatLon0.15"
    names = {"u": "WindU", "v": "WindV", "10m": "AGL-10m", "700": "IsbL-0700"}


class Rrfs(Model):
    FILES = {"10m": ("2dfld_awipsubset.3km", "10 m above ground"), "700": ("prslev.13km", "700 mb")}

    def url(self, run: datetime, lead: int, level: str) -> str:
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        return f"{NOMADS}/rrfs.{d}/{hh}/rrfs.t{hh}z.{self.FILES[level][0]}.f{lead:03d}.na.grib2"

    def complete(self, http, run):
        return http.exists(self.url(run, self.leads[-1], "10m") + ".idx")

    def fetch(self, http, run, lead, level, tmp):
        url = self.url(run, lead, level)
        lines = http.get(url + ".idx").decode().splitlines()
        offs = [(int(l.split(":")[1]), l) for l in lines if l.strip()]
        want = self.FILES[level][1]
        out = {}
        for i, (off, line) in enumerate(offs):
            parts = line.split(":")
            if parts[3] in ("UGRD", "VGRD") and parts[4] == want:
                end = offs[i + 1][0] - 1 if i + 1 < len(offs) else None
                p = tmp / f"rrfs_{parts[3]}_{level}.grib2"
                p.write_bytes(http.get(url, rng=(off, end)))
                out[parts[3]] = p
        if len(out) != 2:
            raise NotAvailable(f"{url}: UGRD/VGRD {want} not in idx")
        return out["UGRD"], out["VGRD"]


def _hours(spec: str) -> tuple[int, ...]:
    a, b, s = (int(x) for x in spec.split(":"))
    return tuple(range(a, b + 1, s))


def _cycles(spec: str) -> tuple[int, ...]:
    return tuple(int(x) for x in spec.split(","))


MODELS: dict[str, Model] = {
    "hrdps": Hrdps("hrdps", "HRDPS 2.5 km",
                   _cycles(os.environ.get("SW_HRDPS_CYCLES", "0,6,12,18")),
                   _hours(os.environ.get("SW_HRDPS_LEADS", "0:48:1")), 3.5,
                   "ECCC HRDPS Continental, 2.5 km, hourly, 48 h"),
    "rrfs": Rrfs("rrfs", "RRFS 3 km",
                 _cycles(os.environ.get("SW_RRFS_CYCLES", "0,12")),
                 _hours(os.environ.get("SW_RRFS_LEADS", "0:72:3")), 3.0,
                 "NOAA RRFS, 3 km at 10 m / 13 km at 700 mb, 3-hourly, 72 h"),
    "gdps": Gdps("gdps", "GDPS 15 km",
                 _cycles(os.environ.get("SW_GDPS_CYCLES", "0,12")),
                 _hours(os.environ.get("SW_GDPS_LEADS", "0:168:3")), 4.5,
                 "ECCC GDPS, 15 km, 3-hourly, 7 days"),
}
ENABLED = [m for m in os.environ.get("SW_MODELS", "hrdps,rrfs,gdps").split(",") if m in MODELS]


def utcnow() -> datetime:
    return datetime.now(timezone.utc)
