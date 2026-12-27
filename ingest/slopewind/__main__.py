"""python -m slopewind <command>

  selftest   offline checks, no network (--no-gdal: only those that need nothing but numpy)
  probe      which runs exist per model, how far back, file sizes
  terrain    build terrain textures from MRDEM (once; --force to rebuild)
  check      compare HRDPS rotated winds with HRDPS's own wind-direction field
  once       one ingest pass (optionally: --models hrdps,gdps --max-hours N)
  verify     forecast-vs-station error statistics (--days N, default 30)
  heights    does a snow-depth correction of anemometer height beat a plain station scale? (--days)
  mixing     does stability (lapse rate to 700 hPa) or CAPE change how much 700 hPa wind mixes down? (--days)
  pblfill    HRDPS boundary-layer height at the stations from the ECCC mirror (--days)
  pbl        does a station above HRDPS's mixed layer need more of the 700 hPa wind? (--days)
  interp     error of rebuilding the hours between 3-hourly steps, u/v vs speed (--days)
  gapfill    past surface pressure at the gap-flow valley ends from the ECCC mirror (--days, --models)
  exposure   compare the calibration with and without the terrain exposure term (0.21 test)
  calib      fit the station calibration now and print it (writes verify/calib.json, pairs.json)
  decouple   decoupled hours (big model/station disagreement under an isothermal or inverted layer
             below 700 hPa), shares per model, and the coupled-only and inversion-factor tests (--days,
             --sens for other "isothermal" thresholds); writes verify/decouple.json
  snowverify snow scoreboard against BC snow pillows -> verify/snow.json (--backfill START END; --selftest)
  proffill   Open-Meteo archive temperatures at the pressure levels below 700 hPa, --days N (default 30),
             open stations only (--force: every station)
  stab       what stability.py has collected at the stations and pins, per model (--days, default 30)
  backfill   past observations (avcan months, GeoMet 30 d, winds.mobi 7 d) and Open-Meteo's model
             archive at every station, --days N (default 30); run once, or after adding stations
  loop       terrain if missing, then ingest every SW_INTERVAL_MIN minutes
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

from . import grib, ingest, terrain
from .sources import ECCC_HOSTS, MODELS, Http, NotAvailable, utcnow


def probe() -> int:
    http = Http()
    now = utcnow()
    out = {}
    for key, m in MODELS.items():
        runs = m.recent_runs(now, 24 * 8)
        found = []
        for r in runs:
            if m.complete(http, r):
                found.append(r.strftime("%Y%m%d%H"))
        out[key] = {"complete_runs": found, "oldest": found[-1] if found else None, "newest": found[0] if found else None}
        print(f"{key}: {len(found)} complete runs in last 8 days; newest {out[key]['newest']} oldest {out[key]['oldest']}")
    print(json.dumps({"requests": http.requests}))
    return 0


def check_rotation() -> int:
    """HRDPS 10 m wind direction from our rotated u/v vs HRDPS's own WDIR field."""
    http, m = Http(), MODELS["hrdps"]
    run = next(r for r in m.recent_runs(utcnow(), 48) if m.complete(http, r))
    lead = 6
    tmp = Path(tempfile.mkdtemp())
    up, vp = m.fetch(http, run, lead, "10m", tmp)
    u, v, info = grib.load_uv(str(up), str(vp))
    wp = tmp / "wdir.grib2"
    for h in ECCC_HOSTS:
        try:
            wp.write_bytes(http.get(m.wdir_url(h, run, lead)))
            break
        except NotAvailable:
            continue
    wdir, _ = grib.warp(str(wp))
    raw_u, _ = grib.warp(str(up))
    raw_v, _ = grib.warp(str(vp))

    def err(uu, vv):
        frm = (np.degrees(np.arctan2(-uu, -vv)) + 360) % 360  # meteorological "from" direction
        d = np.abs((frm - wdir + 180) % 360 - 180)
        spd = np.hypot(uu, vv)
        return float(np.median(d[spd > 2]))

    e_rot, e_raw = err(u, v), err(raw_u, raw_v)
    print(json.dumps({"run": run.strftime("%Y%m%d%H"), "lead": lead, **info,
                      "median_dir_error_rotated_deg": round(e_rot, 2),
                      "median_dir_error_unrotated_deg": round(e_raw, 2)}))
    ok = e_rot < 5
    print("PASS rotation matches HRDPS WDIR" if ok else "FAIL rotation does not match HRDPS WDIR")
    return 0 if ok else 1


def loop() -> int:
    every = float(os.environ.get("SW_INTERVAL_MIN", 15)) * 60
    terrain.build()
    while True:
        t0 = time.time()
        try:
            from . import snowverify
            snowverify.maybe_start()   # once a day, in its own thread; never raises
        except Exception:
            logging.exception("snowverify hook failed")
        try:
            ingest.run_once()
        except Exception:
            logging.exception("ingest pass failed")
        time.sleep(max(60, every - (time.time() - t0)))


def main(argv=None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    p = argparse.ArgumentParser(prog="slopewind")
    p.add_argument("cmd", choices=["selftest", "probe", "terrain", "check", "once", "verify", "calib", "exposure", "backfill", "gapfill", "heights", "interp", "mixing", "pbl", "pblfill", "stab", "decouple", "proffill", "snowverify", "loop"])
    p.add_argument("--days", type=float, default=30)
    p.add_argument("--force", action="store_true")
    p.add_argument("--models")
    p.add_argument("--max-hours", type=int)
    p.add_argument("--sens", action="store_true")
    p.add_argument("--backfill", nargs=2, metavar=("START", "END"), help="snowverify: fetch forecasts for these dates (YYYY-MM-DD)")
    p.add_argument("--selftest", action="store_true", help="snowverify: offline checks")
    p.add_argument("--no-gdal", action="store_true", help="selftest: skip the checks that need GDAL")
    a = p.parse_args(argv)
    if a.cmd != "selftest":
        from osgeo import gdal, osr  # noqa: F401  (without GDAL, stop here and not model by model)
    if a.cmd == "selftest":
        from . import tests
        return tests.run(a.no_gdal)
    if a.cmd == "probe":
        return probe()
    if a.cmd == "terrain":
        print(json.dumps(terrain.build(a.force), indent=1))
        return 0
    if a.cmd == "check":
        return check_rotation()
    if a.cmd == "verify":
        from . import verify
        print(verify.report(a.days))
        return 0
    if a.cmd in ("pbl", "pblfill"):
        from . import checks
        print(json.dumps(checks.pbl(a.days) if a.cmd == "pbl" else checks.pbl_backfill(a.days), indent=1))
        return 0
    if a.cmd in ("heights", "interp", "mixing"):
        from . import checks
        print(json.dumps(getattr(checks, a.cmd)(a.days, a.models or "hrdps"), indent=1))
        return 0
    if a.cmd == "stab":
        from . import stability
        print(json.dumps(stability.summary(a.days), indent=1))
        return 0
    if a.cmd == "decouple":
        from . import decouple
        from .store import write_json
        out = decouple.run(a.days, sens=a.sens)
        write_json(decouple.OUT, out)
        print(json.dumps({k: v for k, v in out.items() if k not in ("flags", "stations")}, indent=1))
        return 0
    if a.cmd == "snowverify":
        from datetime import date as _date
        from . import snowverify
        if a.selftest:
            from .tests.snowverify import selfcheck
            res = selfcheck()
            for n, ok in res:
                print(f"{'PASS' if ok else 'FAIL'}  {n}")
            return 0 if all(ok for _, ok in res) else 1
        print(json.dumps(snowverify.update(tuple(_date.fromisoformat(x) for x in a.backfill) if a.backfill else None), indent=1))
        return 0
    if a.cmd == "proffill":
        from . import archive
        print(json.dumps(archive.proffill(a.days, (a.models or ",".join(archive.PROF_LEVELS)).split(","), not a.force), indent=1))
        return 0
    if a.cmd == "gapfill":
        from . import gap
        print(json.dumps(gap.backfill(a.days, (a.models or "hrdps,rdps,gdps").split(",")), indent=1))
        return 0
    if a.cmd == "exposure":
        from . import calib
        print(calib.exposure_report())
        return 0
    if a.cmd == "calib":
        from . import calib
        calib.publish(force=True)
        print(calib.report())
        return 0
    if a.cmd == "backfill":
        from . import archive, stations
        print(json.dumps({"obs": stations.backfill_obs(int(a.days)), "archive": archive.update(days=a.days)}, indent=1))
        return 0
    if a.cmd == "once":
        r = ingest.run_once(a.models.split(",") if a.models else None, a.max_hours)
        print(json.dumps(r, indent=1))
        return 0
    return loop()


if __name__ == "__main__":
    sys.exit(main())
