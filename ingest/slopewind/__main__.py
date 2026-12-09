"""python -m slopewind <command>

  selftest   offline checks of the maths (no network)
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
  backfill   past observations (avcan months, GeoMet 30 d, winds.mobi 7 d) and Open-Meteo's model
             archive at every station, --days N (default 30); run once, or after adding stations
  loop       terrain if missing, then ingest every SW_INTERVAL_MIN minutes
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import logging
import os
import sys
import tempfile
import time
from datetime import timedelta
from pathlib import Path

import numpy as np

from . import grib, ingest, terrain
from . import grid as G
from .sources import ECCC_HOSTS, MODELS, Http, NotAvailable, utcnow


def selftest() -> int:
    ok = True

    def check(name, cond, detail=""):
        nonlocal ok
        ok &= bool(cond)
        print(f"{'PASS' if cond else 'FAIL'}  {name} {detail}")

    # 1. A plane rising to the west at 20°: faces east, downslope = (+1, 0).
    g = G.Grid(G.TERRAIN.xmin, G.TERRAIN.ymax - 50 * G.TERRAIN.dy, G.TERRAIN.xmin + 50 * G.TERRAIN.dx,
               G.TERRAIN.ymax, 50, 50)
    ground = g.dx * np.cos(np.radians(g.row_lats()))[:, None]
    x_m = np.cumsum(np.broadcast_to(ground, (50, 50)), axis=1)
    z = 2000 - np.tan(np.radians(20)) * x_m
    de, dn, slope, hs, _ = terrain.derive(z, g)
    c = (slice(5, -5), slice(5, -5))
    check("plane slope", abs(slope[c].mean() - 20) < 0.05, f"{slope[c].mean():.3f}°")
    check("plane downslope east", abs(de[c].mean() - 1) < 1e-3 and abs(dn[c]).max() < 1e-3,
          f"({de[c].mean():.3f}, {dn[c].mean():.3f})")
    # 2. Upslope formula: a west wind (blowing east) hitting a west-facing slope blows uphill.
    u, v = 10.0, 0.0           # m/s towards the east
    d_e, d_n = -1.0, 0.0       # west-facing slope: downslope points west
    up = -(u * d_e + v * d_n) * 3.6
    check("west wind on west face is upslope", up > 0, f"{up:+.1f} km/h")
    # 3. Encode / decode round trip.
    rgba, elev = terrain.encode(de, dn, slope, hs, np.full_like(de, 2345.0))
    check("encode slope", abs(rgba[c][..., 2].mean() / 255 * 90 - 20) < 0.4)
    check("encode elev", abs(terrain.ELEV_OFFSET + elev.mean() * terrain.ELEV_STEP - 2345) < terrain.ELEV_STEP)
    # 4. Rotation: a plain lat/lon grid's x axis is due east; UTM 11N is rotated by convergence.
    from osgeo import osr
    s = osr.SpatialReference()
    s.ImportFromEPSG(4326)
    th = grib.axis_bearing(s.ExportToWkt())
    check("lat/lon x axis is east", np.abs(np.degrees(th)).max() < 0.01)
    s.ImportFromEPSG(32611)
    th = np.degrees(grib.axis_bearing(s.ExportToWkt()))
    lat0 = np.mean(G.BBOX[1::2])
    expect = -(np.mean(G.BBOX[0::2]) - -117) * np.sin(np.radians(lat0))  # east of the CM grid north is east of true north, so grid x turns clockwise
    check("UTM 11N convergence", abs(th.mean() - expect) < 0.1, f"{th.mean():.2f}° vs {expect:.2f}°")
    uu, vv = grib.rotate(np.array([1.0]), np.array([0.0]), np.array([np.pi / 2]))
    check("rotate 90°", abs(uu[0]) < 1e-9 and abs(vv[0] - 1) < 1e-9)
    # 4b. Gap flow: Bernoulli speed, site classes, stability.
    from . import gap
    check("gap estimate 1 hPa", abs(gap.estimate(1.0) - gap.GAP_K * (200 / gap.RHO) ** 0.5 * 3.6) < 1e-9,
          f"{gap.estimate(1.0):.1f} km/h")
    check("gap estimate grows with sqrt dp", abs(gap.estimate(4.0) / gap.estimate(1.0) - 2) < 1e-9)
    walls = [500] * 16
    check("bowl", gap.classify(walls)["kind"] == "bowl")
    basin = walls[:]
    basin[3:6] = [0, 0, 0]  # open to 67.5-112.5: outlet east, head west
    cb = gap.classify(basin)
    check("basin outlet and head", cb["kind"] == "basin" and cb["outlet"] == 90 and cb["head"] == 270, str(cb))
    valley = walls[:]
    valley[0], valley[8] = 0, 0
    check("valley", gap.classify(valley)["kind"] == "valley")
    class _Dem:  # synthetic terrain in metres east (x) / north (y) of 51N 115W
        def __init__(self, f): self.f = f
        def at(self, lat, lon):
            import numpy as _np
            y = (_np.asarray(lat, float) - 51) * 111320.0
            x = (_np.asarray(lon, float) + 115) * 111320.0 * 0.6293
            return self.f(x, y).astype(_np.float32)
    saddle = _Dem(lambda x, y: 2000 - 0.06 * abs(x) + 0.15 * abs(y))     # E-W pass between walls
    trough = _Dem(lambda x, y: 2000 + 0.0 * x + 0.15 * abs(y))            # flat-floored valley
    check("pass: walls by fan", gap.wall_rise(saddle, 51, -115, 0, 2000) > 300)
    check("pass found", gap.is_saddle(saddle, 51, -115, 90, 2000))
    check("valley is not a pass", not gap.is_saddle(trough, 51, -115, 90, 2000))
    check("smooth factor", 1.3 < gap.SMOOTH_MAX < 1.6 and gap.smooth_factor(0) == 1, f"{gap.SMOOTH_MAX:.2f}")
    fr = gap.froude(15.0, -10.0, -8.0, 3000.0, 1400.0, 800.0)
    check("stable layer gives a Froude number", fr is not None and 0.1 < fr < 5, f"{fr}")
    check("unstable layer gives none", gap.froude(15.0, 10.0, -20.0, 3000.0, 1400.0, 800.0) is None)
    # 4c. Calibration and new station feeds.
    from . import calib, stations as stn
    w, b, a = calib.shrink(72, 1.0, 0.5, 0.0, 1.0)
    check("shrink halfway at N0", abs(a - 0.5) < 1e-9 and abs(w - 0.5) < 1e-9 and abs(b - 0.5 ** 0.5) < 1e-9, f"w={w:.2f} b={b:.3f}")
    check("smoothstep fit", abs(calib.smooth(np.array([2000.0]), 1000, 3000, 0.6)[0] - 0.3) < 1e-9)
    sm, om = np.array([10.0, 10.0, 10.0, 10.0]), np.array([5.0, 8.0, 9.0, 40.0])
    check("MAE scale is a weighted median (an outlier doesn't drag it)", abs(calib.mae_scale(sm, om) - 0.8) < 1e-9, f"{calib.mae_scale(sm, om)}")
    from . import verify as vf
    site = {"table": {"0": [1.5, 10.0]}, "box": {"2500": {"0": 1.2}, "domain": {"0": 1.0}}}
    check("WindNinja ratio per model cell", vf.wn_model_table(site, "2500")["0"] == [1.25, 10.0] and vf.wn_model_table(site, None)["0"] == [1.5, 10.0])
    samples = [{"_id": 3600 * 10 + 60 * m, "w-avg": 10.0 + m % 2, "w-max": 20.0, "w-dir": 270, "temp": -5} for m in range(0, 60, 5)]
    hh = stn.hourly(samples)
    check("winds.mobi hourly mean", len(hh["times"]) == 1 and hh["spd"][0] == 10.5 and hh["dir"][0] == 270 and hh["gust"][-1] == 20.0, str(hh["spd"]))
    check("dedupe same site", not stn.dedupe([{"lat": 51.0, "lng": -115.0}], [{"lat": 51.001, "lng": -115.001}]))
    # 5. Tiles read with a 1-pixel halo give exactly the whole-grid gradients (no seams).
    from osgeo import gdal
    rng = np.random.default_rng(1)
    gz = G.Grid(g.xmin, g.ymin, g.xmax, g.ymax, 50, 50)
    zz = (np.cumsum(np.cumsum(rng.normal(size=(50, 50)), 0), 1) * 5 + 2000).astype(np.float32)
    mem = gdal.GetDriverByName("MEM").Create("", 50, 50, 1, gdal.GDT_Float32)
    mem.GetRasterBand(1).WriteArray(zz)
    whole = terrain.derive(zz, gz)[2]
    whole_tpi = terrain.tpi_padded(np.pad(zz, 5, mode="edge"), 5)
    worst, wtp = 0.0, 0.0
    for y0 in (0, 20):
        for x0 in (0, 30):
            w, h = (30 if x0 == 0 else 20), (20 if y0 == 0 else 30)
            zp = terrain._read_padded(mem.GetRasterBand(1), gz, x0, y0, w, h)
            part = terrain.derive_padded(zp, gz.dx, gz.row_lats(np.arange(y0, y0 + h)))[2]
            worst = max(worst, float(np.abs(part - whole[y0:y0 + h, x0:x0 + w]).max()))
            zp5 = terrain._read_padded(mem.GetRasterBand(1), gz, x0, y0, w, h, 5)
            tp = terrain.tpi_padded(zp5, 5)
            wtp = max(wtp, float(np.abs(tp - whole_tpi[y0:y0 + h, x0:x0 + w]).max()))
    check("tiled slope matches whole grid", worst < 1e-4, f"max diff {worst:.2e}°")
    check("tiled position index matches whole grid", wtp < 1e-3, f"max diff {wtp:.2e} m")
    bump = np.zeros((21, 21)); bump[10, 10] = 121.0
    check("position index of a lone peak", abs(terrain.tpi_padded(np.pad(bump, 5, mode="edge"), 5)[10, 10] - 120.0) < 1e-9)
    from . import checks, gap as gapm
    check("log profile: 10 m from 5 m over snow", abs(float(checks.log_profile(10, 5, 10)) - 10 * math.log(1000) / math.log(500)) < 1e-9)
    check("1 m of snow under a 4 m mast reads lower", 0.9 < float(checks.snow_factor(100, 4.0)) < 0.97)
    check("valley-floor pressure: same height is unchanged", abs(float(gapm.to_floor(900.0, 1500, 0, 1500)) - 900.0) < 1e-9)
    check("valley-floor pressure: 100 m down adds ~11-12 hPa", 10.5 < float(gapm.to_floor(900.0, 1500, -5, 1400)) - 900 < 12.5)
    # 6. Browser tiles of the hourly grids: they reassemble to the full grid exactly, and the
    #    overview is the box mean of the real cells (edge boxes partial, MISSING left out).
    from . import tiles
    for ny_, nx_ in ((G.WIND.ny, G.WIND.nx), (130, 128), (5, 3)):
        full = rng.integers(-3000, 3000, size=(ny_, nx_, 8)).astype("<i2")
        full[0, 0, 1] = tiles.MISSING
        back = np.full_like(full, 7)
        with tempfile.TemporaryDirectory() as d:
            tiles.write(Path(d), full)
            sp = tiles.spec(G.Grid(0, 0, 1, 1, nx_, ny_))
            for ty in range(sp["rows"]):
                for tx in range(sp["cols"]):
                    h, w = min(tiles.SIZE, ny_ - ty * tiles.SIZE), min(tiles.SIZE, nx_ - tx * tiles.SIZE)
                    t = np.frombuffer((Path(d) / f"{tx}_{ty}.bin").read_bytes(), "<i2").reshape(h, w, 8)
                    back[ty * tiles.SIZE:ty * tiles.SIZE + h, tx * tiles.SIZE:tx * tiles.SIZE + w] = t
            o = np.frombuffer((Path(d) / "o.bin").read_bytes(), "<i2").reshape(sp["ovny"], sp["ovnx"], 8)
            gz_ok = gzip.decompress((Path(d) / "o.bin.gz").read_bytes()) == o.tobytes()
        want = np.zeros_like(o)
        for j in range(sp["ovny"]):
            for i in range(sp["ovnx"]):
                box = full[j * tiles.OV:(j + 1) * tiles.OV, i * tiles.OV:(i + 1) * tiles.OV].reshape(-1, 8).astype(float)
                for k in range(8):
                    v = box[:, k][box[:, k] != tiles.MISSING]
                    want[j, i, k] = np.rint(v.mean()) if len(v) else tiles.MISSING
        check(f"tiles reassemble {nx_}x{ny_}", np.array_equal(back, full), f"{sp['cols']}x{sp['rows']} tiles")
        check(f"overview is the box mean {nx_}x{ny_}", np.array_equal(o, want) and gz_ok, f"{sp['ovnx']}x{sp['ovny']}")
    check("tile spec of the wind grid", tiles.spec() == {"size": 64, "cols": -(-G.WIND.nx // 64), "rows": -(-G.WIND.ny // 64),
                                                      "ov": 4, "ovnx": -(-G.WIND.nx // 4), "ovny": -(-G.WIND.ny // 4)}, str(tiles.spec()))
    print(f"terrain grid {G.TERRAIN.nx}x{G.TERRAIN.ny}, wind grid {G.WIND.nx}x{G.WIND.ny}")
    return 0 if ok else 1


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
            ingest.run_once()
        except Exception:
            logging.exception("ingest pass failed")
        time.sleep(max(60, every - (time.time() - t0)))


def main(argv=None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    p = argparse.ArgumentParser(prog="slopewind")
    p.add_argument("cmd", choices=["selftest", "probe", "terrain", "check", "once", "verify", "calib", "exposure", "backfill", "gapfill", "heights", "interp", "mixing", "pbl", "pblfill", "loop"])
    p.add_argument("--days", type=float, default=30)
    p.add_argument("--force", action="store_true")
    p.add_argument("--models")
    p.add_argument("--max-hours", type=int)
    a = p.parse_args(argv)
    if a.cmd == "selftest":
        return selftest()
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
