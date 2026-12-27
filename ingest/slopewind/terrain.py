"""Build the terrain textures once from NRCan MRDEM (30 m, cloud-optimized GeoTIFF).

Outputs (in DATA/terrain/):
  {res}/{col}_{row}.bin  one tile; five uint8 planes, each row delta-coded
                         (byte[i] - byte[i-1], mod 256), concatenated:
       de, dn  downslope unit vector east, north: value = byte / 127.5 - 1
       slope   degrees = byte / 255 * 90
       hill    hillshade 0..255
       elev    metres = ELEV_OFFSET + byte * ELEV_STEP
  *.gz                   gzip copies, served with nginx gzip_static
  meta.json              grid, levels, tiling and encodings

A pyramid, so the browser only loads what it shows (levels(), from the area's size):
  root   one tile of the whole area, the finest of 270 m, 810 m, 2430 m whose long side is at
         most ROOT_MAX px (today's area: 270 m, 1059 px; BC + Alberta: 2430 m, 780 px), from zoom 0
  finer  512 px tiles, each from the zoom where a screen pixel is about two of its pixels
         (810 m from 5, rounded down, 270 m from 7, 90 m from 9, 30 m from 11)

Each level is processed tile by tile from a DEM GeoTIFF on disk, reading a
1-pixel halo so the gradients are seamless, so memory stays small however
large the area is. Pixels with no DEM (MRDEM is Canada only: ocean, the US and
Alaska; its sea surface, stored as ~0 m in places, counts as none too) are written as de = dn = byte 0 (a vector of length 1.41, which real
data never gives) and drawn transparent; tiles with no data at all are not
written, and the level's "have" bitmap (only when some are missing) says which exist.
"""

from __future__ import annotations

import base64
import json
import logging
import math
import os
import time
from dataclasses import replace

import numpy as np

from . import grid as G
from .store import DATA, write_bin

log = logging.getLogger(__name__)

MRDEM_URL = os.environ.get(
    "SW_MRDEM_URL",
    "/vsicurl/https://canelevation-dem.s3.ca-central-1.amazonaws.com/mrdem-30/mrdem-30-dtm.tif",
)
ELEV_OFFSET = 300.0
ELEV_STEP = 15.0  # 300 .. 4125 m (Columbia at Revelstoke ~430 m, Mt Columbia 3747 m)
FLAT_DEG = 2.0
TILE = 512
# The root (single-tile) level is the finest of these whose long side is at most ROOT_MAX px.
ROOT_FACTORS = (9, 27, 81)
ROOT_MAX = 1280
FINE_FACTORS = (3, 1)
NODATA = -1000.0  # anything below is no data (MRDEM's is -9999)
# MRDEM stores part of the sea as no data and part (rectangular patches along the coast) as ~0 m
# (-0.02 .. 0.13). Both count as no data, so the sea is see-through everywhere rather than "flat ground".
SEA_M = 0.15


def no_dem(z: np.ndarray) -> np.ndarray:
    """True where a DEM array has no land: no data, or MRDEM's sea surface (|z| <= SEA_M)."""
    return ~(z >= NODATA) | (np.abs(z) <= SEA_M)


def minzoom(factor: int, g: G.Grid) -> int:
    """First zoom at which a screen pixel spans about two pixels of the level (at the area's middle latitude).
    The levels coarser than 270 m (only in large areas) come in a little earlier (rounded down): they
    are the first detail over the root, e.g. 810 m from zoom 5 for BC + Alberta, so a phone opening on
    the Rockies (zoom ~5.8) gets 810 m rather than only the 2430 m root."""
    lat = G.merc_lat((g.ymin + g.ymax) / 2)
    res = g.dx * math.cos(math.radians(lat)) * factor  # ground metres per pixel
    z = math.log2(2 * math.pi * G.R / 256 * math.cos(math.radians(lat)) / (2 * res))
    return math.floor(z) if factor > 9 else round(z)


def levels(g: G.Grid = G.TERRAIN) -> list[tuple[str, int, int]]:
    """(name, factor vs the base grid, min zoom), coarsest first. Today's area: 270/9/0, 90/3/9, 30/1/11."""
    root = next((f for f in ROOT_FACTORS if max(g.nx, g.ny) // f <= ROOT_MAX), ROOT_FACTORS[-1])
    factors = [f for f in ROOT_FACTORS[::-1] if f <= root] + list(FINE_FACTORS)
    name = lambda f: f"{round(TERRAIN_M * f)}"  # noqa: E731
    return [(name(f), f, 0 if f == root else minzoom(f, g)) for f in factors]


TERRAIN_M = G.TERRAIN_GROUND_M
LEVELS = tuple(levels())

try:  # without GDAL the module still imports, for the numpy-only tests
    from osgeo import gdal
except ModuleNotFoundError:
    pass
else:
    gdal.UseExceptions()
    gdal.SetConfigOption("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
    gdal.SetConfigOption("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif")
    gdal.SetConfigOption("GDAL_HTTP_MAX_RETRY", "5")
    gdal.SetConfigOption("GDAL_HTTP_RETRY_DELAY", "2")
    # GDAL's block cache defaults to 5 % of the machine's RAM (~700 MB on cube), which the BC + Alberta
    # build filled (peak RSS 1.1 GB); tiles are read once, so a small cache costs nothing.
    if "GDAL_CACHEMAX" not in os.environ:
        gdal.SetCacheMax(256 * 1024 * 1024)


def fetch_dem(g: G.Grid, path: str, resample: str = "bilinear", src: str = MRDEM_URL) -> None:
    t0 = time.time()
    if os.path.exists(path):  # a fresh file, not a warp into an older one
        gdal.GetDriverByName("GTiff").Delete(path)
    gdal.Warp(
        path, src, dstSRS="EPSG:3857",
        outputBounds=(g.xmin, g.ymin, g.xmax, g.ymax), width=g.nx, height=g.ny,
        resampleAlg=resample, dstNodata=-9999, multithread=True, warpMemoryLimit=256,
        creationOptions=["COMPRESS=DEFLATE", "PREDICTOR=3", "TILED=YES", "BIGTIFF=IF_SAFER"],
        outputType=gdal.GDT_Float32,
    )
    log.info("DEM %dx%d warped in %.1fs", g.nx, g.ny, time.time() - t0)


def _fill_gaps(zp: np.ndarray) -> np.ndarray:
    """No-data cells next to data take the mean of their data neighbours (so a coast or border pixel
    gets a sensible gradient, not a cliff); the rest the tile's mean (they are drawn transparent)."""
    bad = np.isnan(zp)
    if bad.all():
        return np.zeros_like(zp)
    p = np.pad(zp, 1, constant_values=np.nan)
    ok = ~np.isnan(p)
    v = np.where(ok, p, 0.0)
    s = np.zeros_like(zp)
    n = np.zeros_like(zp)
    h, w = zp.shape
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            if dy == 1 and dx == 1:
                continue
            s += v[dy:dy + h, dx:dx + w]
            n += ok[dy:dy + h, dx:dx + w]
    ring = bad & (n > 0)
    out = np.where(ring, s / np.maximum(n, 1), zp)
    return np.where(np.isnan(out), np.nanmean(zp), out)


def derive_padded(zp: np.ndarray, dx: float, lats: np.ndarray):
    """Horn gradients. zp has a 1-pixel halo; lats are the inner rows' latitudes."""
    zp = np.where(no_dem(zp), np.nan, zp)
    if np.isnan(zp).any():
        zp = _fill_gaps(zp)
    a, b, c = zp[:-2, :-2], zp[:-2, 1:-1], zp[:-2, 2:]
    d, f = zp[1:-1, :-2], zp[1:-1, 2:]
    gg, h, i = zp[2:, :-2], zp[2:, 1:-1], zp[2:, 2:]
    ground = (dx * np.cos(np.radians(lats)))[:, None]  # metres per pixel by row
    dzdx = ((c + 2 * f + i) - (a + 2 * d + gg)) / (8 * ground)  # +east
    dzdy = ((a + 2 * b + c) - (gg + 2 * h + i)) / (8 * ground)  # +north (row 0 is north)
    mag = np.hypot(dzdx, dzdy)
    slope = np.degrees(np.arctan(mag))
    with np.errstate(invalid="ignore", divide="ignore"):
        de = np.where(mag > 0, -dzdx / mag, 0.0)
        dn = np.where(mag > 0, -dzdy / mag, 0.0)
    az, alt = np.radians(315.0), np.radians(45.0)
    nrm = np.sqrt(dzdx**2 + dzdy**2 + 1)
    hs = (-dzdx * np.sin(az) * np.cos(alt) - dzdy * np.cos(az) * np.cos(alt) + np.sin(alt)) / nrm
    return de, dn, slope, np.clip(hs, 0, 1), zp[1:-1, 1:-1]


def derive(z: np.ndarray, g: G.Grid):
    """Whole-grid version (edges padded by repetition); used by the self-test."""
    return derive_padded(np.pad(z, 1, mode="edge"), g.dx, g.row_lats())


# Topographic position (0.21 probe): how far a spot sits above the mean ground within TPI_R. Across
# the stations it explains much of why a site sees more or less wind than the model, but a fit that
# already mixes in 700 hPa wind by elevation gains nothing from it (see calib.py, `slopewind exposure`),
# so it is not in the tiles.
TPI_R = 600.0


def tpi_padded(zp: np.ndarray, halo: int) -> np.ndarray:
    """Elevation minus the mean over a (2*halo+1)^2 square, for the inner window of zp (halo on each side)."""
    z = np.where(zp < -1000, np.nan, zp).astype(np.float64)
    ok = np.isfinite(z)
    z0 = np.where(ok, z, 0.0)
    k = 2 * halo + 1

    def boxsum(a):
        c = np.pad(np.cumsum(np.cumsum(a, 0), 1), ((1, 0), (1, 0)))
        return c[k:, k:] - c[:-k, k:] - c[k:, :-k] + c[:-k, :-k]

    n = boxsum(ok.astype(np.float64))
    mean = boxsum(z0) / np.maximum(n, 1)
    inner = z[halo:-halo, halo:-halo] if halo else z
    return np.where(np.isfinite(inner), inner - mean, 0.0)


def tpi_at(points: dict, path=None) -> dict:
    """Position index (m) at {key: (lat, lon)} from the 30 m DEM, as the tiles compute it."""
    import math
    ds = gdal.Open(str(path or DATA / "terrain" / "dem30.tif"))
    gt, band, out = ds.GetGeoTransform(), ds.GetRasterBand(1), {}
    for k, (lat, lon) in points.items():
        halo = tpi_halo(gt[1] * math.cos(math.radians(lat)))
        cx = int((math.radians(lon) * G.R - gt[0]) / gt[1])
        cy = int((G.R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) - gt[3]) / gt[5])
        if not (halo <= cx < ds.RasterXSize - halo and halo <= cy < ds.RasterYSize - halo):
            continue
        zp = band.ReadAsArray(cx - halo, cy - halo, 2 * halo + 1, 2 * halo + 1).astype(np.float32)
        out[k] = round(float(tpi_padded(zp, halo)[0, 0]), 1)
    return out


def tpi_halo(ground_m: float) -> int:
    return max(1, int(round(TPI_R / ground_m)))


def encode(de, dn, slope, hs, z, nodata=None):
    rgba = np.empty(de.shape + (4,), np.uint8)
    rgba[..., 0] = np.clip(np.rint((de + 1) * 127.5), 0, 255)
    rgba[..., 1] = np.clip(np.rint((dn + 1) * 127.5), 0, 255)
    rgba[..., 2] = np.clip(np.rint(slope / 90 * 255), 0, 255)
    rgba[..., 3] = np.clip(np.rint(hs * 255), 0, 255)
    elev = np.clip(np.rint((z - ELEV_OFFSET) / ELEV_STEP), 0, 255).astype(np.uint8)
    if nodata is not None and nodata.any():  # de = dn = -1 can't be a unit vector: the browser's no-data mark
        rgba[nodata] = 0
        elev[nodata] = 0
    return rgba, elev


def tile_bitmap(have: list[bool]) -> str:
    """Which tiles exist, row-major (bit i = tile r * cols + c, least significant bit first), base64."""
    b = bytearray((len(have) + 7) // 8)
    for i, h in enumerate(have):
        if h:
            b[i >> 3] |= 1 << (i & 7)
    return base64.b64encode(bytes(b)).decode()


def _read_padded(band, g: G.Grid, x0: int, y0: int, w: int, h: int, halo: int = 1) -> np.ndarray:
    """Window [x0, x0+w) x [y0, y0+h) plus a halo, edge-repeated at the grid border."""
    rx0, ry0 = max(0, x0 - halo), max(0, y0 - halo)
    rx1, ry1 = min(g.nx, x0 + w + halo), min(g.ny, y0 + h + halo)
    a = band.ReadAsArray(rx0, ry0, rx1 - rx0, ry1 - ry0).astype(np.float32)
    return np.pad(a, ((ry0 - (y0 - halo), (y0 + h + halo) - ry1), (rx0 - (x0 - halo), (x0 + w + halo) - rx1)), mode="edge")


def build_level(name: str, g: G.Grid, dem_path: str, tile: int, out) -> dict:
    ds = gdal.Open(dem_path)
    band = ds.GetRasterBand(1)
    cols, rows = -(-g.nx // tile), -(-g.ny // tile)
    total, smax, zmin, zmax = 0, 0.0, 1e9, -1e9
    have: list[bool] = []
    t0 = tlog = time.time()
    for r in range(rows):
        for c in range(cols):
            x0, y0 = c * tile, r * tile
            w, h = min(tile, g.nx - x0), min(tile, g.ny - y0)
            zp = _read_padded(band, g, x0, y0, w, h)
            nodata = no_dem(zp[1:-1, 1:-1])
            dest = out / name / f"{c}_{r}.bin"
            if nodata.all():  # nothing to draw: no file (a stale one from an older build goes)
                have.append(False)
                for p in (dest, dest.with_name(dest.name + ".gz")):
                    p.unlink(missing_ok=True)
                continue
            have.append(True)
            de, dn, slope, hs, z = derive_padded(zp, g.dx, g.row_lats(np.arange(y0, y0 + h)))
            rgba, elev = encode(de, dn, slope, hs, z, nodata)
            planes = np.concatenate([np.moveaxis(rgba, -1, 0), elev[None]], axis=0)  # 5, h, w
            delta = np.diff(planes.astype(np.int16), axis=2, prepend=0).astype(np.uint8)
            total += write_bin(dest, np.ascontiguousarray(delta).tobytes())
            real = ~nodata
            smax = max(smax, float(slope[real].max()))
            zmin, zmax = min(zmin, float(z[real].min())), max(zmax, float(z[real].max()))
            if time.time() - tlog > 60:
                tlog = time.time()
                done = r * cols + c + 1
                log.info("terrain %s m: %d/%d tiles, %.0f s, ~%.0f s to go, %.0f MB gz so far",
                         name, done, rows * cols, tlog - t0, (tlog - t0) / done * (rows * cols - done), total / 1e6)
    n = sum(have)
    log.info("terrain %s m: %dx%d in %dx%d tiles (%d with data), slope max %.0f°, elev %.0f..%.0f m, %.1f MB gz, %.0f s",
             name, g.nx, g.ny, cols, rows, n, smax, zmin, zmax, total / 1e6, time.time() - t0)
    meta = {"nx": g.nx, "ny": g.ny, "tile": tile, "cols": cols, "rows": rows, "gz_bytes": total}
    if n < len(have):
        meta["have"] = tile_bitmap(have)
    return meta


def build(force: bool = False) -> dict:
    out = DATA / "terrain"
    out.mkdir(parents=True, exist_ok=True)
    meta_path = out / "meta.json"
    if meta_path.exists() and not force:
        meta = json.loads(meta_path.read_text())
        if meta.get("grid") == G.TERRAIN.as_dict():
            log.info("terrain already built (%s)", meta_path)
            return meta
        log.info("terrain grid changed: rebuilding")

    t0 = time.time()
    g30 = G.TERRAIN
    dem30 = out / "dem30.tif"
    if force or not dem30.exists() or gdal.Info(str(dem30), format="json")["size"] != [g30.nx, g30.ny]:
        fetch_dem(g30, str(dem30))
    meta = {
        "grid": g30.as_dict(),
        "encoding": {
            "planes": ["de", "dn", "slope", "hill", "elev"], "delta": "per row",
            "elev_offset": ELEV_OFFSET, "elev_step": ELEV_STEP, "flat_deg": FLAT_DEG,
        },
        "levels": {},
        "source": "NRCan MRDEM 30 m DTM",
        "built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    lv = levels(g30)
    grids = {name: replace(g30, nx=max(1, g30.nx // f), ny=max(1, g30.ny // f)) for name, f, _ in lv}
    paths = {name: str(dem30) for name, f, _ in lv if f == 1}
    # 270 m and 90 m average the 30 m DEM (as always); the coarser ones average the 270 m one, which
    # is 9x quicker than reading all of the 30 m again and the same where the factors divide evenly
    for name, f, _ in sorted(lv, key=lambda x: x[1]):
        if f == 1:
            continue
        src = str(dem30) if f <= 9 else paths[next(n for n, ff, _ in lv if ff == 9)]
        paths[name] = str(out / f"dem{name}.tif")
        fetch_dem(grids[name], paths[name], resample="average", src=src)
    for name, f, mz in lv:
        tile = max(grids[name].nx, grids[name].ny) if name == lv[0][0] else TILE
        meta["levels"][name] = {**build_level(name, grids[name], paths[name], tile, out), "minzoom": mz}
    meta["order"] = [n for n, _, _ in lv]
    meta_path.write_text(json.dumps(meta, indent=1))
    meta["seconds"] = round(time.time() - t0, 1)
    return meta
