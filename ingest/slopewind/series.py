"""Point time series without a server API.

The wind grid is cut into BLOCK x BLOCK cell blocks. For each model, block
file series/{model}/{bx}_{by}.bin holds every stored hour for those cells:
int16 [hour][row-in-block][col-in-block][u10, v10, u700, v700], hours in the
order of the manifest's sorted keys. A click fetches one small file per model.

Built one band of BLOCK grid rows at a time, reading only that band of every hour's file, so memory
is hours x BLOCK x nx (a few tens of MB for BC + Alberta), not hours x the whole grid.
"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np

from . import grid as G
from .store import DATA, read_rows, write_bin

log = logging.getLogger(__name__)
BLOCK = 8


def rebuild(model: str, keys: list[str], kind: str = "wind", g: G.Grid | None = None, data: Path | None = None):
    """kind "wind" -> {bx}_{by}.bin; "met" -> m{bx}_{by}.bin (t2, t700, z700, prate);
    "cloud" -> c{bx}_{by}.bin (total, low, mid, high %); "gust" -> g{bx}_{by}.bin (one plane:
    10 m gust, m/s x 100, -1 = missing)."""
    g = g or G.WIND
    data = data or DATA
    if not keys:
        return
    prefix = {"met": "m", "cloud": "c", "gust": "g"}.get(kind, "")
    planes = 1 if kind == "gust" else 4
    # a missing cloud/gust hour must read as "no data" (-1), not 0
    fill = -1 if kind in ("cloud", "gust") else 0
    pad = -1 if kind == "gust" else 0  # cells past the grid's edge in edge blocks
    paths = []
    for k in keys:
        p = data / kind / model / f"{k}.bin"
        try:
            good = p.stat().st_size == g.ny * g.nx * planes * 2
        except FileNotFoundError:
            good = False
        if not good:
            log.warning("series: missing %s", p)
        paths.append(p if good else None)
    out = data / "series" / model
    for by in range(0, g.ny, BLOCK):
        h = min(BLOCK, g.ny - by)
        band = np.full((len(keys), h, g.nx, planes), fill, "<i2")
        for i, p in enumerate(paths):
            if p is not None:
                rows = read_rows(p, g.nx, planes, by, h)
                if rows is not None:
                    band[i] = rows
        for bx in range(0, g.nx, BLOCK):
            blk = np.full((len(keys), BLOCK, BLOCK, planes), pad, "<i2")
            part = band[:, :, bx:bx + BLOCK]
            blk[:, :part.shape[1], :part.shape[2]] = part
            write_bin(out / f"{prefix}{bx // BLOCK}_{by // BLOCK}.bin", blk.tobytes())
    log.info("series %s %s: %d hours", model, kind, len(keys))
