"""snow.build writes only what changed."""

from __future__ import annotations

import numpy as np

from ._fakes import _Killed

GROUP = "precip: "


def selfcheck() -> list[tuple[str, bool]]:
    """Offline: snow.build on top of stored files gives what a build from nothing gives, and writes only the
    hours whose content changed: with hours added, with the oldest dropped, and after a kill halfway."""
    import os
    import tempfile
    from pathlib import Path
    from unittest import mock

    from .. import grid as G
    from .. import snow, tiles
    from ..store import write_bin

    g, rng = G.Grid(0, 0, 1, 1, 10, 9), np.random.default_rng(3)
    keys = [f"202612{1 + h // 24:02d}{h % 24:02d}" for h in range(0, 240, 3)]
    res = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)

        def store(k):
            write_bin(root / "wind" / "m" / f"{k}.bin", rng.integers(-2500, 2500, (g.ny, g.nx, 4)).astype("<i2").tobytes())
            met = np.stack([np.full((g.ny, g.nx), x) for x in (-800, -1500, 3000, 100)], -1)
            write_bin(root / "met" / "m" / f"{k}.bin", met.astype("<i2").tobytes())

        def build(ks):
            return snow.build("m", {"hours": {k: 1 for k in ks}, "met": {k: 1 for k in ks}}, g=g, data=root)

        def files():
            d = root / "snow" / "m"
            return {str(p.relative_to(d)): p.read_bytes() for p in d.rglob("*") if p.is_file()}

        def as_new(ks):
            """Whether what is stored is what a build from nothing writes."""
            have = files()
            (root / "snow" / "m").rename(root / "aside")
            build(ks)
            same = files() == have
            (root / "snow" / "m").rename(root / f"new{len(res)}-{len(ks)}")
            (root / "aside").rename(root / "snow" / "m")
            return same

        def changed(before, after):
            return sum(before.get(f"{k}.bin") != after.get(f"{k}.bin") for k in keys if f"{k}.bin" in after)

        for k in keys:
            store(k)
        build(keys[:-4])
        n = build(keys)
        res.append((f"snow transport: 4 hours added, {n} written, as a build from nothing", n == 4 and as_new(keys)))
        before = files()
        n = build(keys[1:])
        res.append((f"snow transport: the oldest hour dropped, only the {n} hours that differ written, as a build from nothing",
                    n == changed(before, files()) > 60 and as_new(keys[1:])))
        for k in keys[40:]:
            store(k)
        with mock.patch.object(tiles, "write", mock.Mock(side_effect=_Killed("tiles"))):
            try:
                build(keys[1:])
            except _Killed:
                pass
        build(keys[1:])
        res.append(("snow transport: killed before an hour's tiles, the next build writes them", as_new(keys[1:])))
        d = root / "snow" / "m" / keys[50]  # as such a kill left it before 0.60: old tiles, new full file
        write_bin(d / "0_0.bin", bytes(len((d / "0_0.bin").read_bytes())))
        t = (d / "o.bin").stat().st_mtime - 3600
        os.utime(d / "o.bin", (t, t))
        n = build(keys[1:])
        res.append(("snow transport: tiles much older than their full file are written again", n == 1 and as_new(keys[1:])))
    return res
