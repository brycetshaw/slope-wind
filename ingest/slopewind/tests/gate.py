"""The ship gate: when a global fit is marked ready."""

import tempfile
from contextlib import closing
from pathlib import Path
from unittest import mock

from .. import calib, verify

GROUP = "calib: "


def _fit(obs_windy: float, obs_calm: float) -> dict:
    """The global fit for two stations over four weeks, every third hour: one hour in five the model has
    25 km/h and the station reads obs_windy, else the model has 12 and the station reads obs_calm."""
    with tempfile.TemporaryDirectory() as d, mock.patch.object(verify, "DB", Path(d) / "v.sqlite"), \
            closing(verify.connect()) as c:
        for sid in "ab":
            c.execute("INSERT INTO station(id, lat, lng, elev) VALUES (?, 51, -115, 2000)", (sid,))
            for i in range(28 * 8):
                t, windy = 3600 * 3 * i, i % 5 == 0
                u = (25.0 if windy else 12.0) / 3.6
                c.execute("INSERT INTO obs(station, t, spd, dir) VALUES (?, ?, ?, 270)", (sid, t, obs_windy if windy else obs_calm))
                c.execute("INSERT INTO fc_arch(model, t, station, u10, v10, u7, v7) VALUES ('m', ?, ?, ?, 0, ?, 0)", (t, sid, u, u))
        d_ = calib.Data(verify.hourly_pairs(c, 0), {"a": 2000.0, "b": 2000.0}, {})
    return calib.calibrate_model(d_)["global"]


def selfcheck() -> list[tuple[str, bool]]:
    win = _fit(37.5, 18.0)    # the model is a third low in every hour
    tie = _fit(25.25, 12.12)  # 1 % low: a fit wins, but by less than the margin
    # a fit that leans on the strong hours (speed2 weights): better there, worse on the rest
    with mock.patch.object(calib, "WEIGHT", "speed2"):
        loss = _fit(37.5, 12.0)
    fit, plain = loss["score"]["hidden_weeks"]["fit"], loss["score"]["hidden_weeks"]["10m"]
    return [("a clear win on hidden weeks is ready", win["ready"]),
            ("a win under the margin is not ready", not tie["ready"]),
            (f"a windy-hour win that loses on all hours is not ready (windy {fit['windy']} against {plain['windy']}, "
             f"all {fit['all']} against {plain['all']})",
             not loss["ready"] and fit["windy"] < plain["windy"] - calib.MARGIN and fit["all"] > plain["all"] + calib.MARGIN)]
