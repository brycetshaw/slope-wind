"""The snow step after a rate limit."""

import json
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from .. import snowverify as SV

GROUP = "snowverify: "


def selfcheck() -> list[tuple[str, bool]]:
    def utc(day, hour, minute=0) -> float:
        return datetime(2026, 12, day, hour, minute, tzinfo=timezone.utc).timestamp()

    now, runs, started = [utc(10, 9)], [], []

    def update():
        runs.append(now[0])
        return {"forecast": {"rate_limited": True}}

    thread = SimpleNamespace(Thread=lambda **kw: SimpleNamespace(start=lambda: started.append(now[0])))
    with tempfile.TemporaryDirectory() as d, mock.patch.object(SV, "STATE", Path(d) / "snow.json"), \
            mock.patch.object(SV, "update", update), mock.patch.object(SV, "time", SimpleNamespace(time=lambda: now[0])), \
            mock.patch.object(SV, "threading", thread):
        SV.run_background()
        after = json.loads(SV.STATE.read_text())["next_after"]
        for now[0] in (utc(10, 12, 1), utc(10, 23, 59)):  # past the usual retry, still the same UTC day
            SV.run_background()
            SV.maybe_start()
        held = len(runs) == 1 and not started
        now[0] = utc(11, 0, 31)
        SV.maybe_start()
        SV.run_background()
    return [("after a rate limit the next run is due the next UTC day", utc(11, 0) <= after <= utc(11, 1)),
            ("nothing runs or starts before then, and both do after",
             held and started == [utc(11, 0, 31)] and runs == [utc(10, 9), utc(11, 0, 31)])]
