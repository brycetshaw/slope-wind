"""The IFS, AIFS and GFS: their rain totals and their fields."""

from __future__ import annotations

import numpy as np

NEEDS_GDAL = True


def selfcheck() -> list[tuple[str, bool]]:
    """Offline: 1 mm/h of steady rain as the IFS, AIFS and GFS publish it (metres since the start, mm since the
    start, mm since the last multiple of 6 h) is stored as 1 mm/h at every step; no gust is not a calm one."""
    import json
    import tempfile
    from dataclasses import replace
    from datetime import datetime, timezone
    from pathlib import Path
    from unittest import mock

    from osgeo import gdal, osr

    from .. import met
    from ..sources import MODELS, Failed, NotAvailable

    res = []
    day = datetime(2026, 12, 10, tzinfo=timezone.utc)
    with tempfile.TemporaryDirectory() as d:
        srs = osr.SpatialReference()
        srs.ImportFromEPSG(4326)

        def body(value: float) -> bytes:
            mem = gdal.GetDriverByName("MEM").Create("", 140, 70, 1, gdal.GDT_Float64)
            mem.SetProjection(srs.ExportToWkt())
            mem.SetGeoTransform((-160, 0.5, 0, 75, 0, -0.5))
            mem.GetRasterBand(1).Fill(value)
            out = Path(d) / "one.grib2"
            gdal.GetDriverByName("GRIB").CreateCopy(str(out), mem)
            return out.read_bytes()

        class Server:
            """Files of (index entry, value) records, as `records` gives them for a lead."""

            def __init__(self, lead_of, records, index):
                self.lead_of, self.records, self.index = lead_of, records, index

            def get(self, url, rng=None):
                recs, pos = [], 0
                for entry, value in self.records(self.lead_of(url)):
                    b = body(value)
                    recs.append((entry, pos, b))
                    pos += len(b)
                if rng:
                    return next(b for _, off, b in recs if off == rng[0])
                return "\n".join(self.index(i, e, off, len(b)) for i, (e, off, b) in enumerate(recs)).encode()

        def rates(model, server) -> list[int]:
            with tempfile.TemporaryDirectory(dir=d) as tmp:
                return [int(np.median(met.rate(model.fetch_apcp(server, day, lead, Path(tmp))))) for lead in model.leads[1:]]

        for key, per_h in (("ecmwf", 0.001), ("aifs", 1.0)):
            m = replace(MODELS[key], leads=(0, 6, 12))
            srv = Server(lambda u: int(u.split("-")[-3].rstrip("h")), lambda lead, k=per_h: [("tp", lead * k)],
                         lambda i, e, off, n: json.dumps({"param": e, "_offset": off, "_length": n}))
            res.append((f"{key}: steady rain is stored as it falls", rates(m, srv) == [100, 100]))

        def gfs(lead):
            b = (lead - 1) // 6 * 6
            return [(f"{b}-{lead} hour acc fcst", lead - b), (f"0-{lead} hour acc fcst" if lead % 24 else f"0-{lead // 24} day acc fcst", lead)]
        srv = Server(lambda u: int(u.removesuffix(".idx")[-3:]), gfs,
                     lambda i, e, off, n: f"{i + 1}:{off}:d=2026121000:APCP:surface:{e}:")
        m = replace(MODELS["gfs"], leads=(0, 3, 6, 9, 12, 18, 24, 36, 48))
        res.append(("gfs: steady rain is stored as it falls, at 3, 6 and 12 h steps", rates(m, srv) == [100] * 8))
        # every field from its own record and its own model's files: u is not v, and the gust is the gust
        codes = {"10u": 1.0, "10v": 2.0, ("u", "700"): 3.0, ("v", "700"): 4.0, "10fg": 5.0, "2t": 270.0, ("t", "700"): 260.0,
                 ("gh", "700"): 3000.0, "tcc": 60.0}
        noaa = {"UGRD:10 m above ground": 1.0, "VGRD:10 m above ground": 2.0, "UGRD:700 mb": 3.0, "VGRD:700 mb": 4.0,
                "GUST:surface": 5.0, "TMP:2 m above ground": 270.0, "TMP:700 mb": 260.0, "HGT:700 mb": 3000.0,
                "TCDC:entire atmosphere": 60.0}
        ec = Server(lambda u: 6, lambda lead: list(codes.items()), lambda i, e, off, n: json.dumps(
            {"param": e if isinstance(e, str) else e[0], "_offset": off, "_length": n} | ({} if isinstance(e, str) else {"levelist": e[1]})))
        us = Server(lambda u: 6, lambda lead: list(noaa.items()), lambda i, e, off, n: f"{i + 1}:{off}:d=2026121000:{e}:6 hour fcst:")
        for key, srv, where in (("ecmwf", ec, "/ifs/"), ("aifs", ec, "/aifs-single/"), ("gfs", us, "/atmos/gfs.t00z.pgrb2.0p25.f006")):
            m, urls = MODELS[key], []

            class Seen:
                def get(self, url, rng=None, srv=srv, urls=urls):
                    urls.append(url)
                    return srv.get(url, rng)

            with tempfile.TemporaryDirectory(dir=d) as tmp:
                t = Path(tmp)
                files = [*m.fetch(Seen(), day, 6, "10m", t), *m.fetch(Seen(), day, 6, "700", t)]
                if key != "aifs":  # no gust, and its cloud wants the layers too
                    files += [m.fetch_cloud(Seen(), day, 6, t)["total"], m.fetch_gust(Seen(), day, 6, t)]
                got = [round(float(gdal.Open(str(f)).ReadAsArray().mean()), 1) for f in files]
            want = [1.0, 2.0, 3.0, 4.0] + ([] if key == "aifs" else [60.0, 5.0])
            res.append((f"{key}: each field is its own, from its own files {got}", got == want and all(where in u for u in urls)))
        # the mirror without the step (404), and the mirror in trouble: both times the origin's file is used
        cls = type(MODELS["ecmwf"])
        for err, again in ((NotAvailable("404"), 1), (Failed("timed out"), 0)):
            asked = []

            class Two:
                def get(self, url, rng=None):
                    asked.append("mirror" in url)
                    if "mirror" in url:
                        raise err
                    return body(12.0) if rng else json.dumps({"param": "2t", "_offset": 0, "_length": 9}).encode()

            with mock.patch.object(cls, "bases", ("https://mirror", "https://origin")), mock.patch.object(cls, "down", {}), \
                    tempfile.TemporaryDirectory(dir=d) as tmp:
                for lead in (3, 6):
                    ok = MODELS["ecmwf"]._get(Two(), day, lead, Path(tmp), {"t": ("2t", None)})["t"].exists()
            res.append((f"ecmwf: the origin stands in for the mirror ({err})", ok and sum(asked) == 1 + again))
    return res
