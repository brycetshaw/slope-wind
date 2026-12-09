"""Valley channelling, gap flow and basin heads (v2.x). An indicator, scored against valley stations.

Some valleys and passes run wind far faster than any model's 10 m wind: Lac des Arcs in the Bow
gap, Chester and Burstall Lakes, Ptarmigan Lake by Deception Pass. The models can't resolve those
valleys, but they do get the pressure field and the stability right, and those drive the flow:

  * pressure-driven gap flow: air accelerates down the pressure difference along a valley or
    through a pass, nearly regardless of the wind aloft. Bernoulli's limit is u = sqrt(2 Δp / ρ)
    (1 hPa ≈ 50 km/h); friction and mixing leave a fraction k of it.
  * forced channelling: wind aloft is turned to follow the valley axis.
  * basin heads: flow driven toward the closed end of a basin converges and is forced up the
    headwall and over the col, so it speeds up toward the head.
  * smooth surfaces: a frozen, snow-covered lake drags far less than forest or broken ground, so
    the same wind aloft gives ~1.4x the 10 m wind over it once the air has crossed a few km of it.
  * downslope windstorms: strong cross-barrier flow over a stable layer (Froude number near 1)
    brings fast air down into the lee.

Calibration (2026-12-07, one week of HRDPS MSLP back-filled from the ECCC mirror): at Bow Valley
(by Lac des Arcs) and Banff the observed wind correlates 0.69-0.75 with sqrt(Δp) along the valley
axis, and observed ≈ 7-10 km/h per sqrt(hPa), i.e. k ≈ 0.17 (Banff: MAE 2.1 km/h vs HRDPS 10 m 7.7).
One calm-ish week: the verification table `gap` refits it per station as data comes in.

Per site (every pin and station: windninja/tables.json and stations.json), in gap/sites.json:
  axis     valley direction (0-180°) from the DEM: the line through the site with the lowest mean
           ground over ±AXIS_HALF_M
  walls    the rise within WALL_REACH_M on each side across the axis (m): the median of the highest
           rise along 7 lines in a ±45° fan, so a side gap or a lone peak doesn't decide it; wall = the smaller
  chan     "channelled" (wall ≥ WALL_M), "partly" (≥ WALL_PART_M) or "open"
  rise16   the highest rise within RISE_REACH_M in 16 directions (0, 22.5, ... °), from the 30 m DEM (m)
  kind     "valley" (open both ways along an axis), "basin" (one open outlet sector; head = the
           opposite bearing, where flow driven in from the outlet is forced up the headwall), "pass"
           (walled across, ground falling away both ways along the axis: flow is fastest at the col),
           "bowl", "open"; outlet / head bearings for basins (a basin's axis runs outlet to head)
  fetch16  run of flat (< 2°) ground from the site in 16 directions (m): the smooth fetch for a flow
           arriving from that direction
  smooth16 wind factor for a flow from each direction: the log law with a smooth snow or
           frozen-lake surface (z0 = Z0_SMOOTH) instead of the rough ground a model cell stands for
           (Z0_MODEL), both under the same wind at BLEND_H, reached gradually over FETCH_FULL_M.
           Only when the site itself is flat. The DEM can't tell a frozen lake from a forested flat;
           a land-cover map would.
  ends     the two points ±ENDS_M along the axis where mean-sea-level pressure is compared

Per site, model and stored hour, in gap/site/{key}.json (key with ":" -> "_"):
  dp       |pressure difference| between the two ends (hPa), by the model's method (below)
  frm      direction the gap flow comes from: the high-pressure end's bearing (°)
  est      k · sqrt(2·dp/ρ), km/h, with the model's own k
Per model: "method" (floor or mslp), "k", "ready" (passed verification; the browser shows only those).

Which pressure (0.22). Mean-sea-level pressure over the Rockies is the model's surface pressure
extrapolated 1-2 km down through the ground with an assumed temperature profile, and each model does
that differently. Since 0.22 the ingest also keeps the surface pressure at the model's own ground and
reduces it to the site's valley floor (a few hundred metres at most), hydrostatically with the model's
2 m temperature:  p_floor = p_sfc · exp(-g (z_site - z_model) / (R_d · T)),  T = T2 - 6.5 K/km · Δz / 2.
Both ends go to the same height, so the difference is the pressure gradient the valley air feels.
calib.fit_gap fits k per model (and picks floor vs MSLP) on the channelled stations, out of sample.
  along    the 700 hPa wind's component along the axis, km/h (forced channelling)
  fr       Froude number U700 / (N · wall), N from the model's 2 m and 700 hPa potential temperature
           (null when that layer is neutral or unstable)
Stations also go into the verification table `gap`.

Caveats: sea-level pressure is a reduction through the ground, with errors over high terrain that
mostly cancel between two points at similar height; valleys bend while the ends are a straight line.
"""

from __future__ import annotations

import logging
import math
import os
import re
import time
from datetime import datetime, timezone

import numpy as np

from . import grid as G
from .store import DATA, WIND_SCALE, read_json, remove, write_json

log = logging.getLogger(__name__)

AXIS_HALF_M = 5000.0
WALL_REACH_M = 4000.0
HEAD_REACH_M = 5000.0
RISE_REACH_M = 3000.0          # basin/valley classification: rise within this distance
OPEN_M = 150.0                 # a direction with less rise than this is open
WALL_M = float(os.environ.get("SW_GAP_WALL_M", 300))
WALL_PART_M = 120.0
ENDS_M = float(os.environ.get("SW_GAP_ENDS_KM", 20)) * 1000
RHO = 1.05                                  # kg/m³, air around 1500 m in winter
GAP_K = float(os.environ.get("SW_GAP_K", 0.17))
MSLP_OFFSET, MSLP_SCALE = 1000.0, 100.0     # int16 = (hPa - 1000) * 100
PSFC_OFFSET = 800.0                          # surface pressure: int16 = (hPa - 800) * 100
G0, RD, LAPSE = 9.80665, 287.05, 0.0065
FMT = "%Y%m%d%H"
GEOM_VERSION = 5
FLAT_DEG = 2.0
Z0_SMOOTH, Z0_MODEL, BLEND_H = 0.0005, 0.5, 100.0   # m
FETCH_FULL_M = 3000.0
SMOOTH_MAX = (math.log(10 / Z0_SMOOTH) / math.log(BLEND_H / Z0_SMOOTH)) * (math.log(BLEND_H / Z0_MODEL) / math.log(10 / Z0_MODEL))


# ---------------------------------------------------------------- terrain

class Dem:
    """The 270 m DEM (EPSG:3857) the terrain build leaves in DATA/terrain."""

    def __init__(self, path=None):
        from osgeo import gdal
        gdal.UseExceptions()
        ds = gdal.Open(str(path or DATA / "terrain" / "dem270.tif"))
        self.z = ds.GetRasterBand(1).ReadAsArray().astype(np.float32)
        self.z[self.z < -1000] = np.nan
        self.gt = ds.GetGeoTransform()

    def at(self, lat, lon) -> np.ndarray:
        lat, lon = np.asarray(lat, float), np.asarray(lon, float)
        x = (np.radians(lon) * G.R - self.gt[0]) / self.gt[1]
        y = (G.R * np.log(np.tan(np.pi / 4 + np.radians(lat) / 2)) - self.gt[3]) / self.gt[5]
        xi, yi = np.rint(x).astype(int), np.rint(y).astype(int)
        ok = (xi >= 0) & (yi >= 0) & (xi < self.z.shape[1]) & (yi < self.z.shape[0])
        out = np.full(xi.shape, np.nan, np.float32)
        out[ok] = self.z[yi[ok], xi[ok]]
        return out


class Dem30:
    """Windows of the 30 m DEM around a site: rise and flat fetch in 16 directions."""

    def __init__(self, path=None):
        from osgeo import gdal
        gdal.UseExceptions()
        self.ds = gdal.Open(str(path or DATA / "terrain" / "dem30.tif"))
        self.gt = self.ds.GetGeoTransform()

    def profiles(self, lat: float, lon: float, reach_m: float = 8000.0, rise_m: float = RISE_REACH_M) -> dict:
        gt, scale = self.gt, 1 / math.cos(math.radians(lat))
        cx = (math.radians(lon) * G.R - gt[0]) / gt[1]
        cy = (G.R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) - gt[3]) / gt[5]
        half = int(reach_m * scale / gt[1]) + 3
        x0, y0 = max(0, int(cx) - half), max(0, int(cy) - half)
        w, h = min(self.ds.RasterXSize - x0, 2 * half), min(self.ds.RasterYSize - y0, 2 * half)
        z = self.ds.GetRasterBand(1).ReadAsArray(x0, y0, w, h).astype(np.float32)
        z[z < -1000] = np.nan
        ground = gt[1] / scale
        gy, gx = np.gradient(z, ground)
        flat = np.degrees(np.arctan(np.hypot(gx, gy))) < FLAT_DEG
        px0, py0 = cx - x0, cy - y0
        z0 = float(np.nanmean(z[int(py0) - 2:int(py0) + 3, int(px0) - 2:int(px0) + 3]))
        rise, fetch = [], []
        for k in range(16):
            b = math.radians(k * 22.5)
            run, broken, top = 0.0, False, z0
            for d in np.arange(0.0, reach_m, ground):
                i = int(round(py0 - d * math.cos(b) / ground))
                j = int(round(px0 + d * math.sin(b) / ground))
                if not (0 <= i < z.shape[0] and 0 <= j < z.shape[1]):
                    break
                if d <= rise_m and np.isfinite(z[i, j]):
                    top = max(top, float(z[i, j]))
                if not broken:
                    if flat[i, j]:
                        run = d
                    else:
                        broken = True
            rise.append(round(top - z0))
            fetch.append(round(run))
        return {"z": round(z0), "rise16": rise, "fetch16": fetch}


def classify(rise16: list[float]) -> dict:
    """Open directions (rise < OPEN_M) around the site -> valley, basin (one outlet), pass, bowl or open."""
    open_ = [r < OPEN_M for r in rise16]
    if all(open_):
        return {"kind": "open", "outlet": None, "head": None}
    if not any(open_):
        return {"kind": "bowl", "outlet": None, "head": None}
    runs, k0 = [], open_.index(False)             # contiguous open sectors, starting after a closed one
    cur = []
    for i in range(1, 17):
        k = (k0 + i) % 16
        if open_[k]:
            cur.append(k)
        elif cur:
            runs.append(cur)
            cur = []
    if cur:
        runs.append(cur)
    centre = lambda r: (r[0] * 22.5 + (len(r) - 1) * 11.25) % 360  # noqa: E731
    if len(runs) == 1 and len(runs[0]) <= 7:
        out = centre(runs[0])
        return {"kind": "basin", "outlet": out, "head": (out + 180) % 360}
    if len(runs) == 2:
        a, b = centre(runs[0]), centre(runs[1])
        if abs(((a - b + 180) % 360) - 180) >= 112.5:
            return {"kind": "valley", "outlet": None, "head": None}
    return {"kind": "open", "outlet": None, "head": None}


def smooth_factor(fetch_m: float) -> float:
    return 1 + (SMOOTH_MAX - 1) * min(1.0, fetch_m / FETCH_FULL_M)


def offset(lat: float, lon: float, bearing: float, dist_m):
    """Points dist_m (array) along a bearing (degrees from north); flat earth is fine over tens of km."""
    d = np.asarray(dist_m, float)
    b = math.radians(bearing)
    return lat + d * math.cos(b) / 111320.0, lon + d * math.sin(b) / (111320.0 * math.cos(math.radians(lat)))


def _rise(dem: Dem, lat: float, lon: float, bearing: float, dist, z0: float, fn=np.nanmax) -> float:
    z = dem.at(*offset(lat, lon, bearing, dist))
    return float(fn(z)) - z0 if np.isfinite(z).any() else 0.0


def wall_rise(dem: Dem, lat: float, lon: float, bearing: float, z0: float) -> float:
    """The rise on one side of the axis: the median over a ±45° fan of lines, so one line up a side
    gap (Deception Pass beside Ptarmigan Lake) or over one peak doesn't decide it."""
    reach = np.arange(250.0, WALL_REACH_M + 1, 250.0)
    return float(np.median([max(0.0, _rise(dem, lat, lon, bearing + d, reach, z0)) for d in range(-45, 46, 15)]))


def is_saddle(dem: Dem, lat: float, lon: float, axis: float, z0: float) -> bool:
    """A pass: along the axis the ground rises less than OPEN_M within 2.5 km and falls 100 m or more
    within AXIS_HALF_M, both ways."""
    near, far = np.arange(250.0, 2501.0, 250.0), np.arange(250.0, AXIS_HALF_M + 1, 250.0)
    return all(_rise(dem, lat, lon, axis + e, near, z0) < OPEN_M and _rise(dem, lat, lon, axis + e, far, z0, np.nanmin) <= -100
               for e in (0, 180))


def site_geometry(dem: Dem, lat: float, lon: float, dem30: Dem30 | None = None) -> dict:
    s = np.arange(-AXIS_HALF_M, AXIS_HALF_M + 1, 250.0)
    z0 = float(np.nanmean(dem.at(*offset(lat, lon, 0, np.array([-150.0, 0.0, 150.0])))))
    best, best_mean = 0.0, 1e9
    for b in range(0, 180, 5):
        m = float(np.nanmean(dem.at(*offset(lat, lon, b, s))))
        if m < best_mean:
            best, best_mean = float(b), m
    walls = [wall_rise(dem, lat, lon, best + side, z0) for side in (90, 270)]
    wall = min(walls)
    prof = dem30.profiles(lat, lon) if dem30 else {"z": round(z0), "rise16": [0] * 16, "fetch16": [0] * 16}
    cls = classify(prof["rise16"])
    if cls["kind"] == "basin":           # the basin's own axis: outlet to head
        best = cls["outlet"] % 180
    elif wall >= WALL_PART_M and max(walls) >= WALL_M and is_saddle(dem, lat, lon, best, z0):
        cls = {"kind": "pass", "outlet": None, "head": None}
    ends = [offset(lat, lon, best + e, ENDS_M) for e in (0, 180)]
    site_flat = prof["fetch16"].count(0) < 16
    return {"v": GEOM_VERSION, "axis": best, "walls": [round(w) for w in walls], "wall": round(wall),
            "chan": "channelled" if wall >= WALL_M else "partly" if wall >= WALL_PART_M else "open",
            **cls, "z": prof["z"], "rise16": prof["rise16"], "fetch16": prof["fetch16"],
            "smooth16": [round(smooth_factor(f), 2) if site_flat else 1.0 for f in prof["fetch16"]],
            "ends": [[round(float(a), 4), round(float(o), 4)] for a, o in ends]}


# ---------------------------------------------------------------- per hour

def sampler(points: list[tuple[float, float]]):
    """Bilinear sampling of wind-grid fields at (lat, lon) points."""
    g = G.WIND
    fx = np.array([(G.merc_x(lo) - g.xmin) / g.dx - 0.5 for _, lo in points])
    fy = np.array([(g.ymax - G.merc_y(la)) / g.dy - 0.5 for la, _ in points])
    fx, fy = np.clip(fx, 0, g.nx - 1.001), np.clip(fy, 0, g.ny - 1.001)
    x0, y0 = fx.astype(int), fy.astype(int)
    ax, ay = fx - x0, fy - y0

    def f(a):
        top = a[y0, x0] * (1 - ax) + a[y0, x0 + 1] * ax
        bot = a[y0 + 1, x0] * (1 - ax) + a[y0 + 1, x0 + 1] * ax
        return top * (1 - ay) + bot * ay
    return f


def froude(u7_ms: float, t2: float, t7: float, z7: float, hgt: float, wall: float):
    """U / (N H) with N from the 2 m and 700 hPa potential temperatures; None if not stable."""
    ps = 1013.25 * (1 - 2.25577e-5 * max(hgt, 0.0)) ** 5.25588
    th_s = (t2 + 273.15) * (1000.0 / ps) ** 0.2857
    th_7 = (t7 + 273.15) * (1000.0 / 700.0) ** 0.2857
    n2 = 9.81 / ((th_s + th_7) / 2) * (th_7 - th_s) / max(z7 - hgt, 200.0)
    if n2 <= 1e-6 or wall <= 0:
        return None
    return u7_ms / (math.sqrt(n2) * wall)


UPSERT = """INSERT INTO gap(model, t, station, dp, frm, est, along, fr, dpf, frmf) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(model, t, station) DO UPDATE SET dp = excluded.dp, frm = excluded.frm, est = excluded.est,
    along = excluded.along, fr = excluded.fr, dpf = COALESCE(excluded.dpf, gap.dpf), frmf = COALESCE(excluded.frmf, gap.frmf)"""


def estimate(dp_hpa: float, k: float = GAP_K) -> float:
    """Gap-flow speed estimate, km/h, for a pressure difference (hPa) along the axis."""
    return k * math.sqrt(2 * abs(dp_hpa) * 100.0 / RHO) * 3.6


def mslp_hpa(a: np.ndarray) -> np.ndarray:
    return a / MSLP_SCALE + MSLP_OFFSET


def psfc_hpa(a: np.ndarray) -> np.ndarray:
    return a / MSLP_SCALE + PSFC_OFFSET


def to_floor(p_hpa, z_model, t2_c, z_ref):
    """Surface pressure at the model's ground reduced (or raised) hydrostatically to height z_ref."""
    dz = z_ref - np.asarray(z_model, float)
    t = np.asarray(t2_c, float) + 273.15 - LAPSE * dz / 2
    return np.asarray(p_hpa, float) * np.exp(-G0 * dz / (RD * t))


def model_fits() -> dict:
    """Per-model gap fits from the calibration: {model: {"k", "method", "ready"}}."""
    return read_json(DATA / "verify" / "calib.json", {}).get("gap", {})


def _read(kind: str, model: str, key: str, planes: int):
    g = G.WIND
    try:
        a = np.frombuffer((DATA / kind / model / f"{key}.bin").read_bytes(), "<i2").reshape(g.ny, g.nx, planes)
    except (FileNotFoundError, ValueError):
        return None
    return a[..., 0] if planes == 1 else a


def file_key(k: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "-", k.replace(":", "_"))


def sites() -> dict:
    """{key: (lat, lon, name)}: every pin and station WindNinja knows, plus every station, inside the map."""
    out = {}
    for k, v in read_json(DATA / "windninja" / "tables.json", {}).get("sites", {}).items():
        out[k] = (v["lat"], v["lon"], v.get("name", ""))
    for s in read_json(DATA / "stations.json", {}).get("stations") or []:
        out.setdefault(f"st:{s['id']}", (s["lat"], s["lng"], s.get("name", "")))
    g = G.WIND
    return {k: v for k, v in out.items() if g.xmin < G.merc_x(v[1]) < g.xmax and g.ymin < G.merc_y(v[0]) < g.ymax}


def build(manifest: dict, conn=None) -> dict:
    """Rewrite gap/sites.json and gap/site/*.json; with a verify connection, upsert station rows."""
    t0 = time.time()
    old = read_json(DATA / "gap" / "sites.json", {}).get("sites", {})
    dem, dem30, geo = None, None, {}
    for k, (lat, lon, name) in sites().items():
        o = old.get(k)
        if o and o.get("v") == GEOM_VERSION and abs(o["lat"] - lat) < 1e-4 and abs(o["lon"] - lon) < 1e-4:
            geo[k] = {**o, "name": name}
            continue
        dem, dem30 = dem or Dem(), dem30 or Dem30()
        geo[k] = {"lat": lat, "lon": lon, "name": name, **site_geometry(dem, lat, lon, dem30)}
    keys = list(geo)
    pts = []
    for k in keys:
        v = geo[k]
        pts += [(v["lat"], v["lon"]), tuple(v["ends"][0]), tuple(v["ends"][1])]
    series = {k: {} for k in keys}
    rows = []
    f = sampler(pts) if pts else None
    fits = model_fits()
    for model, mm in (manifest.get("models") or {}).items():
        fit = fits.get(model) or {}
        ready = bool(fit.get("ready"))
        k_m = float(fit.get("k") or GAP_K)
        method = fit.get("method", "floor")
        if f is None:
            break
        try:
            hgt = f(np.frombuffer((DATA / "met" / model / "hgt.bin").read_bytes(), "<i2")
                    .reshape(G.WIND.ny, G.WIND.nx).astype(float))
        except (FileNotFoundError, ValueError):
            hgt = None
        per_st = fit.get("stations_fit") or {}
        for k in keys:
            # a station uses its own fit where it has one (k and readiness); pins use the model's
            sf = per_st.get(k[3:]) if k.startswith("st:") else None
            series[k][model] = {"t": [], "dp": [], "frm": [], "est": [], "along": [], "fr": [],
                                "k": float(sf["k"]) if sf else k_m, "method": method,
                                "ready": bool(sf["ready"]) if sf else ready}
        for key in sorted(k for k in mm.get("mslp", {}) if k in mm.get("hours", {})):
            p, w = _read("mslp", model, key, 1), _read("wind", model, key, 4)
            if p is None or w is None:
                continue
            ps = f(mslp_hpa(p.astype(float)))
            u7, v7 = f(w[..., 2] / WIND_SCALE), f(w[..., 3] / WIND_SCALE)
            met = _read("met", model, key, 4)
            mt = [f(met[..., i].astype(float)) for i in range(3)] if met is not None else None
            sp = _read("psfc", model, key, 1) if key in mm.get("psfc", {}) else None
            pf = f(psfc_hpa(sp.astype(float))) if sp is not None and mt is not None and hgt is not None else None
            t = int(datetime.strptime(key, FMT).replace(tzinfo=timezone.utc).timestamp())
            for i, k in enumerate(keys):
                v, j = geo[k], 3 * i
                dp = float(ps[j + 1] - ps[j + 2])        # ends[0] lies along +axis, ends[1] along axis + 180
                frm = v["axis"] if dp > 0 else (v["axis"] + 180) % 360
                dpf = frmf = None
                if pf is not None:                       # both ends at the site's valley-floor height
                    e = [float(to_floor(pf[j + n], hgt[j + n], mt[0][j + n] / 100, v["z"])) for n in (1, 2)]
                    dpf = e[0] - e[1]
                    frmf = v["axis"] if dpf > 0 else (v["axis"] + 180) % 360
                s = series[k][model]
                use_f = s["method"] == "floor" and dpf is not None
                dpu, frmu = (abs(dpf), frmf) if use_f else (abs(dp), frm)
                ax = math.radians(v["axis"])
                along = abs(float(u7[j]) * math.sin(ax) + float(v7[j]) * math.cos(ax)) * 3.6
                fr = None
                if mt is not None and hgt is not None:
                    fr = froude(math.hypot(float(u7[j]), float(v7[j])), mt[0][j] / 100, mt[1][j] / 100,
                                float(mt[2][j]), float(hgt[j]), v["wall"])
                est = round(estimate(dpu, s["k"]), 1)
                s["t"].append(t); s["dp"].append(round(dpu, 2)); s["frm"].append(frmu)
                s["est"].append(est); s["along"].append(round(along, 1))
                s["fr"].append(None if fr is None else round(fr, 2))
                if k.startswith("st:"):
                    rows.append((model, t, k[3:], round(abs(dp), 2), frm, est, round(along, 1),
                                 None if fr is None else round(fr, 2),
                                 None if dpf is None else round(abs(dpf), 3), frmf))
    params = {"k": GAP_K, "rho": RHO, "ends_m": ENDS_M, "wall_m": WALL_M, "open_m": OPEN_M,
              "z0_smooth": Z0_SMOOTH, "z0_model": Z0_MODEL, "fetch_full_m": FETCH_FULL_M, "smooth_max": round(SMOOTH_MAX, 2)}
    write_json(DATA / "gap" / "sites.json", {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "params": params, "sites": geo})
    out = DATA / "gap" / "site"
    want = set()
    for k in keys:
        name = f"{file_key(k)}.json"
        want.add(name)
        write_json(out / name, {"site": geo[k], "params": params, "models": series[k]})
    if out.exists():
        for p in out.glob("*.json"):
            if p.name not in want:
                remove(p)
    if conn is not None and rows:
        with conn:
            conn.executemany(UPSERT, rows)
    chan = sum(1 for v in geo.values() if v["chan"] != "open")
    log.info("gap: %d sites (%d channelled or partly), %d station rows in %.1fs", len(geo), chan, len(rows), time.time() - t0)
    return {"sites": len(geo), "channelled": chan, "rows": len(rows)}


# ---------------------------------------------------------------- back-fill (0.22)

BACKFILL_UPSERT = """INSERT INTO gap(model, t, station, dp, frm, est, along, fr, dpf, frmf) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(model, t, station) DO UPDATE SET dpf = excluded.dpf, frmf = excluded.frmf,
    dp = COALESCE(gap.dp, excluded.dp), frm = COALESCE(gap.frm, excluded.frm), est = COALESCE(gap.est, excluded.est)"""


def backfill(days: float = 45, models=("hrdps", "rdps", "gdps"), step_h: int = 3, conn=None) -> dict:
    """Past surface pressure, 2 m temperature and MSLP at every station site's valley ends, from the
    ECCC mirror (~50 days of history), so k can be fitted per model now instead of after weeks of
    our own runs. Only the point values are kept (the gap table), not the grids."""
    import tempfile
    from datetime import timedelta
    from . import grib, met, verify
    from .sources import MODELS, Http, NotAvailable
    geo = {k: v for k, v in read_json(DATA / "gap" / "sites.json", {}).get("sites", {}).items() if k.startswith("st:")}
    keys = list(geo)
    pts = [tuple(p) for k in keys for p in geo[k]["ends"]]
    f = sampler(pts)
    own = conn is None
    conn = conn or verify.connect()
    http, out = Http(), {}
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    try:
        for model in models:
            m = MODELS[model]
            try:
                hgt = f(np.frombuffer(met.hgt_path(model).read_bytes(), "<i2").reshape(G.WIND.ny, G.WIND.nx).astype(float))
            except (FileNotFoundError, ValueError):
                log.warning("gap backfill %s: no model ground height", model)
                continue
            have = {r[0] for r in conn.execute("SELECT DISTINCT t FROM gap WHERE model = ? AND dpf IS NOT NULL", (model,))}
            n = 0
            run = (now - timedelta(days=days)).replace(hour=0)
            while run < now - timedelta(hours=12):
                for lead in range(0, 12, step_h):
                    valid = run + timedelta(hours=lead)
                    t = int(valid.timestamp())
                    if t in have:
                        continue
                    try:
                        with tempfile.TemporaryDirectory() as tmp:
                            from pathlib import Path
                            tp = Path(tmp)
                            ps = f(grib.warp(str(m.fetch_psfc(http, run, lead, tp)))[0])
                            t2 = grib.warp(str(m.fetch_t2(http, run, lead, tp)))[0]
                            t2 = f(t2 - 273.15 if float(np.nanmedian(t2)) > 150 else t2)
                            ms = f(grib.warp(str(m.fetch_mslp(http, run, lead, tp)))[0])
                    except (NotAvailable, ValueError, RuntimeError) as e:
                        log.info("gap backfill %s %s +%d: %s", model, run.strftime(FMT), lead, e)
                        continue
                    ps = ps / 100 if float(np.nanmedian(ps)) > 2000 else ps
                    ms = ms / 100 if float(np.nanmedian(ms)) > 2000 else ms
                    rows = []
                    for i, k in enumerate(keys):
                        v, j = geo[k], 2 * i
                        e = [float(to_floor(ps[j + q], hgt[j + q], t2[j + q], v["z"])) for q in (0, 1)]
                        dpf, dp = e[0] - e[1], float(ms[j] - ms[j + 1])
                        frmf = v["axis"] if dpf > 0 else (v["axis"] + 180) % 360
                        frm = v["axis"] if dp > 0 else (v["axis"] + 180) % 360
                        rows.append((model, t, k[3:], round(abs(dp), 2), frm, round(estimate(dp), 1), None, None,
                                     round(abs(dpf), 3), frmf))
                    with conn:
                        conn.executemany(BACKFILL_UPSERT, rows)
                    n += 1
                run += timedelta(hours=12)
            out[model] = n
            log.info("gap backfill %s: %d hours", model, n)
    finally:
        if own:
            conn.close()
    return out
