"""ECMWF's gust under either of its names."""

from __future__ import annotations

import numpy as np

NEEDS_GDAL = True
GROUP = "ecmwf: "


def selfcheck() -> list[tuple[str, bool]]:
    """Offline: ECMWF names its gust 10fg3 at steps 93-144 and 10fg elsewhere (index lines cut to the gust)."""
    import json
    import tempfile
    from datetime import datetime, timedelta, timezone
    from pathlib import Path
    from unittest import mock

    from osgeo import gdal, osr

    from .. import grib, ingest
    from ..sources import MODELS, NotAvailable

    res = []
    day = datetime(2026, 12, 10, tzinfo=timezone.utc)
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        # one GRIB2 message of 12.5 m/s around the area, standing for the byte range
        mem = gdal.GetDriverByName("MEM").Create("", 140, 70, 1, gdal.GDT_Float64)
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(4326)
        mem.SetProjection(srs.ExportToWkt())
        mem.SetGeoTransform((-160, 0.5, 0, 75, 0, -0.5))
        mem.GetRasterBand(1).Fill(12.5)
        gdal.GetDriverByName("GRIB").CreateCopy(str(tmp / "one.grib2"), mem)
        body = (tmp / "one.grib2").read_bytes()

        class Fake:
            def __init__(self, *params):
                self.params, self.ranges = params, []

            def get(self, url, rng=None):
                if rng:
                    self.ranges.append(rng)
                    return body
                return "\n".join(json.dumps({"param": p, "_offset": 1000 * i, "_length": len(body)})
                                 for i, p in enumerate(self.params)).encode()

        def gust(lead, *params):
            http = Fake(*params)
            try:
                path = MODELS["ecmwf"].fetch_gust(http, day, lead, tmp)
            except NotAvailable:
                return None, None
            with mock.patch.object(ingest, "DATA", tmp):
                ingest.store_gust("ecmwf", day + timedelta(hours=lead), grib.warp(str(path))[0])
            stored = np.fromfile(tmp / "gust" / "ecmwf" / f"{ingest._key(day + timedelta(hours=lead))}.bin", "<i2")
            return float(np.median(stored)) / ingest.WIND_SCALE, http.ranges[0][0]

        res.append(("a step with only 10fg3 stores a gust", gust(96, "10u", "10fg3")[0] == 12.5))
        res.append(("10fg is read before 10fg3", gust(150, "10fg3", "10fg") == (12.5, 1000)))
        res.append(("a step with neither has no gust", gust(99, "10u")[0] is None))
    return res
