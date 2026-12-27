"""Offline checks, run by `python -m slopewind selftest`.

Every module here whose name doesn't start with "_" is a set of tests, found by name: it has
`selfcheck() -> list[tuple[name, passed]]`, and may set `GROUP` (put before each name) and
`NEEDS_GDAL = True` (left out by --no-gdal; import osgeo inside the functions, so that the module
can still be read without it). Each module runs in its own process, several at a time, because the
tests patch module globals.
"""

from __future__ import annotations

import importlib
import os
import pkgutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

TIMEOUT_S = 600


def modules() -> list[str]:
    return sorted(m.name for m in pkgutil.iter_modules(__path__) if not m.name.startswith("_"))


def run_one(name: str) -> int:
    """One module's checks, in this process: a PASS or FAIL line each."""
    mod = importlib.import_module(f"{__name__}.{name}")
    res = mod.selfcheck()
    for check, passed in res:
        print(f"{'PASS' if passed else 'FAIL'}  {getattr(mod, 'GROUP', '')}{check}")
    return 0 if res and all(passed for _, passed in res) else 1


def _child(name: str) -> tuple[int, str, float]:
    t0 = time.monotonic()
    root = Path(__file__).resolve().parents[2]  # the directory that holds the slopewind package
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(p for p in (str(root), os.environ.get("PYTHONPATH")) if p)}
    try:
        r = subprocess.run([sys.executable, "-m", __name__, name], env=env, text=True, timeout=TIMEOUT_S,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        code, out = r.returncode, r.stdout
    except subprocess.TimeoutExpired:
        code, out = 1, f"timed out after {TIMEOUT_S} s\n"
    return code, out, time.monotonic() - t0


def run(no_gdal: bool = False) -> int:
    from .. import grid as G
    names, skipped = modules(), []
    if no_gdal:
        skipped = [n for n in names if getattr(importlib.import_module(f"{__name__}.{n}"), "NEEDS_GDAL", False)]
        names = [n for n in names if n not in skipped]
    if not names:
        print("FAIL  no test modules found")
        return 1
    t0 = time.monotonic()
    passed, failed, times = 0, [], []
    with ThreadPoolExecutor(max_workers=max(2, os.cpu_count() or 1)) as pool:
        for name, (code, out, secs) in zip(names, pool.map(_child, names)):
            print(out, end="", flush=True)
            n = sum(line.startswith("PASS  ") for line in out.splitlines())
            passed += n
            times.append(f"{name} {n} in {secs:.1f} s")
            if code or not n:  # no PASS line: it stopped before reporting, whatever its exit code says
                failed.append(name)
                print(f"FAIL  tests/{name}.py exited {code} with {n} PASS lines")
    for name in skipped:
        doc = (importlib.import_module(f"{__name__}.{name}").__doc__ or "").strip().split("\n")[0]
        print(f"SKIP  tests/{name}.py (needs GDAL): {doc}")
    print(f"terrain grid {G.TERRAIN.nx}x{G.TERRAIN.ny}, wind grid {G.WIND.nx}x{G.WIND.ny}")
    print("; ".join(times))
    print(f"{passed} checks passed, {len(failed)} modules failed, {len(skipped)} skipped, "
          f"{time.monotonic() - t0:.1f} s")
    return 1 if failed else 0
