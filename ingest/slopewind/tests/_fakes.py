"""Stand-ins shared by the tests: a clock, ECCC's servers and a SIGKILL."""

from __future__ import annotations



class _Clock:
    """Stands in for the time module: only sleeping and slow answers pass time."""

    def __init__(self):
        self.now = 0.0

    def time(self):
        return self.now

    monotonic = time

    def sleep(self, s):
        self.now += s


class _Upstream:
    """Stands in for urllib's urlopen: ECCC files whose content is one number, with 1 mm/h of precipitation
    in every run. Only the runs in `runs` are published. `mode` is what happens to the precipitation of the
    runs in `bad`: "gone", "slow gone" (a 404 after 9 s), "hang", "429" or "cut"; `on_bad` is called first."""

    def __init__(self, clock, runs=()):
        self.clock, self.runs, self.bad, self.mode = clock, set(runs), set(), "gone"
        self.asked, self.on_bad = [], lambda: None

    def __call__(self, req, timeout):
        import io
        import re
        import urllib.error
        from email.message import Message
        url, hdr = req.full_url, Message()
        self.clock.now += 0.2

        def fail(code):
            raise urllib.error.HTTPError(url, code, "", hdr, None)

        day, hh, name = re.search(r"/(\d{8})T(\d\d)Z_MSC_(.*)$", url).groups()
        acc = re.search(r"Accum(\d)h", name)
        if day + hh not in self.runs:
            fail(404)
        body = b"3000" if "0700" in name and ("HGT" in name or "Height" in name) else b"-5"
        if acc:
            self.asked.append(day + hh)
            body = acc.group(1).encode() + b".0"
        hdr["Content-Length"] = str(len(body))
        if acc and day + hh in self.bad:
            self.on_bad()
            wait = {"hang": 1e9, "slow gone": 9.0}.get(self.mode, 0.0)
            self.clock.now += min(wait, timeout)
            if wait > timeout:
                raise TimeoutError("timed out")
            if self.mode == "429":
                hdr["Retry-After"] = "300"
                fail(429)
            if self.mode == "cut":
                body = body[:1]
            else:
                fail(404)
        r = io.BytesIO(body)
        r.headers = hdr
        return r


class _Killed(BaseException):
    """Stands in for a SIGKILL: no `except Exception` sees it."""
