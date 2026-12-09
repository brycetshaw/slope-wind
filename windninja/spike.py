"""WindNinja-at-a-point spike (see PLAN-v2.md).

1. table:  for each site, clip MRDEM (12 x 12 km, UTM, 30 m) and run WindNinja's mass-consistent
           solver for 16 inflow directions at 10 m/s domain-average wind; keep the speed ratio and
           the direction turn at the site -> tables.json
2. verify: apply the tables to HRDPS 10 m wind at the stations over the archive (the ingest's
           wind/hrdps frames, newest run per hour) and compare raw vs adjusted with the observations.

  python3 spike.py table  /out/tables.json  name:lat:lon ...
  python3 spike.py verify /out/tables.json  /data           (data-v2, read only)
"""

import glob
import json
import math
import os
import subprocess
import sys
import shutil
import tempfile
import time

import numpy as np
from osgeo import gdal, osr

gdal.UseExceptions()
MRDEM = "/vsicurl/https://canelevation-dem.s3.ca-central-1.amazonaws.com/mrdem-30/mrdem-30-dtm.tif"
DIRS = [i * 22.5 for i in range(16)]
REF = 10.0  # m/s


def utm(lat, lon):
    zone = int((lon + 180) // 6) + 1
    s = osr.SpatialReference(); s.ImportFromEPSG(32600 + zone); s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    ll = osr.SpatialReference(); ll.ImportFromEPSG(4326); ll.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    x, y, _ = osr.CoordinateTransformation(ll, s).TransformPoint(lon, lat)
    return 32600 + zone, x, y


def sample(path, x, y):
    ds = gdal.Open(path)
    gt = ds.GetGeoTransform()
    a = ds.GetRasterBand(1).ReadAsArray()
    c, r = int((x - gt[0]) / gt[1]), int((y - gt[3]) / gt[5])
    return float(a[r, c])


# Model grid cells (m) whose mean the spot's speed is compared with: a model already resolves terrain
# down to its own cell, so the ratio for model m is V_spot / mean(V over an m-sized box at the spot).
# Cells larger than the domain (GDPS 15 km, ECMWF ~28 x 17 km here) use the whole domain.
BOXES = (2500, 3000, 10000)


def box_means(path, x, y, sizes=BOXES):
    """Mean speed over square boxes centred on (x, y), and over the whole domain ("domain")."""
    ds = gdal.Open(path)
    gt = ds.GetGeoTransform()
    b = ds.GetRasterBand(1)
    a = b.ReadAsArray().astype(float)
    nd = b.GetNoDataValue()
    if nd is not None:
        a[a == nd] = np.nan
    a[a < 0] = np.nan
    xs = gt[0] + (np.arange(a.shape[1]) + 0.5) * gt[1]
    ys = gt[3] + (np.arange(a.shape[0]) + 0.5) * gt[5]
    out = {"domain": float(np.nanmean(a))}
    for s in sizes:
        mx, my = np.abs(xs - x) <= s / 2, np.abs(ys - y) <= s / 2
        out[str(s)] = float(np.nanmean(a[np.ix_(my, mx)]))
    return out


def table_for(lat, lon, half=6000, mesh=100, log=print):
    """Speed ratio and direction turn at (lat, lon) for 16 inflow directions, and the mean speed
    ratio over model-cell-sized boxes around it:
    {"dem_elev", "mesh_m", "seconds", "table": {"0": [ratio, turn], ...},
     "box": {"2500" | "3000" | "10000" | "domain": {"0": mean ratio, ...}}}."""
    epsg, x, y = utm(lat, lon)
    work = tempfile.mkdtemp(prefix="wn-")
    dem = os.path.join(work, "dem.tif")
    gdal.Warp(dem, MRDEM, dstSRS=f"EPSG:{epsg}", outputBounds=(x - half, y - half, x + half, y + half),
              xRes=30, yRes=30, resampleAlg="bilinear")
    z = sample(dem, x, y)
    rows, boxes, t0 = {}, {}, time.time()
    for d in DIRS:
        cmd = ["WindNinja_cli", "--num_threads", "4", "--elevation_file", dem,
               "--initialization_method", "domainAverageInitialization",
               "--input_speed", str(REF), "--input_speed_units", "mps", "--input_direction", str(d),
               "--input_wind_height", "10", "--units_input_wind_height", "m",
               "--output_wind_height", "10", "--units_output_wind_height", "m",
               "--vegetation", "grass", "--mesh_resolution", str(mesh), "--units_mesh_resolution", "m",
               "--output_speed_units", "mps", "--write_ascii_output", "true", "--diurnal_winds", "false"]
        r = subprocess.run(cmd, capture_output=True, text=True, cwd=work)
        vel = glob.glob(os.path.join(work, "*vel.asc"))  # only this run's files exist (cleaned below)
        if r.returncode or not vel:
            log(f"{lat},{lon} dir {d}: WindNinja failed: {r.stdout[-300:]} {r.stderr[-300:]}")
            continue
        v = sample(vel[-1], x, y)
        a = sample(vel[-1].replace("vel.asc", "ang.asc"), x, y)
        rows[f"{d:g}"] = [round(v / REF, 3), round(((a - d + 180) % 360) - 180, 1)]
        for k, mean in box_means(vel[-1], x, y).items():
            boxes.setdefault(k, {})[f"{d:g}"] = round(mean / REF, 3)
        for f in glob.glob(os.path.join(work, "*.asc")) + glob.glob(os.path.join(work, "*.prj")):
            os.remove(f)
    shutil.rmtree(work, ignore_errors=True)
    return {"dem_elev": round(z), "mesh_m": mesh, "seconds": round(time.time() - t0), "table": rows, "box": boxes}


def table(out, sites):
    res = json.load(open(out)) if os.path.exists(out) else {}
    for spec in sites:
        name, lat, lon = spec.rsplit(":", 2)
        res[name] = {"lat": float(lat), "lon": float(lon), **table_for(float(lat), float(lon))}
        print(name, json.dumps(res[name]))
        json.dump(res, open(out, "w"), indent=1)


# ---------------------------------------------------------------- verify
R = 6378137.0


def lookup(tab, frm):
    """Speed ratio and turn for a wind from `frm` degrees, linear between the 16 directions."""
    ds = sorted((float(k), v) for k, v in tab.items())
    xs = [d for d, _ in ds] + [ds[0][0] + 360]
    vs = [v for _, v in ds] + [ds[0][1]]
    f = frm % 360
    for i in range(len(xs) - 1):
        if xs[i] <= f <= xs[i + 1]:
            w = (f - xs[i]) / (xs[i + 1] - xs[i])
            return vs[i][0] * (1 - w) + vs[i + 1][0] * w, vs[i][1] * (1 - w) + vs[i + 1][1] * w
    return 1.0, 0.0


def verify(tables, data):
    man = json.load(open(f"{data}/manifest.json"))
    g = man["grid"]
    st = {str(s["id"]): s for s in json.load(open(f"{data}/stations.json"))["stations"]}
    keys = sorted(man["models"]["hrdps"]["hours"])
    print(f"{'station':26} {'n':>4} {'obs':>5} | {'raw10 MAE':>9} {'bias':>6} | {'WN MAE':>7} {'bias':>6} | {'700 MAE':>7} {'blend MAE':>9} {'bias':>6} | {'dir raw':>7} {'dir WN':>6}")
    for sid, t in json.load(open(tables)).items():
        s = st.get(sid.split(" ")[0])
        if not s:
            continue
        fx = ((R * math.radians(s["lng"])) - g["xmin"]) / ((g["xmax"] - g["xmin"]) / g["nx"]) - 0.5
        my = R * math.log(math.tan(math.pi / 4 + math.radians(s["lat"]) / 2))
        fy = (g["ymax"] - my) / ((g["ymax"] - g["ymin"]) / g["ny"]) - 0.5
        x0, y0 = int(fx), int(fy); wx, wy = fx - x0, fy - y0
        obs = dict(zip(s["times"], zip(s["spd"], s["dir"])))
        e_raw, e_wn, d_raw, d_wn, ob, e_700, e_bl = [], [], [], [], [], [], []
        for k in keys:
            ms = int(time.mktime(time.strptime(k, "%Y%m%d%H")) - time.timezone) * 1000
            o = obs.get(ms)
            if not o or o[0] is None:
                continue
            try:
                a = np.fromfile(f"{data}/wind/hrdps/{k}.bin", "<i2").reshape(g["ny"], g["nx"], 4) / man["wind_scale"]
            except (FileNotFoundError, ValueError):
                continue
            uv4 = (a[y0, x0] * (1 - wx) + a[y0, x0 + 1] * wx) * (1 - wy) + (a[y0 + 1, x0] * (1 - wx) + a[y0 + 1, x0 + 1] * wx) * wy
            uv = uv4[:2]
            el = s["elev"] or 2000
            kb = min(1, max(0, (el - 1600) / 1000)); kb = kb * kb * (3 - 2 * kb)
            ub = uv4[:2] + (uv4[2:] - uv4[:2]) * kb
            e_700.append(float(np.hypot(*uv4[2:])) * 3.6 - o[0]); e_bl.append(float(np.hypot(*ub)) * 3.6 - o[0])
            spd = float(np.hypot(*uv)) * 3.6
            frm = (math.degrees(math.atan2(-uv[0], -uv[1])) + 360) % 360
            ratio, turn = lookup(t["table"], frm)
            e_raw.append(spd - o[0]); e_wn.append(spd * ratio - o[0]); ob.append(o[0])
            if o[1] is not None and o[0] >= 10:
                d_raw.append(abs((frm - o[1] + 180) % 360 - 180)); d_wn.append(abs((frm + turn - o[1] + 180) % 360 - 180))
        if not e_raw:
            continue
        m = lambda a: np.mean(np.abs(a))  # noqa: E731
        dm = lambda a: f"{np.mean(a):.0f}°" if a else "-"  # noqa: E731
        print(f"{s['name'][:26]:26} {len(e_raw):>4} {np.mean(ob):>5.1f} | {m(e_raw):>9.1f} {np.mean(e_raw):>6.1f} | {m(e_wn):>7.1f} {np.mean(e_wn):>6.1f} | {m(e_700):>7.1f} {m(e_bl):>9.1f} {np.mean(e_bl):>6.1f} | {dm(d_raw):>7} {dm(d_wn):>6}")


if __name__ == "__main__":
    if sys.argv[1] == "table":
        table(sys.argv[2], sys.argv[3:])
    else:
        verify(sys.argv[2], sys.argv[3])
