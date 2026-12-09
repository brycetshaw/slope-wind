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
- **Terrain: linear in land area, one-off build.** BC + Alberta measured 23 GB (5.5 GB of it the
  gzipped 30 m tiles, 10.7 GB their raw copies); all-no-data tiles (sea, US, Alaska) aren't written.
  The build works tile by tile from a cloud-optimised DEM; peak RSS 1.2 GB (GDAL warps).
- **WindNinja, verification, calibration: per pin/station, not per area.**
- **Browser download per hour of wind: was linear in area; tiled in 0.28 (done).** The browser
  fetched the whole per-hour wind grid; at 20× the area that would be ~2.3 MB per model-hour
  (gzipped). Now it loads the 64 × 64-cell tiles under the view plus a one-tile margin (~25 KB gz
  each, at most 16, so ≤ ~400 KB per model-hour), or the overview (4 × 4 box mean, ~8 KB today,
  ~250 KB for BC + Alberta) when zoomed out further. Snow transport is tiled the same way.

## Western Canada (BC + Alberta, ~1.6 million km², ~20×)

Steady-state load on cube: fine (measured below). Downloads stay ~6 GB/day; terrain 23 GB (built
once in 16 min from the streaming MRDEM, which covers all of Canada); model data ~23 GB for 3 days,
~50 GB for 7; a cold pass 2 h 38 min, a new run minutes.

Real work needed (engineering, not hardware):
1. ~~**Tile the wind grid**~~ so the browser only loads what's on screen: done in 0.28 (wind and
   snow; the point series were already per block).
2. ~~**One box sized for the area**~~ (grid, terrain pyramid, map bounds from the manifest): done in
   0.29 for one large box; several separate regions would still need work (manifest, grids).
3. **Stations:** Avalanche Canada, ECCC and GeoMet partners already cover BC and Alberta (404
   stations measured); more stations means more verification rows, which is trivial.
4. ~~**Archive (Open-Meteo):**~~ batches of 100 stations per request since 0.29 (one URL with 404
   positions got HTTP 414). ~16 requests per daily top-up; well inside their fair use.
5. Optional: restrict 30 m terrain to mountain areas only (most of the value, a fraction of the
   size), with 90 m on the plains.

## BC + Alberta dry run (0.29, measured 2026-12-09)

`-139.1, 48.3, -110.0, 60.0`: wind grid 949 × 657 (31× today), terrain 63,240 × 43,785 px. Ingest image
of the 0.29 branch, run on cube in `/mnt/user/appdata/slope-wind/wc-probe` with the live model settings
and the live container's limits (2 CPUs, 2 GB); the terrain build ran at the same time.

| Stage | Time | Notes |
|---|---|---|
| Stations (404: avcan 144, ECCC 148, GeoMet 113, winds.mobi 4) | 2 min | 166 requests; `stations.json` 2.6 MB, 364 KB gz (was ~70 KB) |
| Cold ingest pass, 72 h lookback, all models | 2 h 38 min | 4.9 GB, 4,375 requests, peak RSS 610 MB |
| – HRDPS 97 h / RRFS 31 h / RDPS 45 h / GDPS 57 h / ECMWF 49 h | 30 / 16 / 8 / 14 / 34 min | download + warp; 2.2 / 1.0 / 0.3 / 1.0 / 0.3 GB. HRDPS fills 0.83 % of cells (open Pacific) |
| Series, 4 kinds, HRDPS 97 h | ~4.5 min | before the gzip change |
| Snow transport, HRDPS 97 h | 12 min (cold, gzip -9) | 25 s of it is the banded computation (RSS 93 MB); the rest was gzip -9 of ~10 MB hours (3.8 s each; level 6: 0.4 s, same size). 0.29 writes level 6 |
| Gap flow, 401 sites | 27 s | new site geometry included |
| Next pass (one new run of HRDPS, RRFS, RDPS, GDPS; 0.29 image) | 61 min | 2.9 GB, 2,181 requests, peak RSS 664 MB. HRDPS 15 min (49 leads), RRFS 12, RDPS 5, GDPS 11; series of 4 kinds ~2–4 min per model; snow 1 min 48 s for HRDPS's 109 hours (49 rewritten); stations 2 min, gap 22 s, calibration 12 s |
| Terrain build | 16 min | 90 m / 270 m DEM warps 1.5 min; 30 m tiles 13 min (8,166 of 10,664 have data); 43 min with gzip -9. Peak RSS 1.2 GB |

Disk after the cold pass (3 days of history): 46 GB in all.

| Folder | Size | Folder | Size |
|---|---|---|---|
| terrain | 23 GB | snow | 8.1 GB |
| series | 6.2 GB | wind | 4.7 GB |
| met | 2.0 GB | cloud | 1.5 GB |
| psfc / mslp / gust | 0.6 / 0.5 / 0.5 GB | state, verify, gap | 33 MB |

With the full 7 days the model folders roughly double (~50 GB). Terrain per level (files, on disk incl.
the raw `.bin` next to each `.gz`; gz bytes): 2430 m 1 tile, 1.1 MB gz; 810 m 18, 9.7 MB; 270 m 116,
83 MB; 90 m 959, 0.70 GB; 30 m 8,166, 5.5 GB gz (16 GB with the raw copies); the `dem*.tif` 5.1 GB.
Two easy savings, not done: the browser never reads the raw `.bin` of terrain tiles or the `.bin.gz`
of the whole-grid hourly files (nginx already has `gunzip on`, so `gzip_static always` would let the
terrain keep only `.gz`: −10.7 GB), and the snow/wind whole-grid `.gz` copies (~40 % of snow and wind).

What a browser downloads (encoded bytes, empty cache, RRFS, including the 24 h prefetch of the shown
model; base map tiles not counted, ~1–1.5 MB):

| View | Terrain | Wind | Total |
|---|---|---|---|
| All of BC + Alberta, desktop (zoom 4.6) | 1.1 MB (2430 m root) | 4.0 MB (16 overview hours, 252 KB each) | 6.0 MB |
| Vancouver North Shore – Whistler, zoom 10 | 6.6 MB | 2.2 MB | 9.6 MB |
| Rogers Pass, zoom 10 | 9.6 MB | 2.3 MB | 12.6 MB |
| Banff, zoom 10 | 7.8 MB | 2.3 MB | 10.8 MB (live today: 7.8 + 2.3) |
| Phone, default view (Rockies, zoom ~5.8) | 3.1 MB (2430 + 810 m) | 7.3 MB (~20 tiles × 16 h) | 11 MB |
| Phone, Rogers Pass zoom 8 | 4.1 MB | 2.3 MB | 7.3 MB |

Pins on top of these: 0.30.0 also loaded the 30 m terrain tile under every pin (17 tiles, 13.2 MB) and
the weather series of every pin (78 requests, 0.7 MB) on every visit. Since 0.30.1 pins sample the
terrain the view already has and read weather only for the pins drawn (0.1–0.35 MB).

The map at zoom 10 looks the same as the live site (Banff compared side by side); the sea, the US and
Alaska are see-through. Prefetching the next hours loads only the tiles in view (0.29; the margin
made it 4× more at zoom 10).

**WindNinja** (separate container, 2 CPUs, its own loop, never blocks the ingest): ~25 s per site
(median of the 102 live tables), one site at a time, no cap, tables written after each site. ~330 new
stations ≈ 2.3 h once, after which only new pins and moved stations run. Stations within 6 km of the
sea or the US/Alaska border get a DEM clip with no-data in it; WindNinja may fail on those (logged and
retried each pass) or give odd tables: worth a check (or filling the clip's no-data with 0 m) at the cutover.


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
