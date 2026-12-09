# Scaling slope-wind: western Canada, Switzerland, the world

December 2026. Written after 0.27, prompted by a contact doing similar work in Switzerland.
Numbers marked *measured* come from cube; AWS prices are rough list prices from memory and
should be checked before any decision.

## What it costs today (measured)

Area: 50.45–53.0°N, 118.75–114.6°W, about 80,000 km² (Revelstoke – Jasper – Kananaskis).

| Piece | Size / load |
|---|---|
| Terrain (NRCan MRDEM 30 m, three levels: 30/90/270 m) | ~1 GB on disk, 722 tiles at 30 m |
| Model data kept (7 days: wind, met, cloud, gust, pressure, snow, point series) | ~0.9 GB |
| Verification archive (verify.sqlite) | ~180 MB |
| Downloads | ~6 GB/day (HRDPS 2 runs/day, RRFS, RDPS, GDPS, ECMWF) |
| Ingest pass | seconds when nothing is new; a new run is mostly download + warp; peak memory ~140 MB |
| WindNinja | ~20–25 s per pin/station (16 directions), once per site |
| Server | cube: Ryzen 5 PRO 4650G (6 cores/12 threads), 13 GB RAM, 1.5 TB free disk |
| Per-hour wind grid the browser loads | 162 KB raw / 115 KB gzipped, *the whole area in one file* (tiled since 0.28, see below) |
| User traffic | through the Cloudflare tunnel: no egress cost |

The model grid is one 2 km Web Mercator grid of 143 × 142 cells. Terrain is already tiled;
since 0.28 so are the per-hour wind and snow grids the map draws (64-cell tiles plus a 4× overview);
the point series are still per 8 × 8 block, which already scales.

## What grows with area, and what doesn't

- **Downloads: almost flat.** ECCC publishes one field per file for the whole continental
  domain, RRFS and ECMWF are read by byte range of full-domain fields, and the ingest already
  downloads those whole fields and crops them. A bigger area inside the same models costs about
  the same bandwidth.
- **Warping and storage of model grids: linear in area, but tiny.** 20× the area is ~400,000
  cells at 2 km, still small to compute; ~20 GB kept for 7 days.
- **Terrain: linear in area, one-off build.** ~12–13 MB per 1,000 km² at 30 m with three
  levels. The build already works tile by tile from a cloud-optimised DEM, so memory stays flat.
- **WindNinja, verification, calibration: per pin/station, not per area.**
- **Browser download per hour of wind: was linear in area; tiled in 0.28 (done).** The browser
  fetched the whole per-hour wind grid; at 20× the area that would be ~2.3 MB per model-hour
  (gzipped). Now it loads the 64 × 64-cell tiles under the view plus a one-tile margin (~25 KB gz
  each, at most 16, so ≤ ~400 KB per model-hour), or the overview (4 × 4 box mean, ~8 KB today,
  ~250 KB for BC + Alberta) when zoomed out further. Snow transport is tiled the same way.

## Western Canada (BC + Alberta, ~1.6 million km², ~20×)

Steady-state load on cube: fine. Downloads stay ~6 GB/day; terrain ~20 GB (built once,
probably several hours of CPU, the same streaming MRDEM, which covers all of Canada); model data
~20 GB; ingest a few times longer per new run but still minutes, not hours.

Real work needed (engineering, not hardware):
1. ~~**Tile the wind grid**~~ so the browser only loads what's on screen: done in 0.28 (wind and
   snow; the point series were already per block).
2. **Regions instead of one fixed box** (manifest, grid definition, map bounds, terrain meta).
3. **Stations:** Avalanche Canada, ECCC and GeoMet partners already cover BC and Alberta; more
   stations means more verification rows, which is trivial.
4. **Archive (Open-Meteo):** one request per batch of stations; more stations, more requests;
   check their fair-use limits.
5. Optional: restrict 30 m terrain to mountain areas only (most of the value, a fraction of the
   size), with 90 m on the plains.

## Switzerland (~41,000 km²: about half of today's area)

Small, very well served by open data, and a natural second region:
- **Models:** MeteoSwiss ICON-CH1 (1 km) and ICON-CH2 (2 km) are open data; DWD ICON-D2
  (2.2 km), Météo-France AROME and ECMWF also cover it. Better resolution than anything here.
- **Terrain:** swisstopo swissALTI3D (0.5–2 m) and DHM25 are open; a 10 m version would be
  more useful than 30 m in Alpine terrain (9× the storage per km², still a few GB).
- **Stations:** SwissMetNet (MeteoSwiss) and IMIS (SLF avalanche stations) are dense and open.
  Verification would be far better than in the Rockies.
- **Work:** new model readers (ICON's unstructured grid needs regridding), a station reader, a
  region. The person working on this in Switzerland likely has most of these pieces already.

## The whole world

Not on cube, and not with this design.
- **Models:** only the global models (ECMWF IFS, GFS, ICON global) cover everywhere at 9–25 km;
  the useful high-resolution models are national (HRRR/RRFS, HRDPS, ICON-D2/CH, AROME, UKV,
  MetCoOp, JMA MSM, ACCESS …) and each needs its own reader.
- **Terrain:** Copernicus GLO-30 (free, global). Mountains only ~0.5 TB; all land ~2 TB.
- **Design:** a single grid per model doesn't scale. You'd need tiled model data at several zoom
  levels and on-request point forecasts.
- **Licensing:** Open-Meteo's archive is free for non-commercial use only; Esri imagery at scale
  needs an account. ECMWF open data (CC BY 4.0) and NOAA data are fine.
- **Verification:** global station data (SYNOP/METAR) is sparse in the mountains; good
  verification would stay regional.

## How much fits on cube

Western Canada plus a few more mountain regions (Alps, Pacific Northwest, US Rockies)
looks feasible. Disk (1.5 TB free) and CPU are comfortable. The limits come in this order:
1. Home upload bandwidth for serving users (Cloudflare caches the static tiles, which helps).
2. 13 GB RAM shared with everything else on cube.
3. More model downloads per added region (each new national model adds a few GB/day).

## AWS, per month (rough)

| Setup | Compute | Storage | Total before user traffic |
|---|---|---|---|
| Today's area or western Canada | one 2 vCPU / 8 GB Graviton instance, ~$60 (savings plan −30–40%) | EBS ~$10, S3 ~$1–5 | **$70–120** |
| + Switzerland | same instance | a little more | **$100–150** |
| World | spot workers ~$200 | 2–4 TB S3 $50–100; one-off terrain build $100–300 | **$400–800** |

Inbound downloads are free on AWS.

**User traffic is the big unknown.** A session pulls roughly 10–50 MB of tiles. CloudFront's
first 1 TB/month is free, then ~$0.085/GB, so 10,000 active users is roughly $700/month.
Today that traffic is free through the Cloudflare tunnel.

**Cheaper alternatives:**
- Keep serving files through Cloudflare (R2 storage has no egress fees, ~$0.015/GB-month),
  wherever the processing runs.
- A dedicated server (e.g. Hetzner, around €50/month) beats AWS on cost for the processing.
