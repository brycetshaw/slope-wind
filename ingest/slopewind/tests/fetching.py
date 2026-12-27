"""Fetching from mirror and origin."""

from __future__ import annotations



def selfcheck() -> list[tuple[str, bool]]:
    """Offline: ECMWF's mirror and origin, a body cut short, and a model without gusts."""
    import tempfile
    import urllib.request
    from datetime import datetime, timezone
    from http.client import IncompleteRead
    from pathlib import Path
    from unittest import mock

    from ..sources import MODELS, Failed, Http, Later, NotAvailable

    res = []
    day = datetime(2026, 12, 10, tzinfo=timezone.utc)
    with tempfile.TemporaryDirectory() as d:
        # AIFS is at the mirror first: while that can't be asked, the origin's 404 means later, not never
        cls = type(MODELS["ecmwf"])

        class Early(Http):
            def get(self, url, rng=None, head=False, once=False):
                asked.append((url.split("/")[2], once))
                raise Failed("cut off") if "mirror" in url else NotAvailable("404")

        asked = []
        with mock.patch.object(cls, "bases", ("https://mirror", "https://origin")), mock.patch.object(cls, "down", {}):
            whole = MODELS["aifs"].complete(Early(), day)
            for _ in range(2):
                try:
                    MODELS["aifs"].fetch(Early(), day, 6, "10m", Path(d))
                    kind = None
                except NotAvailable as e:
                    kind = type(e)
        res.append(("aifs: a mirror that fails once, on the first look at a run, rests; the run's leads are asked for later",
                    not whole and kind is Later and asked == [("mirror", True)] + [("origin", False)] * 3))

        class Cut:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): raise IncompleteRead(b"x", 5)

        with mock.patch.object(urllib.request, "urlopen", lambda *a, **k: Cut()), mock.patch("time.sleep"):
            h = Http()
            try:
                h.get("https://x/y")
                cut = False
            except Failed:
                cut = h.requests == 4
        res.append(("a body cut short is read again, then a failure", cut))
        try:
            MODELS["aifs"].fetch_gust(None, day, 6, Path(d))
            res.append(("aifs: has no gust", False))
        except NotAvailable:
            res.append(("aifs: has no gust", True))
    return res
