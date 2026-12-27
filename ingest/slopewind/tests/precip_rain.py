"""Steady rain over whole ingest passes: sums, outages, runs that are gone."""

from ._precip import run

GROUP = "precip: "


def selfcheck() -> list[tuple[str, bool]]:
    return run("rain")
