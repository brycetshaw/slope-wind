"""Tiles of the hourly grids the browser draws (wind and snow), so it loads only what's in view.

Next to every full-grid file {kind}/{model}/{key}.bin (int16 [ny][nx][c], kept for the server's
own readers: snow.py, gap.py, verify, series.py) the ingest writes

  {kind}/{model}/{key}/{tx}_{ty}.bin   the cells [ty*SIZE, ...) x [tx*SIZE, ...), int16 [h][w][c];
                                       edge tiles hold only the real cells (h, w <= SIZE)
  {kind}/{model}/{key}/o.bin           the overview: OV x OV box mean over the real cells,
                                       int16 [ovny][ovnx][c], ovnx = ceil(nx / OV)

o.bin is written last, so its presence means the hour's tiles are complete. The browser loads the
tiles under the map view (plus a one-tile margin), or the overview when that would be too many.
The manifest's "tiles" entry (spec()) tells it the layout.

Every channel tiled here is a vector component (wind u/v, snow transport x/y), so the overview's
plain box mean is the area-mean vector, what bilinear sampling does between cells anyway. MISSING
(-32768, which the int16 clip never produces: only a NaN cast lands there) is left out of the
mean, and a box with no real value stays MISSING.
"""

from __future__ import annotations

import logging
import math
import shutil
from pathlib import Path

import numpy as np

from . import grid as G
from .store import DATA, write_bin

log = logging.getLogger(__name__)

SIZE = 64
OV = 4
MISSING = -32768
KINDS = {"wind": 4, "snow": 8}  # tiled kinds and their channels


def spec(g: G.Grid = G.WIND) -> dict:
    return {"size": SIZE, "cols": math.ceil(g.nx / SIZE), "rows": math.ceil(g.ny / SIZE),
            "ov": OV, "ovnx": math.ceil(g.nx / OV), "ovny": math.ceil(g.ny / OV)}


def split(a: np.ndarray, size: int = SIZE):
    """(tx, ty, tile) for every tile of a [ny][nx][c] grid, row by row."""
    ny, nx = a.shape[:2]
    for ty in range(math.ceil(ny / size)):
        for tx in range(math.ceil(nx / size)):
            yield tx, ty, a[ty * size:(ty + 1) * size, tx * size:(tx + 1) * size]


def overview(a: np.ndarray, ov: int = OV) -> np.ndarray:
    """int16 [ceil(ny/ov)][ceil(nx/ov)][c]: the mean of each ov x ov box's real cells, MISSING left out."""
    ny, nx, c = a.shape
    oy, ox = math.ceil(ny / ov), math.ceil(nx / ov)
    pad = np.full((oy * ov, ox * ov, c), MISSING, a.dtype)
    pad[:ny, :nx] = a
    ok = pad != MISSING
    s = np.where(ok, pad, 0).astype(np.float64).reshape(oy, ov, ox, ov, c).sum(axis=(1, 3))
    n = ok.reshape(oy, ov, ox, ov, c).sum(axis=(1, 3))
    out = np.full((oy, ox, c), MISSING, "<i2")
    has = n > 0
    out[has] = np.clip(np.rint(s[has] / n[has]), -32767, 32767)
    return out


def tile_dir(kind: str, model: str, key: str) -> Path:
    return DATA / kind / model / key


def write(out: Path, a: np.ndarray) -> int:
    """Write the tiles and overview of an int16 [ny][nx][c] grid into directory out; returns gzip bytes."""
    a = np.ascontiguousarray(a, "<i2")
    gz = 0
    for tx, ty, t in split(a):
        gz += write_bin(out / f"{tx}_{ty}.bin", np.ascontiguousarray(t).tobytes())
    gz += write_bin(out / "o.bin", overview(a).tobytes())  # last: marks the hour complete
    return gz


def store(kind: str, model: str, key: str, a: np.ndarray) -> int:
    return write(tile_dir(kind, model, key), a)


def drop(kind: str, model: str, key: str):
    shutil.rmtree(tile_dir(kind, model, key), ignore_errors=True)


def _read_full(kind: str, model: str, key: str) -> np.ndarray | None:
    g = G.WIND
    try:
        return np.frombuffer((DATA / kind / model / f"{key}.bin").read_bytes(), "<i2").reshape(g.ny, g.nx, KINDS[kind])
    except (FileNotFoundError, ValueError):
        return None


def migrate(m: dict) -> dict:
    """Tile every stored hour that has no (or outdated) tiles, from its full-grid file; remove
    tile directories of hours that are gone. Runs at the start of each pass; a no-op once done."""
    force = m.get("tiles") != spec()
    done = {k: 0 for k in KINDS}
    for model, mm in m.get("models", {}).items():
        for kind in KINDS:
            keys = set(mm.get("hours", {})) if kind == "wind" or mm.get("snow") else set()
            base = DATA / kind / model
            if base.exists():
                for d in base.iterdir():
                    if d.is_dir() and d.name not in keys:
                        shutil.rmtree(d, ignore_errors=True)
            for k in sorted(keys):
                if not force and (tile_dir(kind, model, k) / "o.bin").exists():
                    continue
                a = _read_full(kind, model, k)
                if a is None:
                    continue
                drop(kind, model, k)
                store(kind, model, k, a)
                done[kind] += 1
    if any(done.values()):
        log.info("tiles: migrated %s", done)
    return done
