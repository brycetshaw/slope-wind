"""Point time series without a server API.

The wind grid is cut into BLOCK x BLOCK cell blocks. For each model, block
file series/{model}/{bx}_{by}.bin holds every stored hour for those cells:
int16 [hour][row-in-block][col-in-block][u10, v10, u700, v700], hours in the
order of the manifest's sorted keys. A click fetches one small file per model.
"""

from __future__ import annotations

import logging

import numpy as np

from . import grid as G
from .store import DATA, write_bin

log = logging.getLogger(__name__)
BLOCK = 8


def rebuild(model: str, keys: list[str], kind: str = "wind"):
    """kind "wind" -> {bx}_{by}.bin; "met" -> m{bx}_{by}.bin (t2, t700, z700, prate);
    "cloud" -> c{bx}_{by}.bin (total, low, mid, high %); "gust" -> g{bx}_{by}.bin (one plane:
    10 m gust, m/s x 100, -1 = missing)."""
    g = G.WIND
    if not keys:
        return
    prefix = {"met": "m", "cloud": "c", "gust": "g"}.get(kind, "")
    planes = 1 if kind == "gust" else 4
    # a missing cloud/gust hour must read as "no data" (-1), not 0
    cube = np.full((len(keys), g.ny, g.nx, planes), -1 if kind in ("cloud", "gust") else 0, "<i2")
    for i, k in enumerate(keys):
        p = DATA / kind / model / f"{k}.bin"
        try:
            cube[i] = np.frombuffer(p.read_bytes(), "<i2").reshape(g.ny, g.nx, planes)
        except (FileNotFoundError, ValueError):
            log.warning("series: missing %s", p)
    out = DATA / "series" / model
    for by in range(0, g.ny, BLOCK):
        for bx in range(0, g.nx, BLOCK):
            blk = np.full((len(keys), BLOCK, BLOCK, planes), -1 if kind == "gust" else 0, "<i2")
            part = cube[:, by:by + BLOCK, bx:bx + BLOCK]
            blk[:, :part.shape[1], :part.shape[2]] = part
            write_bin(out / f"{prefix}{bx // BLOCK}_{by // BLOCK}.bin", blk.tobytes())
    log.info("series %s %s: %d hours", model, kind, len(keys))
