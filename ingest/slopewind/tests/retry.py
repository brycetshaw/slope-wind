"""Http: what is retried, what is waited for and what is given up on."""

import io
import urllib.error
import urllib.request
from email.message import Message
from unittest import mock

from .. import sources

GROUP = "http: "


def _get(*answers):
    """Http.get against a server that gives these in turn (a status, an exception or a body; the last one
    for ever): (body or exception raised, requests made, sleeps)."""
    sleeps, left = [], list(answers)

    def urlopen(req, timeout):
        a = left.pop(0) if len(left) > 1 else left[0]
        if isinstance(a, bytes):
            return io.BytesIO(a)
        if isinstance(a, Exception):
            raise a
        code, retry_after = a if isinstance(a, tuple) else (a, None)
        hdr = Message()
        if retry_after:
            hdr["Retry-After"] = retry_after
        raise urllib.error.HTTPError(req.full_url, code, "", hdr, None)

    h = sources.Http()
    with mock.patch.object(urllib.request, "urlopen", urlopen), mock.patch.object(sources.time, "sleep", sleeps.append):
        try:
            got = h.get("https://x.test/y")
        except sources.NotAvailable as e:
            got = e
    return got, h.requests, sleeps


def selfcheck() -> list[tuple[str, bool]]:
    got, n, _ = _get(503, OSError("reset"), b"ok")
    res = [("a server error and a dropped connection are retried", (got, n) == (b"ok", 3))]
    got, n, _ = _get(503)
    res.append(("four server errors are a failure, not a rate limit", type(got) is sources.Failed and n == 4))
    got, n, sleeps = _get((429, "7"), b"ok")
    res.append(("a 429 waits as long as the server says, then retries", (got, n) == (b"ok", 2) and 7.0 in sleeps))
    got, n, sleeps = _get(429)
    res.append(("429 to the end is a rate limit, after a minute's wait each time",
                type(got) is sources.RateLimited and n == 4 and sleeps.count(60.0) == 4))
    got, n, _ = _get(404, b"ok")
    res.append(("a 404 is not available, asked once", type(got) is sources.NotAvailable and n == 1))
    return res
