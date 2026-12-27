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
  RDPS   .../model_rdps/10km/HH/hhh/{run}_MSC_RDPS_{WindU|WindV}_{AGL-10m|IsbL-0700}_RLatLon0.09_PT{hhh}H.grib2
  ECMWF  {base}/YYYYMMDD/HHz/ifs/0p25/oper/YYYYMMDDHH0000-{step}h-oper-fc.grib2
         + .index (JSON lines with byte offsets); fields fetched with byte ranges. base is ECMWF's mirror at
         Google, https://storage.googleapis.com/ecmwf-open-data, which answers in under a second where
         https://data.ecmwf.int/forecasts (the fallback) takes 3-25 s a field (2026-12-25)
  AIFS   the same two places, .../HHz/aifs-single/0p25/oper/ (6-hourly, no gust); at Google 2 h sooner
  GFS    https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.YYYYMMDD/HH/atmos/gfs.tHHz.pgrb2.0p25.fhhh + .idx
         (NOAA's open-data mirror on AWS: the NOMADS files without its request limit)
  HRDPS West (1 km) is not on the public Datamart, so it is not in v1.
NOMADS sends a malformed HTTP/2 content-length; urllib speaks HTTP/1.1, which is fine.
"""

from __future__ import annotations

import http.client
import json
import re
import socket
import subprocess
from typing import ClassVar

import logging
import os
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

log = logging.getLogger(__name__)

UA = "slope-wind/1.0 (open-data wind ingest)"
ECCC_HOSTS = [h for h in os.environ.get(
    "SW_ECCC_HOSTS", "https://dd.weather.gc.ca,https://hpfx.collab.science.gc.ca").split(",") if h]
ECMWF = os.environ.get("SW_ECMWF", "https://data.ecmwf.int/forecasts")
NOMADS = os.environ.get("SW_NOMADS", "https://nomads.ncep.noaa.gov/pub/data/nccf/com/rrfs/prod")
ECMWF_MIRROR = os.environ.get("SW_ECMWF_MIRROR", "https://storage.googleapis.com/ecmwf-open-data")  # "": none
GFS = os.environ.get("SW_GFS", "https://noaa-gfs-bdp-pds.s3.amazonaws.com")

LEVELS = ("10m", "700")


class NotAvailable(Exception):
    pass


class Failed(NotAvailable):
    """Http gave up after its retries: the server is in trouble, which says nothing about the file."""


class RateLimited(Failed):
    """Failed, and the last answer was 429: asking again soon only makes it worse."""


class Later(NotAvailable):
    """Not to be had now, but the run has it: ask again next pass."""


class Outage(Exception):
    """A QuickHttp request failed for any reason but a 404: upstream is in trouble, not out of data."""


class OutOfTime(Outage):
    """QuickHttp's deadline has passed; nothing was asked."""


CONNECT_S = 10.0


class _Https(http.client.HTTPSConnection):
    """Gives up connecting after CONNECT_S for all of a host's addresses together, not for each of them."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self._create_connection = self._reach

    def _reach(self, address, timeout, source_address=None):
        end, err = time.monotonic() + CONNECT_S, OSError(f"no address for {address[0]}")
        found = socket.getaddrinfo(*address, type=socket.SOCK_STREAM)
        for i, (*_, to) in enumerate(found):
            left = end - time.monotonic()
            if left <= 0:
                break
            try:
                # a share of what is left, so that a dead address doesn't use it all
                sock = socket.create_connection(to[:2], max(1.0, left / min(3, len(found) - i)), source_address)
                sock.settimeout(timeout)
                return sock
            except OSError as e:
                err = e
        raise err


class _HttpsHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_Https, req)


_once = urllib.request.build_opener(_HttpsHandler)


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

    def get(self, url: str, rng: tuple[int, int | None] | None = None, head=False, once=False) -> bytes:
        """once: a single try that soon gives up connecting, for a server that another one stands in for."""
        for attempt in range(1 if once else 4):
            self._wait(url)
            req = urllib.request.Request(url, headers={"User-Agent": UA}, method="HEAD" if head else "GET")
            if rng:
                req.add_header("Range", f"bytes={rng[0]}-{'' if rng[1] is None else rng[1]}")
            try:
                self.requests += 1
                with (_once.open(req, timeout=30) if once else urllib.request.urlopen(req, timeout=60)) as r:
                    data = b"" if head else r.read()
                self.bytes += len(data)
                return data
            except urllib.error.HTTPError as e:
                if e.code in (400, 403, 404):  # client errors don't get better on retry
                    raise NotAvailable(url) from None
                err = e
                if e.code == 429 and not once:  # rate limit (Open-Meteo counts per position per minute): wait it out
                    ra = e.headers.get("Retry-After") if e.headers else None
                    time.sleep(min(float(ra) if ra and ra.isdigit() else 60.0, 300.0))
                    continue
            except (OSError, http.client.HTTPException) as e:  # a body cut short is an IncompleteRead
                err = e
            if not once:
                time.sleep(2 ** attempt)
        limited = isinstance(err, urllib.error.HTTPError) and err.code == 429
        raise (RateLimited if limited else Failed)(f"{url}: {err!r}")

    def exists(self, url: str) -> bool:
        try:
            self.get(url, head=True)
            return True
        except NotAvailable:
            return False


class QuickHttp:
    """For requests that can wait for another day: one attempt with a short timeout, no waiting on a 429,
    and nothing after the deadline (time.monotonic()), downloads under way included. Only a 404 means
    NotAvailable. Counts into, and keeps the per-host pauses of, the Http it is made from."""
    TIMEOUT_S = 30.0  # ECMWF often takes 10-25 s to start answering

    def __init__(self, base: Http, deadline: float):
        self.base, self.deadline = base, deadline

    def _left(self, url: str) -> float:
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise OutOfTime(url)
        return left

    def get(self, url: str, rng: tuple[int, int | None] | None = None) -> bytes:
        self._left(url)
        self.base._wait(url)
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        if rng:
            req.add_header("Range", f"bytes={rng[0]}-{'' if rng[1] is None else rng[1]}")
        timeout = min(self.TIMEOUT_S, self._left(url))
        self.base.requests += 1
        data = bytearray()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                while chunk := r.read1(1 << 16):  # at most one wait per turn, so a trickle can't outlast the deadline
                    data += chunk
                    self._left(url)
                size = r.headers.get("Content-Length")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise NotAvailable(url) from None
            raise Outage(f"{url}: {e}") from None
        except (OSError, http.client.HTTPException) as e:  # URLError and timeouts are OSErrors
            raise Outage(f"{url}: {e!r}") from None
        finally:
            self.base.bytes += len(data)
        if size and size.isdigit() and len(data) < int(size):  # read1 doesn't complain about a cut-off body
            raise Outage(f"{url}: {len(data)} of {size} bytes")
        return bytes(data)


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

    # weather fields (temperature profile + precipitation) -------------------
    # fetch_met returns paths for t2 (K), t700 (K), z700 (m or gpm), and precip:
    # ("apcp", path, hours) = accumulation over the `hours` ending at the lead (mm),
    # or None at lead 0. fetch_hgt returns the model's surface height file, or None
    # if the model doesn't publish one (then the DEM smoothed to the model's resolution is used).
    # Class-level settings (ClassVar, so the dataclass doesn't turn them into fields
    # whose defaults would override the subclasses' values).
    met_res_km: ClassVar[float] = 10.0
    has_hgt: ClassVar[bool] = False  # publishes a surface-height field

    def fetch_met(self, http: Http, run: datetime, lead: int, tmp: Path) -> dict:
        raise NotImplementedError

    def precip_step(self, lead: int) -> int | None:
        """Hours ending at this lead that its precipitation covers, or None if it has none (lead 0)."""
        raise NotImplementedError

    def fetch_apcp(self, http: Http, run: datetime, lead: int, tmp: Path) -> tuple | None:
        """Only the precipitation part of fetch_met (what met.rate takes), or None where precip_step is None."""
        raise NotImplementedError

    def fetch_hgt(self, http: Http, run: datetime, lead: int, tmp: Path) -> Path | None:
        return None

    # cloud cover (%): {"total": path, and "low"/"mid"/"high" where the model publishes them}
    def fetch_cloud(self, http: Http, run: datetime, lead: int, tmp: Path) -> dict:
        raise NotAvailable(f"{self.key}: no cloud cover")

    # 10 m wind gust (m/s): the model's own gust diagnostic at the valid time
    def fetch_gust(self, http: Http, run: datetime, lead: int, tmp: Path) -> Path:
        raise NotAvailable(f"{self.key}: no gust")

    # mean-sea-level pressure (Pa or hPa), for the gap-flow indicator (gap.py)
    def fetch_mslp(self, http: Http, run: datetime, lead: int, tmp: Path) -> Path:
        raise NotAvailable(f"{self.key}: no MSLP")

    # stability.py (collected at stations and pins only, never stored as grids)
    def fetch_pbl(self, http: Http, run: datetime, lead: int, tmp: Path) -> Path:
        """Boundary-layer height (m above ground) as the model publishes it."""
        raise NotAvailable(f"{self.key}: no boundary-layer height")

    def fetch_humid(self, http: Http, run: datetime, lead: int, tmp: Path) -> dict:
        """{td2: 2 m dewpoint, rh7: 700 hPa RH %, t5: 500 hPa temperature, rh5: 500 hPa RH %}."""
        raise NotAvailable(f"{self.key}: no humidity fields")

    def fetch_psfc(self, http: Http, run: datetime, lead: int, tmp: Path) -> Path:
        """Surface pressure at the model's ground (0.22: gap flow reduces it to the valley floor)."""
        raise NotAvailable(f"{self.key}: no surface pressure")


class _Eccc(Model):
    path: str = ""
    names: dict = {}

    met_names: ClassVar[dict] = {}
    hgt_name: ClassVar[str | None] = None
    cloud_name: ClassVar[str | None] = None  # total cloud cover only: neither model publishes layers
    gust_name: ClassVar[str | None] = None
    mslp_name: ClassVar[str | None] = None
    psfc_name: ClassVar[str | None] = None
    pbl_name: ClassVar[str | None] = None
    humid_names: ClassVar[dict] = {}

    def url_field(self, host: str, run: datetime, lead: int, field: str) -> str:
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        return (f"{host}/{d}/WXO-DD/{self.path}/{hh}/{lead:03d}/"
                f"{d}T{hh}Z_MSC_{self.tag}_{field}_{self.grid}_PT{lead:03d}H.grib2")

    def url(self, host: str, run: datetime, lead: int, comp: str, level: str) -> str:
        return self.url_field(host, run, lead, f"{self.names[comp]}_{self.names[level]}")

    def _get_field(self, http: Http, run, lead, field) -> bytes:
        last = None
        for host in ECCC_HOSTS:
            try:
                return http.get(self.url_field(host, run, lead, field))
            except NotAvailable as e:
                last = e
        raise last

    def _get(self, http: Http, run, lead, comp, level) -> bytes:
        return self._get_field(http, run, lead, f"{self.names[comp]}_{self.names[level]}")

    def fetch_met(self, http, run, lead, tmp):
        out = {}
        for k in ("t2", "t700", "z700"):
            p = tmp / f"{self.key}_{k}.grib2"
            p.write_bytes(self._get_field(http, run, lead, self.met_names[k]))
            out[k] = p
        out["apcp"] = self.fetch_apcp(http, run, lead, tmp)
        return out

    def precip_step(self, lead):
        hours = self.met_names["apcp"][1]  # the published accumulation, whatever leads we fetch
        return hours if lead >= hours else None

    def fetch_apcp(self, http, run, lead, tmp):
        field, hours = self.met_names["apcp"]
        if lead < hours:
            return None
        p = tmp / f"{self.key}_apcp.grib2"
        p.write_bytes(self._get_field(http, run, lead, field))
        return p, hours

    def fetch_hgt(self, http, run, lead, tmp):
        if not self.hgt_name:
            return None
        p = tmp / f"{self.key}_hgt.grib2"
        p.write_bytes(self._get_field(http, run, lead, self.hgt_name))
        return p

    def fetch_cloud(self, http, run, lead, tmp):
        if not self.cloud_name:
            return super().fetch_cloud(http, run, lead, tmp)
        p = tmp / f"{self.key}_cloud.grib2"
        p.write_bytes(self._get_field(http, run, lead, self.cloud_name))
        return {"total": p}

    def fetch_gust(self, http, run, lead, tmp):
        if not self.gust_name:
            return super().fetch_gust(http, run, lead, tmp)
        p = tmp / f"{self.key}_gust.grib2"
        p.write_bytes(self._get_field(http, run, lead, self.gust_name))
        return p

    def fetch_psfc(self, http, run, lead, tmp):
        if not self.psfc_name:
            return super().fetch_psfc(http, run, lead, tmp)
        p = tmp / f"{self.key}_psfc.grib2"
        p.write_bytes(self._get_field(http, run, lead, self.psfc_name))
        return p

    def fetch_t2(self, http, run, lead, tmp):
        p = tmp / f"{self.key}_t2.grib2"
        p.write_bytes(self._get_field(http, run, lead, self.met_names["t2"]))
        return p

    def fetch_pbl(self, http, run, lead, tmp):
        if not self.pbl_name:
            return super().fetch_pbl(http, run, lead, tmp)
        p = tmp / f"{self.key}_pbl.grib2"
        p.write_bytes(self._get_field(http, run, lead, self.pbl_name))
        return p

    def fetch_humid(self, http, run, lead, tmp):
        if not self.humid_names:
            return super().fetch_humid(http, run, lead, tmp)
        out = {}
        for k, field in self.humid_names.items():
            p = tmp / f"{self.key}_{k}.grib2"
            p.write_bytes(self._get_field(http, run, lead, field))
            out[k] = p
        return out

    def fetch_mslp(self, http, run, lead, tmp):
        if not self.mslp_name:
            return super().fetch_mslp(http, run, lead, tmp)
        p = tmp / f"{self.key}_mslp.grib2"
        p.write_bytes(self._get_field(http, run, lead, self.mslp_name))
        return p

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
    met_names = {"t2": "TMP_AGL-2m", "t700": "TMP_ISBL_0700", "z700": "HGT_ISBL_0700",
                 "apcp": ("APCP-Accum1h_Sfc", 1)}
    hgt_name = "HGT_Sfc"
    cloud_name = "TCDC_Sfc"
    gust_name = "GUST_AGL-10m"
    mslp_name = "PRMSL_MSL"
    psfc_name = "PRES_Sfc"
    pbl_name = "HPBL_Sfc"
    humid_names = {"td2": "DPT_AGL-2m", "rh7": "RH_ISBL_0700", "t5": "TMP_ISBL_0500", "rh5": "RH_ISBL_0500"}
    has_hgt = True
    met_res_km = 2.5

    def wdir_url(self, host, run, lead):
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        return (f"{host}/{d}/WXO-DD/{self.path}/{hh}/{lead:03d}/"
                f"{d}T{hh}Z_MSC_HRDPS-WEonG_WDIR_Sfc_{self.grid}_PT{lead:03d}H.grib2")


class Gdps(_Eccc):
    path, tag, grid = "model_gdps/15km", "GDPS", "LatLon0.15"
    names = {"u": "WindU", "v": "WindV", "10m": "AGL-10m", "700": "IsbL-0700"}
    met_names = {"t2": "AirTemp_AGL-2m", "t700": "AirTemp_IsbL-0700", "z700": "GeopotentialHeight_IsbL-0700",
                 "apcp": ("Precip-Accum3h_Sfc", 3)}
    cloud_name = "TotalCloudCover_Sfc"
    gust_name = "WindGust_AGL-10m"
    mslp_name = "Pressure_MSL"
    psfc_name = "Pressure_Sfc"
    humid_names = {"td2": "DewPoint_AGL-2m", "rh7": "RelativeHumidity_IsbL-0700", "t5": "AirTemp_IsbL-0500", "rh5": "RelativeHumidity_IsbL-0500"}
    met_res_km = 15.0  # no surface-height field: DEM smoothed to this resolution


class Rdps(_Eccc):
    path, tag, grid = "model_rdps/10km", "RDPS", "RLatLon0.09"
    names = {"u": "WindU", "v": "WindV", "10m": "AGL-10m", "700": "IsbL-0700"}
    met_names = {"t2": "AirTemp_AGL-2m", "t700": "AirTemp_IsbL-0700", "z700": "GeopotentialHeight_IsbL-0700",
                 "apcp": ("Precip-Accum3h_Sfc", 3)}
    hgt_name = "GeopotentialHeight_Sfc"  # only published at lead 0
    cloud_name = "TotalCloudCover_Sfc"
    gust_name = "WindGust_AGL-10m"
    mslp_name = "Pressure_MSL"
    psfc_name = "Pressure_Sfc"
    pbl_name = "PlanetaryBoundaryLayerHeight_Sfc"
    humid_names = {"td2": "DewPoint_AGL-2m", "rh7": "RelativeHumidity_IsbL-0700", "t5": "AirTemp_IsbL-0500", "rh5": "RelativeHumidity_IsbL-0500"}
    has_hgt = True
    met_res_km = 10.0

    def fetch_hgt(self, http, run, lead, tmp):
        return super().fetch_hgt(http, run, 0, tmp)


class Rrfs(Model):
    FILES = {"10m": ("2dfld_awipsubset.3km", "10 m above ground"), "700": ("prslev.13km", "700 mb")}

    def url(self, run: datetime, lead: int, level: str) -> str:
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        return f"{NOMADS}/rrfs.{d}/{hh}/rrfs.t{hh}z.{self.FILES[level][0]}.f{lead:03d}.na.grib2"

    def complete(self, http, run):
        return http.exists(self.url(run, self.leads[-1], "10m") + ".idx")

    met_res_km = 13.0
    has_hgt = True
    MET = {  # (file, variable, level) from the 13 km files, one consistent grid
        "t2": ("2dfld.13km", "TMP", "2 m above ground"),
        "hgt": ("2dfld.13km", "HGT", "surface"),
        "t700": ("prslev.13km", "TMP", "700 mb"),
        "z700": ("prslev.13km", "HGT", "700 mb"),
        # stability.py humidity set (the 13 km file's dewpoint is 0.8 MB, the 3 km one 12 MB)
        "td2": ("2dfld.13km", "DPT", "2 m above ground"),
        "rh7": ("prslev.13km", "RH", "700 mb"),
        "t5": ("prslev.13km", "TMP", "500 mb"),
        "rh5": ("prslev.13km", "RH", "500 mb"),
    }

    def _url(self, run: datetime, lead: int, file: str) -> str:
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        return f"{NOMADS}/rrfs.{d}/{hh}/rrfs.t{hh}z.{file}.f{lead:03d}.na.grib2"

    def _ranges(self, http, url: str, want) -> dict:
        """Byte-range fetch of idx records matching want(var, level, kind) -> name."""
        lines = [l for l in http.get(url + ".idx").decode().splitlines() if l.strip()]
        offs = [int(l.split(":")[1]) for l in lines]
        out = {}
        for i, line in enumerate(lines):
            parts = line.split(":")
            name = want(parts[3], parts[4], parts[5])
            if name and name not in out:
                end = offs[i + 1] - 1 if i + 1 < len(offs) else None
                out[name] = http.get(url, rng=(offs[i], end))
        return out

    def _met_get(self, http, run, lead, tmp, names) -> dict:
        out = {}
        for file in {self.MET[n][0] for n in names}:
            sel = {(self.MET[n][1], self.MET[n][2]): n for n in names if self.MET[n][0] == file}
            got = self._ranges(http, self._url(run, lead, file), lambda v, l, k: sel.get((v, l)))
            for n, data in got.items():
                p = tmp / f"rrfs_{n}.grib2"
                p.write_bytes(data)
                out[n] = p
        missing = set(names) - set(out)
        if missing:
            raise NotAvailable(f"rrfs f{lead:03d}: {sorted(missing)} not in idx")
        return out

    @staticmethod
    def _acc_hours(kind: str) -> int | None:
        """'0-6 hour acc fcst' -> 6, '0-1 day acc fcst' -> 24; None if not a from-start total."""
        m = re.match(r"^0-(\d+) (hour|day) acc", kind)
        return None if not m else int(m.group(1)) * (24 if m.group(2) == "day" else 1)

    def _apcp_total(self, http, run, lead, tmp, tag) -> Path:
        got = self._ranges(http, self._url(run, lead, "2dfld.13km"),
                           lambda v, l, k: "apcp" if v == "APCP" and l == "surface" and self._acc_hours(k) == lead else None)
        if "apcp" not in got:
            raise NotAvailable(f"rrfs f{lead:03d}: APCP 0-{lead} h total not in idx")
        p = tmp / f"rrfs_apcp_{tag}.grib2"
        p.write_bytes(got["apcp"])
        return p

    def fetch_met(self, http, run, lead, tmp):
        out = self._met_get(http, run, lead, tmp, ["t2", "t700", "z700"])
        out["apcp"] = self.fetch_apcp(http, run, lead, tmp)
        return out

    def precip_step(self, lead):
        step = self.leads[1] - self.leads[0] if len(self.leads) > 1 else 3
        return step if lead >= step else None

    def fetch_apcp(self, http, run, lead, tmp):
        step = self.precip_step(lead)
        if not step:
            return None
        now = self._apcp_total(http, run, lead, tmp, "now")
        prev = self._apcp_total(http, run, lead - step, tmp, "prev") if lead - step > 0 else None
        return now, step, prev  # accumulation = now - prev

    CLOUD = {("TCDC", "entire atmosphere (considered as a single layer)"): "total",
             ("LCDC", "low cloud layer"): "low", ("MCDC", "middle cloud layer"): "mid",
             ("HCDC", "high cloud layer"): "high"}

    def fetch_cloud(self, http, run, lead, tmp):
        # instantaneous values only (the file also has "5-6 hour ave" records)
        got = self._ranges(http, self._url(run, lead, "2dfld.13km"),
                           lambda v, l, k: None if "ave" in k or "acc" in k else self.CLOUD.get((v, l)))
        if "total" not in got:
            raise NotAvailable(f"rrfs f{lead:03d}: TCDC not in idx")
        out = {}
        for n, data in got.items():
            p = tmp / f"rrfs_cloud_{n}.grib2"
            p.write_bytes(data)
            out[n] = p
        return out

    def fetch_gust(self, http, run, lead, tmp):
        # instantaneous surface gust from the 3 km 10 m file (no "max" record there)
        got = self._ranges(http, self.url(run, lead, "10m"),
                           lambda v, l, k: "gust" if v == "GUST" and l == "surface" and "ave" not in k and "max" not in k else None)
        if "gust" not in got:
            raise NotAvailable(f"rrfs f{lead:03d}: GUST not in idx")
        p = tmp / "rrfs_gust.grib2"
        p.write_bytes(got["gust"])
        return p

    def fetch_hgt(self, http, run, lead, tmp):
        return self._met_get(http, run, lead, tmp, ["hgt"])["hgt"]

    def fetch_humid(self, http, run, lead, tmp):
        return self._met_get(http, run, lead, tmp, ["td2", "rh7", "t5", "rh5"])

    def fetch_mslp(self, http, run, lead, tmp):
        # MSLET (Eta-model reduction) from the 13 km file; the 3 km file has it too but is much bigger
        got = self._ranges(http, self._url(run, lead, "2dfld.13km"),
                           lambda v, l, k: "mslp" if v == "MSLET" and l == "mean sea level" else None)
        if "mslp" not in got:
            raise NotAvailable(f"rrfs f{lead:03d}: MSLET not in idx")
        p = tmp / "rrfs_mslp.grib2"
        p.write_bytes(got["mslp"])
        return p

    def fetch_psfc(self, http, run, lead, tmp):
        got = self._ranges(http, self._url(run, lead, "2dfld.13km"),
                           lambda v, l, k: "psfc" if v == "PRES" and l == "surface" else None)
        if "psfc" not in got:
            raise NotAvailable(f"rrfs f{lead:03d}: surface PRES not in idx")
        p = tmp / "rrfs_psfc.grib2"
        p.write_bytes(got["psfc"])
        return p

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


def _together(jobs):
    """Run downloads side by side. A file or field that isn't there is left for whoever asks for it; the first
    other failure is raised once all have ended."""
    with ThreadPoolExecutor(6) as pool:
        for f in [pool.submit(j) for j in jobs]:
            try:
                f.result()
            except Failed:
                raise
            except NotAvailable:
                pass


def _hours(spec: str) -> tuple[int, ...]:
    """'0:48:1' or several ranges, '0:144:3,150:240:6'."""
    out: list[int] = []
    for part in spec.split(","):
        a, b, s = (int(x) for x in part.split(":"))
        out += [h for h in range(a, b + 1, s) if h not in out]
    return tuple(out)


class Ecmwf(Model):
    """ECMWF IFS open data, 0.25°, earth-relative winds (CC-BY-4.0). One GRIB2 file per step with a
    JSON-lines .index ({param, levtype, levelist, _offset, _length}); we byte-range single fields."""

    met_res_km = 25.0  # no surface height in the open data per step: DEM smoothed to this
    # Steps 93-144 name the gust 10fg3: the maximum over the 3 h before. 10fg is the maximum since the
    # previous post-processing step: 1 h up to step 90, 6 h from step 150.
    ALIASES: ClassVar[dict] = {("10fg", None): ("10fg3", None)}
    bases: ClassVar[tuple] = tuple(b for b in (ECMWF_MIRROR, ECMWF) if b)
    # what the ingest stores of a step: fetched together when its index is first read (a repair, by QuickHttp, wants one)
    STEP: ClassVar[tuple] = (("10u", None), ("10v", None), ("u", "700"), ("v", "700"), ("2t", None), ("t", "700"),
                             ("gh", "700"), ("tp", None), ("tcc", None), ("msl", None), ("sp", None), ("10fg", None),
                             ("10fg3", None))
    down: ClassVar[dict] = {}  # base -> when to try it again (time.monotonic), after it failed
    DOWN_S: ClassVar[float] = 1800.0
    system: ClassVar[str] = "ifs"
    tp_mm: ClassVar[float] = 1000.0  # tp is in metres of water

    def _stream(self, run: datetime) -> str:
        return "oper" if run.hour in (0, 12) else "scda"

    def _url(self, base: str, run: datetime, lead: int) -> str:
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        stream = self._stream(run)
        return f"{base}/{d}/{hh}z/{self.system}/0p25/{stream}/{d}{hh}0000-{lead}h-{stream}-fc.grib2"

    def _up(self) -> list[str]:
        """The places to ask, best first. One that failed is left out for a while, unless none is left."""
        return [b for b in self.bases if self.down.get(b, 0) <= time.monotonic()] or list(self.bases)

    def _ask(self, http, base, url: str, **kw) -> bytes:
        # with another place to turn to, one short try is enough
        return http.get(url, **kw, **({"once": True} if isinstance(http, Http) and base != self.bases[-1] else {}))

    def _mark_down(self, base: str, e: Exception):
        self.down[base] = time.monotonic() + self.DOWN_S
        log.warning("%s: %s; not asked again for %.0f min", self.key, e, self.DOWN_S / 60)

    def _index_file(self, base, run, lead, tmp) -> Path:
        return tmp / f"ecmwf_{run:%Y%m%d%H}_{lead}_{self.bases.index(base)}.index"

    def _index(self, http, base, run, lead, tmp) -> dict:
        p = self._index_file(base, run, lead, tmp)
        if not p.exists():  # read once per step, for all its fields
            p.write_bytes(self._ask(http, base, self._url(base, run, lead).replace(".grib2", ".index")))
        out = {}
        for line in p.read_text().splitlines():
            if line.strip():
                d = json.loads(line)
                out.setdefault((d["param"], d.get("levelist")), (d["_offset"], d["_length"]))
        return out

    def _get(self, http, run, lead, tmp, fields: dict) -> dict:
        """fields: name -> (param, levelist or None). Missing fields raise NotAvailable. A step's index and bytes
        come from one place; the next one is asked if the step isn't there or the server is in trouble. The mirror
        can have a run hours before the origin, so while a place can't be asked, a 404 elsewhere says nothing."""
        err, unsure = None, len(self._up()) < len(self.bases)
        for base in self._up():
            try:
                return self._get_from(http, base, run, lead, tmp, fields)
            except OutOfTime:
                raise
            except (NotAvailable, Outage) as e:
                if not isinstance(err, Outage):  # an outage anywhere: the file may well exist
                    err = e
                if isinstance(e, (Failed, Outage)):
                    unsure = True
                    self._mark_down(base, e)
        if unsure and not isinstance(err, Outage):
            raise (Later if isinstance(http, Http) else Outage)(str(err)) from err
        raise err

    def _get_from(self, http, base, run, lead, tmp, fields: dict) -> dict:
        first = not self._index_file(base, run, lead, tmp).exists()
        idx = self._index(http, base, run, lead, tmp)
        if first and isinstance(http, Http) and "tp" not in {k[0] for k in fields.values()}:
            _together([lambda k=k: self._field(http, base, run, lead, tmp, k, idx) for k in self.STEP if k in idx])
        out = {}
        for name, key in fields.items():
            if key not in idx:
                key = self.ALIASES.get(key, key)
            if key not in idx:
                raise NotAvailable(f"{self.key} {run:%Y%m%d%H} +{lead}: {key} not in index")
            out[name] = self._field(http, base, run, lead, tmp, key, idx)
        return out

    def _field(self, http, base, run, lead, tmp, key, idx) -> Path:
        off, n = idx[key]
        tag = f"{run:%Y%m%d%H}_{key[0]}{key[1] or ''}_{lead}"  # one file per field, run and step
        p = tmp / f"ecmwf_{tag}.grib2"
        if not p.exists():
            raw = tmp / f"ecmwf_{tag}.ccsds.grib2"
            raw.write_bytes(self._ask(http, base, self._url(base, run, lead), rng=(off, off + n - 1)))
            # GDAL here has no libaec: repack CCSDS (template 5.42) as simple packing
            r = subprocess.run(["grib_set", "-r", "-s", "packingType=grid_simple", str(raw), str(p)],
                               capture_output=True, text=True)
            raw.unlink(missing_ok=True)
            if r.returncode:
                p.unlink(missing_ok=True)
                raise ValueError(f"grib_set: {r.stderr.strip()[:200]}")
        return p

    def complete(self, http, run):
        for base in self._up():
            try:
                self._ask(http, base, self._url(base, run, self.leads[-1]).replace(".grib2", ".index"), head=True)
                return True
            except Failed as e:
                self._mark_down(base, e)
            except NotAvailable:
                pass
        return False

    def fetch(self, http, run, lead, level, tmp):
        f = {"10m": {"u": ("10u", None), "v": ("10v", None)}, "700": {"u": ("u", "700"), "v": ("v", "700")}}[level]
        got = self._get(http, run, lead, tmp, f)
        return got["u"], got["v"]

    def fetch_met(self, http, run, lead, tmp):
        out = self._get(http, run, lead, tmp, {"t2": ("2t", None), "t700": ("t", "700"), "z700": ("gh", "700")})
        out["apcp"] = self.fetch_apcp(http, run, lead, tmp)
        return out

    def precip_step(self, lead):
        i = self.leads.index(lead) if lead in self.leads else -1
        return lead - self.leads[i - 1] if i > 0 else None

    def fetch_apcp(self, http, run, lead, tmp):
        step = self.precip_step(lead)
        if not step:
            return None
        prev = lead - step
        now = self._get(http, run, lead, tmp, {"tp": ("tp", None)})["tp"]
        before = self._get(http, run, prev, tmp, {"tp": ("tp", None)})["tp"] if prev > 0 else None
        return now, step, before, self.tp_mm  # total since start

    def fetch_cloud(self, http, run, lead, tmp):
        return self._get(http, run, lead, tmp, {"total": ("tcc", None)})

    def fetch_humid(self, http, run, lead, tmp):
        return self._get(http, run, lead, tmp, {"td2": ("2d", None), "rh7": ("r", "700"),
                                                "t5": ("t", "500"), "rh5": ("r", "500")})

    def fetch_mslp(self, http, run, lead, tmp):
        return self._get(http, run, lead, tmp, {"mslp": ("msl", None)})["mslp"]

    def fetch_psfc(self, http, run, lead, tmp):
        return self._get(http, run, lead, tmp, {"psfc": ("sp", None)})["psfc"]

    def fetch_gust(self, http, run, lead, tmp):
        if lead == 0:
            raise NotAvailable("ecmwf: no gust at step 0")
        return self._get(http, run, lead, tmp, {"gust": ("10fg", None)})["gust"]


class Aifs(Ecmwf):
    """ECMWF AIFS Single open data: the AI model, with the grid, packing and index of the IFS (CC-BY-4.0).
    6-hourly only, and it has no gust: gusts are unknown, not calm."""

    system = "aifs-single"
    STEP = (*Ecmwf.STEP, ("lcc", None), ("mcc", None), ("hcc", None))
    tp_mm = 1.0  # unlike the IFS, its tp is in kg/m2 = mm

    def _stream(self, run):
        return "oper"  # all four runs

    def fetch_cloud(self, http, run, lead, tmp):
        return self._get(http, run, lead, tmp, {"total": ("tcc", None), "low": ("lcc", None),
                                                "mid": ("mcc", None), "high": ("hcc", None)})

    def fetch_gust(self, http, run, lead, tmp):
        raise NotAvailable("aifs: no gust")


class Gfs(Model):
    """NOAA GFS, 0.25° lat-lon, earth-relative winds (public domain). One GRIB2 file per step with a wgrib2 .idx;
    we byte-range single fields. The names are the same at every lead (checked f000-f384, 2026-12-25)."""

    met_res_km = 25.0
    has_hgt = True
    VARS: ClassVar[dict] = {
        "u10": ("UGRD", "10 m above ground"), "v10": ("VGRD", "10 m above ground"),
        "u700": ("UGRD", "700 mb"), "v700": ("VGRD", "700 mb"),
        "t2": ("TMP", "2 m above ground"), "t700": ("TMP", "700 mb"), "z700": ("HGT", "700 mb"),
        "hgt": ("HGT", "surface"), "gust": ("GUST", "surface"), "cloud": ("TCDC", "entire atmosphere"),
        "mslp": ("PRMSL", "mean sea level"), "psfc": ("PRES", "surface"),
        "td2": ("DPT", "2 m above ground"), "rh7": ("RH", "700 mb"), "t5": ("TMP", "500 mb"), "rh5": ("RH", "500 mb"),
    }

    # what the ingest stores of a step: fetched together when its index is first read
    STEP: ClassVar[tuple] = ("u10", "v10", "u700", "v700", "t2", "t700", "z700", "gust", "cloud", "mslp", "psfc")

    def _url(self, run: datetime, lead: int) -> str:
        d, hh = run.strftime("%Y%m%d"), run.strftime("%H")
        return f"{GFS}/gfs.{d}/{hh}/atmos/gfs.t{hh}z.pgrb2.0p25.f{lead:03d}"

    def complete(self, http, run):
        return http.exists(self._url(run, self.leads[-1]) + ".idx")

    def _record(self, http, run, lead, tmp, name: str, want) -> Path:
        """The first record for which want(variable, level, kind) is true, as a file."""
        url, stem = self._url(run, lead), f"gfs_{run:%Y%m%d%H}_{lead}"
        idx = tmp / f"{stem}.idx"
        if not idx.exists():  # read once per step, for all its fields
            idx.write_bytes(http.get(url + ".idx"))
            if isinstance(http, Http) and name in self.STEP:
                _together([lambda n=n: self._field(http, run, lead, tmp, n) for n in self.STEP])
        recs = [line.split(":") for line in idx.read_text().splitlines() if line.strip()]
        for i, r in enumerate(recs):
            if want(r[3], r[4], r[5]):
                p = tmp / f"{stem}_{name}.grib2"
                if not p.exists():
                    end = int(recs[i + 1][1]) - 1 if i + 1 < len(recs) else None
                    p.write_bytes(http.get(url, rng=(int(r[1]), end)))
                return p
        raise NotAvailable(f"gfs {run:%Y%m%d%H} f{lead:03d}: {name} not in idx")

    def _field(self, http, run, lead, tmp, name: str) -> Path:
        # the value at the lead ("120 hour fcst", "anl"), not the averages beside it
        return self._record(http, run, lead, tmp, name,
                            lambda v, l, k: (v, l) == self.VARS[name] and (k.endswith("hour fcst") or k == "anl"))

    def fetch(self, http, run, lead, level, tmp):
        return self._field(http, run, lead, tmp, f"u{level.removesuffix('m')}"), \
            self._field(http, run, lead, tmp, f"v{level.removesuffix('m')}")

    def fetch_met(self, http, run, lead, tmp):
        out = {k: self._field(http, run, lead, tmp, k) for k in ("t2", "t700", "z700")}
        out["apcp"] = self.fetch_apcp(http, run, lead, tmp)
        return out

    def precip_step(self, lead):
        i = self.leads.index(lead) if lead in self.leads else -1
        return lead - self.leads[i - 1] if i > 0 else None

    @staticmethod
    def _acc(kind: str) -> tuple[int, int] | None:
        """The hours an accumulation covers: '114-120 hour acc fcst' -> (114, 120), '0-5 day acc fcst' -> (0, 120)."""
        m = re.match(r"^(\d+)-(\d+) (hour|day) acc", kind)
        n = 24 if m and m.group(3) == "day" else 1
        return (int(m.group(1)) * n, int(m.group(2)) * n) if m else None

    def fetch_apcp(self, http, run, lead, tmp):
        """Precipitation comes since the last multiple of 6 h, and since the start. The first if it reaches back
        far enough, less the same total one step earlier where it starts before the step."""
        step = self.precip_step(lead)
        if not step:
            return None
        prev, start = lead - step, (lead - 1) // 6 * 6
        if prev < start:
            start = 0

        def total(end: int) -> Path:
            return self._record(http, run, end, tmp, f"apcp{start}",
                                lambda v, l, k: v == "APCP" and l == "surface" and self._acc(k) == (start, end))
        return (total(lead), step) if prev == start else (total(lead), step, total(prev))

    def fetch_cloud(self, http, run, lead, tmp):
        return {"total": self._field(http, run, lead, tmp, "cloud")}  # its layers would add ~2.3 MB a step

    def fetch_gust(self, http, run, lead, tmp):
        return self._field(http, run, lead, tmp, "gust")

    def fetch_mslp(self, http, run, lead, tmp):
        return self._field(http, run, lead, tmp, "mslp")

    def fetch_psfc(self, http, run, lead, tmp):
        return self._field(http, run, lead, tmp, "psfc")

    def fetch_hgt(self, http, run, lead, tmp):
        return self._field(http, run, lead, tmp, "hgt")

    def fetch_humid(self, http, run, lead, tmp):
        return {k: self._field(http, run, lead, tmp, k) for k in ("td2", "rh7", "t5", "rh5")}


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
    "rdps": Rdps("rdps", "RDPS 10 km",
                 _cycles(os.environ.get("SW_RDPS_CYCLES", "0,12")),
                 _hours(os.environ.get("SW_RDPS_LEADS", "0:84:3")), 4.0,
                 "ECCC RDPS, 10 km, 3-hourly, 84 h"),
    "gdps": Gdps("gdps", "GDPS 15 km",
                 _cycles(os.environ.get("SW_GDPS_CYCLES", "0,12")),
                 _hours(os.environ.get("SW_GDPS_LEADS", "0:168:3")), 4.5,
                 "ECCC GDPS, 15 km, 3-hourly, 7 days"),
    "ecmwf": Ecmwf("ecmwf", "ECMWF 25 km",
                   _cycles(os.environ.get("SW_ECMWF_CYCLES", "0,12")),
                   _hours(os.environ.get("SW_ECMWF_LEADS", "0:144:3,150:360:6")), 7.0,
                   "ECMWF IFS open data (CC-BY-4.0), 0.25°, 3-hourly to 6 days, 6-hourly to 15"),
    "aifs": Aifs("aifs", "AIFS 25 km",
                 _cycles(os.environ.get("SW_AIFS_CYCLES", "0,12")),
                 _hours(os.environ.get("SW_AIFS_LEADS", "0:264:6")), 5.0,
                 "ECMWF AIFS Single open data (CC-BY-4.0), AI model, 0.25°, 6-hourly to 11 days, no gusts"),
    "gfs": Gfs("gfs", "GFS 25 km",
               _cycles(os.environ.get("SW_GFS_CYCLES", "0,12")),
               _hours(os.environ.get("SW_GFS_LEADS", "0:120:3,126:264:6")), 5.0,
               "NOAA GFS, 0.25°, 3-hourly to 5 days, 6-hourly to 11"),
}
# aifs and gfs only run where SW_MODELS names them; to 264 h, so that the outlook's 10 days stay covered by a run a day old
ENABLED = [m for m in os.environ.get("SW_MODELS", "hrdps,rrfs,rdps,gdps,ecmwf").split(",") if m in MODELS]


def utcnow() -> datetime:
    return datetime.now(timezone.utc)
