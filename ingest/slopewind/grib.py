"""GRIB2 -> wind grid, with the wind-direction trap handled.

HRDPS (rotated lat-lon) and RRFS (rotated lat-lon) can store u/v relative to
their own grid axes rather than true east/north. GRIB2 says which in the
"resolution and component flags" octet of section 3 (bit 5, 0x08):
0 = relative to easterly/northerly, 1 = relative to the grid's x/y.

GDAL does not rotate vectors when it warps, so we:
  1. warp u and v (as scalars) onto the wind grid,
  2. if grid-relative, find the true bearing of the source grid's +x axis at
     every wind-grid cell and rotate (u, v) into true east/north.
"""

from __future__ import annotations

import logging
import os
import struct

import numpy as np

from . import grid as G

try:  # without GDAL the module still imports, for the numpy-only tests
    from osgeo import gdal, osr
except ModuleNotFoundError:
    pass
else:
    gdal.UseExceptions()

log = logging.getLogger(__name__)

# A model domain may stop short of a corner of a large area (HRDPS's continental grid misses the open
# Pacific south-west of Haida Gwaii, ~0.8 % of BC + Alberta). Up to this share of the cells is filled
# from the nearest real values; more means the wrong file or grid, and stays an error.
MAX_FILL = float(os.environ.get("SW_MAX_FILL", 0.03))
_FILL_LOGGED: set = set()

# octet (1-based, within section 3) of the resolution & component flags, per template
_FLAG_OCTET = {0: 55, 1: 55, 2: 55, 3: 55, 20: 47, 30: 47, 31: 47, 40: 55, 41: 55}


def grid_relative(path: str) -> bool:
    """True if the first message's u/v are relative to the grid (bit 5 of the flags)."""
    with open(path, "rb") as f:
        head = f.read(16)
        if head[:4] != b"GRIB" or head[7] != 2:
            raise ValueError(f"{path}: not GRIB2")
        while True:
            hdr = f.read(5)
            if len(hdr) < 5 or hdr[:4] == b"7777":
                raise ValueError(f"{path}: no section 3")
            length, num = struct.unpack(">IB", hdr)
            body = f.read(length - 5)
            if num == 3:
                sec = hdr + body
                tmpl = struct.unpack(">H", sec[12:14])[0]
                if tmpl not in _FLAG_OCTET:
                    raise ValueError(f"{path}: grid template 3.{tmpl} not supported")
                return bool(sec[_FLAG_OCTET[tmpl] - 1] & 0x08)


def warp(path: str, g: G.Grid = G.WIND) -> tuple[np.ndarray, str]:
    """Warp band 1 onto the grid (bilinear). Returns (array, source WKT)."""
    src = gdal.Open(path)
    wkt = src.GetProjection()
    ds = gdal.Warp(
        "", src, format="MEM", dstSRS="EPSG:3857",
        outputBounds=(g.xmin, g.ymin, g.xmax, g.ymax), width=g.nx, height=g.ny,
        resampleAlg="bilinear", dstNodata=np.nan, outputType=gdal.GDT_Float32,
    )
    a = ds.GetRasterBand(1).ReadAsArray().astype(np.float32)
    bad = np.isnan(a)
    if bad.any():
        frac = float(bad.mean())
        if frac > MAX_FILL:
            raise ValueError(f"{path}: source grid does not cover the area ({frac:.1%} of cells missing)")
        a = fill_nearest(a, bad)
        key = (wkt, src.RasterXSize, src.RasterYSize, g)
        if key not in _FILL_LOGGED:  # once per source grid (= per model and file family)
            _FILL_LOGGED.add(key)
            log.info("%s: %.2f%% of the cells lie outside the source grid; filled from the nearest values",
                     os.path.basename(path), 100 * frac)
    return a, wkt


def fill_nearest(a: np.ndarray, bad: np.ndarray) -> np.ndarray:
    """Fill the cells marked bad from the nearest good ones (GDAL's inverse-distance fill, no smoothing)."""
    ny, nx = a.shape
    mem = gdal.GetDriverByName("MEM")
    ds = mem.Create("", nx, ny, 1, gdal.GDT_Float32)
    band = ds.GetRasterBand(1)
    band.WriteArray(np.where(bad, 0.0, a).astype(np.float32))
    mds = mem.Create("", nx, ny, 1, gdal.GDT_Byte)
    mds.GetRasterBand(1).WriteArray((~bad).astype(np.uint8))
    gdal.FillNodata(band, mds.GetRasterBand(1), maxSearchDist=max(nx, ny), smoothingIterations=0)
    out = band.ReadAsArray().astype(np.float32)
    out[~bad] = a[~bad]  # good cells exactly as they were
    if np.isnan(out).any():
        raise ValueError("fill left gaps")
    return out


_ROT_CACHE: dict[tuple, np.ndarray] = {}


def axis_bearing(wkt: str, g: G.Grid = G.WIND) -> np.ndarray:
    """Angle (radians, counter-clockwise from true east) of the source grid's +x axis."""
    key = (wkt, g)
    if key in _ROT_CACHE:
        return _ROT_CACHE[key]
    s = osr.SpatialReference()
    s.ImportFromWkt(wkt)
    s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    ll = osr.SpatialReference()
    ll.ImportFromEPSG(4326)
    ll.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    to_src = osr.CoordinateTransformation(ll, s)
    to_ll = osr.CoordinateTransformation(s, ll)

    X, Y = g.cell_centers()
    lon = np.degrees(X / G.R)
    lat = np.degrees(2 * np.arctan(np.exp(Y / G.R)) - np.pi / 2)
    pts = np.column_stack([lon.ravel(), lat.ravel()])
    xy = np.array(to_src.TransformPoints(pts))[:, :2]
    step = 1e-3 if s.IsGeographic() or s.IsDerivedGeographic() else 50.0
    a = np.array(to_ll.TransformPoints(xy))[:, :2]
    b = np.array(to_ll.TransformPoints(xy + [step, 0.0]))[:, :2]
    de = (b[:, 0] - a[:, 0]) * np.cos(np.radians(a[:, 1]))
    dn = b[:, 1] - a[:, 1]
    theta = np.arctan2(dn, de).reshape(X.shape).astype(np.float32)
    _ROT_CACHE[key] = theta
    return theta


def rotate(u: np.ndarray, v: np.ndarray, theta: np.ndarray):
    c, s = np.cos(theta), np.sin(theta)
    return u * c - v * s, u * s + v * c


def load_uv(u_path: str, v_path: str, g: G.Grid = G.WIND):
    """True-north (u, v) in m/s on the grid, plus info for the metrics."""
    u, wkt = warp(u_path, g)
    v, _ = warp(v_path, g)
    rel = grid_relative(u_path)
    if rel != grid_relative(v_path):
        raise ValueError("u and v disagree on grid-relative flag")
    max_rot = 0.0
    if rel:
        theta = axis_bearing(wkt, g)
        max_rot = float(np.degrees(np.abs(theta)).max())
        u, v = rotate(u, v, theta)
    return u, v, {"grid_relative": rel, "max_rotation_deg": round(max_rot, 2)}
