"""A pass killed ahead of each step in turn."""

from ._precip import run

GROUP = "precip: "


def selfcheck() -> list[tuple[str, bool]]:
    return run("kill")
