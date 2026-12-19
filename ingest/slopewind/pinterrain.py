"""The 30 m terrain at each pin, for the browser (data/pinterrain.json).

The pin list and the pins on the map need each pin's slope, aspect and elevation at any zoom. Sampling whatever
terrain level the map has loaded gives 19 of 27 pins under 4 deg at the coarsest level, and loading the 30 m tiles
for every pin costs ~22 MB. So the values the point view shows (web lib/data terrainPoint at the finest level) are
read here, from the same encoded tile pixel with the same decoding (nearest pixel, same arithmetic), and written
once as a small file:

  {"version": <terrain/meta.json "built">, "generated": ..., "pins": {id: {lng, lat, de, dn, slope, elev} | null}}

null: the pin has no DEM (outside Canada, sea). A pin missing from the file: not computed yet (its tile could not
be read); the browser then reads that one pin's tile itself. The browser keys what it keeps on the version.
Pins are recomputed only when new, moved, or after the terrain was rebuilt (a new version); a pin with no DEM
is looked at again each pass (no tile read for most of those).
"""

from __future__ import annotations

import logging
import math
import time

import numpy as np

from . import grid as G
from .store import DATA, read_json, write_json

log = logging.getLogger(__name__)

OUT = DATA / "pinterrain.json"


def _norm(lng: float, lat: float) -> tuple[float, float]:
    """Normalized mercator [x, y] as web lib/data toNorm."""
    return ((lng + 180) / 360,
            (math.pi * G.R - G.R * math.log(math.tan(math.pi / 4 + lat * math.pi / 360))) / (2 * math.pi * G.R))


def _nx(x: float) -> float:
    return (x + math.pi * G.R) / (2 * math.pi * G.R)


def _ny(y: float) -> float:
    return (math.pi * G.R - y) / (2 * math.pi * G.R)


def _decode(raw: bytes, w: int, h: int) -> np.ndarray:
    """Five delta-coded planes -> uint8 [5, h, w] (web decodeTile)."""
    if len(raw) != 5 * w * h:
        raise ValueError(f"terrain tile: {len(raw)} bytes, want {5 * w * h}")
    return (np.cumsum(np.frombuffer(raw, np.uint8).reshape(5, h, w), axis=2, dtype=np.int64) % 256).astype(np.uint8)


def _have(L: dict, c: int, r: int) -> bool:
    import base64
    if not L.get("have"):
        return True
    i = r * L["cols"] + c
    return (base64.b64decode(L["have"])[i >> 3] >> (i & 7)) & 1 == 1


def sample(meta: dict, lng: float, lat: float, root=None) -> dict | None:
    """The finest level's terrain at a point as web terrainPoint gives it, or None where there is no DEM.
    Raises if a tile that should exist can't be read."""
    root = root or DATA / "terrain"
    level = meta["order"][-1]
    L, g = meta["levels"][level], meta["grid"]
    nx, ny = _norm(lng, lat)
    x0, y0, x1, y1 = _nx(g["xmin"]), _ny(g["ymax"]), _nx(g["xmax"]), _ny(g["ymin"])
    if nx < x0 or nx >= x1 or ny < y0 or ny >= y1:
        return None
    c = min(int(math.floor((nx - x0) / (x1 - x0) * L["nx"] / L["tile"])), L["cols"] - 1)
    r = min(int(math.floor((ny - y0) / (y1 - y0) * L["ny"] / L["tile"])), L["rows"] - 1)
    if not _have(L, c, r):
        return None
    w, h = min(L["tile"], L["nx"] - c * L["tile"]), min(L["tile"], L["ny"] - r * L["tile"])
    dx, dy = (g["xmax"] - g["xmin"]) / L["nx"], (g["ymax"] - g["ymin"]) / L["ny"]
    xm, ym = g["xmin"] + c * L["tile"] * dx, g["ymax"] - r * L["tile"] * dy
    tx0, ty0, tx1, ty1 = _nx(xm), _ny(ym), _nx(xm + w * dx), _ny(ym - h * dy)
    i = min(w - 1, max(0, int(math.floor((nx - tx0) / (tx1 - tx0) * w))))
    j = min(h - 1, max(0, int(math.floor((ny - ty0) / (ty1 - ty0) * h))))
    planes = _decode((root / level / f"{c}_{r}.bin").read_bytes(), w, h)
    de_b, dn_b, sl_b, _, el_b = (int(planes[k, j, i]) for k in range(5))
    if de_b == 0 and dn_b == 0:
        return None
    de, dn = de_b / 127.5 - 1, dn_b / 127.5 - 1
    ln = math.hypot(de, dn) or 1.0
    enc = meta["encoding"]
    return {"de": round(de / ln, 6), "dn": round(dn / ln, 6), "slope": round(sl_b / 255 * 90, 6),
            "elev": enc["elev_offset"] + el_b * enc["elev_step"]}


def publish(pins: list[dict], meta: dict | None = None, out=None, root=None) -> dict:
    """Write the file for the pins ({id: 'pin:<id>', lat, lng}); returns a small report. Never raises for a
    pin: one that can't be read is left out (tried again next pass), and what was there is kept if nothing
    can be written (no pins, no terrain)."""
    out = out or OUT
    meta = meta or read_json((root or DATA / "terrain") / "meta.json", None)
    version = (meta or {}).get("built")
    if not meta or not meta.get("order") or not version or not pins:
        return {"skipped": 1}
    old = read_json(out, {})
    prev = old.get("pins", {}) if old.get("version") == version else {}
    got, fresh, failed = {}, 0, 0
    for p in pins:
        pid = p["id"].removeprefix("pin:")
        was = prev.get(pid)
        if isinstance(was, dict) and was.get("lng") == p["lng"] and was.get("lat") == p["lat"]:
            got[pid] = was
            continue
        try:
            t = sample(meta, p["lng"], p["lat"], root)
        except Exception as e:  # noqa: BLE001 - a bonus: the browser reads that pin's tile itself
            log.warning("pin terrain %s: %s", pid, e)
            if pid in prev and prev[pid] is None:  # no DEM before: keep saying so rather than "not computed"
                got[pid] = None
            else:
                failed += 1
            continue
        got[pid] = None if t is None else {"lng": p["lng"], "lat": p["lat"], **t}
        fresh += 1
    if (got or not failed) and (got != prev or old.get("version") != version):
        write_json(out, {"version": version, "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "pins": got})
    return {"pins": len(got), "computed": fresh, "failed": failed}
