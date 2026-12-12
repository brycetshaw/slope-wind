"""GIS features per station -> DATA_DIR/gis.parquet (resumable per layer: terrain.parquet, lc.parquet, chm.parquet).

  terrain  multi-scale TPI / sd / percentile (300 m..20 km), local gradient, horizon angles in 36 azimuths x 4 distance bands,
           from the 90 m DEM copied to DATA_DIR/dem90.tif (as the spike's build.py).
  lc       ESA WorldCover 2021 v200, 10 m, windowed COG reads. Licence: CC BY 4.0 (c) ESA WorldCover project / Contains modified
           Copernicus Sentinel data (2021) processed by ESA WorldCover consortium. Needs credit if shipped; fine for research.
  chm      Meta + World Resources Institute 1 m canopy height (s3://dataforgood-fb-data/forests/v1/alsgedi_global_v6_float/chm,
           AWS Open Data, no sign-in, CC BY 4.0), windowed reads of the quadkey-9 COG tiles; heights in whole metres (uint8).
"""
from __future__ import annotations

import math
import sys
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd
import rasterio
from rasterio.warp import transform as warp_transform
from rasterio.windows import Window

from common import DATA_DIR, DEM, GIS_PQ, HIST_DB

ENV = dict(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif", GDAL_HTTP_TIMEOUT="40",
           GDAL_HTTP_MAX_RETRY="3", AWS_NO_SIGN_REQUEST="YES")


def stations() -> pd.DataFrame:
    import sqlite3
    return pd.read_sql("select id station, lat, lng, elev from station", sqlite3.connect(HIST_DB))


def _nanmax(a):
    return np.nanmax(a) if np.isfinite(a).any() else np.nan


def terrain(s: pd.DataFrame) -> pd.DataFrame:
    ds = rasterio.open(DEM)
    gt = ds.transform
    R = 6378137.0
    AZ = np.arange(0, 360, 10.0)
    rec = []
    for r in s.itertuples():
        res = gt.a * math.cos(math.radians(r.lat))
        halo = int(20000 / res) + 2
        cx = int((math.radians(r.lng) * R - gt.c) / gt.a)
        cy = int((R * math.log(math.tan(math.pi / 4 + math.radians(r.lat) / 2)) - gt.f) / gt.e)
        # near the DEM's edge (coast, border) use the part of the window that exists; the rest stays NaN and is reported
        z = np.full((2 * halo + 1, 2 * halo + 1), np.nan)
        x0, y0 = max(cx - halo, 0), max(cy - halo, 0)
        x1, y1 = min(cx + halo + 1, ds.width), min(cy + halo + 1, ds.height)
        if x1 <= x0 or y1 <= y0:
            continue
        part = ds.read(1, window=Window(x0, y0, x1 - x0, y1 - y0)).astype(float)
        part[part < -1000] = np.nan
        z[y0 - (cy - halo):y1 - (cy - halo), x0 - (cx - halo):x1 - (cx - halo)] = part
        z0 = z[halo, halo]
        if not np.isfinite(z0) and np.isfinite(z[halo - 2:halo + 3, halo - 2:halo + 3]).any():
            z0 = np.nanmean(z[halo - 2:halo + 3, halo - 2:halo + 3])   # a coastal station on a no-data pixel: take the neighbours
        if not np.isfinite(z0):
            continue
        yy, xx = np.mgrid[-halo:halo + 1, -halo:halo + 1]
        rr = np.hypot(xx, yy) * res
        f = {"station": r.station, "dem": z0, "dem_err": r.elev - z0, "dem_missing20km": float(np.mean(np.isnan(z[rr <= 20000])))}
        for q in (300, 600, 1200, 2500, 5000, 10000, 20000):
            m = rr <= q
            zz = z[m]
            f[f"tpi{q}"] = z0 - np.nanmean(zz); f[f"sd{q}"] = np.nanstd(zz); f[f"pct{q}"] = np.nanmean(zz < z0)
        gy, gx = np.gradient(z[halo - 2:halo + 3, halo - 2:halo + 3], res)
        f["dzdx"], f["dzdy"] = gx[2, 2], -gy[2, 2]
        for lab, (a, b) in {"n": (90, 500), "m": (300, 2000), "f": (1000, 8000), "x": (2000, 20000)}.items():
            dd = np.arange(a, b, res)
            for az in AZ:
                x = np.rint(halo + np.sin(np.radians(az)) * dd / res).astype(int)
                y = np.rint(halo - np.cos(np.radians(az)) * dd / res).astype(int)
                f[f"hz_{lab}_{int(az)}"] = _nanmax(np.degrees(np.arctan((z[y, x] - z0 - 5) / dd)))
        rec.append(f)
    return pd.DataFrame(rec)


def _lc_one(r):
    la, lo = math.floor(r.lat / 3) * 3, math.floor(r.lng / 3) * 3
    u = f"/vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N{la:02d}W{-lo:03d}_Map.tif"
    try:
        with rasterio.Env(**ENV), rasterio.open(u) as ds:
            a = ds.transform.a
            dx, dy = a * 111320 * math.cos(math.radians(r.lat)), a * 110900
            cx, cy = int((r.lng - ds.transform.c) / a), int((ds.transform.f - r.lat) / a)
            hx, hy = int(2000 / dx) + 1, int(2000 / dy) + 1
            z = ds.read(1, window=Window(cx - hx, cy - hy, 2 * hx + 1, 2 * hy + 1), boundless=True, fill_value=0)
        yy, xx = np.mgrid[-hy:hy + 1, -hx:hx + 1]
        X, Y = xx * dx, -yy * dy
        Rr, az = np.hypot(X, Y), np.degrees(np.arctan2(X, Y)) % 360
        f = {"station": r.station}
        for q in (50, 150, 500, 2000):
            m = (Rr <= q) & (z > 0)
            f[f"tree{q}"] = (z[m] == 10).mean(); f[f"water{q}"] = (z[m] == 80).mean()
            f[f"open{q}"] = np.isin(z[m], [30, 60, 70, 90, 100]).mean()
        for k in range(8):
            sec = abs((az - k * 45 + 180) % 360 - 180) <= 22.5
            m = sec & (Rr > 20) & (Rr <= 500) & (z > 0)
            f[f"tsec{k}"] = (z[m] == 10).mean()
            w = sec & (Rr > 20) & (z > 0)
            f[f"wsec{k}"] = (z[w] == 80).mean()
        return f
    except Exception as e:   # noqa: BLE001
        return {"station": r.station, "err": str(e)[:90]}


def landcover(s: pd.DataFrame) -> pd.DataFrame:
    with ThreadPoolExecutor(8) as ex:
        return pd.DataFrame(list(ex.map(_lc_one, s.itertuples())))


def quadkey(lat, lng, z=9):
    x = int((lng + 180) / 360 * 2 ** z)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * 2 ** z)
    return "".join(str((1 if x & (1 << (i - 1)) else 0) + (2 if y & (1 << (i - 1)) else 0)) for i in range(z, 0, -1))


def _chm_one(r):
    u = f"/vsicurl/https://dataforgood-fb-data.s3.amazonaws.com/forests/v1/alsgedi_global_v6_float/chm/{quadkey(r.lat, r.lng)}.tif"
    try:
        with rasterio.Env(**ENV), rasterio.open(u) as ds:
            (x,), (y,) = warp_transform("EPSG:4326", ds.crs, [r.lng], [r.lat])
            row, col = ds.index(x, y)
            h = int(500 / ds.res[0] / 1.0 * math.cos(math.radians(r.lat)))   # +-500 m ground
            step = 4                                                         # read at 1/4 resolution (~3 m)
            z = ds.read(1, window=Window(col - h, row - h, 2 * h + 1, 2 * h + 1), boundless=True, fill_value=255,
                        out_shape=((2 * h + 1) // step, (2 * h + 1) // step)).astype(float)
        z[z >= 255] = np.nan
        n = z.shape[0]
        yy, xx = np.mgrid[:n, :n]
        d = np.hypot(xx - n / 2, yy - n / 2) * (1000 / n)
        f = {"station": r.station}
        for q in (50, 150, 500):
            v = z[d <= q]
            f[f"chm_mean{q}"] = np.nanmean(v) if np.isfinite(v).any() else np.nan
            f[f"chm_p90_{q}"] = np.nanpercentile(v, 90) if np.isfinite(v).any() else np.nan
            f[f"chm_cover5_{q}"] = np.nanmean(v >= 5) if np.isfinite(v).any() else np.nan
        return f
    except Exception as e:   # noqa: BLE001
        return {"station": r.station, "err": str(e)[:90]}


def canopy(s: pd.DataFrame) -> pd.DataFrame:
    with ThreadPoolExecutor(6) as ex:
        return pd.DataFrame(list(ex.map(_chm_one, s.itertuples())))


if __name__ == "__main__":
    s = stations()
    s = s[s.lat.notna()]
    if len(sys.argv) > 2:
        s = s.head(int(sys.argv[2]))
    for name, fn in (("terrain", terrain), ("lc", landcover), ("chm", canopy)):
        if len(sys.argv) > 1 and sys.argv[1] not in (name, "all"):
            continue
        out = DATA_DIR / f"gis_{name}.parquet"
        old = pd.read_parquet(out) if out.exists() else pd.DataFrame(columns=["station"])
        if "err" in old:   # earlier failures are retried
            old = old[old.err.isna()].drop(columns="err")
        todo = s[~s.station.isin(old.station)]
        df = pd.concat([old, fn(todo)], ignore_index=True) if len(todo) else old   # incremental: only new stations are computed
        if "err" in df:
            print(name, "errors:", df.err.notna().sum(), df.err.dropna().head(2).tolist())
        df.to_parquet(out)
        print(name, df.shape, out)
