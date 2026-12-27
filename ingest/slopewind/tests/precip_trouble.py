"""Upstream in trouble, and coarser late leads."""

from ._precip import run

GROUP = "precip: "


def selfcheck() -> list[tuple[str, bool]]:
    return run("trouble")
