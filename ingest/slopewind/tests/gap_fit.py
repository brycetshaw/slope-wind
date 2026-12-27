"""The gap-flow fit: ready only where the pressure difference adds to the station's own scale."""

import json
import math
import tempfile
from contextlib import closing
from pathlib import Path
from unittest import mock

from .. import calib, gap, verify

GROUP = "gap: "
K = 0.2


def selfcheck() -> list[tuple[str, bool]]:
    def fit(driven: bool) -> dict:
        """Two valley stations over four weeks. driven: the station reads K x the wind the floor pressure
        difference gives, which the model's 10 m wind knows nothing of; else twice the model's wind."""
        with tempfile.TemporaryDirectory() as d, mock.patch.object(verify, "DB", Path(d) / "v.sqlite"), \
                mock.patch.object(calib, "DATA", Path(d)), closing(verify.connect()) as c:
            (Path(d) / "gap").mkdir()
            (Path(d) / "gap" / "sites.json").write_text(json.dumps(
                {"sites": {f"st:{s}": {"kind": "valley", "chan": "yes"} for s in "ab"}}))
            rows = []
            for sid in "ab":
                for i in range(28 * 12):
                    t, dpf, s10 = 7200 * i, 1.0 + i % 8, 5.0 + i % 5
                    obs = K * math.sqrt(2 * dpf * 100 / gap.RHO) * 3.6 if driven else 2 * s10
                    c.execute("INSERT INTO gap(model, t, station, dp, dpf) VALUES ('m', ?, ?, 1.0, ?)", (t, sid, dpf))
                    rows.append(("m", sid, t, 0, s10 / 3.6, 0.0, 0.0, 0.0, None, obs, None, 270.0))
            return calib.fit_gap(rows, c)

    a, b = fit(True), fit(False)
    return [(f"wind that follows the floor pressure is ready, with its k ({a.get('method')}, {a.get('k')})",
             a["ready"] and a["method"] == "floor" and abs(a["k"] - K) < 0.006),
            ("wind the station's scale explains is not ready", b["n"] >= calib.MIN_GAP_H and not b["ready"])]
