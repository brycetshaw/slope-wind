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

A pyramid, so the browser only loads what it shows:
  270 m  one tile, the whole area (first load, zoomed out)
   90 m  512 px tiles (~46 km), from zoom 9
   30 m  512 px tiles (~15 km), from zoom 11

Each level is processed tile by tile from a DEM GeoTIFF on disk, reading a
1-pixel halo so the gradients are seamless, so memory stays small however
large the area is.
"""

from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import replace

import numpy as np
from osgeo import gdal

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
LEVELS = (("270", 9, 0), ("90", 3, 9), ("30", 1, 11))  # name, factor vs 30 m, min zoom

gdal.UseExceptions()
gdal.SetConfigOption("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
gdal.SetConfigOption("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif")
gdal.SetConfigOption("GDAL_HTTP_MAX_RETRY", "5")
gdal.SetConfigOption("GDAL_HTTP_RETRY_DELAY", "2")


def fetch_dem(g: G.Grid, path: str, resample: str = "bilinear", src: str = MRDEM_URL) -> None:
    t0 = time.time()
    gdal.Warp(
        path, src, dstSRS="EPSG:3857",
        outputBounds=(g.xmin, g.ymin, g.xmax, g.ymax), width=g.nx, height=g.ny,
        resampleAlg=resample, dstNodata=-9999, multithread=True, warpMemoryLimit=256,
        creationOptions=["COMPRESS=DEFLATE", "PREDICTOR=3", "TILED=YES", "BIGTIFF=IF_SAFER"],
        outputType=gdal.GDT_Float32,
    )
    log.info("DEM %dx%d warped in %.1fs", g.nx, g.ny, time.time() - t0)


def derive_padded(zp: np.ndarray, dx: float, lats: np.ndarray):
    """Horn gradients. zp has a 1-pixel halo; lats are the inner rows' latitudes."""
    zp = np.where(zp < -1000, np.nan, zp)
    if np.isnan(zp).any():
        zp = np.where(np.isnan(zp), np.nanmean(zp) if np.isfinite(zp).any() else 0.0, zp)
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


def encode(de, dn, slope, hs, z):
    rgba = np.empty(de.shape + (4,), np.uint8)
    rgba[..., 0] = np.clip(np.rint((de + 1) * 127.5), 0, 255)
    rgba[..., 1] = np.clip(np.rint((dn + 1) * 127.5), 0, 255)
    rgba[..., 2] = np.clip(np.rint(slope / 90 * 255), 0, 255)
    rgba[..., 3] = np.clip(np.rint(hs * 255), 0, 255)
    elev = np.clip(np.rint((z - ELEV_OFFSET) / ELEV_STEP), 0, 255).astype(np.uint8)
    return rgba, elev


def _read_padded(band, g: G.Grid, x0: int, y0: int, w: int, h: int) -> np.ndarray:
    """Window [x0, x0+w) x [y0, y0+h) plus a 1-pixel halo, edge-repeated at the grid border."""
    rx0, ry0 = max(0, x0 - 1), max(0, y0 - 1)
    rx1, ry1 = min(g.nx, x0 + w + 1), min(g.ny, y0 + h + 1)
    a = band.ReadAsArray(rx0, ry0, rx1 - rx0, ry1 - ry0).astype(np.float32)
    return np.pad(a, ((ry0 - (y0 - 1), (y0 + h + 1) - ry1), (rx0 - (x0 - 1), (x0 + w + 1) - rx1)), mode="edge")


def build_level(name: str, g: G.Grid, dem_path: str, tile: int, out) -> dict:
    ds = gdal.Open(dem_path)
    band = ds.GetRasterBand(1)
    cols, rows = -(-g.nx // tile), -(-g.ny // tile)
    total, smax, zmin, zmax = 0, 0.0, 1e9, -1e9
    for r in range(rows):
        for c in range(cols):
            x0, y0 = c * tile, r * tile
            w, h = min(tile, g.nx - x0), min(tile, g.ny - y0)
            zp = _read_padded(band, g, x0, y0, w, h)
            de, dn, slope, hs, z = derive_padded(zp, g.dx, g.row_lats(np.arange(y0, y0 + h)))
            rgba, elev = encode(de, dn, slope, hs, z)
            planes = np.concatenate([np.moveaxis(rgba, -1, 0), elev[None]], axis=0)  # 5, h, w
            delta = np.diff(planes.astype(np.int16), axis=2, prepend=0).astype(np.uint8)
            total += write_bin(out / name / f"{c}_{r}.bin", np.ascontiguousarray(delta).tobytes())
            smax, zmin, zmax = max(smax, float(slope.max())), min(zmin, float(z.min())), max(zmax, float(z.max()))
    log.info("terrain %s m: %dx%d in %dx%d tiles, slope max %.0f°, elev %.0f..%.0f m, %.1f MB gz",
             name, g.nx, g.ny, cols, rows, smax, zmin, zmax, total / 1e6)
    return {"nx": g.nx, "ny": g.ny, "tile": tile, "cols": cols, "rows": rows, "gz_bytes": total}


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
    for name, factor, minzoom in LEVELS:
        g = replace(g30, nx=max(1, g30.nx // factor), ny=max(1, g30.ny // factor))
        path = str(dem30)
        if factor > 1:
            path = str(out / f"dem{name}.tif")
            fetch_dem(g, path, resample="average", src=str(dem30))
        tile = max(g.nx, g.ny) if name == LEVELS[0][0] else TILE
        meta["levels"][name] = {**build_level(name, g, path, tile, out), "minzoom": minzoom}
    meta["order"] = [n for n, _, _ in LEVELS]
    meta_path.write_text(json.dumps(meta, indent=1))
    meta["seconds"] = round(time.time() - t0, 1)
    return meta
