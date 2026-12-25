"""Scheduled ingest: newest complete runs first, newest run wins per valid hour.

For each model, look at complete runs inside the lookback window, newest first.
For each lead, skip it if that valid hour is already stored from a run at least
as new. So the first pass fills the forecast from the latest run, and older runs
only add past hours (their first few leads) that newer runs don't cover. That is
the archive: every downloaded hour is kept until it is older than HISTORY_DAYS, and up to PRUNE_LATE_H longer (prune).

Precipitation is the exception: a run's lead 0 has none, so that hour keeps the older run's rate
(carry_precip), or has it fetched from an older run once all forecasts are out (repair_pass).

The browser needs a model's series files and the manifest to hold the same hours. Two copies of the manifest
keep it so during a pass: m, what is stored by now, and pub, what the browser is told. publish() alone moves
a model from m to pub, together with its series files.
"""

from __future__ import annotations

import copy
import fcntl
import gzip
import json
import logging
import os
import resource
import shutil
import tempfile
import time
import uuid
import zlib
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from . import archive, calib, gap, grib, met, series, snow, stability, stations, tiles, verify
from . import grid as G
from .sources import ENABLED, LEVELS, MODELS, Http, Later, NotAvailable, Outage, OutOfTime, QuickHttp, utcnow
from .store import DATA, WIND_SCALE, read_json, remove, write_bin, write_json

log = logging.getLogger(__name__)

LOOKBACK_H = int(os.environ.get("SW_LOOKBACK_HOURS", 72))
HISTORY_DAYS = float(os.environ.get("SW_HISTORY_DAYS", 7))
# dropping an old hour rebuilds the whole model, so without new data it waits until one is this much too old
PRUNE_LATE_H = 6
# models whose gusts are not fetched (RRFS's gust sits in the big 3 km file: ~8 MB per hour)
NO_GUST = {m for m in os.environ.get("SW_NO_GUST", "").split(",") if m}
FMT = "%Y%m%d%H"
# Fetching the precipitation of lead-0 frames from older runs (repair_pass)
REPAIR_FRAMES = 8       # per model and pass
REPAIR_RUNS = 2         # older runs tried per frame
REPAIR_TRIES = 3        # per frame that upstream no longer has, at least REPAIR_RETRY_H apart
REPAIR_RETRY_H = 6
REPAIR_PAUSE_S = 1800   # for the frame that met an outage
REPAIR_BUDGET_S = 120   # all downloads of a pass, over all models
# series kinds and the manifest's map of their hours
SERIES = {"wind": "hours", "met": "met", "cloud": "cloud", "gust": "gust"}
REPAIR_FIRST = ("rrfs", "ecmwf")  # upstream keeps these ~1.5 and ~3.5 days, ECCC's over a week


def _key(t: datetime) -> str:
    return t.strftime(FMT)


def _parse(k: str) -> datetime:
    return datetime.strptime(k, FMT).replace(tzinfo=timezone.utc)


def _read_manifest(path: Path) -> dict:
    """The manifest at path, or its .gz copy if it is missing or damaged; {} without either."""
    for p, unpack in ((path, bytes), (path.with_name(path.name + ".gz"), gzip.decompress)):
        try:
            m = json.loads(unpack(p.read_bytes()))
        except (FileNotFoundError, gzip.BadGzipFile, EOFError, zlib.error, ValueError):
            continue
        if isinstance(m, dict) and m:
            return m
    return {}


def load_manifest() -> dict:
    m = _read_manifest(DATA / "manifest.json")
    if m.get("grid") and m["grid"] != G.WIND.as_dict():
        log.warning("wind grid changed: starting the archive over")
        m = {}
    m.setdefault("models", {})
    return m


def write_manifest(m: dict, path: Path):
    m["grid"] = G.WIND.as_dict()
    m["series_block"] = series.BLOCK
    m["wind_scale"] = WIND_SCALE
    m["snow_scale"] = snow.SCALE
    m["updated"] = utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    m["terrain"] = read_json(DATA / "terrain" / "meta.json", None)
    write_json(path, m)


def _due(m: dict, pub: dict, key: str) -> set[str]:
    """The series kinds of a model whose live files don't hold what m has. Compared with what was published
    rather than with what this pass fetched, so hours stored by a pass that failed count too."""
    mm, was = m["models"].get(key, {}), pub["models"].get(key, {})
    return {kind for kind, f in SERIES.items()
            if mm.get(f, {}) != was.get(f, {}) or not series.matches(key, kind, len(mm.get(f, {})))}


def publish(m: dict, pub: dict, key: str, now: datetime):
    """Show the browser what m has for a model: its series files and the manifest change together.

    Everything slow (series, snow transport) happens first, in state/publish/build. Renaming that to
    state/publish/next is the commit: before it nothing the browser sees has changed, after it
    finish_publish can always complete the change, also in the next process. If the building fails, m goes
    back to what is published, so the next pass fetches those hours again."""
    finish_publish()
    mm, was = m["models"][key], pub["models"].get(key)
    build = DATA / "state" / "publish" / "build"
    try:
        if build.with_name("next").exists():
            raise FileExistsError("an old state/publish/next can't be cleared")  # the commit would fail
        build.mkdir(parents=True)  # fails if an old build couldn't be cleared: never commit its files
        due = _due(m, pub, key)
        if due:
            series.stage(key, {kind: sorted(mm.get(f, {})) for kind, f in SERIES.items()}, due, build / "series" / key)
        if mm.get("hours") and (due & {"wind", "met"} or not mm.get("snow") or mm.get("snow_due")):
            try:
                snow.build(key, mm)
                mm["snow"] = 1
                mm.pop("snow_due", None)
            except Exception:  # an indicator; never block the forecast
                log.exception("%s snow transport failed", key)
                mm["snow_due"] = 1  # try again next pass; "snow" stays, or tiles.migrate would delete the tiles
        new = {**pub, "models": {**pub["models"], key: copy.deepcopy(mm)}}
        write_manifest(new, build / "manifest.json")
        os.rename(build, build.with_name("next"))
    except Exception:
        _discard(build)
        if was is None:
            del m["models"][key]
        else:
            m["models"][key] = copy.deepcopy(was)
        raise
    pub.update(new)
    finish_publish(own=True)
    try:
        sweep(key, mm, now)
    except Exception:  # the model is out; tried again next pass
        log.exception("%s: deleting old hours failed", key)


def _aside(name: str) -> Path:
    """A new name to move a directory to; _clean deletes it. No directory is made for it: the disk may be full."""
    return DATA / "state" / "publish" / f"old-{name}-{uuid.uuid4().hex}"


def _discard(path: Path):
    """Delete a build or a next, or at least get it out of the way: on cube's shfs a directory can't be deleted
    while some process has a file in it open, but it can be renamed. Never raises: clean-up must not stop a pass."""
    if not path.exists():
        return
    try:
        remove(path / "manifest.json")  # first, so that a half-deleted next is no commit
        shutil.rmtree(path, ignore_errors=True)
        if path.exists():
            os.rename(path, _aside(path.name))
    except OSError:
        log.exception("could not clear %s", path)


def _clean():
    """Best effort: what can't be deleted yet goes on a later pass."""
    for p in (DATA / "state" / "publish").glob("old*"):
        shutil.rmtree(p, ignore_errors=True)


def finish_publish(own: bool = False):
    """Put a committed state/publish/next in place: a few renames. Every step can be repeated, so a pass
    killed in here is completed by the next one; a build that never got as far as next is dropped.

    So is a next older than the live manifest: another ingest (an older image after a rollback) has
    published since. manifest.json moves last, so a half-installed next still has it and is no older than
    the live one. own: this process has just committed it, whatever the clock says."""
    d = DATA / "state" / "publish"
    nxt = d / "next"
    updated = _read_manifest(nxt / "manifest.json").get("updated", "")
    if updated and (own or updated >= _read_manifest(DATA / "manifest.json").get("updated", "")):
        for src in (nxt / "series").glob("*"):
            live = DATA / "series" / src.name
            live.parent.mkdir(exist_ok=True)
            if live.exists():
                os.rename(live, _aside(src.name))
            os.rename(src, live)
        for name in ("manifest.json.gz", "manifest.json"):  # browsers get the .gz
            if (nxt / name).exists():
                os.replace(nxt / name, DATA / name)
    elif updated:
        log.warning("dropping an unfinished publish of %s: the live manifest is newer", updated)
    _discard(nxt)
    _discard(d / "build")
    _clean()


def _cutoff(now: datetime) -> datetime:
    return now - timedelta(days=HISTORY_DAYS)


def sweep(key: str, mm: dict, now: datetime):
    """Delete a model's hourly files that its published manifest entry no longer lists because they are too
    old or switched off. Others stay: a lost manifest must not cost hours that can't be fetched again."""
    for kind, f in {**SERIES, "mslp": "mslp", "psfc": "psfc"}.items():
        off = kind == "gust" and key in NO_GUST
        for p in (DATA / kind / key).glob("[0-9]*.bin"):
            if p.stem not in mm.get(f, {}) and (off or _parse(p.stem) < _cutoff(now)):
                remove(p)
                if kind == "wind":
                    tiles.drop("wind", key, p.stem)


def store_hour(model: str, valid: datetime, u10, v10, u7, v7):
    a = np.stack([u10, v10, u7, v7], axis=-1)  # ny, nx, 4
    q = np.clip(np.rint(a * WIND_SCALE), -32767, 32767).astype("<i2")
    write_bin(DATA / "wind" / model / f"{_key(valid)}.bin", q.tobytes())
    tiles.store("wind", model, _key(valid), q)  # what the browser loads


def store_gust(model: str, valid: datetime, g):
    q = np.clip(np.rint(np.nan_to_num(g, nan=-0.01) * WIND_SCALE), -1, 32767).astype("<i2")
    write_bin(DATA / "gust" / model / f"{_key(valid)}.bin", q.tobytes())


def store_mslp(model: str, valid: datetime, a):
    """Mean-sea-level pressure as int16 (hPa - 1000) * 100; accepts Pa or hPa."""
    hpa = a / 100.0 if float(np.nanmedian(a)) > 2000 else a
    if not 850 < float(np.nanmedian(hpa)) < 1100:
        raise ValueError(f"MSLP median {float(np.nanmedian(hpa))} hPa is implausible")
    q = np.clip(np.rint((hpa - gap.MSLP_OFFSET) * gap.MSLP_SCALE), -32767, 32767).astype("<i2")
    write_bin(DATA / "mslp" / model / f"{_key(valid)}.bin", q.tobytes())


def store_psfc(model: str, valid: datetime, a):
    """Surface pressure at the model's ground as int16 (hPa - 800) * 100; accepts Pa or hPa."""
    hpa = a / 100.0 if float(np.nanmedian(a)) > 2000 else a
    if not 550 < float(np.nanmedian(hpa)) < 1050:
        raise ValueError(f"surface pressure median {float(np.nanmedian(hpa))} hPa is implausible")
    q = np.clip(np.rint((hpa - gap.PSFC_OFFSET) * gap.MSLP_SCALE), -32767, 32767).astype("<i2")
    write_bin(DATA / "psfc" / model / f"{_key(valid)}.bin", q.tobytes())


def _read_hgt(model: str):
    try:
        return np.frombuffer(met.hgt_path(model).read_bytes(), "<i2").reshape(G.WIND.ny, G.WIND.nx).astype(float)
    except (FileNotFoundError, ValueError):
        return None


def _stab_met(model, key: str, http: Http, run: datetime, lead: int, tmp: Path, a: np.ndarray, hgt,
              vconn, samplers, stats: dict) -> None:
    """stability.py: the met fields just loaded, plus boundary-layer height and (if switched on) humidity
    every 3 h, sampled at the stations and pins. Never blocks the forecast."""
    if not (vconn and stability.ON and lead <= stability.MAX_LEAD):
        return
    f = {"t2": a[..., 0] / met.SCALE_T, "t7": a[..., 1] / met.SCALE_T, "z7": a[..., 2], "hgt": hgt}
    if stability.extra_due(lead):
        try:
            f["pbl"] = grib.warp(str(model.fetch_pbl(http, run, lead, tmp)))[0]
        except NotAvailable:
            pass  # not published by this model
        except Exception as e:  # noqa: BLE001 - collection never blocks the forecast
            log.warning("%s %s f%03d pbl: %s", key, _key(run), lead, e)
        if stability.HUMID:
            try:
                h = model.fetch_humid(http, run, lead, tmp)
                f.update(td2=met._celsius(grib.warp(str(h["td2"]))[0]), t5=met._celsius(grib.warp(str(h["t5"]))[0]),
                         rh7=stability.percent(grib.warp(str(h["rh7"]))[0]),
                         rh5=stability.percent(grib.warp(str(h["rh5"]))[0]))
            except Exception as e:  # noqa: BLE001
                log.warning("%s %s f%03d humidity: %s", key, _key(run), lead, e)
    try:
        with vconn:
            for smp in samplers:
                stats["stab_rows"] = stats.get("stab_rows", 0) + stability.record(vconn, smp, key, run, lead, **f)
    except Exception:  # noqa: BLE001 - collection is a bonus
        log.exception("%s stability record failed", key)


def prune(m: dict, pub: dict, key: str, now: datetime):
    """Take a model's hours older than HISTORY_DAYS out of m, if it gets rebuilt anyway or one of them is more
    than PRUNE_LATE_H too old. Their files go once the browser has been told (sweep)."""
    mm, cutoff = m["models"][key], _cutoff(now)
    maps = [mm.get(f, {}) for f in ("hours", "met", "cloud", "gust", "mslp", "psfc")]
    late = cutoff - timedelta(hours=PRUNE_LATE_H)
    if not _due(m, pub, key) and all(_parse(min(h)) >= late for h in maps if h):
        return
    for h in maps:
        for k in [k for k in h if _parse(k) < cutoff]:
            del h[k]


def _before(keys, key: str) -> str | None:
    """The stored hour before key: a rate stands for the time since then (as web/src/lib/met.ts sums it)."""
    return max((k for k in keys if k < key), default=None)


def _hours_between(a: str, b: str) -> int:
    return round((_parse(b) - _parse(a)).total_seconds() / 3600)


def carry_precip(model, methours: dict, key: str, a: np.ndarray) -> str | None:
    """Give a new lead-0 frame a the precipitation of the older run's frame it replaces; returns that run.

    None (and a stays without) unless the old frame certainly has it, over exactly the hours since the
    frame before. An old frame without a drop anywhere is no proof either: an interrupted pass can leave
    a dry lead-0 file under the older run's manifest entry. repair_pass then fetches the real thing."""
    old, prev = methours.get(key), _before(methours, key)
    if not old or old[1] <= 0 or prev is None or model.precip_step(old[1]) != _hours_between(prev, key):
        return None
    f = met.read(model.key, key)
    if f is None or f[..., 3].min() < 0 or not f[..., 3].any():
        return None
    a[..., 3] = f[..., 3]
    return old[0]


def _precip_sources(model, valid: datetime, step: int) -> list[tuple[datetime, int]]:
    """(run, lead) of the latest older runs whose precipitation at valid covers exactly step hours."""
    out = []
    for lead in range(1, max(model.leads) + 1):
        run = valid - timedelta(hours=lead)
        if run.hour in model.cycles and lead in model.leads and model.precip_step(lead) == step:
            out.append((run, lead))
            if len(out) == REPAIR_RUNS:
                break
    return out


def _fetched_precip(model_key: str) -> dict:
    """{valid hour: (precipitation run, file)} fetched by fetch_precip, waiting for apply_precip."""
    d = DATA / "state" / "precip" / model_key
    return {p.stem.split("-")[0]: (p.stem.split("-")[1], p) for p in d.glob("*-*.bin")}


def fetch_precip(model_key: str, mm: dict, http: QuickHttp, now: datetime) -> dict:
    """Download the precipitation that stored lead-0 frames miss from the latest older run still upstream,
    newest frames first, into state/precip for apply_precip. Stops at the first sign of an outage, which
    isn't held against the frame: only 404s and unreadable files count towards REPAIR_TRIES."""
    model, methours = MODELS[model_key], mm.get("met", {})
    path = DATA / "state" / f"precip-tries-{model_key}.json"
    tries = {k: v for k, v in read_json(path, {}).items() if k in methours}  # key: [tries, not before]
    waiting = _fetched_precip(model_key)
    for key, (_, p) in list(waiting.items()):
        if not met.precip_missing(methours.get(key)):  # in its frame and the saved manifest by now, or gone
            remove(p)
            del waiting[key]
    stats = {"fetched": 0, "missing": 0}
    keys = sorted(methours)
    asked = 0
    tmp = Path(tempfile.mkdtemp(prefix=f"sw-precip-{model_key}-"))
    try:
        for prev, key in reversed(list(zip(keys, keys[1:]))):  # nothing is summed before the first frame
            if not met.precip_missing(methours[key]) or key in waiting:
                continue
            stats["missing"] += 1
            n, not_before = tries.get(key, (0, 0))
            sources = _precip_sources(model, _parse(key), _hours_between(prev, key))
            if not sources or asked >= REPAIR_FRAMES or n >= REPAIR_TRIES or now.timestamp() < not_before:
                continue
            if "stopped" in stats:
                continue  # only counting what is missing
            asked += 1
            try:
                for run, lead in sources:
                    try:
                        pr = met.rate(model.fetch_apcp(http, run, lead, tmp)).astype("<i2")
                    except (NotAvailable, ValueError, RuntimeError, OSError) as err:
                        log.warning("%s %s precipitation from %s f%03d: %s", model_key, key, _key(run), lead, err)
                        continue
                    write_bin(DATA / "state" / "precip" / model_key / f"{key}-{_key(run)}.bin", pr.tobytes())
                    tries.pop(key, None)
                    stats["fetched"] += 1
                    stats["missing"] -= 1
                    break
                else:
                    tries[key] = [n + 1, int(now.timestamp()) + REPAIR_RETRY_H * 3600]
            except OutOfTime:
                stats["stopped"] = "out of time"
            except Outage as err:
                log.warning("%s %s precipitation: %s; no more this pass", model_key, key, err)
                stats["stopped"] = "outage"
                tries[key] = [n, int(now.timestamp()) + REPAIR_PAUSE_S]  # let other frames go first
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        if tries or path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(__import__("json").dumps(tries))
    return stats


def apply_precip(model_key: str, mm: dict) -> int:
    """Put fetched precipitation into its lead-0 frames, and take back rates that no longer match the gap
    before their frame. Returns the frames changed; the caller publishes the model.
    The fetched files stay until then, so a pass that stops halfway is redone."""
    model, methours = MODELS[model_key], mm.get("met", {})
    waiting, changed = _fetched_precip(model_key), 0
    keys = sorted(methours)
    for prev, key in zip(keys, keys[1:]):
        e, step = methours[key], _hours_between(prev, key)
        if e[1] != 0:
            continue
        if len(e) > 2 and model.precip_step(_hours_between(e[2], key)) != step:
            methours[key] = e = e[:2]  # the frame before changed since: that rate stands for other hours
            changed += 1
        if len(e) == 2 and key in waiting:
            run, p = waiting[key]
            pr, a = np.frombuffer(p.read_bytes(), "<i2"), met.read(model_key, key)
            if a is None or pr.size != a[..., 3].size or model.precip_step(_hours_between(run, key)) != step:
                remove(p)
                continue
            a[..., 3] = pr.reshape(a.shape[:2])
            met.store(model_key, key, a)
            methours[key] = [e[0], 0, run]
            changed += 1
    return changed


def repair_pass(keys, m: dict, pub: dict, http: Http, now: datetime, rebuilt=()) -> dict:
    """After the forecasts are published: fetch missing lead-0 precipitation for at most REPAIR_BUDGET_S
    over all models, those whose runs leave upstream soonest first. Then put it in, with one rebuild per
    model; a model already rebuilt this pass (rebuilt) gets it at its next one."""
    quick, out = QuickHttp(http, time.monotonic() + REPAIR_BUDGET_S), {}
    keys = [k for k in keys if m["models"].get(k, {}).get("met")]
    for key in sorted(keys, key=lambda k: REPAIR_FIRST.index(k) if k in REPAIR_FIRST else len(REPAIR_FIRST)):
        r0 = http.requests
        try:
            st = fetch_precip(key, m["models"][key], quick, now)
        except Exception:  # noqa: BLE001 - the other models still get their turn
            log.exception("%s precipitation fetch failed", key)
            continue
        if any(st.values()):
            out[key] = {**st, "requests": http.requests - r0}
    for key in keys:
        if key in rebuilt or not apply_precip(key, m["models"][key]):
            continue
        prune(m, pub, key, now)
        try:
            publish(m, pub, key, now)
        except Exception:  # noqa: BLE001 - redone next pass
            log.exception("%s not published", key)
    return out


def ingest_model(model_key: str, m: dict, http: Http, now: datetime, max_hours: int | None = None) -> dict:
    model = MODELS[model_key]
    mm = m["models"].setdefault(model_key, {"hours": {}})
    mm.update(label=model.label, note=model.grid_note)
    hours = mm["hours"]
    methours = mm.setdefault("met", {})
    cloudhours = mm.setdefault("cloud", {})
    gusthours = mm.setdefault("gust", {})
    mslphours = mm.setdefault("mslp", {})
    psfchours = mm.setdefault("psfc", {})
    if model_key in NO_GUST:  # switched off: drop what we have, so no half-filled lines
        gusthours.clear()
    failed = set(read_json(DATA / "state" / f"failed-{model_key}.json", []))
    stats = {"hours": 0, "met_hours": 0, "cloud_hours": 0, "gust_hours": 0, "mslp_hours": 0, "runs_checked": 0, "skipped_incomplete": [], "rotation": None}
    if not met.hgt_path(model_key).exists() and not model.has_hgt:
        try:
            met.store_hgt(model_key, met.dem_height(model.met_res_km), "DEM")
        except Exception:
            log.exception("%s: DEM ground height failed", model_key)
    cutoff = _cutoff(now)
    sampler = verify.Sampler.from_disk()
    vconn = verify.connect() if sampler else None
    pin_sampler = verify.Sampler(stability.pins()) if vconn and stability.ON else None
    samplers = [x for x in (sampler, pin_sampler) if x and x.ids]
    hgt = _read_hgt(model_key)
    tmp = Path(tempfile.mkdtemp(prefix=f"sw-{model_key}-"))

    def missing(e: Exception, what: str):
        if not isinstance(e, Later):  # that one is asked for again next pass
            failed.add(what)

    try:
        for run in model.recent_runs(now, LOOKBACK_H):
            stats["runs_checked"] += 1
            rk = _key(run)
            todo = []
            for lead in model.leads:
                valid = run + timedelta(hours=lead)
                if valid < cutoff:
                    continue
                have, hm = hours.get(_key(valid)), methours.get(_key(valid))
                need_w = not (have and have[0] >= rk) and f"{rk}f{lead}" not in failed
                need_m = not (hm and hm[0] >= rk) and f"{rk}f{lead}m" not in failed
                hc = cloudhours.get(_key(valid))
                need_c = not (hc and hc[0] >= rk) and f"{rk}f{lead}c" not in failed
                hg = gusthours.get(_key(valid))
                need_g = model_key not in NO_GUST and not (hg and hg[0] >= rk) and f"{rk}f{lead}g" not in failed
                hp = mslphours.get(_key(valid))
                need_p = not (hp and hp[0] >= rk) and f"{rk}f{lead}p" not in failed
                if need_w or need_m or need_c or need_g or need_p:
                    todo.append((lead, need_w, need_m, need_c, need_g, need_p))
            if not todo:
                continue
            if not model.complete(http, run):
                stats["skipped_incomplete"].append(rk)
                continue
            log.info("%s run %s: %d leads to fetch", model_key, rk, len(todo))
            for lead, need_w, need_m, need_c, need_g, need_p in todo:
                valid = run + timedelta(hours=lead)
                gust = None
                if need_p:
                    try:
                        store_mslp(model_key, valid, grib.warp(str(model.fetch_mslp(http, run, lead, tmp)))[0])
                        mslphours[_key(valid)] = [rk, lead]
                        stats["mslp_hours"] += 1
                    except (NotAvailable, ValueError, RuntimeError) as e:
                        log.warning("%s %s f%03d mslp: %s", model_key, rk, lead, e)
                        missing(e, f"{rk}f{lead}p")
                    try:  # surface pressure goes with it (gap flow at the valley floor)
                        store_psfc(model_key, valid, grib.warp(str(model.fetch_psfc(http, run, lead, tmp)))[0])
                        psfchours[_key(valid)] = [rk, lead]
                    except (NotAvailable, ValueError, RuntimeError) as e:
                        log.warning("%s %s f%03d psfc: %s", model_key, rk, lead, e)
                if need_g:
                    try:
                        gust = grib.warp(str(model.fetch_gust(http, run, lead, tmp)))[0]
                        store_gust(model_key, valid, gust)
                        gusthours[_key(valid)] = [rk, lead]
                        stats["gust_hours"] += 1
                    except (NotAvailable, ValueError, RuntimeError) as e:
                        log.warning("%s %s f%03d gust: %s", model_key, rk, lead, e)
                        missing(e, f"{rk}f{lead}g")
                if need_c:
                    try:
                        met.store_cloud(model_key, _key(valid), met.load_cloud(model.fetch_cloud(http, run, lead, tmp)))
                        cloudhours[_key(valid)] = [rk, lead]
                        stats["cloud_hours"] += 1
                    except (NotAvailable, ValueError) as e:
                        log.warning("%s %s f%03d cloud: %s", model_key, rk, lead, e)
                        missing(e, f"{rk}f{lead}c")
                if need_m:
                    try:
                        if not met.hgt_path(model_key).exists():
                            hp = model.fetch_hgt(http, run, lead, tmp)
                            if hp:
                                met.store_hgt(model_key, grib.warp(str(hp))[0], "model")
                            hgt = _read_hgt(model_key)
                        a = met.load(model.fetch_met(http, run, lead, tmp))
                        prun = carry_precip(model, methours, _key(valid), a) if lead == 0 else None
                        met.store(model_key, _key(valid), a)
                        _stab_met(model, model_key, http, run, lead, tmp, a, hgt, vconn, samplers, stats)
                        methours[_key(valid)] = [rk, lead, prun] if prun else [rk, lead]
                        stats["met_hours"] += 1
                    except NotAvailable as e:
                        log.warning("%s %s f%03d met: %s", model_key, rk, lead, e)
                        missing(e, f"{rk}f{lead}m")
                    except ValueError as e:
                        log.warning("%s %s f%03d met: %s", model_key, rk, lead, e)
                if not need_w:
                    continue
                try:
                    uv = {}
                    for level in LEVELS:
                        up, vp = model.fetch(http, run, lead, level, tmp)
                        u, v, info = grib.load_uv(str(up), str(vp))
                        uv[level] = (u, v)
                        stats["rotation"] = stats["rotation"] or {}
                        stats["rotation"][level] = info
                except NotAvailable as e:
                    log.warning("%s %s f%03d: %s", model_key, rk, lead, e)
                    missing(e, f"{rk}f{lead}")  # a complete run missing a file won't grow it later
                    continue
                store_hour(model_key, valid, *uv["10m"], *uv["700"])
                hours[_key(valid)] = [rk, lead]
                stats["hours"] += 1
                if vconn:
                    try:
                        with vconn:
                            if hgt is None:
                                hgt = _read_hgt(model_key)
                            verify.record_fc(vconn, sampler, model_key, run, lead, *uv["10m"], *uv["700"], gust, hgt)
                        stats["verify_rows"] = stats.get("verify_rows", 0) + len(sampler.ids)
                    except Exception:  # verification is a bonus; never block the forecast
                        log.exception("%s verify record failed", model_key)
                    if pin_sampler and pin_sampler.ids and stability.ON and lead <= stability.MAX_LEAD:
                        try:  # pins have no row in fc: their winds go with their stability inputs
                            with vconn:
                                stability.record(vconn, pin_sampler, model_key, run, lead, u10=uv["10m"][0],
                                                 v10=uv["10m"][1], u7=uv["700"][0], v7=uv["700"][1])
                        except Exception:  # noqa: BLE001
                            log.exception("%s pin wind record failed", model_key)
                if max_hours and stats["hours"] >= max_hours:
                    return stats
    finally:
        if vconn:
            vconn.close()
        shutil.rmtree(tmp, ignore_errors=True)
        keep = _key(now - timedelta(hours=LOOKBACK_H + 24))
        p = DATA / "state" / f"failed-{model_key}.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(__import__("json").dumps(sorted(k for k in failed if k[:10] >= keep)))
    return stats


def run_once(models=None, max_hours: int | None = None) -> dict:
    """One pass. Only one at a time: a second one (a manual `once`) would clear away the first one's build."""
    lock = DATA / "state" / "ingest.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    with open(lock, "w") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("another ingest pass is running") from None
        except OSError:
            log.warning("no file locks here: make sure only one ingest runs")
        return _run_once(models, max_hours)


def _run_once(models, max_hours: int | None) -> dict:
    t0 = time.time()
    now = utcnow()
    finish_publish()  # what a killed pass left
    m = load_manifest()
    http = Http()
    report = {"started": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "models": {}}
    try:  # tiles for hours stored before 0.28 (once), and the layout for the browser
        done = tiles.migrate(m)
        if any(done.values()):
            report["tiles_migrated"] = done
        m["tiles"] = tiles.spec()
    except Exception:  # the browser falls back to the full-grid files without "tiles"
        log.exception("tile migration failed")
        m.pop("tiles", None)
    pub = copy.deepcopy(m)
    try:
        st = stations.update(http)
        if st:
            report["stations"] = st
    except Exception:  # observations are a bonus; never block the forecast
        log.exception("stations failed")
    try:  # Open-Meteo's model archive at the stations, daily top-up (verification only)
        ar = archive.update(http=http)
        if ar:
            report["archive"] = ar
    except Exception:
        log.exception("archive failed")
    rebuilt = set()
    for key in models or ENABLED:
        t1, b1 = time.time(), http.bytes
        try:
            st = ingest_model(key, m, http, now, max_hours)
        except Exception as e:  # keep the other models going
            log.exception("%s failed", key)
            st = {"error": str(e)}
        st["seconds"] = round(time.time() - t1, 1)
        st["download_mb"] = round((http.bytes - b1) / 1e6, 1)
        report["models"][key] = st
        if key not in m["models"]:
            continue
        prune(m, pub, key, now)
        if _due(m, pub, key):  # a rebuild: put repairs in first
            rebuilt.add(key)
            try:
                st["precip"] = apply_precip(key, m["models"][key])
            except Exception:  # what it changed so far still counts
                log.exception("%s precipitation repair failed", key)
        try:
            publish(m, pub, key, now)  # after each model, so the site updates early
        except Exception:  # the site keeps what it had of this model
            log.exception("%s not published", key)
            st["error"] = "not published"
    for key in [k for k in m["models"] if k not in report["models"]]:
        try:  # not fetched this pass, but its old hours go too
            prune(m, pub, key, now)
            if m["models"][key] != pub["models"][key]:
                publish(m, pub, key, now)
        except Exception:
            log.exception("%s not published", key)
    try:
        fixed = repair_pass(models or ENABLED, m, pub, http, now, rebuilt)
        if fixed:
            report["precip"] = fixed
    except Exception:  # the forecast is already out; unsaved repairs are redone next pass
        log.exception("precipitation repair failed")
    try:
        with closing(verify.connect()) as c:
            report["gap"] = gap.build(m, c)
    except Exception:  # an indicator; never block the forecast
        log.exception("gap flow failed")
    try:
        with closing(verify.connect()) as c, c:
            verify.prune_fc(c)
        report["verify"] = verify.publish()
    except Exception:
        log.exception("verify summary failed")
    try:
        cal = calib.publish()
        if cal:
            report["calib"] = cal
            try:  # 0.35: decoupled hours, after each calibration (it reads the new calib.json)
                from . import decouple
                if decouple.ON:
                    report["decouple"] = decouple.publish_child()
            except Exception:
                log.exception("decoupling failed")
    except Exception:
        log.exception("calibration failed")
    try:  # each pin's 30 m terrain for the browser; a bonus, and the last good file stays if it fails
        from . import pinterrain
        report["pinterrain"] = pinterrain.publish(stability.pins())
    except Exception:
        log.exception("pin terrain failed")
    report["seconds"] = round(time.time() - t0, 1)
    report["download_mb"] = round(http.bytes / 1e6, 1)
    report["requests"] = http.requests
    report["peak_rss_mb"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)
    log.info("ingest done: %s", report)
    _append_metrics(report)
    return report


def _append_metrics(report: dict):
    p = DATA / "state" / "metrics.json"
    hist = read_json(p, [])
    hist.append(report)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(__import__("json").dumps(hist[-200:], indent=1))
