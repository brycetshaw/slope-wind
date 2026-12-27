"""Without GDAL every command but selftest stops at once."""

import os
import subprocess
import sys
import tempfile

# osgeo is blocked, so the check means the same where GDAL is installed. `stab` asks no server for anything.
CODE = """import runpy, sys
sys.modules["osgeo"] = None
sys.argv = ["slopewind", "stab"]
runpy.run_module("slopewind", run_name="__main__")"""


def selfcheck() -> list[tuple[str, bool]]:
    with tempfile.TemporaryDirectory() as d:
        r = subprocess.run([sys.executable, "-c", CODE], env={**os.environ, "SW_DATA": d}, capture_output=True,
                           text=True, timeout=120)
    return [("without osgeo a command exits non-zero and says why", r.returncode != 0 and "osgeo" in r.stderr)]
