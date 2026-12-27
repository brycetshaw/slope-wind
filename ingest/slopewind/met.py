"""Weather fields next to the wind: temperature profile and precipitation.

Per stored hour, met/{model}/{YYYYMMDDHH}.bin is int16 [ny][nx][4] on the wind grid:
    t2    2 m temperature at the model's ground, °C x 100
    t700  700 hPa temperature, °C x 100
    z700  700 hPa height, m
    prate precipitation rate over the model step ending at this hour, mm/h x 100, or -1 if missing

A run's lead 0 has no accumulated precipitation, so ingest.py takes that hour's rate from an older
run. The manifest's "met" entry says which: [run, lead] for later leads, [run, 0, precipRun] for a
lead 0 with real precipitation, [run, 0] where it is missing (not zero; frames stored before this
rule hold 0 there).
cloud/{model}/{YYYYMMDDHH}.bin is int16 [ny][nx][4], cloud cover in %: total, low, mid,
high (-1 where the model doesn't publish the layer: HRDPS and GDPS only give the total);
and met/{model}/hgt.bin is int16 [ny][nx], the model's ground height in m (from the
model, or our DEM smoothed to the model's resolution when the model doesn't publish one).

The browser turns these into temperature at the slope's real elevation, the freezing
level and rain vs snow (see web/src/met.js): the profile is linear between the model
ground (t2) and 700 hPa, with a standard 6.5 °C/km lapse rate beyond either end.
"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np

from . import grib
from . import grid as G
from .store import DATA, write_bin

try:  # without GDAL the module still imports, for the numpy-only tests
    from osgeo import gdal
except ModuleNotFoundError:
    pass

log = logging.getLogger(__name__)

K = 273.15
SCALE_T = 100
SCALE_P = 100
MISSING_P = -1  # stored prate where there is none


def _field(path) -> np.ndarray:
    a, _ = grib.warp(str(path))
    return a


def _celsius(a: np.ndarray) -> np.ndarray:
    """GDAL normalises GRIB temperatures to °C by default (GRIB_NORMALIZE_UNITS); accept K too."""
    med = float(np.median(a))
    if 150 < med < 350:
        return a - K
    if -90 < med < 60:
        return a
    raise ValueError(f"temperature median {med} is neither °C nor K")


def rate(ap: tuple) -> np.ndarray:
    """Stored precipitation rate (mm/h x SCALE_P) from what Model.fetch_apcp returns."""
    if len(ap) >= 3:  # RRFS/ECMWF: total since start, minus the previous step's total
        now, hours, prev = ap[:3]
        scale = ap[3] if len(ap) > 3 else 1.0  # ECMWF tp is in metres
        acc = (_field(now) - (_field(prev) if prev else 0.0)) * scale
    else:
        path, hours = ap
        acc = _field(path)
    return np.clip(np.rint(np.maximum(acc, 0.0) / hours * SCALE_P), 0, 32767)


def load(paths: dict) -> np.ndarray:
    """GRIB paths from Model.fetch_met -> int16 [ny][nx][4]; prate is MISSING_P without precipitation."""
    t2, t7 = _celsius(_field(paths["t2"])), _celsius(_field(paths["t700"]))
    z7 = _field(paths["z700"])
    ap = paths.get("apcp")
    pr = rate(ap) if ap else np.full_like(t2, MISSING_P)
    a = np.stack([t2 * SCALE_T, t7 * SCALE_T, z7, pr], axis=-1)
    return np.clip(np.rint(a), -32767, 32767).astype("<i2")


def precip_missing(entry) -> bool:
    """Whether a manifest "met" entry says its frame has no precipitation."""
    return isinstance(entry, (list, tuple)) and len(entry) == 2 and entry[1] == 0


def read(model: str, key: str) -> np.ndarray | None:
    """A stored frame (a writable copy), or None if it is missing or the wrong size."""
    try:
        buf = (DATA / "met" / model / f"{key}.bin").read_bytes()
        return np.frombuffer(buf, "<i2").reshape(G.WIND.ny, G.WIND.nx, 4).copy()
    except (FileNotFoundError, ValueError):
        return None


CLOUD_LAYERS = ("total", "low", "mid", "high")


def load_cloud(paths: dict) -> np.ndarray:
    """Cloud GRIB paths from Model.fetch_cloud -> int16 [ny][nx][4] (total, low, mid, high) in %,
    -1 where the model doesn't publish that layer."""
    out = []
    for k in CLOUD_LAYERS:
        if k not in paths:
            out.append(None)
            continue
        a = _field(paths[k])
        if float(np.nanmax(a)) <= 1.01:  # a fraction, not percent
            a = a * 100
        out.append(np.clip(a, 0, 100))
    shape = out[0].shape
    a = np.stack([x if x is not None else np.full(shape, -1, np.float32) for x in out], axis=-1)
    return np.rint(a).astype("<i2")


def store_cloud(model: str, key: str, a: np.ndarray) -> None:
    write_bin(DATA / "cloud" / model / f"{key}.bin", a.tobytes())


def store(model: str, key: str, a: np.ndarray) -> None:
    write_bin(DATA / "met" / model / f"{key}.bin", a.tobytes())


def hgt_path(model: str) -> Path:
    return DATA / "met" / model / "hgt.bin"


def store_hgt(model: str, z: np.ndarray, source: str) -> None:
    write_bin(hgt_path(model), np.clip(np.rint(z), -500, 9000).astype("<i2").tobytes())
    log.info("%s ground height from %s: %.0f..%.0f m", model, source, float(z.min()), float(z.max()))


def _gauss(a: np.ndarray, sigma: float) -> np.ndarray:
    if sigma < 0.3:
        return a
    r = int(3 * sigma + 0.5)
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    p = np.pad(a, r, mode="edge")
    p = np.apply_along_axis(lambda v: np.convolve(v, k, mode="valid"), 1, p)
    return np.apply_along_axis(lambda v: np.convolve(v, k, mode="valid"), 0, p)


def dem_height(res_km: float) -> np.ndarray:
    """Our DEM averaged onto the wind grid, then smoothed to about the model's resolution."""
    src = DATA / "terrain" / "dem270.tif"
    g = G.WIND
    ds = gdal.Warp("", str(src), format="MEM", dstSRS="EPSG:3857",
                   outputBounds=(g.xmin, g.ymin, g.xmax, g.ymax), width=g.nx, height=g.ny,
                   resampleAlg="average", dstNodata=np.nan, outputType=gdal.GDT_Float32)
    z = ds.GetRasterBand(1).ReadAsArray().astype(np.float32)
    # MRDEM is Canada only: open ocean (and the US / Alaska edges of a large area) has no data. Sea
    # level there, so the smoothing doesn't drag -9999 into the coast.
    z = np.where(np.isfinite(z) & (z > -1000), z, 0.0).astype(np.float32)
    cell_km = G.WIND_GROUND_M / 1000
    return _gauss(z, 0.5 * res_km / cell_km)
