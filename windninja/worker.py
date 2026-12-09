"""WindNinja terrain tables for every pin and weather station (v2).

Each pass: read the shared pins (pins service API) and the stations (DATA/stations.json); for any
site without a table, or one that moved more than ~30 m, run WindNinja's mass-consistent solver for
16 inflow directions (spike.table_for: 12 x 12 km of MRDEM around the site, 100 m mesh, ~25 s)
and keep the speed ratio and direction turn at the site, plus the mean speed over boxes the size of
each model's grid cell. Writes OUT/tables.json:

  {"updated", "about", "ref_wind": "10 m domain average", "model_box": {model: box key},
   "sites": {"pin:<id>" | "st:<id>": {"lat", "lon", "name", "dem_elev", "mesh_m",
      "table": {"<deg from>": [ratio, turn deg]}, "box": {"2500" | ... | "domain": {"<deg from>": ratio}}}}}

A model's 10 m wind already stands for the mean over its own grid cell, so the speed-up it gets is
table ratio / box ratio for its cell (HRDPS 2.5 km sees part of the ridge and gets less; GDPS and
ECMWF cells are larger than the domain, so they use the domain mean). The browser and the ingest's
verification both apply that (lib/windninja.ts wnModelTable, verify.wn_model_table).
Limits: neutral stability, no thermal or drainage (katabatic) flow, and the mass-consistent
solution is symmetric under reversing the wind (no lee-side separation).
"""

import gzip
import json
import logging
import math
import os
import time
import urllib.request
from datetime import datetime, timezone

from spike import table_for

# The box (key of each site's "box") whose mean a model's 10 m wind stands for: about its grid cell.
MODEL_BOX = {"hrdps": "2500", "rrfs": "3000", "rdps": "10000", "gdps": "domain", "ecmwf": "domain"}

log = logging.getLogger("windninja")
DATA = os.environ.get("SW_DATA", "/data")
OUT = os.environ.get("WN_OUT", "/out")
PINS_URL = os.environ.get("WN_PINS_URL", "http://pins:8080/api/pins")
EVERY_MIN = float(os.environ.get("WN_EVERY_MIN", 10))
MOVED_M = 30.0


def _dist_m(a, b):
    dy = (a[0] - b[0]) * 111320
    dx = (a[1] - b[1]) * 111320 * math.cos(math.radians(a[0]))
    return math.hypot(dx, dy)


def sites() -> dict:
    out = {}
    try:
        with urllib.request.urlopen(PINS_URL, timeout=20) as r:
            for p in json.load(r):
                out[f"pin:{p['id']}"] = (p["lat"], p["lng"], p["name"])
    except Exception as e:  # keep the pins we have; try again next pass
        log.warning("pins unavailable: %s", e)
        out = None
    try:
        with open(f"{DATA}/stations.json") as f:
            st = {f"st:{s['id']}": (s["lat"], s["lng"], s["name"]) for s in json.load(f)["stations"]}
    except (OSError, ValueError, KeyError) as e:
        log.warning("stations unavailable: %s", e)
        st = None
    return {"pins": out, "stations": st}


def write(res: dict):
    os.makedirs(OUT, exist_ok=True)
    data = json.dumps({"updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                       "about": "WindNinja 4.0 mass-consistent solver (US Forest Service), MRDEM 30 m, 100 m mesh",
                       "ref_wind": "10 m domain-average wind, 10 m output", "model_box": MODEL_BOX, "sites": res},
                      separators=(",", ":")).encode()
    for name, body in (("tables.json", data), ("tables.json.gz", gzip.compress(data, mtime=0))):
        tmp = os.path.join(OUT, f".{name}.tmp")
        with open(tmp, "wb") as f:
            f.write(body)
        os.chmod(tmp, 0o644)
        os.replace(tmp, os.path.join(OUT, name))


def one_pass() -> int:
    path = os.path.join(OUT, "tables.json")
    try:
        res = json.load(open(path))["sites"]
    except (OSError, ValueError, KeyError):
        res = {}
    got = sites()
    want = {}
    for kind in ("pins", "stations"):
        if got[kind] is None:  # source down: keep its old tables
            want.update({k: (v["lat"], v["lon"], v.get("name", "")) for k, v in res.items() if k.startswith("pin:" if kind == "pins" else "st:")})
        else:
            want.update(got[kind])
    for k in [k for k in res if k not in want]:
        del res[k]
    todo = [k for k, (lat, lon, _) in want.items()
            if k not in res or _dist_m((lat, lon), (res[k]["lat"], res[k]["lon"])) > MOVED_M or len(res[k]["table"]) < 16 or "box" not in res[k]]
    # pins first, then sites without any table, then old tables being refreshed (they stay usable meanwhile)
    todo.sort(key=lambda k: (not k.startswith("pin:"), k in res))
    done = 0
    for k in todo:
        lat, lon, name = want[k]
        try:
            res[k] = {"lat": lat, "lon": lon, "name": name, **table_for(lat, lon, log=log.warning)}
            done += 1
            log.info("%s %s: %s s", k, name, res[k]["seconds"])
        except Exception:
            log.exception("%s failed", k)
        write(res)  # after each site, so the browser sees progress
    for k, (lat, lon, name) in want.items():  # renamed pins
        if k in res:
            res[k]["name"] = name
    write(res)
    return done


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    while True:
        t0 = time.time()
        try:
            n = one_pass()
            if n:
                log.info("pass done: %d new tables in %.0f s", n, time.time() - t0)
        except Exception:
            log.exception("pass failed")
        time.sleep(max(60, EVERY_MIN * 60 - (time.time() - t0)))


if __name__ == "__main__":
    main()
