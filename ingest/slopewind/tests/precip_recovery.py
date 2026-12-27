"""Old commits, held or full disks, pruning and lost manifests."""

from ._precip import run

GROUP = "precip: "


def selfcheck() -> list[tuple[str, bool]]:
    return run("after")
