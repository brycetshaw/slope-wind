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
import base64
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
    # 7. Large areas (0.29). Point series built band by band are byte-identical to the old whole-grid build.
    from . import series, snow
    from .store import write_bin as _wb

    def series_whole(data, model, keys, kind, g):  # the pre-0.29 build, kept here as the reference
        prefix = {"met": "m", "cloud": "c", "gust": "g"}.get(kind, "")
        planes = 1 if kind == "gust" else 4
        fill = -1 if kind in ("cloud", "gust") else tiles.MISSING
        cube = np.full((len(keys), g.ny, g.nx, planes), fill, "<i2")
        gone = []
        for i, k in enumerate(keys):
            try:
                cube[i] = np.frombuffer((data / kind / model / f"{k}.bin").read_bytes(), "<i2").reshape(g.ny, g.nx, planes)
            except (FileNotFoundError, ValueError):
                gone.append(i)
        res = {}
        for by in range(0, g.ny, series.BLOCK):
            for bx in range(0, g.nx, series.BLOCK):
                blk = np.full((len(keys), series.BLOCK, series.BLOCK, planes), -1 if kind == "gust" else 0, "<i2")
                part = cube[:, by:by + series.BLOCK, bx:bx + series.BLOCK]
                blk[:, :part.shape[1], :part.shape[2]] = part
                if fill == tiles.MISSING:
                    blk[gone] = fill
                res[f"{prefix}{bx // series.BLOCK}_{by // series.BLOCK}.bin"] = blk.tobytes()
        return res

    gs = G.Grid(0, 0, 1, 1, 21, 19)
    keys = [f"20261201{h:02d}" for h in range(7)]
    same_series = True
    with tempfile.TemporaryDirectory() as d:
        data = Path(d)
        for kind, planes in (("wind", 4), ("met", 4), ("cloud", 4), ("gust", 1)):
            for i, k in enumerate(keys):
                if i == 2:
                    continue  # a missing hour
                n = gs.ny * gs.nx * planes - (5 if i == 4 else 0)  # and a short (bad) file
                _wb(data / kind / "m" / f"{k}.bin", rng.integers(-3000, 3000, size=n).astype("<i2").tobytes())
            series.rebuild("m", keys, kind, g=gs, data=data)
            want = series_whole(data, "m", keys, kind, gs)
            got = {p.name: p.read_bytes() for p in (data / "series" / "m").glob("*.bin")
                   if p.name[:1].isdigit() == (kind == "wind") and (kind == "wind" or p.name[0] == kind[0])}
            same_series &= got == want
    check("series by bands = whole-grid build (byte for byte)", same_series, f"{len(want)} blocks per kind")
    # Snow transport by bands of rows: the same bytes whatever the band height.
    with tempfile.TemporaryDirectory() as d:
        data = Path(d)
        sk = [f"202612{1 + h // 24:02d}{h % 24:02d}" for h in range(0, 60, 1) if h not in (7, 8)]
        for k in sk:
            _wb(data / "wind" / "m" / f"{k}.bin", rng.integers(-2500, 2500, size=gs.ny * gs.nx * 4).astype("<i2").tobytes())
        mk = sk[::3]
        for k in mk:
            a = np.stack([rng.integers(-1500, 300, (gs.ny, gs.nx)), rng.integers(-2500, -500, (gs.ny, gs.nx)),
                          rng.integers(2600, 3200, (gs.ny, gs.nx)), rng.integers(0, 300, (gs.ny, gs.nx))], -1)
            _wb(data / "met" / "m" / f"{k}.bin", a.astype("<i2").tobytes())
        _wb(data / "met" / "m" / "hgt.bin", rng.integers(500, 2500, gs.ny * gs.nx).astype("<i2").tobytes())
        mm = {"hours": {k: 1 for k in sk}, "met": {k: 1 for k in mk}}
        snow.build("m", mm, g=gs, data=data, band=1000)
        one = {str(p.relative_to(data)): p.read_bytes() for p in (data / "snow" / "m").rglob("*.bin")}
        for p in (data / "snow" / "m").rglob("*"):
            if p.is_file():
                p.unlink()
        snow.build("m", mm, g=gs, data=data, band=4)
        banded = {str(p.relative_to(data)): p.read_bytes() for p in (data / "snow" / "m").rglob("*.bin")}
        moving = any(np.frombuffer(v, "<i2").any() for v in one.values())
        check("snow transport by bands = one band", one == banded and moving and not (data / "snow" / "m" / ".stage").exists(),
              f"{len(one)} files")
    # Partial model coverage: missing cells (outside a model's domain) are filled from their neighbours.
    a = np.add.outer(np.arange(30.0), np.arange(40.0)).astype(np.float32)
    bad = np.zeros_like(a, bool)
    bad[-4:, :5] = True
    f = grib.fill_nearest(np.where(bad, np.nan, a), bad)
    check("fill outside the source grid", np.array_equal(f[~bad], a[~bad]) and np.isfinite(f).all()
          and np.abs(f[bad] - a[bad]).max() < 8, f"max diff {np.abs(f[bad] - a[bad]).max():.1f}")
    # Terrain pyramid: today's area keeps its three levels; BC + Alberta gets two coarser ones.
    def area(w, s_, e, n):
        x0, y0, x1, y1 = G.merc_x(w), G.merc_y(s_), G.merc_x(e), G.merc_y(n)
        res = 30 / math.cos(math.radians((s_ + n) / 2))
        return G.Grid(x0, y0, x1, y1, round((x1 - x0) / res), round((y1 - y0) / res))
    lv_today = terrain.levels(area(-118.75, 50.45, -114.6, 53.0))
    check("terrain levels, today's area", lv_today == [("270", 9, 0), ("90", 3, 9), ("30", 1, 11)], str(lv_today))
    lv_wc = terrain.levels(area(-139.1, 48.3, -110.0, 60.0))
    check("terrain levels, BC + Alberta", lv_wc == [("2430", 81, 0), ("810", 27, 5), ("270", 9, 7), ("90", 3, 9), ("30", 1, 11)], str(lv_wc))
    # No-data: empty tiles aren't written, the bitmap says which exist, no-data pixels carry de = dn = 0.
    with tempfile.TemporaryDirectory() as d:
        zt = zz.copy()
        zt[:, :20] = -9999      # tiles in columns 0-1 (of 10 px) hold no data at all, column 2 only partly
        zt[:, 25] = -9999
        drv = gdal.GetDriverByName("GTiff").Create(f"{d}/dem.tif", 50, 50, 1, gdal.GDT_Float32)
        drv.GetRasterBand(1).WriteArray(zt)
        drv = None
        lm = terrain.build_level("t", gz, f"{d}/dem.tif", 10, Path(d))
        files = sorted(p.name for p in Path(d, "t").glob("*.bin"))
        have = [bool(base64.b64decode(lm["have"])[i >> 3] >> (i & 7) & 1) for i in range(25)]
        raw = np.frombuffer(Path(d, "t", "2_0.bin").read_bytes(), np.uint8).reshape(5, 10, 10)
        planes = np.cumsum(raw.astype(np.int64), axis=2) % 256
        check("empty terrain tiles skipped", len(files) == 15 and have == [c >= 2 for r in range(5) for c in range(5)], f"{len(files)} files")
        check("no-data pixels marked", (planes[0, :, 5] == 0).all() and (planes[1, :, 5] == 0).all()
              and (np.hypot(planes[0, :, 4] / 127.5 - 1, planes[1, :, 4] / 127.5 - 1) < 1.01).all())
    # Pin terrain (pinterrain.py): the pixel the browser reads. A tile with three no-data columns; a pin in a
    # valid column reads the encoded values, one in a no-data column or outside the grid is null (no DEM); one whose
    # tile can't be read is left out (not computed yet), and the file written before is not wiped.
    from . import pinterrain as PT
    with tempfile.TemporaryDirectory() as d:
        dd = Path(d)
        enc = {"elev_offset": terrain.ELEV_OFFSET, "elev_step": terrain.ELEV_STEP}
        tg = G.Grid(0.0, 1000.0, 1000.0, 2000.0, 10, 10)  # a 1000 m square of 10 px, one tile
        slope_b, de_b, dn_b, el_b = 64, 200, 100, 20
        rgba = np.zeros((10, 10, 4), np.uint8)
        rgba[..., 0], rgba[..., 1], rgba[..., 2] = de_b, dn_b, slope_b
        rgba[:, :3, :2] = 0  # no DEM in the first three columns
        elev = np.full((10, 10), el_b, np.uint8)
        elev[:, :3] = 0
        planes = np.concatenate([np.moveaxis(rgba, -1, 0), elev[None]], axis=0)
        (dd / "10").mkdir()
        (dd / "10" / "0_0.bin").write_bytes(np.ascontiguousarray(np.diff(planes.astype(np.int16), axis=2, prepend=0).astype(np.uint8)).tobytes())
        pm = {"grid": tg.as_dict(), "encoding": enc, "order": ["10"], "built": "v1",
              "levels": {"10": {"nx": 10, "ny": 10, "tile": 10, "cols": 1, "rows": 1, "minzoom": 0}}}
        lnglat = lambda x, y: (math.degrees(x / G.R), math.degrees(2 * math.atan(math.exp(y / G.R)) - math.pi / 2))  # noqa: E731
        lg, lt = lnglat(550.0, 1550.0)
        at = PT.sample(pm, lg, lt, dd)
        de, dn = de_b / 127.5 - 1, dn_b / 127.5 - 1
        check("pin terrain: the encoded pixel, as the browser decodes it",
              at and abs(at["slope"] - slope_b / 255 * 90) < 1e-4 and abs(at["elev"] - (terrain.ELEV_OFFSET + el_b * terrain.ELEV_STEP)) < 1e-9
              and abs(at["de"] - de / math.hypot(de, dn)) < 1e-5, f"{at}")
        check("pin terrain: no DEM and outside the grid are none",
              PT.sample(pm, *lnglat(150.0, 1550.0), dd) is None and PT.sample(pm, *lnglat(5000.0, 1550.0), dd) is None)
        out = dd / "pinterrain.json"
        pins = [{"id": "pin:a", "lng": lg, "lat": lt}, {"id": "pin:b", "lng": lnglat(150.0, 1550.0)[0], "lat": lnglat(150.0, 1550.0)[1]}]
        PT.publish(pins, pm, out, dd)
        got = json.loads(out.read_text())
        check("pin terrain: file has a version, and null for a pin with no DEM",
              got["version"] == "v1" and got["pins"]["b"] is None and got["pins"]["a"]["lng"] == lg, str(got))
        (dd / "10" / "0_0.bin").unlink()  # the tile is gone
        rep = PT.publish([*pins, {"id": "pin:c", "lng": lnglat(900.0, 1900.0)[0], "lat": lnglat(900.0, 1900.0)[1]}], pm, out, dd)
        check("pin terrain: unmoved pins reused, an unreadable one left out",
              json.loads(out.read_text())["pins"] == got["pins"] and rep["failed"] == 1, f"{rep}")
        check("pin terrain: nothing readable (new version, no pins) keeps the file",
              PT.publish(pins, {**pm, "built": "v2"}, out, dd)["failed"] == 2 and PT.publish([], pm, out, dd) == {"skipped": 1}
              and json.loads(out.read_text())["version"] == "v1")
    # Stability (stability.py): an inversion is stable, a deep mixed layer under strong shear isn't,
    # a warm moist parcel under a cold 500 hPa is unstable, and the Haines index spans 2..6.
    from . import stability as S
    ps = float(S.ground_pressure(0.0, -20.0, 3000.0, 0.0))
    check("ground pressure from the 700 hPa height", 1000 < ps < 1060, f"{ps:.0f} hPa")
    inv = S.bulk_ri(-15.0, -5.0, 3000.0, 1000.0, 1.0, 0.0, 3.0, 0.0)
    mix = S.bulk_ri(5.0, -14.0, 3000.0, 1000.0, 2.0, 0.0, 17.0, 0.0)
    check("Richardson: inversion stable, mixed layer not", inv > 1 and mix < 0.25, f"{inv:.2f} {mix:.2f}")
    check("Richardson: none when the ground is near 700 hPa", S.bulk_ri(-5.0, -6.0, 3000.0, 2900.0, 0, 0, 5, 0) is None)
    wet = S.lifted_index(30.0, 22.0, 1000.0, -12.0)
    cold = S.lifted_index(-10.0, -15.0, 900.0, -30.0)
    check("lifted index: humid summer unstable, cold winter stable", wet < -3 and cold > 3, f"{wet:.1f} {cold:.1f}")
    check("Haines index 6 dry/unstable, 2 moist/stable",
          S.haines_high(5.0, -20.0, 10.0) == 6 and S.haines_high(-5.0, -20.0, 95.0) == 2)
    # Decoupling (0.35): a valley cold pool (station -15 °C at 1000 m under -8 °C at 1500 m) is a stable
    # layer; a well-mixed afternoon (-7 °C/km all the way) isn't; heights from 700 hPa come out in order.
    from . import decouple as DC
    lv = DC.level_heights(-12.0, 3000.0, {850: -2.0, 800: -5.0, 750: -9.0})
    check("pressure-level heights below 700 hPa", 1350 < lv[850][0] < lv[800][0] < lv[750][0] < 3000,
          " ".join(f"{p}:{z:.0f}" for p, (z, _) in sorted(lv.items())))
    cold = DC.stable_layer(DC.profile((1000.0, -15.0), 900.0, {1: (1500.0, -8.0), 2: (2200.0, -10.0)}, (3000.0, -15.0)))
    mixed = DC.stable_layer(DC.profile((1000.0, 3.0), 900.0, {1: (1500.0, -0.5), 2: (2200.0, -5.4)}, (3000.0, -11.0)))
    check("decouple: cold pool is a stable layer, mixed afternoon isn't", cold[0] is True and mixed[0] is False,
          f"{cold} {mixed}")
    check("decouple: layers thinner than 200 m are merged", DC.stable_layer([(1000.0, -5.0), (1100.0, -4.0), (1400.0, -7.0)])[0] is False)
    # Valley axis (0.36): an east-west valley 600 m deep has its axis at 90 deg and sits below its horizon;
    # on a north-south ridge crest the lowest horizon is across it (90 deg, where the land falls away) and it
    # looks down on everything (hmean < 0: what the ridge check keys on); turns go to the nearer end.
    from . import axis as AX
    res, halo = 90.0, int(AX.R_M / 90.0) + 2
    yy, xx = np.mgrid[-halo:halo + 1, -halo:halo + 1] * res
    val = AX._horizon(1000.0 + 600.0 * (1 - np.exp(-(yy / 3000.0) ** 2)), halo, res)
    rid = AX._horizon(2500.0 - 800.0 * (1 - np.exp(-(xx / 3000.0) ** 2)), halo, res)
    check("valley axis: E-W valley 90 deg, below its horizon", abs(val["axis"] - 90) < 3 and val["hmean"] > 0, f"{val}")
    check("valley axis: N-S ridge reads across (90 deg), above its horizon", abs(rid["axis"] - 90) < 3 and rid["hmean"] < 0, f"{rid}")
    tw = AX.toward(np.array([60.0, 230.0, 310.0]), 90.0, 0.5)
    check("valley axis: turns toward the nearer end", np.allclose(tw, [75.0, 250.0, 290.0]), f"{tw}")
    tw = AX.toward(np.array([30.0, 179.0, 181.0]), 90.0, 0.8)
    check("valley axis: the turn fades out across the valley", np.allclose(tw, [62.0, 179.0, 181.0], atol=2), f"{tw}")
    d = S.derive({"t2": -15.0, "t7": -5.0, "z7": 3000.0, "hgt": 1000.0, "u10": 1.0, "v10": 0.0, "u7": 3.0, "v7": 0.0})
    check("derive: dry set gives Ri and lapse rate only", d["ri"] > 1 and d["lapse_g7"] < 0 and d["li"] is None)
    # 0.32 station arrow: a station that always sees the wind 30° anticlockwise of the model's, at 0.8 of its
    # speed, gets that turn back (a little less: it is pulled toward no turn by n / (n + 72)).
    import types
    from . import calib as C
    rng = np.random.default_rng(1)
    th = rng.uniform(-np.pi, np.pi, 2000)
    V = 10 * np.exp(1j * th)
    O = 0.8 * np.exp(1j * np.radians(30)) * V
    ob = np.abs(O) * 3.6
    od = (np.degrees(np.arctan2(-O.real, -O.imag)) + 360) % 360
    fake = types.SimpleNamespace(obs=ob, odir=od, u10=V.real, v10=V.imag, u7=V.real, v7=V.imag)
    z = C.fit_arrow(fake, np.ones(len(th), bool), 0.0, False, 0.8)
    c = C.arrow_apply(z, V[:1])[0] / V[0]
    turn = float(np.degrees(np.angle(c)))
    check("station arrow recovers a 30° turn", 26 < turn < 30.5 and abs(abs(c) - 0.8) < 0.02, f"{turn:.1f}° ×{abs(c):.2f}")
    check("power law: scale is the factor at 25 km/h", abs(C.pow_speed(np.array([25.0]), 1.2, 0.8)[0] - 30) < 1e-9
                and C.pow_speed(np.array([50.0]), 1.2, 0.8)[0] < 60)
    # QC: impossible readings are flagged (and a station full of them dropped), a 138 km/h storm hour is not.
    from . import qc, stations as S
    def qrow(sid, t, spd, gust):
        return ("m", sid, t, 0, 0.0, 0.0, 0.0, 0.0, None, spd, gust, 180.0)
    hrs = [3600 * k for k in range(40)]
    rows = [qrow("ok", t, 138.0 if k == 5 else 20.0 + k % 7, 160.0 if k == 5 else 40.0) for k, t in enumerate(hrs)]
    rows += [qrow("bad", t, 24660.0 if k % 5 == 0 else 20.0, 30.0) for k, t in enumerate(hrs)]
    rows += [qrow("gst", t, 20.0 + k % 7, 22734.0 if k == 3 else 40.0) for k, t in enumerate(hrs)]
    fl = qc.flags(rows)
    check("qc: storm hour kept, garbage station dropped, bad gust alone not a flag",
          "ok" not in fl and "gst" not in fl and [r[2] for r in fl.get("bad", [])] == ["unreliable sensor"], str(fl.keys()))
    check("qc: mean 500 km/h or above its gust flagged; bad gust is missing",
          qc.impossible(500.0, None) and qc.impossible(80.0, 20.0) and not qc.impossible(138.0, 160.0)
          and qc.sane_gust(371.0) is None)
    import pathlib
    from . import verify as V
    db0, out0, st0 = V.DB, S.OUT, S.STATE
    fetch0 = {n: getattr(S, n) for n in ("avcan_stations", "eccc_stations", "partner_stations", "windsmobi_stations")}
    tmp = pathlib.Path(tempfile.mkdtemp())
    V.DB, S.OUT, S.STATE = tmp / "v.sqlite", tmp / "stations.json", tmp / "state.json"
    try:   # the archive keeps raw values: update() must publish a sanitised copy and archive the raw one
        t0 = int(time.time()) // 3600 * 3600 - 3600 * 48
        raw = {"id": "x1", "name": "x", "lat": 51.0, "lng": -115.0, "network": "n", "src": "avcan",
               "times": [(t0 + 3600 * k) * 1000 for k in range(40)],
               "spd": [24660.0 if k % 5 == 0 else 20.0 for k in range(40)], "gust": [30.0] * 40, "dir": [180.0] * 40}
        # stub the four feeds (each returns a fresh copy: update() must not rely on mutating it)
        S.avcan_stations = lambda http, start, end: ([json.loads(json.dumps(raw))], 0)
        S.eccc_stations = S.partner_stations = lambda http, start: []
        S.windsmobi_stations = lambda http, days: ([], 0)
        for _ in range(2):   # two ingest passes
            rep = S.update(http=types.SimpleNamespace(requests=0), force=True)
        pub = json.loads(S.OUT.read_text())["stations"][0]
        with V.closing(V.connect()) as c, c:
            c.executemany("INSERT INTO fc_arch(model, t, station, u10, v10, u7, v7, gust) VALUES ('m',?,'x1',1,1,1,1,1)",
                          [(t0 + 3600 * k,) for k in range(40)])
            fl = qc.flags(V.hourly_pairs(c, 0))
            n_bad = c.execute("SELECT COUNT(*) FROM obs WHERE spd > 200").fetchone()[0]
        check("qc: through update(), station still dropped after re-recording; published copy blanked, archive raw",
              "x1" in fl and n_bad == 8 and None in pub["spd"] and 24660.0 not in pub["spd"] and rep.get("obs_rows"), str(fl))
    finally:
        V.DB, S.OUT, S.STATE = db0, out0, st0
        for n, fn in fetch0.items():
            setattr(S, n, fn)
    check("stations: impossible values published as missing",
          S.sane({"spd": [1000.0, 30.0], "gust": [22734.0, 40.0], "dir": [-5.0, 90.0]}) ==
          {"spd": [None, 30.0], "gust": [None, 40.0], "dir": [None, 90.0]})
    from . import stations as stations_mod
    for name, passed in stations_mod.selfcheck():
        check("stations: " + name, passed)
    from . import nowcast
    for name, passed in nowcast.selfcheck():
        check("nowcast: " + name, passed)
    from . import snowverify
    for name, passed in snowverify.selfcheck():
        check("snowverify: " + name, passed)
    from . import checks
    for name, passed in checks.gust_selfcheck():
        check("ecmwf: " + name, passed)
    for name, passed in checks.global_selfcheck() + checks.archive_selfcheck():
        check(name, passed)
    for name, passed in checks.precip_selfcheck():
        check("precip: " + name, passed)
    for name, passed in checks.calib_selfcheck():
        check("calib: " + name, passed)
    for name, passed in checks.series_selfcheck():
        check("series: " + name, passed)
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
            res = snowverify.selfcheck()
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
