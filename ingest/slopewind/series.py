"""Point time series without a server API.

The wind grid is cut into BLOCK x BLOCK cell blocks. For each model, block
file series/{model}/{bx}_{by}.bin holds every stored hour for those cells:
int16 [hour][row-in-block][col-in-block][u10, v10, u700, v700], hours in the
order of the manifest's sorted keys. A click fetches one small file per model.

Built one band of BLOCK grid rows at a time, reading only that band of every hour's file, so memory
is hours x BLOCK x nx (a few tens of MB for BC + Alberta), not hours x the whole grid.

The browser drops a model whose files don't hold exactly the manifest's hours. So a model's files are never
rewritten in place: stage() makes a whole new directory, and ingest.publish swaps it in with the manifest.
"""

from __future__ import annotations

import logging
import os
import shutil
from pathlib import Path

import numpy as np

from . import grid as G
from .store import DATA, read_rows, write_bin
from .tiles import MISSING

log = logging.getLogger(__name__)
BLOCK = 8
PREFIX = {"wind": "", "met": "m", "cloud": "c", "gust": "g"}


def _planes(kind: str) -> int:
    return 1 if kind == "gust" else 4


def matches(model: str, kind: str, hours: int) -> bool:
    """Whether the live files of this kind hold this many hours, judged by the first block (no hours: no file)."""
    try:
        size = (DATA / "series" / model / f"{PREFIX[kind]}0_0.bin").stat().st_size
    except FileNotFoundError:
        size = 0
    return size == hours * BLOCK * BLOCK * _planes(kind) * 2


def stage(model: str, hours: dict[str, list[str]], due: set[str], out: Path):
    """A complete new series directory for the model in out: the kinds in due built anew from their hours,
    the others hard-linked from the live directory (copied where the file system has no links)."""
    out.mkdir(parents=True)
    for kind, keys in hours.items():
        if kind in due:
            rebuild(model, keys, kind=kind, out=out)
            continue
        for p in (DATA / "series" / model).glob(f"{PREFIX[kind] or '[0-9]'}*.bin*"):
            try:
                os.link(p, out / p.name)
            except OSError:
                shutil.copy2(p, out / p.name)


def rebuild(model: str, keys: list[str], kind: str = "wind", g: G.Grid | None = None, data: Path | None = None,
            out: Path | None = None):
    """kind "wind" -> {bx}_{by}.bin; "met" -> m{bx}_{by}.bin (t2, t700, z700, prate);
    "cloud" -> c{bx}_{by}.bin (total, low, mid, high %); "gust" -> g{bx}_{by}.bin (one plane:
    10 m gust, m/s x 100, -1 = missing). Written to out, by default the live directory."""
    g = g or G.WIND
    data = data or DATA
    if not keys:
        return
    prefix, planes = PREFIX[kind], _planes(kind)
    # A missing or damaged hour must read as "no data", never 0 (calm, 0 °C, dry): -1 for cloud and gust,
    # MISSING in every plane for wind and met, which no stored value is (both clip at -32767).
    fill = -1 if kind in ("cloud", "gust") else MISSING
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
    out = out or data / "series" / model
    gone = [i for i, p in enumerate(paths) if p is None]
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
            if fill == MISSING:
                blk[gone] = fill  # the cells past the edge too: every plane of the hour
            write_bin(out / f"{prefix}{bx // BLOCK}_{by // BLOCK}.bin", blk.tobytes())
    log.info("series %s %s: %d hours", model, kind, len(keys))
