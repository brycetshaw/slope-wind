"""The two grids everything is stored on.

Both cover the same Web Mercator (EPSG:3857) rectangle, so the browser can
sample the terrain and the wind with the same texture coordinates:

* terrain grid: ~30 m on the ground (slope, downslope vector, hillshade, elevation)
* wind grid:    ~2 km on the ground (u, v per model, level and hour)

Mercator is conformal, so north is "up" in every cell and the x and y pixel
sizes are equal on the ground; the ground size of a pixel is res * cos(lat).
"""

from __future__ import annotations

import math
import os
from dataclasses import dataclass

R = 6378137.0  # EPSG:3857 sphere radius

# Kananaskis + Bow Valley, west past Golden to Revelstoke (Monashees included), north to Jasper. Overridable by env.
BBOX = (
    float(os.environ.get("SW_WEST", -118.75)),
    float(os.environ.get("SW_SOUTH", 50.45)),
    float(os.environ.get("SW_EAST", -114.6)),
    float(os.environ.get("SW_NORTH", 53.0)),
)
TERRAIN_GROUND_M = float(os.environ.get("SW_TERRAIN_M", 30))
# The source models are 2.5 km (HRDPS) or coarser, so 2 km loses nothing.
WIND_GROUND_M = float(os.environ.get("SW_WIND_M", 2000))


def merc_x(lon: float) -> float:
    return R * math.radians(lon)


def merc_y(lat: float) -> float:
    return R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


def merc_lat(y: float) -> float:
    return math.degrees(2 * math.atan(math.exp(y / R)) - math.pi / 2)


@dataclass(frozen=True)
class Grid:
    xmin: float
    ymin: float
    xmax: float
    ymax: float
    nx: int
    ny: int

    @property
    def dx(self) -> float:
        return (self.xmax - self.xmin) / self.nx

    @property
    def dy(self) -> float:
        return (self.ymax - self.ymin) / self.ny

    def geotransform(self):
        # North-up: row 0 is the northern edge.
        return (self.xmin, self.dx, 0.0, self.ymax, 0.0, -self.dy)

    def cell_centers(self):
        import numpy as np

        xs = self.xmin + (np.arange(self.nx) + 0.5) * self.dx
        ys = self.ymax - (np.arange(self.ny) + 0.5) * self.dy
        return np.meshgrid(xs, ys)

    def row_lats(self, rows=None):
        import numpy as np

        rows = np.arange(self.ny) if rows is None else np.asarray(rows)
        ys = self.ymax - (rows + 0.5) * self.dy
        return np.degrees(2 * np.arctan(np.exp(ys / R)) - np.pi / 2)

    def as_dict(self) -> dict:
        return {
            "xmin": self.xmin, "ymin": self.ymin, "xmax": self.xmax, "ymax": self.ymax,
            "nx": self.nx, "ny": self.ny,
        }


def _extent():
    w, s, e, n = BBOX
    return merc_x(w), merc_y(s), merc_x(e), merc_y(n)


def _grid_for(ground_m: float) -> Grid:
    xmin, ymin, xmax, ymax = _extent()
    w, s, e, n = BBOX
    scale = 1 / math.cos(math.radians((s + n) / 2))  # mercator units per ground metre
    res = ground_m * scale
    return Grid(xmin, ymin, xmax, ymax, max(1, round((xmax - xmin) / res)), max(1, round((ymax - ymin) / res)))


TERRAIN = _grid_for(TERRAIN_GROUND_M)
WIND = _grid_for(WIND_GROUND_M)
