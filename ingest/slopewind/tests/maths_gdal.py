"""The maths that goes through GDAL: projections, warped tiles, gap filling."""

import base64
import tempfile
from pathlib import Path

import numpy as np

from .. import grib, terrain
from .. import grid as G

NEEDS_GDAL = True


def selfcheck() -> list[tuple[str, bool]]:
    from osgeo import gdal
    results = []

    def check(name, cond, detail=""):
        results.append((f"{name} {detail}".rstrip(), bool(cond)))

    g = G.Grid(G.TERRAIN.xmin, G.TERRAIN.ymax - 50 * G.TERRAIN.dy, G.TERRAIN.xmin + 50 * G.TERRAIN.dx,
               G.TERRAIN.ymax, 50, 50)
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
    # 5. Tiles read with a 1-pixel halo give exactly the whole-grid gradients (no seams).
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
    # Partial model coverage: missing cells (outside a model's domain) are filled from their neighbours.
    a = np.add.outer(np.arange(30.0), np.arange(40.0)).astype(np.float32)
    bad = np.zeros_like(a, bool)
    bad[-4:, :5] = True
    f = grib.fill_nearest(np.where(bad, np.nan, a), bad)
    check("fill outside the source grid", np.array_equal(f[~bad], a[~bad]) and np.isfinite(f).all()
          and np.abs(f[bad] - a[bad]).max() < 8, f"max diff {np.abs(f[bad] - a[bad]).max():.1f}")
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
    return results
