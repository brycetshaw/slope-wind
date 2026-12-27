"""Which forecast an observed hour is paired with."""

import tempfile
from contextlib import closing
from pathlib import Path
from unittest import mock

from .. import verify

GROUP = "verify: "


def selfcheck() -> list[tuple[str, bool]]:
    H = 3600
    hours = [1_800_000_000 // H * H + 24 * H * i for i in range(4)]
    two, archived, stale, unobserved = hours
    with tempfile.TemporaryDirectory() as d, mock.patch.object(verify, "DB", Path(d) / "v.sqlite"), \
            closing(verify.connect()) as c:
        for t in (two, archived, stale):
            c.execute("INSERT INTO obs(station, t, spd, dir) VALUES ('a', ?, 20, 270)", (t,))
        # our own runs: (valid hour, lead, u10); the u10 says which row was taken
        for t, lead, u in ((two, 12, 2.0), (two, 3, 1.0), (stale, 30, 3.0), (unobserved, 3, 4.0)):
            c.execute("INSERT INTO fc VALUES ('m', ?, ?, 'a', ?, 0, 5, 0, NULL, NULL)", (t - lead * H, lead, u))
        for t in hours:
            c.execute("INSERT INTO fc_arch(model, t, station, u10, v10, u7, v7) VALUES ('m', ?, 'a', 9, 0, 5, 0)", (t,))
        got = {r[2]: (r[3], r[4]) for r in verify.hourly_pairs(c, 0)}
    return [("our own run wins over the archive, at its shortest lead", got.get(two) == (3, 1.0)),
            ("an hour we have no run for takes the archive", got.get(archived) == (-1, 9.0)),
            ("a run older than the longest lead gives way to the archive", got.get(stale) == (-1, 9.0)),
            ("an hour with no observation is not paired", unobserved not in got and len(got) == 3)]
