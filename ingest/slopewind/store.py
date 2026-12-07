"""Files on disk. Everything the web container serves lives under DATA.

DATA/
  terrain/                    see terrain.py
  wind/{model}/{level}/{YYYYMMDDHH}.bin   int16 u,v interleaved, 0.01 m/s, true east/north
  series/{model}/{level}/{bx}_{by}.bin    point time series blocks, see series.py
  manifest.json               what exists, which run each hour came from
  state/                      ingest bookkeeping (not needed by the browser)
"""

from __future__ import annotations

import gzip
import json
import os
import tempfile
from pathlib import Path

DATA = Path(os.environ.get("SW_DATA", "/data"))
WIND_SCALE = 100.0  # int16 = m/s * 100


def _atomic(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def write_bin(path: Path, data: bytes) -> int:
    """Write path and path.gz; return the gzip size."""
    gz = gzip.compress(data, compresslevel=9, mtime=0)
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


def remove(path: Path):
    for p in (path, path.with_name(path.name + ".gz")):
        try:
            p.unlink()
        except FileNotFoundError:
            pass
