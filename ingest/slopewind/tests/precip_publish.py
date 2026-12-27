"""Manifest and files in step while a pass or a build fails."""

from ._precip import run

GROUP = "precip: "


def selfcheck() -> list[tuple[str, bool]]:
    return run("steps")
