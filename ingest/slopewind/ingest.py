"""Scheduled ingest: newest complete runs first, newest run wins per valid hour.

For each model, look at complete runs inside the lookback window, newest first.
For each lead, skip it if that valid hour is already stored from a run at least
as new. So the first pass fills the forecast from the latest run, and older runs
only add past hours (their first few leads) that newer runs don't cover. That is
the archive: every downloaded hour is kept until it is older than HISTORY_DAYS.
"""

from __future__ import annotations

import logging
import os
import resource
import shutil
import tempfile
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from . import archive, calib, gap, grib, met, series, snow, stability, stations, tiles, verify
from . import grid as G
from .sources import ENABLED, LEVELS, MODELS, Http, NotAvailable, utcnow
from .store import DATA, WIND_SCALE, read_json, remove, write_bin, write_json

log = logging.getLogger(__name__)

LOOKBACK_H = int(os.environ.get("SW_LOOKBACK_HOURS", 72))
HISTORY_DAYS = float(os.environ.get("SW_HISTORY_DAYS", 7))
# models whose gusts are not fetched (RRFS's gust sits in the big 3 km file: ~8 MB per hour)
NO_GUST = {m for m in os.environ.get("SW_NO_GUST", "").split(",") if m}
FMT = "%Y%m%d%H"


def _key(t: datetime) -> str:
    return t.strftime(FMT)


def _parse(k: str) -> datetime:
    return datetime.strptime(k, FMT).replace(tzinfo=timezone.utc)


def load_manifest() -> dict:
    m = read_json(DATA / "manifest.json", {})
    if m.get("grid") and m["grid"] != G.WIND.as_dict():
        log.warning("wind grid changed: starting the archive over")
        m = {}
    m.setdefault("models", {})
    return m


def save_manifest(m: dict):
    m["grid"] = G.WIND.as_dict()
    m["series_block"] = series.BLOCK
    m["wind_scale"] = WIND_SCALE
    m["snow_scale"] = snow.SCALE
    m["updated"] = utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    m["terrain"] = read_json(DATA / "terrain" / "meta.json", None)
    write_json(DATA / "manifest.json", m)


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


def prune(m: dict, now: datetime) -> set[str]:
    cutoff = now - timedelta(days=HISTORY_DAYS)
    changed = set()
    for key, mm in m["models"].items():
        for k in [k for k in mm["hours"] if _parse(k) < cutoff]:
            del mm["hours"][k]
            remove(DATA / "wind" / key / f"{k}.bin")
            tiles.drop("wind", key, k)
            changed.add(key)
        for kind in ("met", "cloud", "gust", "mslp", "psfc"):
            for k in [k for k in mm.get(kind, {}) if _parse(k) < cutoff]:
                del mm[kind][k]
                remove(DATA / kind / key / f"{k}.bin")
                changed.add(key)
    return changed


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
    if model_key in NO_GUST and gusthours:  # switched off: drop what we have, so no half-filled lines
        for k in list(gusthours):
            remove(DATA / "gust" / model_key / f"{k}.bin")
        gusthours.clear()
        for p in (DATA / "series" / model_key).glob("g*.bin"):
            remove(p)
    failed = set(read_json(DATA / "state" / f"failed-{model_key}.json", []))
    stats = {"hours": 0, "met_hours": 0, "cloud_hours": 0, "gust_hours": 0, "mslp_hours": 0, "runs_checked": 0, "skipped_incomplete": [], "rotation": None}
    if not met.hgt_path(model_key).exists() and not model.has_hgt:
        try:
            met.store_hgt(model_key, met.dem_height(model.met_res_km), "DEM")
        except Exception:
            log.exception("%s: DEM ground height failed", model_key)
    cutoff = now - timedelta(days=HISTORY_DAYS)
    sampler = verify.Sampler.from_disk()
    vconn = verify.connect() if sampler else None
    pin_sampler = verify.Sampler(stability.pins()) if vconn and stability.ON else None
    samplers = [x for x in (sampler, pin_sampler) if x and x.ids]
    hgt = _read_hgt(model_key)
    tmp = Path(tempfile.mkdtemp(prefix=f"sw-{model_key}-"))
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
                        failed.add(f"{rk}f{lead}p")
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
                        failed.add(f"{rk}f{lead}g")
                if need_c:
                    try:
                        met.store_cloud(model_key, _key(valid), met.load_cloud(model.fetch_cloud(http, run, lead, tmp)))
                        cloudhours[_key(valid)] = [rk, lead]
                        stats["cloud_hours"] += 1
                    except (NotAvailable, ValueError) as e:
                        log.warning("%s %s f%03d cloud: %s", model_key, rk, lead, e)
                        failed.add(f"{rk}f{lead}c")
                if need_m:
                    try:
                        if not met.hgt_path(model_key).exists():
                            hp = model.fetch_hgt(http, run, lead, tmp)
                            if hp:
                                met.store_hgt(model_key, grib.warp(str(hp))[0], "model")
                            hgt = _read_hgt(model_key)
                        a = met.load(model.fetch_met(http, run, lead, tmp))
                        met.store(model_key, _key(valid), a)
                        _stab_met(model, model_key, http, run, lead, tmp, a, hgt, vconn, samplers, stats)
                        methours[_key(valid)] = [rk, lead]
                        stats["met_hours"] += 1
                    except NotAvailable as e:
                        log.warning("%s %s f%03d met: %s", model_key, rk, lead, e)
                        failed.add(f"{rk}f{lead}m")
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
                    failed.add(f"{rk}f{lead}")  # a complete run missing a file won't grow it later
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
    t0 = time.time()
    now = utcnow()
    m = load_manifest()
    http = Http()
    report = {"started": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "models": {}}
    pruned = prune(m, now)
    try:  # tiles for hours stored before 0.28 (once), and the layout for the browser
        done = tiles.migrate(m)
        if any(done.values()):
            report["tiles_migrated"] = done
        m["tiles"] = tiles.spec()
    except Exception:  # the browser falls back to the full-grid files without "tiles"
        log.exception("tile migration failed")
        m.pop("tiles", None)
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
        mm = m["models"].get(key, {})
        if st.get("hours") or key in pruned or not (DATA / "series" / key).exists():
            series.rebuild(key, sorted(mm.get("hours", {})))
        if st.get("met_hours") or key in pruned or not (DATA / "series" / key / "m0_0.bin").exists():
            series.rebuild(key, sorted(mm.get("met", {})), kind="met")
        if st.get("cloud_hours") or key in pruned or not (DATA / "series" / key / "c0_0.bin").exists():
            series.rebuild(key, sorted(mm.get("cloud", {})), kind="cloud")
        if mm.get("gust") and (st.get("gust_hours") or key in pruned or not (DATA / "series" / key / "g0_0.bin").exists()):
            series.rebuild(key, sorted(mm.get("gust", {})), kind="gust")
        if mm.get("hours") and (st.get("hours") or st.get("met_hours") or key in pruned or not mm.get("snow")):
            try:
                snow.build(key, mm)
                mm["snow"] = 1
            except Exception:  # an indicator; never block the forecast
                log.exception("%s snow transport failed", key)
        save_manifest(m)  # after each model, so the site updates early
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
