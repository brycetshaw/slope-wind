"""The archive top-up stays inside Open-Meteo's limits."""

from __future__ import annotations

import numpy as np



def selfcheck() -> list[tuple[str, bool]]:
    """Offline: days of archive top-ups with two new models: never over the hourly limit, a refused model is asked
    for again an hour later, and each new one has its history within hours."""
    import json
    import re
    import tempfile
    from pathlib import Path
    from unittest import mock

    from .. import archive

    res, clock, seen = [], [1_798_200_000.0], []

    class OpenMeteo:
        requests, refuse = 0, True

        def get(self, url):
            n, m = url.split("latitude=")[1].split("&")[0].count(",") + 1, re.search(r"models=(\w+)", url)[1]
            span = re.search(r"start_date=(\S{10})&end_date=(\S{10})", url)
            days = (np.datetime64(span[2]) - np.datetime64(span[1])).astype(int) + 1 if span else 6
            seen.append((clock[0], m, n * max(1, days / 14), days))
            if self.refuse and m == "gfs_global":
                self.refuse = False
                raise archive.NotAvailable("429")
            return json.dumps([{"hourly": {"time": [int(clock[0]) - 7200]} | {k: [1.0] for k in archive.VARS.split(",")}}] * n)

    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        (root / "verify").mkdir()
        (root / "stations.json").write_text(json.dumps({"stations": [{"id": i, "lat": 50, "lng": -115} for i in range(405)]}))
        (root / "verify" / "calib.json").write_text(json.dumps({"models": {"m": {"stations": {str(i): {"open": True} for i in range(158)}}}}))
        with mock.patch.object(archive, "DATA", root), mock.patch.object(archive, "STATE", root / "state" / "archive.json"), \
                mock.patch.object(archive.verify, "DB", root / "v.sqlite"), mock.patch.object(archive, "ENABLED", list(archive.OM_MODELS)), \
                mock.patch.object(archive.time, "time", lambda: clock[0]):
            om = OpenMeteo()
            for _ in range(3 * 24 * 4):
                archive.update(http=om)
                clock[0] += 900
    worst = max(sum(w for t, _, w, _ in seen if t0 - 3600 < t <= t0) for t0 in {t for t, *_ in seen})
    first = {m: min(t for t, k, _, days in seen if k == m and days > 30) - 1_798_200_000 for m in archive.OM_MODELS.values()}
    gfs = sorted({t for t, k, *_ in seen if k == "gfs_global"})
    res.append((f"archive: at most {worst:.0f} weighted calls in an hour", worst <= archive.CALLS_PER_HOUR))
    res.append(("archive: a refused model is asked again after an hour, then daily", gfs[1] - gfs[0] == 3600 and gfs[2] - gfs[1] == 86400))
    res.append((f"archive: every model's history is asked for within {max(first.values()) / 3600:.0f} h", max(first.values()) <= 6 * 3600))
    return res
