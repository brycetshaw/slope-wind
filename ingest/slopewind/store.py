"""Files on disk. Everything the web container serves lives under DATA.

DATA/
  terrain/                    see terrain.py
  wind/{model}/{YYYYMMDDHH}.bin           int16 [ny][nx][u10,v10,u700,v700], 0.01 m/s, true east/north
  wind/{model}/{YYYYMMDDHH}/{tx}_{ty}.bin the same in 64-cell tiles, plus o.bin (overview); see tiles.py
  snow/{model}/...                        the same layout, 8 channels; see snow.py
  series/{model}/{bx}_{by}.bin            point time series blocks, see series.py
  manifest.json               what exists, which run each hour came from
  state/                      ingest bookkeeping (not needed by the browser)
  state/publish/              the next series directory and manifest being made, see ingest.publish
"""

from __future__ import annotations

import gzip
import json
import os
import tempfile
from pathlib import Path

import numpy as np

DATA = Path(os.environ.get("SW_DATA", "/data"))
WIND_SCALE = 100.0  # int16 = m/s * 100


def _atomic(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


# gzip level 6 (0.29, was 9): within 0.5 % of the size, 4x faster on terrain tiles and ~9x on a whole
# BC + Alberta hour (3.8 s -> 0.4 s for 10 MB of snow transport), which made each pass's snow rebuild slow
GZ_LEVEL = 6


def write_bin(path: Path, data: bytes) -> int:
    """Write path and path.gz; return the gzip size."""
    gz = gzip.compress(data, compresslevel=GZ_LEVEL, mtime=0)
    _atomic(path, data)
    _atomic(path.with_name(path.name + ".gz"), gz)
    return len(gz)


def write_json(path: Path, obj) -> None:
    data = json.dumps(obj, separators=(",", ":")).encode()
    write_bin(path, data)


def read_json(path: Path, default):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def read_rows(path: Path, nx: int, planes: int, r0: int, h: int):
    """Rows [r0, r0 + h) of an int16 [ny][nx][planes] grid file as an array [h][nx][planes]
    (only those bytes are read), or None if the file is missing or too short."""
    row = nx * planes * 2
    try:
        with open(path, "rb") as f:
            f.seek(r0 * row)
            buf = f.read(h * row)
    except FileNotFoundError:
        return None
    if len(buf) != h * row:
        return None
    return np.frombuffer(buf, "<i2").reshape(h, nx, planes)


def remove(path: Path):
    for p in (path, path.with_name(path.name + ".gz")):
        try:
            p.unlink()
        except FileNotFoundError:
            pass
