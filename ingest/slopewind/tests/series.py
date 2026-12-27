"""Missing hours in the series files."""

from __future__ import annotations

import numpy as np

GROUP = "series: "


def selfcheck() -> list[tuple[str, bool]]:
    """Offline: a missing or damaged hour is marked in the series files, and no stored value can look like the mark."""
    import tempfile
    from datetime import datetime, timezone
    from pathlib import Path
    from unittest import mock

    from .. import ingest, met, series, tiles
    from .. import grid as G
    from ..store import write_bin

    g = G.Grid(0, 0, 1, 1, 10, 9)  # two blocks each way, the far ones with cells past the edge
    keys = ["2026121000", "2026121001", "2026121002"]
    res = []
    with tempfile.TemporaryDirectory() as d:
        data = Path(d)
        for kind, fill in (("wind", tiles.MISSING), ("met", tiles.MISSING), ("cloud", -1), ("gust", -1)):
            planes = 1 if kind == "gust" else 4
            for k, short in ((keys[0], 0), (keys[2], 3)):  # keys[1] is missing, keys[2] is cut short
                write_bin(data / kind / "m" / f"{k}.bin", np.full(g.ny * g.nx * planes - short, 7, "<i2").tobytes())
            out = data / "out" / kind
            series.rebuild("m", keys, kind, g=g, data=data, out=out)
            blocks = [np.fromfile(p, "<i2").reshape(3, 8, 8, planes) for p in sorted(out.glob("*.bin"))]
            pad = -1 if kind == "gust" else 0  # a good hour's cells past the edge
            # wind and met: the whole block, cells past the edge too; cloud and gust: as before, the grid's cells
            gone = blocks if fill == tiles.MISSING else blocks[:1]
            res.append((f"a missing or damaged {kind} hour is {fill} in every plane, a good one unchanged",
                        len(blocks) == 4 and all((b[1:] == fill).all() for b in gone)
                        and all(np.isin(b[0], (7, pad)).all() for b in blocks)
                        and (blocks[0][0] == 7).all()))
        far = np.full((g.ny, g.nx), -1e9)
        with mock.patch.object(ingest, "DATA", data), mock.patch.object(tiles, "DATA", data):
            ingest.store_hour("low", datetime(2026, 12, 10, tzinfo=timezone.utc), far, far, far, far)
        with mock.patch.object(met, "_field", lambda p: far), mock.patch.object(met, "_celsius", lambda a: a):
            a = met.load({"t2": "", "t700": "", "z700": ""})
        w = np.fromfile(data / "wind" / "low" / "2026121000.bin", "<i2")
        res.append(("the lowest wind and weather values are stored above the missing mark",
                    w.min() == w.max() == -32767 and a[..., :3].min() == a[..., :3].max() == -32767))
    return res
