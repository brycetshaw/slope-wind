"""The station reading carried into the next hours."""

from __future__ import annotations

import numpy as np

from .. import qc
from ..nowcast import CAP, fit, iced

GROUP = "nowcast: "


def selfcheck() -> list[tuple[str, bool]]:
    """Offline checks for `slopewind selftest`: persistent errors are carried forward, noise is left alone,
    an iced sensor (zero in a storm) is not a reading."""
    rng = np.random.default_rng(1)
    n_st, n_h = 12, 24 * 28
    t = np.tile(np.arange(n_h) * 3600 + 1_700_000_000 // 3600 * 3600, n_st)
    station = np.repeat([f"s{i}" for i in range(n_st)], n_h)
    fold = (t // (7 * 86400)) % 4
    wind = np.tile(25 + 10 * np.sin(np.arange(n_h) / 9.0), n_st)
    # a bias that drifts slowly (persistent: the reading says where the forecast is going wrong) ...
    drift = np.concatenate([np.cumsum(rng.normal(0, 0.6, n_h)) * 0.5 for _ in range(n_st)])
    persistent = fit(station, t, wind + drift, wind.copy(), fold)
    # ... against errors that are fresh every hour (nothing to carry forward)
    noise = fit(station, t, wind + rng.normal(0, 5, len(t)), wind.copy(), fold)
    # an iced sensor: reads zero for days while the forecast says 40
    sid = np.repeat(np.arange(2), 50)
    tt = np.tile(np.arange(50) * 3600, 2)
    o = np.concatenate([np.zeros(50), np.full(50, 30.0)])
    p = np.full(100, 40.0)
    ic = iced(sid, tt, o, p)
    calm = iced(sid, tt, np.zeros(100), np.full(100, 3.0))
    part = iced(sid, tt, np.full(100, 3.0), np.concatenate([np.full(50, 45.0), np.full(50, 25.0)]))
    # a stuck sensor that is still stuck at the last paired hour stays flagged past it
    rows = [("m", "x", 3600 * h, -1, 5.0, 0.0, 10.0, 0.0, None, 12.3, None, None) for h in range(30)]
    fl = qc.flags(rows)
    return [("a stuck run that reaches the last paired hour stays open", fl.get("x", [[0, 0, ""]])[0][1] > 3600 * 29),
            ("persistent error is carried forward (gate passes, a(1) capped, a falls with lead)",
             persistent["ready"] and 0.7 <= persistent["a"][0] <= CAP[0] and persistent["a"][0] >= persistent["a"][-1]),
            ("independent noise gets no correction", not noise["ready"] and not any(noise["a"])),
            ("zero reading while the fit says 40 is an iced sensor, not a reading; a real calm is kept", ic[:50].all() and not ic[50:].any() and not calm.any()),
            ("a slow reading (3 km/h) while a fit says 45 is refused, while the fit says 25 it is kept", part[:50].all() and not part[50:].any())]
