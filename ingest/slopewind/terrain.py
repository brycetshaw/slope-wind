"""Build the terrain textures once from NRCan MRDEM (30 m, cloud-optimized GeoTIFF).

Outputs (in DATA/terrain/):
  {res}/{col}_{row}.bin  one tile; five uint8 planes, each row delta-coded
                         (byte[i] - byte[i-1], mod 256), concatenated:
       de, dn  downslope unit vector east, north: value = byte / 127.5 - 1
       slope   degrees = byte / 255 * 90
       hill    hillshade 0..255
       elev    metres = ELEV_OFFSET + byte * ELEV_STEP
  *.gz                   gzip copies, served with nginx gzip_static
  meta.json              grid, tiling and encodings

Two resolutions: 90 m as one tile (first load, zoomed out, ~3-4 MB) and 30 m in
512 px tiles (~15 km) that the browser loads only for the area in view.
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
ELEV_OFFSET = 800.0
ELEV_STEP = 13.0  # 800 .. 4115 m
FLAT_DEG = 2.0
TILE = 512

gdal.UseExceptions()
gdal.SetConfigOption("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
gdal.SetConfigOption("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif")


def fetch_dem(g: G.Grid, path: str, resample: str = "bilinear", src: str = MRDEM_URL) -> np.ndarray:
    t0 = time.time()
    ds = gdal.Warp(
        path, src, dstSRS="EPSG:3857",
        outputBounds=(g.xmin, g.ymin, g.xmax, g.ymax), width=g.nx, height=g.ny,
        resampleAlg=resample, dstNodata=-9999, multithread=True,
        creationOptions=["COMPRESS=DEFLATE", "PREDICTOR=3", "TILED=YES"],
        outputType=gdal.GDT_Float32,
    )
    z = ds.GetRasterBand(1).ReadAsArray().astype(np.float32)
    ds = None
    log.info("DEM %dx%d warped in %.1fs", g.nx, g.ny, time.time() - t0)
    return z


def derive(z: np.ndarray, g: G.Grid):
    """Horn gradients on the mercator grid -> downslope vector, slope, hillshade."""
    z = np.where(z < -1000, np.nan, z)
    if np.isnan(z).any():
        z = np.where(np.isnan(z), np.nanmean(z), z)
    p = np.pad(z, 1, mode="edge")
    a, b, c = p[:-2, :-2], p[:-2, 1:-1], p[:-2, 2:]
    d, f = p[1:-1, :-2], p[1:-1, 2:]
    gg, h, i = p[2:, :-2], p[2:, 1:-1], p[2:, 2:]
    ground = (g.dx * np.cos(np.radians(g.row_lats())))[:, None]  # metres per pixel by row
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
    hs = np.clip(hs, 0, 1)
    return de, dn, slope, hs, z


def encode(de, dn, slope, hs, z):
    rgba = np.empty(de.shape + (4,), np.uint8)
    rgba[..., 0] = np.clip(np.rint((de + 1) * 127.5), 0, 255)
    rgba[..., 1] = np.clip(np.rint((dn + 1) * 127.5), 0, 255)
    rgba[..., 2] = np.clip(np.rint(slope / 90 * 255), 0, 255)
    rgba[..., 3] = np.clip(np.rint(hs * 255), 0, 255)
    elev = np.clip(np.rint((z - ELEV_OFFSET) / ELEV_STEP), 0, 255).astype(np.uint8)
    return rgba, elev


def build(force: bool = False) -> dict:
    out = DATA / "terrain"
    out.mkdir(parents=True, exist_ok=True)
    meta_path = out / "meta.json"
    if meta_path.exists() and not force:
        log.info("terrain already built (%s)", meta_path)
        return json.loads(meta_path.read_text())

    t0 = time.time()
    g30 = G.TERRAIN
    dem = out / "dem30.tif"
    z30 = fetch_dem(g30, str(dem))
    g90 = replace(g30, nx=max(1, g30.nx // 3), ny=max(1, g30.ny // 3))
    z90 = fetch_dem(g90, str(out / "dem90.tif"), resample="average", src=str(dem))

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
    for name, g, z, tile in (("90", g90, z90, max(g90.nx, g90.ny)), ("30", g30, z30, TILE)):
        de, dn, slope, hs, zf = derive(z, g)
        rgba, elev = encode(de, dn, slope, hs, zf)
        planes = np.concatenate([np.moveaxis(rgba, -1, 0), elev[None]], axis=0)  # 5, ny, nx
        cols, rows = -(-g.nx // tile), -(-g.ny // tile)
        total = 0
        for r in range(rows):
            for c in range(cols):
                blk = planes[:, r * tile:(r + 1) * tile, c * tile:(c + 1) * tile]
                delta = np.diff(blk.astype(np.int16), axis=2, prepend=0).astype(np.uint8)
                total += write_bin(out / name / f"{c}_{r}.bin", np.ascontiguousarray(delta).tobytes())
        meta["levels"][name] = {"nx": g.nx, "ny": g.ny, "tile": tile, "cols": cols, "rows": rows,
                                "gz_bytes": total}
        log.info("terrain %s m: %dx%d in %dx%d tiles, slope max %.0f°, elev %.0f..%.0f m, %.1f MB gz",
                 name, g.nx, g.ny, cols, rows, slope.max(), zf.min(), zf.max(), total / 1e6)
    meta_path.write_text(json.dumps(meta, indent=1))
    meta["seconds"] = round(time.time() - t0, 1)
    return meta
