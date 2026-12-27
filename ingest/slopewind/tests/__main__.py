"""python -m slopewind.tests <module>: the checks of one module."""

import sys

from . import run_one

sys.exit(run_one(sys.argv[1]))
