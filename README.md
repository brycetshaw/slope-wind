# slope-wind

v1 of the slope-wind map: whether the wind blows **up** (green), **across** (red) or **down** (blue) each
slope, and how hard, hour by hour, for kite skiing and wind loading. Area: 50.45–53.0°N,
118.75–114.6°W (Revelstoke and the Monashees, Golden, Jasper, Banff, Kananaskis).
Plan: "Slope-Wind Map & Backcountry Maps — Implementation Plan" (Claude Doc).

```
upslope = -(u·dₑ + v·dₙ) × 3.6  km/h
```
`(u, v)` is true-north model wind, `(dₑ, dₙ)` the 30 m downslope unit vector.
Cross-slope mode shows `cross = −u·dₙ + v·dₑ` (+ = from your left as you face uphill).
In the up/down view the hue is only the angle between the wind and straight upslope (green 0°, through
yellow and orange to red 90°, through magenta to blue 180°; left and right look the same) and flat ground
(< 4°) is the 0° green. Strength is the total wind speed: nearly transparent below the kite filter's minimum,
then more solid and darker up to "Full colour at". `web/src/lib/slopecolor.ts` is the one definition, for the
shader, the arrows, the text and the legend. The kite filter (default wind 15–70 km/h, slope 5–25°, ≤ 60° off
straight upslope) washes out in pale grey whatever else has enough wind. It also passes slopes shallow enough to
kite upwind: up to 15° against 25 km/h blowing down the slope, less in more wind, only flats at the maximum,
and up to the maximum slope (25°) as that wind drops to nothing. So up-slope and cross winds pass on any slope up
to 25°, and at the defaults the 5° minimum and the 60° limit exclude nothing (`web/src/lib/upwind.ts`, a curve
fitted to two points; 0° in the panel or `updeg=0` turns it off).

## Layout

```
ingest/   Python + GDAL (osgeo/gdal image). Downloads, trims, rotates, archives.
web/      Vite + React + TypeScript + MapLibre GL JS. The browser's GPU does the per-pixel maths.
```

The server only stores small grids; the browser combines them:

| file | what |
|---|---|
| `terrain/{270,90,30}/{c}_{r}.bin` | 5 delta-coded uint8 planes: downslope e/n, slope, hillshade, elevation. A pyramid: 270 m overview (one tile), 90 m tiles from zoom 9, 30 m 512 px tiles from zoom 11; the browser loads only what's in view. Built tile by tile with a 1-pixel halo (seamless, small memory). Larger areas get coarser levels on top (0.29, see Large areas) |
| `wind/{model}/{YYYYMMDDHH}.bin` | int16 `[ny][nx][u10,v10,u700,v700]`, 0.01 m/s, 2 km grid (143×142), ~160 KB raw. Read by the server (snow, gap, verify, series) |
| `wind/{model}/{YYYYMMDDHH}/{tx}_{ty}.bin`, `…/o.bin` | what the browser loads (0.28): the same hour in 64×64-cell tiles (edge tiles hold only the real cells) and an overview, the 4×4 box mean (~8 KB gz) |
| `snow/{model}/{YYYYMMDDHH}.bin` + tiles | snow transport, int16 `[ny][nx][8]`, same tile layout (see Snow transport) |
| `series/{model}/{bx}_{by}.bin` | the same for 8×8-cell blocks, every hour: one fetch per model for a point chart |
| `manifest.json` | grid, terrain meta, tile layout (`tiles`: size, cols, rows, ov, ovnx, ovny), and for every model/hour the run + lead it came from |

### Series files and manifest change together

The browser drops a model whose series files hold another number of hours than the manifest says. So the
ingest never rewrites them in place. `ingest.publish` builds a model's whole new series directory and the
manifest in `state/publish/build` (after minutes of series and snow work), renames that to `next`, which is
the commit, and then puts it live: two directory renames and two file renames (`finish_publish`). A pass
killed before the commit has changed nothing; one killed after it is completed at the next start, unless
the live manifest is newer by then (an older image ran in between): then it is dropped. Replaced
directories move to `state/publish/old-*`; what can't be deleted at once (on shfs, while a file in it is
open) goes on a later pass. A model whose build fails stays as it was, and its hours are fetched again next
pass. Dropping an old hour means rebuilding the whole model (nearly every snow hour changes with it), so
hours older than `SW_HISTORY_DAYS` go when new data rebuilds the model anyway, or once one is more than 6 h
too old (`PRUNE_LATE_H`). Their files are deleted after the manifest that drops them is out. A missing or damaged `manifest.json` is read from `manifest.json.gz`. While it builds, a model's
series take their space twice (HRDPS at BC + Alberta: about 4.5 GB), one model at a time. Only one pass
runs at a time (`state/ingest.lock`): a manual `once` during the loop's pass stops with an error.

A wind or weather hour whose hourly file is missing or damaged (the wrong size) is -32768 in every plane of
the series files, cells past the grid's edge included: no data, never calm, 0 °C and dry. No stored value can
be that (both clip at -32767). Cloud and gust series use -1.

### Tiled hourly grids (0.28)

So the area can grow (~30× for BC + Alberta) without every phone downloading all of it every hour,
the browser loads only the wind and snow tiles under the map view plus a one-tile margin
(`web/src/lib/tiles.ts`, `frames.ts`; re-evaluated 250 ms after the map stops), and the overview
when more than 24 tiles are in view (0.29; the margin isn't counted, and is dropped when it would make
more than 36). The overview's grid starts at the grid's north-west corner
and is `ovnx·4` cells wide, so when nx or ny isn't a multiple of 4 it reaches a little past the
grid's edge and every full box sits exactly over its cells. The tiles are put into a full-size wind
texture (`texSubImage2D`) with a mask: cells not loaded draw transparent, never as calm. The point
view and the snow class at a point read full-resolution tiles,
loaded on demand. Prefetching the next hours fetches only the view's tiles. Today's area is 3×3
tiles, so it always draws at full resolution, pixel for pixel as before (checked on cube against
the live site). Per model-hour a full view costs about the same as the old single file (~118 KB gz
in 9 tiles vs ~120 KB); a phone view in a corner needs 4 tiles (~100 KB); the overview ~8 KB. At BC + Alberta size a
view needs at most 24 tiles plus margin where the whole grid would be ~3.5 MB.
The ingest writes tiles next to every full file (`ingest/slopewind/tiles.py`), prunes them with the
hours, and on the first pass after an upgrade tiles every stored hour from the full files (about
80 s on cube for 7 days); `python -m slopewind selftest` checks that the tiles reassemble exactly
and the overview is the box mean. Without `tiles` in the manifest the browser loads the full files.

Both grids are EPSG:3857 over the same rectangle, so terrain and wind share texture
coordinates. Gradients are computed on the mercator grid with the per-row ground
scale `res·cos φ` (conformal, so north is up everywhere).

## Large areas (0.29): ready for BC + Alberta

The area is the env bbox (`SW_WEST/SOUTH/EAST/NORTH`, `ingest/slopewind/grid.py`); the defaults are
today's area and nothing about it changes. Set to `-139.1, 48.3, -110.0, 60.0` (BC + Alberta) the wind
grid is 949 × 657 cells and the terrain 63,240 × 43,785 px. What 0.29 changed for that:

- **Model domains that stop short.** HRDPS's continental grid misses the open Pacific south-west of
  Haida Gwaii (0.83 % of BC + Alberta). `grib.warp` (every model field goes through it) fills up to
  3 % of missing cells from the nearest real values (`SW_MAX_FILL`) and logs the share once per grid;
  more is still an error.
- **Memory.** `series.rebuild` reads each hour's file one band of 8 rows at a time (`store.read_rows`)
  and `snow.build` works in bands of 32 rows, staging each hour on disk (`snow/{model}/.stage`), so
  neither holds all hours of the whole grid (~1–2 GB per model at BC + Alberta size). Output is byte
  for byte the same (selftest, and checked on a copy of the live HRDPS data: series 114 → 52 MB peak).
  The GDPS ground height from our DEM treats no-data (sea, US, Alaska) as sea level.
- **Terrain pyramid by size** (`terrain.levels()`): the root level is the finest of 270, 810, 2430 m
  whose single tile is at most 1,280 px a side, each finer level starts at the zoom where a screen
  pixel covers about two of its pixels. Today: 270 (root), 90 from zoom 9, 30 from 11, as before.
  BC + Alberta: 2430 (root, 780 × 540 px), 810 from 5, 270 from 7, 90 from 9, 30 from 11. The 810 and
  2430 m DEMs average the 270 m one. MRDEM is Canada only: tiles with no data aren't written and the
  level's `have` bitmap (base64, only when some are missing) tells the browser which exist, so it never
  requests them. MRDEM stores some coastal sea as ~0 m in rectangular patches, so |z| ≤ 0.15 m counts as
  no data too (`SEA_M`). No-data pixels are encoded de = dn = 0 (impossible for a real unit vector) and the
  shader discards them (next to them it samples the nearest pixel instead of blending with the mark).
- **Wind units (0.49).** Everything inside the app is km/h; `web/src/lib/units.ts` converts and labels every shown
  speed. URL `u=kt` or `u=ms` picks knots or m/s (km/h is the default and is left out of the URL). The kite-filter
  inputs show and accept the chosen unit but store km/h to two decimals. Cached text (fit descriptions, why a
  reading was refused) carries raw km/h markers that `renderUnits()` turns into the unit where it is shown.
- **Browser.** The map opens on today's area (Rogers Pass – Banff – Canmore) unless the URL has a view;
  it may pan over the data plus a quarter of its size (never less than the pin area), and a ⤢ button
  fits the whole area. The wind overview is used above 24 tiles *in view* (was 16 counting the margin,
  so a phone switched to it around zoom 8), and prefetching the next hours loads only the tiles in
  view, not the margin. Station markers: only those in view, none below zoom 6,
  thinned to one per 30 px (stations reporting at the selected time first); the Stations tab lists the
  nearest 50 with "Show all". Pins (0.30.1) the same way: only those in view, glyphs thinned to one per
  50 px, cards (name, wind, slope, weather) from zoom 8 and only where they don't overlap another card or
  glyph (hover shows it). A pin's terrain is always the 30 m the point view shows, at any zoom: the ingest writes
  each pin's 30 m terrain (read from the same encoded tile pixel) to `data/pinterrain.json` with the terrain's
  version (`built` in the terrain's meta); the browser keeps it in localStorage (`sw.pinterrain`, by coordinates
  and version, pins that are gone dropped), else reads the file, else that pin's own 30 m tile (a pin just added,
  or a server without the file; only for pins in the list or drawn). While unknown the list shows "…" and the
  card and arrow wait (0.30.0 loaded the 30 m tile under every pin, ~13 MB a visit; sampling the map's level
  showed sloped pins as flat ground when zoomed out). Pin weather is read only for the pins drawn (or all of them with the list open). A coarse tile's "holes" (finer tiles drawn over it) leave out tiles
  inside another hole, so a five-level pyramid stays within the shader's 48.
- **Archive.** Open-Meteo answers 414 to a URL with ~400 positions: requests go in batches of 100 stations.
  It also counts every position against its per-minute limit, so the fourth model got 429: on a 429 the
  ingest now waits (`Retry-After`, else 60 s) before retrying.
- **Pins** accept `PINS_BOUNDS="w,s,e,n"`.
- **gzip level 6** instead of 9 for every written file: within 0.5 % of the size, 4–9× faster (a 10 MB
  BC + Alberta snow hour took 3.8 s at level 9).

Measured on cube (dry run 2026-12-09, `wc-probe`, 2 CPUs / 2 GB like the live container; numbers in
`docs/SCALING.md`): a cold full pass 2 h 38 min (4.9 GB download, peak RSS 610 MB), the next pass with one new run of
four models 61 min (2.9 GB, peak RSS 664 MB); terrain build 16 min
(23 GB on disk); model data ~23 GB for 3 days of history.

## Models (confirmed by the spike, 2026-12-06)

| model | source | grid | steps | notes |
|---|---|---|---|---|
| HRDPS | ECCC Datamart `/{date}/WXO-DD/model_hrdps/continental/2.5km/` (hpfx mirror keeps ~50 days) | rotated lat-lon, **grid-relative winds** | hourly to 48 h, 00/06/12/18Z | ~5.6 MB/hour |
| RRFS | NOMADS `rrfs.{date}/{HH}/`: `2dfld_awipsubset.3km` (10 m), `prslev.13km` (700 mb), `.idx` byte ranges | rotated lat-lon, **grid-relative** (up to 3.9° here) | 3-hourly to 72 h | ~26 MB/hour; NOMADS needs HTTP/1.1 |
| GDPS | ECCC Datamart `model_gdps/15km/`, `WindU`/`WindV` | lat-lon, earth-relative | 3-hourly to 7 days | ~5.6 MB/step |
| RDPS (v2) | ECCC Datamart `model_rdps/10km/`, `WindU`/`WindV` (`AGL-10m`, `IsbL-0700`) | rotated lat-lon, grid-relative | 3-hourly to 84 h (00/12Z) | ~6 MB/step; ground height from lead 0 |
| ECMWF IFS (v2) | `storage.googleapis.com/ecmwf-open-data/{date}/{HH}z/ifs/0p25/oper/`, ECMWF's mirror at Google (`SW_ECMWF_MIRROR`), else the same path at `data.ecmwf.int/forecasts` (`SW_ECMWF`), JSON-lines `.index` byte ranges | 0.25° lat-lon, earth-relative | 3-hourly to 144 h, then 6-hourly to 360 h (15 days; 00/12Z) | ~6.6 MB/step, ~560 MB a run (85 steps); CCSDS-packed, repacked with ecCodes `grib_set` (this GDAL has no libaec); CC BY 4.0, credited in the panel |
| ECMWF AIFS (AI model; off unless `SW_MODELS` names `aifs`) | as the IFS, under `aifs-single/0p25/oper/` | 0.25° lat-lon, earth-relative | 6-hourly to 264 h (11 days; 00/12Z; published to 360 h) | ~6.1 MB/step, ~275 MB a run (45 steps; from 21 measured); **no gust** (unknown, not calm); precipitation in mm where the IFS has metres; CCSDS as the IFS; low/mid/high cloud too; CC BY 4.0 |
| NOAA GFS (off unless `SW_MODELS` names `gfs`) | `noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.{date}/{HH}/atmos/gfs.t{HH}z.pgrb2.0p25.f{hhh}`, the AWS mirror (`SW_GFS`), `.idx` byte ranges | 0.25° lat-lon, earth-relative | 3-hourly to 120 h, then 6-hourly to 264 h (11 days; 00/12Z; published to 384 h) | ~9.8 MB/step, ~635 MB a run (65 steps; from a full run of 85, 830 MB, measured); instantaneous surface gust; precipitation since the last multiple of 6 h; total cloud only (its layers would add ~2.3 MB/step); public domain |
| HRDPS West 1 km | not on the public Datamart | | | not in v1 |

The wind-direction trap: the ingest reads the GRIB2 section 3 component flag and, if
winds are grid-relative, rotates each cell by the true bearing of the source grid's
x axis. `python -m slopewind check` compares HRDPS's rotated 10 m wind with HRDPS's own
direction field: median error 0.12° (0.36° unrotated, since HRDPS turns ≤ 1° here).

Each valid hour keeps the newest run that covers it, so past hours come from each
run's first leads and the archive builds itself. Only complete runs are ingested.
Temporal gaps (RRFS/GDPS are 3-hourly) are interpolated in the browser, up to 6 h.

## Measured (local, Apple silicon, Docker)

- Terrain build: ~70 s, mostly reading the MRDEM COG over HTTP (BC + Alberta: see Large areas).
- HRDPS full run (49 h): ~6 min, 295 MB download. RRFS: ~26 MB/hour. GDPS: ~5.4 MB/step.
- Peak RSS ~450 MB. Steady-state download ≈ 3 GB/day at the default cycles.

## Commands

```bash
docker build -t sw-ingest ingest
docker run --rm -v $PWD/data:/data sw-ingest python3 -m slopewind selftest   # all offline checks (also run by the image build)
docker run --rm -v $PWD/data:/data sw-ingest python3 -m slopewind probe      # what runs exist
docker run --rm -v $PWD/data:/data sw-ingest python3 -m slopewind terrain
docker run --rm -v $PWD/data:/data sw-ingest python3 -m slopewind check      # rotation vs HRDPS WDIR
docker run --rm -v $PWD/data:/data sw-ingest python3 -m slopewind once --models hrdps --max-hours 6
docker run --rm -v $PWD/data:/data sw-ingest python3 -m slopewind backfill --days 35  # obs + model archive
docker run --rm -v $PWD/data:/data sw-ingest python3 -m slopewind calib       # fit + print calibration
cd web && npm ci && SW_DATA_DIR=$PWD/../data npm run dev
cd web && SW_PROXY=https://wind.skeenahub.ca npm run dev   # dev against the live site's data (read-only use)
cd web && npm run typecheck && npm test                    # also run by the web Dockerfile
```

Without Docker or GDAL, most of the ingest checks run with numpy alone:

```bash
python3 -m venv .venv && .venv/bin/pip install numpy
cd ingest && ../.venv/bin/python -m slopewind selftest --no-gdal   # names what it skips; CI runs it too
```

The checks are the modules in `ingest/slopewind/tests/`, found by name and run side by side: a new one
needs only a `selfcheck()` returning `(name, passed)` pairs (see that folder's `__init__.py`).

Settings are env vars (`SW_*`, see `ingest/slopewind/sources.py` and `ingest.py`).

## Deploy

Push to `main` builds `:latest`; tag `vX.Y.Z` builds `:X.Y.Z`. The homelab repo's
`stacks/slope-wind` pins the version (Renovate bumps it) and Komodo deploys it.

## Map extras

- Newest data: the app looks for a new forecast and new station readings every 10 minutes, and when
  the page comes back into view after more than 5. ↻ in the time bar looks at once and says whether
  there was a newer run or reading, and how old the newest are (`web/src/lib/refresh.ts`; the files'
  own `updated` stamps change on every ingest pass, so they don't count). Newer means a later
  model run or station reading than was on screen; with nothing on screen yet, nothing is. It keeps the map, the time and the open
  spot. It does not start an ingest pass: that runs on its own schedule.
- Heading indicator: when the map is rotated or tilted (bearing off north, pitch of 5° or more),
  a pill at the top shows a compass needle, "Looking S (180°)" and "= the view a N wind blows along".
  Tap it to reset north-up and flat. It replaces MapLibre's built-in compass (the zoom buttons
  stay); right-drag or ctrl-drag, or a two-finger twist, still rotate the map. The point view
  repeats the heading in a line.
- Weather stations: observed wind (average–gust, direction) from the stations on
  [avalanche.ca/weather/stations](https://avalanche.ca/weather/stations) (Parks Canada,
  BC MoTI, Kananaskis Country), 45 in the area. The ingest fetches the last 7 days every
  30 min into `data/stations.json` (~40 KB gz). Square markers = measured; clicking one opens
  the station view (below). The endpoint
  (`weather.prod.avalanche.ca/stations`) is the one their map uses, not a documented API,
  so requests are kept light (one pass per 30 min, 0.5 s apart).
  Plus Environment Canada's own automatic stations (Banff CS, Nakiska Ridgetop, Yoho Park,
  Bow Valley, Golden, Revelstoke, Jasper, …; 10 in the area), hourly records from the
  MSC GeoMet API (`api.weather.gc.ca/collections/swob-realtime`), one request per pass.
  If either source fails, its stations from the last good pass are kept.
  Each station also carries what it measured of precipitation: `pcp` (mm in the hour ending at t,
  on the hour only), `swe` (snow pillow, mm of water; Avalanche Canada's Sunshine only) and
  `rain_only: true` on gauges that read rainfall only and under-read snow (Parks Canada and
  BC Wildfire partner feeds). Missing is null, small negatives are gauge noise and kept, values the
  provider flags suppressed (SWOB qa -10) are null. Partner stations with no wind sensor are in
  `no_wind`, never in `stations`, so nothing in the wind fits or scores sees them; the web adds
  them to its map and Stations tab (`loadStations`). A marker without a wind reading shows the temperature.
  A reading 3 h old or more at the selected time is grey, with its age beside it, in the marker's label, the
  Stations tab and the station view's latest values (`oldReading` in `web/src/lib/stations.ts`); ahead of now
  the age is counted from now. A snow depth below 0 shows as 0.
- Station view: only what the station reported over the 7 days kept, with nothing from the models
  loaded or computed. The header gives the selected row's time and how long ago it was (or "No reading at <t>" with the last report); the Stations tab says "Values for <time> · N ago" for a past or current time. Per-day new-snow bars (cm, local days, today so far) sit under the depth chart, which keeps its line plot. Latest reading and its age, what the station doesn't report, measured
  precipitation, snow-depth "Net change" and "New snow" over 24/48/72 h and 7 days with the hours of readings each
  total rests on ("incomplete" when more than 1 hour in 10 is missing), charts with gaps hatched, and
  every row in a table, newest first. Negative hourly amounts count in the sums. Rain-only gauges are
  labelled. Windows end at the newest reading if it is under 3 h old
  (the view says when), else now. "New snow" adds up the rises in the depth (wild readings dropped, smoothed, a rise counting only when over 1.5 cm above the lowest depth since; blank for a sensor jump or under 80% of the expected readings), so snow that has settled still counts. "Net change" compares the median of the three readings nearest each
  end (all within an hour on faster feeds; up to 9 h away where hours are missing), as depth sensors throw single wild values; the table shows them as sent. **Model forecast
  here** opens the model view for that station (its fits, latest-reading correction and an "Observed"
  line beside the models); it starts closed for every station opened.
- Model shown: "Best available" by default, the most accurate model with data at the selected time (`web/src/lib/bestmodel.ts`
  has the order and the measurements: HRDPS, then AIFS, then GDPS, RDPS, ECMWF, GFS, RRFS). A model you pick yourself is
  kept while it has data; past its end the best one stands in, and the Map tab says so.
- Weather: temperature, precipitation (rain vs snow) and freezing level per model.
  The ingest stores 2 m temperature, 700 hPa temperature and height, and the precipitation
  rate per step (`met/{model}/*.bin`, plus `hgt.bin`, the model's ground height; GDPS has
  none published, so it uses our DEM smoothed to 15 km). The browser interpolates the
  temperature to the slope's real elevation (linear between the model ground and 700 hPa,
  6.5 °C/km beyond), finds the freezing level from the same profile (flagging inversions
  and "freezing to the valley floor"), and splits precipitation into rain and snow by that
  temperature (all snow ≤ -0.5 °C, all rain ≥ +1.5 °C; 10:1 snow). Shown in the point
  panel, the Charts page (temperature and precipitation panels), the cursor and the pin list. The chart's
  precipitation panel is a running total from 48 h ago through the forecast (modelled, not
  measured; mm water, ≈ cm snow when cold), with "now" marked; its tooltip splits it into cm snow
  and mm rain. A model whose data starts later, or that has a missing step (a met entry at
  lead 0 without a precipitation run, `[run, 0]`, means missing, not zero), gets no total there;
  one with a hole later stops at the hole. The point panel also sums the last 24/48/72 h and
  next 24 h, and reads "not enough data" instead of a partial sum. The next-24 h line in the spot view and on the list cards reads
  "at least …" when a model has part of the window, and "not enough data" when that part shows nothing: never "dry".
  `node web/test/met.test.mjs` checks the maths (run in the image build).
- Cloud cover (%): RRFS gives total, low, mid and high cloud (TCDC/LCDC/MCDC/HCDC from
  `2dfld.13km`, instantaneous); HRDPS (`TCDC_Sfc`, ~2.8 MB/hour) and GDPS
  (`TotalCloudCover_Sfc`) give the total only. Stored as `cloud/{model}/*.bin` (int16
  total/low/mid/high, -1 = not published) and `series/{model}/c*.bin`, tracked in the
  manifest's `cloud` map separately from `met`, so it backfills without refetching
  temperature. Shown in the point panel's weather line; the Charts page plots total cloud only.
- Phones (≤ 700 px): a point opens full screen above the time bar, with a ✕ (or the back
  gesture) to return to the map. On phones and touch screens the chart has no hover
  tooltip; the table under the chart (on every screen) shows every model's values at the selected
  time, and tapping a model row opens how its number was made. The time slider moves the time;
  dragging sideways on the chart slides the cursor by the drag distance across all days (a plain tap does not move it).
- Time bar: the slider, ‹ ›, ←/→ and play move between key times (2am, 9am, 12pm, 4pm, 8pm,
  Mountain time) rather than every hour; dragging snaps to the nearest one, and five buttons
  pick a time of day on the selected day, and three more (the next three days, e.g. Sat Sun Mon)
  jump to those days at the same local hour. −1d and +1d go one day back or on from the selected one, same hour. Now, shared links and chart scrubs can still land on
  any hour, which the slider shows at its true position. Play pauses 1.6 s on each stop.
- Stations tab: every station, nearest first, with observed wind (avg–gust), temperature,
  snow height and its 24 h change, worked out as in the station view (changes > 80 cm or < -40 cm are
  treated as sensor glitches).

- Base map: OpenFreeMap (light), OpenTopoMap (topo, contours, trails) or Esri World Imagery (satellite), plus an overlay
  of peaks (with elevations), huts and trails from OpenStreetMap drawn above the wind colours.
- 3D terrain (0.27): tilting the map (two-finger drag, right-drag, or the 3D button, max pitch 70°)
  turns on MapLibre terrain from AWS Terrain Tiles (Terrarium PNGs, keyless; CDEM/SRTM, z≤12,
  exaggeration 1.2). Base map setting "3D terrain": when tilted (default, on from 5°, off below 2°),
  always, or off. The slope-wind custom layer then draws MapLibre's own 128×128 terrain grid per
  terrain tile, displaced by the same DEM texture and matrices (`renderingMode` turns "3d" so it gets
  the terrain's depth range), so its colours lie exactly on the surface; flat, it is the unchanged
  one-quad-per-tile path. Tilted, only the rows of each grid under a data tile are drawn, coarse tiles
  wholly covered by finer ones are skipped, and fine terrain tiles are fetched only near the centre.
  Colours still come from the 30 m MRDEM; the relief only shapes them. CSP allows `s3.amazonaws.com`.
- Wind arrows (2 km grid, thinned by zoom).
- Wind stripes: short dashes along the wind on terrain that passes the kite filter, pointed and dark at the
  downwind end, fading upwind. On by default (`str=0` in the URL turns them off). Drawn in the layer's fragment
  shader on a square lattice fixed to the map; its cells double with zoom (and distance when tilted), so a dash
  stays 22–43 px long. Each cell has one direction: the corrected wind at its centre, at the overview terrain's
  elevation there, as the wind arrows use. No stripes below about 4 km/h, with the filter off, in A − B or in snow transport.
- Pins: one shared list for everyone, stored by the `pins` service (SQLite,
  `pins/server.py`, proxied by nginx at `/api/pins`). Anyone can add, rename or delete;
  deletes are soft, every change is logged with a salted IP hash, writes are rate limited
  (nginx 20/min per IP, the service 60/hour), names are 1-60 characters and positions must
  be in the map area (BC + Alberta since 0.28.1; `PINS_BOUNDS="w,s,e,n"` for another area, 0.29). Restore a deleted pin with
  `sqlite3 pins.db "UPDATE pins SET deleted = NULL WHERE id = '...'"`.
  Pins saved in a browser by older versions are offered for upload in the Spots tab. Each pin also has
  `acceptable` and `preferred` wind directions (from; N NE E SE S SW W NW; `null` = never set, `[]` = set empty)
  and a `description` (up to 500 characters): `POST /api/pins` takes them on creation and `PATCH /api/pins/<id>`
  changes any of name, acceptable, preferred, description, station (bodies up to 8 KB). `station` is the id (as in
  `data/stations.json`, e.g. `eccc-WZG`) of the one weather station that stands for the pin, picked by hand; `null`
  = none, and sending `null` clears it. The service checks its shape, not that the station exists. The `approved` column (0/1) is
  admin-only and never in the API: the 0.48 migration (which first copies the db to `pins.db.pre-spots.bak`) set every
  existing pin to 1, new pins start at 0; `UPDATE pins SET approved = 1 WHERE id = '...'` approves one.
- Add pin (0.50): the Map tab's low-key "Add pin" link (below "How it all works") closes the point view and collapses the
  panel, then shows a fixed centre pin while the map pans under it; ✓ (or Enter) takes the map centre, ✗ (or Esc) cancels,
  and map clicks are ignored meanwhile. A modal asks for a name (required), "Works on" and "Best on" chips (a direction is in
  one row; best implies works, so `acceptable` = both rows, `preferred` = best) and a description. With both rows empty no
  directions are sent (stay `null`: the pin borrows the nearest site's). Save errors show inside the modal; on success the
  Spots tab opens. The point and station views no longer have a pin form (`web/src/components/AddPin.tsx`, `lib/addpin.ts`).
- Spots tab (0.48, replaces the Pins and Provisional tabs): one list of the shared pins and the provisional sites
  (`web/src/lib/provisional.json`: the researched kite-skiing candidates Bryce kept in the spot review, with directions, reasons, details and sources;
  "Add to pins" makes a shared pin, "Bad idea" hides it in this browser's localStorage, with undo). A site that is
  dismissed, or within 1 km or has the same name as a pin, isn't listed separately. A compass badge shows the directions
  a spot works in (lit) and the really good ones (bright), with a needle for the wind then.
  **One answer per spot:** the list rows, the pinned-time cells, the pin cards on the map and the marker of any other
  opened point give the same word, speed,
  direction and gust as the spot view (`web/src/lib/spotsummary.ts` `spotVerdict`): the middle of all models that count
  that day, on the series the point view builds (each model's fit, a pin's reference station or valley turn, WindNinja),
  with the highest model gust. The direction is that one model's, so a card adds "models split: 2 of 5 say SW" when models
  with 10 km/h or more have it over 60 degrees elsewhere (`splitText`). It is not the map's selected model, which still colours the map. Spots with good wind
  (20 to 61 km/h as the middle model's mean, gusts under 75, or 90 from 51 km/h of wind; `web/src/lib/verdict.ts`) from
  within 45 degrees of an acceptable direction sort into "Good now" (the heading names the selected time when it isn't
  this hour), preferred matches first (a preferred direction gusting 45 or more, or with Very strong wind, sorts with
  the acceptable ones; `web/src/lib/spots.ts`). Light wind, 12 to 19 km/h, says "Light" and ranks after them. Each row
  shows the verdict's word. A provisional site's `winds` are its acceptable directions; a pin never given any borrows
  the nearest site's within 1 km. Slope numbers are the middle model's wind on that ground; clicking flies there.
  Provisional sites are drawn on the map as dashed circles, thinned to one per 24 px (`prov=0` in the URL hides them).
  Not verified spots: Jasper bans land kiting, Banff/Yoho/Kootenay need a check.
  Every model's series (`series/`, as the Outlook reads them) is read after the map's own wind, for the pins drawn on
  the map, and for all spots once the list is open; a row or card says "loading…" until its own is in. The list keeps
  its order until all are in (8 s at most), so rows move once;
  another time or level is ranked at once.
- Outlook tab (URL `tab=outlook`): pinned spots as rows (provisional sites behind a checkbox), the next 10 days as
  columns. A cell is the verdict of that day's best daylight stretch, judged and worded as the spot view's day strip
  (`web/src/lib/spotsummary.ts` `judgeDay`; today from this hour on, "over" once no daylight is left) on
  the series the point view builds: the word, the range of the models' wind, the highest gust and the direction. Great
  day (Good light to Strong from a direction that works, sunny) is yellow with a sun; other good days are green, or only outlined
  where the pin has no directions saved; dashed cells are less certain (models split, one model, part of the day, gusts
  missing). Rows: most great days first, then most good days, then most good-wind days with no directions saved, then
  the soonest. Tapping a cell opens the spot at that time; the grid is one tab stop, with arrow keys between cells. It
  reads the `series/` files of every model once per 8×8-cell block, six at a time and only while the tab is open. A file
  that fails, or has another length than the manifest says, is read again after 30 s, 60 s, then every 2 min (not while
  the page is hidden), and its rows say "data missing" with a Retry until then. 26 pins on 25 blocks, 25 Dec: 350
  requests, 7 MB as sent, 15 MB unpacked.
- Files (`lib/data.ts` `file`): every `series/` and `met/` file is read once per manifest and kept (64 MB, least
  recently asked for go first, never those of the open view; `hgt.bin` across manifests), so the point view, its weather, the pins and the outlook
  share them. A failed one waits 30 s, 60 s, then 2 min before it is asked for again, whoever asks. The open spot's
  series (`hooks/queries.ts`) are always worked out afresh from one manifest's files, never merged: a newer manifest
  takes over when all of it is there, or after one re-read if it has wind; after a minute behind, a line says so. What
  didn't load is named (data missing, gusts didn't load) and asked for again while the view is open.
- Daily view (`components/DayView`, `lib/dayview.ts`): tapping a day chip in the spot view, or an Outlook cell, opens
  one spot's day: the verdict (the same `judgeDay`), wind and gusts hour by hour across models with a
  sentence on when it builds, peaks, gusts and drops, direction at 10 m and 700 mb, each model, cloud, temperature and
  the avalanche forecast. Back, previous and next day (Escape, left and right arrows); on a phone the back gesture leaves the
  day first. It uses the series already loaded; only the windgram (Open-Meteo, when opened) asks for more. Where models
  step 3 or 6 hours, it names a part of the day, not an hour.
- Avalanche forecast (`lib/avalanche.ts`, `AVALANCHE_SHOW`, now `"full"`): Avalanche Canada's danger ratings, message
  and highlights as published, with issue and expiry times, the issuer, a link to the full forecast and any special
  public warning and their other notices (closures; the standing Banff one that never changes is left out), times in the bulletin's own zone, asked from `api.avalanche.ca` by the browser when a day is opened (CSP `connect-src`), kept in memory
  only, for an hour and never past its valid-until time. Past that time, or with no time given, no rating is shown; the
  text is headed with the bulletin's issue time, and on days after the date it is valid until, with that too. `"ratings"` leaves out the
  message and highlights; `"link"` shows only a link to their map and requests nothing. It never reaches the kiting
  verdict. Their [terms of use](https://avalanche.ca/terms-of-use) don't allow reproduction without written consent.

## Verification (v2)

Each ingest pass samples every model run and lead at every weather station (10 m and 700 hPa
u/v, gust, model ground height) into `state/verify.sqlite` (table `fc`), and keeps the station
observations past the 7-day `stations.json` window (table `obs`); both are kept 400 days
(`SW_VERIFY_DAYS`). `python -m slopewind verify --days 30` prints speed/gust/direction errors per
model and lead; `verify/skill.json` holds the same aggregates for the browser. See PLAN-v2.md.
Each forecast is paired with the observation nearest its valid time (some stations report every
15 min; before 0.17 one forecast could pair with two observations).

**Stability collection (0.30.3, collect only, no map change).** For leads up to 48 h, table `stab`
also keeps, at every station and every pin (`pin:<id>`, read from the pins API), the model ground
height, 2 m and 700 hPa temperature and 700 hPa height (from fields every run already downloads),
pins' 10 m and 700 hPa wind (stations have theirs in `fc`), and every 3 h HRDPS and RDPS
boundary-layer height (+0.13 GB/day). `SW_STAB_HUMID=1` adds 2 m dewpoint and 700/500 hPa humidity
and temperature every 3 h (~+0.5 GB/day; off until it has a use). `stability.derive()` computes the
bulk Richardson number (ground to 700 hPa), lapse rates, surface-based lifted index and
high-elevation Haines index the same way for every model; they aren't stored, so a change of method
applies to all history. `python -m slopewind stab --days 2` shows what has been collected.
`SW_STAB=0` turns it all off.

## Snow scoreboard (/skill/snow)

`python -m slopewind snowverify [--backfill START END]` scores each model's snowfall against BC's automated
snow pillows and writes `verify/snow.json`; the page is `/skill/snow/` (linked from /skill). The loop starts it
once a day in a background thread (it waits 20 s between Open-Meteo requests, so it never holds up an ingest
pass; a failure is retried after 3 h, a rate limit the next UTC day). State: `state/snow.sqlite`.

- Pillows: SW.csv / SW_DailyArchive.csv, the 16:00 UTC row (08:00 PST, 09:00 PDT), and the station list from
  BC's WFS; stations without an elevation (Open-Meteo answers 400 for the whole batch) and pillows with no reading
  since 2022-07 (`SW_SNOW_FROM`) are skipped: 121 on 12 Dec 2026, of which 119 are in the current-season file.
  A pillow with readings last winter and none this season keeps its stored rows, is still scored, and is fetched for
  the windows it reported in. An empty, header-only or implausibly small download (< 20 pillows) is a failed fetch
  that changes nothing.
- Forecasts: Open-Meteo historical-forecast archive (hrdps, rdps, gdps, ecmwf), hourly precipitation, temperature
  and humidity at the pillow's elevation, batches of 10 sites. This is short-lead stitched history, not a 1-3 day
  forecast; the page says so. A day is the 24 h ending 16:00 UTC, which starts at 17:00 the day before, so each
  request starts a day early; only windows with >= 23 complete hours (all three variables) are stored, and a stored
  row is never replaced by a less complete one. Snow share per hour from the wet-bulb temperature. A day older than
  3 days that an answer did not complete is given up on after 4 such answers on different UTC days (a transient
  fault doesn't lose it); `--backfill` resets the attempts for its range. Given-up days count as missing.
- Scored: October to April only; a day counts when EVERY compared model puts its mean temperature below -0.5 C
  (the winter's dropped share is published and shown; in the live file for 2025-26, with four models compared, it
  drops about 35% of station-days and 25% of days with >= 10 mm), the pillow has a reading on both days and moved < 150 mm.
  Per winter, models with >= 80% of the days expected so far, at >= 80% of ALL that winter's pillows (pillows with a
  reading, not the model's own), are compared on the station-days they all have; a day is stored for a model when
  at least 80% of those pillows have it. Expected so far runs to today minus 2 days (the provider's lag), never to the
  last stored day; when the newest pillow day or a model's newest forecast day is more than 3 days old the page says
  "no new data since <date>". The others are listed as excluded with their days and pillows; a winter is "partial" when a compared model has < 95% or a model was
  excluded, "to date" while under way. Winters are never pooled. Bias, storm totals (pillow OR model >= 15 mm over
  3 days) and the cold-day snowfall ratio (model total / pillow NET change, pillows with >= 50 days and >= 100 mm)
  use the pillow's NET change; MAE, r and the 10 mm event scores use the gain clipped at 0. The ratio is also given
  on each model's own cold days.
- Too little to publish (null in the file, "too few" on the page, the count kept): a season ratio from fewer than 10
  pillows; a region row with fewer than 5 pillows or 100 station-days (counts only); hit rate and CSI under 10 pillow
  event days, false alarm under 10 forecast days; three-day totals under 10 storms (within-30% under 10 pillow storms);
  a pillow's own bias and MAE under 10 days. The thresholds are in `rules` of the file.
- Regions follow the ID prefix (River Forecast Centre basins), approximate: 3x and 1D coast, 2F/2G Okanagan, other 2x
  Columbia/Kootenay, other 1x Fraser/interior, 4x north.
- Quota: a request weighs sites x max(1, days/14) x max(1, variables/10) of Open-Meteo's 10,000 free calls a day,
  shared with the live ingest. `SW_SNOW_CALLS_PER_DAY` (default 2500) caps the step per UTC day; spend is reserved
  atomically in `state/snow.sqlite` before each request and failed requests count. The run stops after two 429s in a
  row. The estimate is logged. Ranges already stored are skipped, so a `--backfill` (remembered until every
  site, model and day of it is stored or given up on) continues over later days: 6 months for 121 pillows x 4 models is about 7,000 weighted calls, ~3 days.
  Order inside a day's cap: the season's last 14 days, the rest of the season, then a queued backfill (oldest month
  first in each), so a backfill never starves the daily top-up. A request that fails (an HTTP error, not a 429) is
  not an attempt on the days, so it never gives them up; it is counted per batch and month (`fails` table, created on open, no
  migration) and the batch is left alone for 1 day (3 times), then 2, 4 and 7 days; a success resets it.
  The first run fetches from 1 October; for last winter run once `snowverify --backfill 2025-10-01 2026-04-30`.
- `snowverify --selftest` (and `selftest`) run offline checks, including a whole offline life of the step (capped
  backfill, header-only file, failures, null answers, a pillow dropping out, daily runs) that must end equal to a
  one-go fetch.
- Pillows sit in sheltered clearings: nothing here speaks to wind loading, and it is not an avalanche forecast.
  Pillow data: Open Government Licence - British Columbia.

Not done: ECCC's HRDPA precipitation analysis as a reference column (needs GRIB downloads sampled at each pillow:
not cheap; follow-up). Alberta pillows: a short look found no documented machine-readable feed. rivers.alberta.ca
loads its station data over SignalR (`/signalr/hubs`) into the page, not from a CSV or JSON URL, and
open.alberta.ca's search for "snow pillow" returns only a factsheet and a measurement-protocol PDF. Not
reverse-engineered, and Alberta Environment's other data pages were not checked; BC only for now.

## Calibration and the /skill page (0.17)

**0.31 changes** (from Andrew's review; details in the `calib.py` docstring and course Lesson 14):
station QC (`qc.py`, flagged hours in `verify/qc.json`, "sensor suspect" in the station view and its model view; since 0.37 also impossible readings: a mean over 200 km/h, below 0 or above its own gust, a gust over 300 treated as missing, and a station with ≥ 3 % garbage hours dropped as an unreliable sensor; the station view shows them as missing); open
stations = ≥ 2 % of hours at 20 km/h (`SW_CALIB_OPEN_SHARE`); the gate scores windy hours against the
better of plain 10 m and the fixed blend, with an all-hours guard; a physics baseline is scored beside
it; hidden-station scores and the typical miss at pins (`global.err` in calib.json).

**0.32 station extras** (course Lesson 15): per station, a power-law speed (`b`) or an arrow fit (`arrow`,
`z` = 5 complex coefficients of the model direction) replaces the plain scale where it beats it by 0.3 km/h on
hidden weeks' windy hours (`speed` in calib.json), and the arrow's turn rotates the direction where it cuts the
median direction error by 3° (`turn`, `dir`). Point view and /skill only; pins and the map are unchanged.

**0.33 pin turn** (`pin_turn` in calib.json per model): each station stands in for a pin and borrows the
nearest other station's turn (fitted on other weeks). A rule (max km, max elevation difference, share of the
angle) is published only if it cuts the median direction error by 3° over ≥ 15 stations; the point view then
turns pins accordingly. On 10 Dec no rule passed for any model (borrowing made direction worse), so pins
keep the model's direction.

**0.36 valley turn at pins** (`axis.py`, `valley_turn` in calib.json per model, `verify/axis.json`): the DEM
valley axis at each station and pin (lowest-horizon direction out to 15 km on the 90 m DEM, mod 180; `amp`
how clearly; `hmean` above 0 = below its surroundings). A pin's model direction turns toward the nearer end
by k·min(1, amp/s0) of the angle, fading from 45° off the axis to nothing at 90° (a wind straight across has no
nearer end; until 27 Dec it swung to one or the other, and SW models at Sunshine Meadows showed SSE and WNW), and
only where hmean ≥ hmin (the ridge check). k, s0, hmin are chosen on 3 of 4 station
groups and scored on the hidden one; published only with a ≥ 3° mean gain over ≥ 15 stations, re-tested every
calibration. 11 Dec: RDPS 5.6°, GDPS 4.6° (hmin 2°), ECMWF 4.9° (no check) pass; HRDPS 1.9° doesn't; ridge-top
stations gain ~0.4° unchecked. 27 Dec, 30 days, with the fade (`docs/experiments/2026-12-27-valley-crosswind`): AIFS 3.5°,
ECMWF 3.7°, GFS 3.0°, RDPS 2.9°, GDPS 2.7°, HRDPS 1.4°, so a model near the 3° gate may lose its turn. Only below
1,900 m, in the test and at pins: at the 19–22 stations above that no model has a gain clear of zero
(`docs/experiments/2026-12-27-valley-turn-height`). Without them the gains are ECMWF 4.3°, AIFS 3.9°, GFS 3.5°,
RDPS 3.3°, GDPS 3.2°, all past the gate. W wind at Sunshine Meadows (2,375 m) came out WNW. Pins only: stations keep their own turn, the map the model's direction.

**0.35 decoupled hours** (`decouple.py`, `verify/decouple.json`, `python -m slopewind decouple`): an hour is
decoupled when the station is ≥ 10 km/h and 2× off its usual correction (or ≥ 90° off) AND a layer ≥ 200 m
thick between the surface and 700 hPa cools by < 1 °C/km or warms. The profile is the station thermometer, then
the model's 1000–750 hPa temperatures (`fc_arch.tp*`, from Open-Meteo's forecast API `past_days`; ECMWF has
1000/925/850 only), then 700 hPa. Recomputed after each calibration; hours most models flag are marked
"decoupled (stable layer)" in the station's model view. 45 days to 11 Dec, 160 open stations: layer on 27–48 % of
hours, big miss on 8–10 %, both on 2–4 %. A coupled-only station fit and a station factor on model-layer
hours both lost the 0.3 km/h gate for every model, so the map is unchanged. `proffill --days 45` back-fills
the profiles for open stations (`--force`: all); the daily archive top-up keeps every station current.

First pass at ground-truth corrections, built to improve by itself as data accumulates
(`ingest/slopewind/calib.py`, docstring has the details):

- **Model history from day one**: `archive.py` pulls Open-Meteo's historical-forecast archive
  (first hours of every HRDPS, RDPS, GDPS, ECMWF IFS, AIFS and GFS run, 10 m and 700 hPa wind, gust; of those only
  the models in `SW_MODELS`) at every station into table `fc_arch`; a daily top-up keeps it going (~4 requests per model
  a day). A model with no history yet gets 35 days at the open stations first, so it has a fit within a day
  of being switched on. Open-Meteo allows 5,000 weighted calls an hour; a model that would take the last hour over
    `SW_ARCHIVE_CALLS_PER_HOUR` (4,000) waits for a later pass, and one that failed is asked for again an hour later.
  RRFS isn't there. Open-Meteo's GFS 10 m wind is from the model's 13 km grid, not the 0.25° files we read: over one
  run at the open stations ours was 0.7 km/h lower on average. Our own 0–24 h forecasts replace archive hours wherever we have them.
- **Observation history**: `python -m slopewind backfill --days 35` also stores past observations
  (avcan: months, in 30-day requests; GeoMet: 30 days; winds.mobi: 7 days). Run it after adding stations.
- **Fit**: wind = scale · |V10 + w (V700 − V10)|. Globally per model, w = wmax · smoothstep from
  lo to hi elevation, fitted on the *open* stations (observed mean ≥ 7 km/h, each station weighted
  equally; the sheltered snow-study plots would drag the map's wind down at open kite spots). Per
  station, its own w and scale (optionally on WindNinja's 10 m wind), pulled toward the global fit
  with weight n / (n + 72 h). Each is used only if it beats what it replaces in 2-fold
  cross-validation by alternate days. Runs every 3 h (`SW_CALIB_EVERY_H`), ~40 s.
- **Output**: `verify/calib.json` (parameters, scores) and `verify/pairs.json` (30 days of hourly
  forecast/observation pairs, ~0.9 MB gzipped) for the browser.
- **Map**: **Fitted** in the map panel's Corrections list, under Model (`lev=3`). Global fit everywhere, a station's own fit at that station,
  and at a pin that names a reference station (`station`), that station's own fit: the step reads "Fitted at Banff CS, 4 km away".
  Per model, such a pin falls back to the general fit where the station has no usable fit, and for every model if the station isn't in
  `stations.json`. The latest-reading correction stays at stations. A station is never borrowed automatically for the speed (tested: worse
  at most spots). The fit in use is
  explained as a step in the point view and drawn in the "every correction" chart.
- **/skill page** (`web/skill/index.html`, `src/skill/`): error by model and level, daily error over
  time, bias by station elevation, a sortable station table, a station chart (observed vs every
  level), and sliders to tune the global rule or one station. Tuning lives in the browser's
  localStorage and drives the map's Fitted level there only when "use my tuning on the map" is on.

First fit (2026-12-08, 45 days, mostly archive): HRDPS at the 20 open stations, MAE blend 10.0 →
fitted 6.3 km/h (cross-validated 6.28), windy hours 14.8 → 8.2; HRDPS mixes up to 60 % of the
700 hPa wind between 1,000 and 3,800 m, × 1.23. High ridge stations fit 50–95 % of the 700 hPa
wind at × 0.5–0.75.

`python -m slopewind calib` refits now and prints every station.

The loop writes the time of an attempt to `state/calib.json` before it starts: after one that didn't finish (the
process was killed for memory, or it raised) the next is at least 1 h later, after a finished one
`SW_CALIB_EVERY_H`. Writing `{"last": 0}` there makes the next pass calibrate. The hourly pairs are read once
for the fit and `pairs.json`, and the gap fit reads only the channelled stations over the hours being fitted.

## Stations

77 stations: Avalanche Canada's list (Parks Canada, BC MoTI, Kananaskis Country), ECCC MSC, the
GeoMet partner networks Parks Canada fire weather (PC-NRMB) and BC Wildfire (BC-FOR; 10-minute
wind at the top of the hour), and Holfuy paragliding stations (Mount 7, Swansea) via winds.mobi,
averaged to hours. Not added: ski-area summits (no open feed found), Alberta 511 highway weather
(needs an API key), NAV CANADA (same airports as MSC).

## Next hours at a station from its latest reading (0.38)

In a station's model view ("Model forecast here"), each model's station fit is nudged by the station's newest reading:
`speed(t) = fit(t) + a(h) * (reading - fit at the reading's time)`, direction untouched, the gust scaled by the same
ratio (never below the wind). It is its own step ("Latest reading", after "Fitted to this station"), with an "i" saying
which reading and how old, and the plain fit stays one step above it. Not at pins or on the map (neighbours' errors
were tested and don't help), only on the fitted wind level. a(h) is fitted per model by `ingest/slopewind/nowcast.py`
(called from `calib.calibrate_model`, published as `models[m].nowcast` in calib.json). The rule errs toward no correction:

- No correction from a reading older than 2 h (rechecked every minute in an open tab), or flagged by QC (a "stuck" run that
  reaches the last paired hour now stays open for 6 h past it, like a dead sensor; no pair lies beyond, so the fits lose nothing).
- An iced or dead sensor is not a reading: near zero (< 1.8 km/h) while a model's plain fit is >= 20 km/h, or near zero for 3 h while
  a fit was >= 15. The web asks every model; training leaves such rows out, as readings and as targets (about 1,100 per model).
  QC's stuck-at-zero rule misses these long rime-like runs (Disraeli, 50: zero while the HRDPS fit reached 65 km/h; Kasiks High, 56: 57).
  Shown end to end on the archive: HRDPS at Disraeli, reading 0 at 16Z 13 Nov with the fit at 46, so the 2 h-ahead fit (45.4) stays 45.4
  (the old rule would have said 4.1); Kasiks High, reading 0 at 23Z 7 Nov with the fit at 52, the fit at 2 h (38.3) stays 38.3 (the old rule: 0).
- Partly iced: a reading under 5 km/h while any model's plain fit is >= 30 km/h is refused too (5-10 rows per model in 7 weeks).
  When refused, the Corrections list says so ("reads 0 while HRDPS shows 40: the sensor may be iced"), as it does for a reading that is too old or flagged.
- Where the model itself forecasts a rise of >= 10 km/h from the reading's hour to the target hour, the correction is cut by a share fitted on training
  weeks only: `rise_down` where the reading is below the fit, `rise_up` where it is above (HRDPS down 0.8 / 0.5 / 0.0, up 0.15 / 0.25 / 0.25 at 1 / 3 / 6 h).
  The first version cut only downward corrections; the harm turned out to be upward (a reading above the fit, then the model rises: the
  correction overshoots). On the rows where the forecast rises, the shipped correction may not be worse than the plain fit by more than 0.3 km/h at any lead:
  if it is, the upward share is set to 0 there (then the downward one). No model needed it.
- a(h) is capped at 0.9 at 1 h and 0.8 from 3 h (own true-lead runs best support 0.90 / 0.80 / 0.75) until >= 4 weeks of own runs exist;
  then refit on them.
- If a lead fails its gate the correction ends at the last lead below which every lead passed, with no fade beyond it (after a full 6 h it fades to nothing by 9 h).
- Readings are moved to 10 m with the training's log-profile factor (`sensor_m`, ~1.19 at the 10 Parks Canada fire-weather stations).

**Test first** (`research/nowcast/`, 12 Dec 2026, rerun after the review). Data: the 7-week archive (26 Oct - 10 Dec; 4 models, 1.0 M
station-hours after QC) plus our own runs (5-10 Dec). Baseline = the app's real station prediction, out of sample: `oof_baseline.py` runs
`calibrate_model` on three of four week-folds and predicts the fourth with what the app would show there (station scale / power law / arrow,
else the global fit). Not replicated: WindNinja tables (server only; ~10 % of ready stations) and terrain exposure (off). Candidate = baseline +
a(h) x the latest reading's error, a(h) and the damping fitted on the other folds, with the shipped caps; persistence of the latest reading beside it.
Score = mean of station MAEs (one vote per station, >= 10 windy hours); 95 % interval by bootstrap over ~100 km blocks. **Windy hours are
the app's own definition** (observed, fixed blend or plain 10 m >= 20 km/h; `gate.py ... app`); the first test used "observed or baseline >= 20"
(`mine`: baseline 9.3-10.0 km/h, gains larger; every cell also passes). Gate, fixed in advance: at 1, 3 and 6 h beat the baseline by
>= 0.3 km/h on windy hours with the interval below zero, and no worse than 0.3 on all hours.

*Delay assumption.* The database stores no fetch times, so the age of the newest reading when you look is assumed, not measured: feeds label hourly
values at the hour's end, publish ~30 min later, and the ingest polls every 30 min, so a reading is on average 1 h old when you look. "h ahead" =
h hours after the moment you look = h + 1 hours after the reading. Sensitivity (cross-check below, app windy hours): at age 0 h the windy change at 1 / 3 / 6 h is
-4.1 / -2.3 / -1.3 (HRDPS) and at age 2 h -2.4 / -1.6 / -1.0; every model passes at both ages.

**Published figures** (what `calib.json` carries, from the calibration's own cross-validation on the app's windy hours: the station fit there is trained on all the data
the app uses, so its baseline is the strongest): windy-hour MAE km/h, baseline -> corrected, change [95 % interval]; 198-234 stations per cell. Every cell passes the gate.

| lead | HRDPS | RDPS | GDPS | ECMWF |
|---|---|---|---|---|
| 1 h | 7.16 -> 4.59, -2.57 [-3.26,-2.01] | 7.42 -> 4.83, -2.59 [-3.27,-2.00] | 7.56 -> 4.73, -2.83 [-3.53,-2.20] | 7.25 -> 4.38, -2.87 [-3.38,-2.31] |
| 3 h | 7.13 -> 5.60, -1.52 [-2.09,-1.04] | 7.43 -> 5.97, -1.47 [-2.04,-1.04] | 7.54 -> 5.87, -1.67 [-2.27,-1.20] | 7.24 -> 5.49, -1.75 [-2.18,-1.34] |
| 6 h | 7.11 -> 6.34, -0.77 [-1.18,-0.34] | 7.40 -> 6.64, -0.76 [-1.21,-0.37] | 7.51 -> 6.66, -0.85 [-1.34,-0.40] | 7.22 -> 6.21, -1.01 [-1.41,-0.66] |

All-hours change at 1 / 3 / 6 h: -1.0 / -0.5 / -0.2 (HRDPS), -1.2 / -0.6 / -0.3 (ECMWF), never worse.

**Cross-check** (`research/nowcast/`, my own out-of-sample replica of the station fit, which is weaker: three of four week-folds): baseline / persistence / corrected, change [95 % interval].

| lead | HRDPS | RDPS | GDPS | ECMWF |
|---|---|---|---|---|
| 1 h | 7.63 / 4.92 / 4.64, -2.99 [-3.65,-2.45] | 7.91 / 4.86 / 4.86, -3.05 [-3.69,-2.42] | 8.09 / 4.94 / 4.79, -3.31 [-4.08,-2.65] | 7.95 / 4.51 / 4.44, -3.52 [-4.07,-2.92] |
| 3 h | 7.63 / 6.76 / 5.72, -1.91 [-2.44,-1.44] | 7.94 / 6.74 / 6.04, -1.90 [-2.46,-1.41] | 8.09 / 6.85 / 6.01, -2.09 [-2.67,-1.60] | 7.96 / 6.16 / 5.63, -2.32 [-2.83,-1.89] |
| 6 h | 7.61 / 8.54 / 6.50, -1.11 [-1.61,-0.68] | 7.92 / 8.53 / 6.81, -1.10 [-1.59,-0.70] | 8.08 / 8.68 / 6.86, -1.22 [-1.74,-0.80] | 7.95 / 7.79 / 6.41, -1.53 [-2.07,-1.09] |

**Read the 6 h column with care.** The mean gain is real but it is not spread evenly: in the cross-check the median station gains about nothing at 6 h
(HRDPS -0.20 km/h, RDPS -0.31, GDPS -0.21, ECMWF -0.42), and 82 of 204 HRDPS stations do worse there (80/201 RDPS, 86/198 GDPS, 89/233 ECMWF).
At 3 h the median HRDPS station gains -0.80 and 46 of 204 do worse; at 1 h -1.70 and 17 of 204. Persistence beats the baseline at 1-3 h and
loses to it at 6 h; the correction beats persistence from 3 h on and ties it at 1 h.

*Rising wind* (cross-check; windy rows where the model itself rises >= 10 km/h from the reading's hour): baseline / plain correction with no rising-wind share / shipped, MAE km/h, at 1 / 3 / 6 h.
"Downward" = reading below the fit, "upward" = above it.

| | downward | upward | all rises |
|---|---|---|---|
| HRDPS | 10.12 / 8.10 / 8.17 · 8.11 / 7.78 / 7.58 · 7.31 / 7.69 / 7.19 | 7.54 / 10.37 / 7.48 · 7.25 / 8.77 / 7.18 · 7.19 / 8.39 / 7.12 | 8.59 / 9.45 / 7.76 · 7.61 / 8.36 / 7.35 · 7.24 / 8.09 / 7.15 |
| RDPS | 10.65 / 8.76 / 8.76 · 8.59 / 7.84 / 7.76 · 7.72 / 7.84 / 7.49 | 7.51 / 11.57 / 7.47 · 7.65 / 9.68 / 7.56 · 7.35 / 8.94 / 7.27 | 8.56 / 10.63 / 7.90 · 8.01 / 8.96 / 7.64 · 7.51 / 8.48 / 7.36 |
| GDPS | 10.16 / 8.29 / 8.37 · 8.28 / 7.71 / 7.55 · 7.63 / 7.82 / 7.46 | 7.54 / 10.13 / 7.40 · 7.20 / 8.73 / 7.13 · 7.32 / 8.81 / 7.28 | 8.63 / 9.37 / 7.80 · 7.69 / 8.27 / 7.32 · 7.46 / 8.36 / 7.36 |
| ECMWF | 10.31 / 8.88 / 8.84 · 8.17 / 7.68 / 7.67 · 8.04 / 8.03 / 7.92 | 8.58 / 11.30 / 8.28 · 8.10 / 9.85 / 8.11 · 7.67 / 9.35 / 7.64 | 9.35 / 10.22 / 8.53 · 8.13 / 8.86 / 7.91 · 7.83 / 8.77 / 7.77 |

Where the model ramps up and the reading is above the fit, the plain correction is 1-4 km/h worse than the fit alone (HRDPS +2.8 / +1.5 / +1.2 on that subset); with the fitted
upward share the shipped correction is no worse than the plain fit on rising rows at any lead in any model (ECMWF 3 h upward 8.10 -> 8.11 is the largest difference). The downward share
helps from 3 h on (undamped it hurts at 6 h).

*True lead.* The archive is short-lead, so the test was repeated on our own runs (5 days, `gate_own.py`; same run's forecast at the reading hour, run >= 3 h old, caps and shares as shipped).
HRDPS windy change: -3.3 [-4.0,-2.5] at 1 h, -1.8 [-2.4,-1.2] at 3 h, -0.8 [-1.3,-0.2] at 6 h. RDPS / GDPS / ECMWF steps are 3-hourly, so only some leads exist: at 5 h
-0.9 [-1.8,-0.2] RDPS, -0.8 [-1.5,-0.2] GDPS, -1.5 [-2.6,-0.5] ECMWF (few stations, 5 days: indicative).

Not tested / open: the age assumption (log the fetch time to measure it); WindNinja stations; spring-summer winds (the archive is Oct-Dec);
a(h) and the damping are fitted on the archive and should be refit on own runs once 4 weeks exist. Memory: nowcast.fit adds a few arrays of the model's row count.

## Gusts (v2)

10 m gust per model: HRDPS `GUST_AGL-10m`, GDPS `WindGust_AGL-10m`, RRFS `GUST:surface` from the
3 km file (~8 MB/hour, so the live stack sets `SW_NO_GUST=rrfs`: models listed there fetch no gusts
and their stored gusts are removed). `gust/{model}/*.bin` is int16 [ny][nx] (m/s × 100, -1 = missing);
`series/{model}/g{bx}_{by}.bin` the same per block and hour (manifest `gust` map).
The spot chart does not plot gusts (they made the wind axis spiky; the table keeps the gust number), and the point header gives the selected
model's gust and, when gust ÷ 10 m mean ≥ 1.5, "gusty" (≥ 1.8 "very gusty").

## Model spread (v2)

Models of different resolution fail in different directions, so they are never averaged. The
total-wind chart shades the range from the lowest to the highest model, and the point panel says
whether the models agree at the selected time (speeds within 30 % or 8 km/h, directions within
about 45°; direction ignored below 10 km/h), e.g. "3 models disagree: 12–40 km/h".

**AIFS and GFS stand in** (`standIn` in `web/src/lib/models.ts`): they count towards the wind, gusts, direction,
agreement and sky only from day 4 (today is 0), on days with fewer than three of the other five models, that is with
wind for at least half the daylight hours being judged (`notCounted` in `web/src/lib/spread.ts`). On days 0 to 3 they
count only if none of the others has any wind, and without a fit of their own never: raw wind decides no day. It is
decided once per local day, so
the summary at a selected time, the day chips, the daily view and the outlook count the same models (`dayCounts` in
`web/src/lib/spotsummary.ts`). The tables always show both, marked "not counted this day" where they aren't. Added to
a day that five models already cover they turned sunny days into mixed ones and moved words both ways, and against
849 measured station-days they made the day's word right slightly less often (58.0 % to 56.7 %).
**GFS's gusts are shown, not counted** (`gustsShownOnly`, `counting` in `spread.ts`): in no verdict, gust range, peak
gust or agreement; the tables mark them. One exception: a day is not great when GFS (with a fit) has a daylight gust of
55 km/h or more, and the summary, day chip, outlook cell and daily view then say so, e.g. "GFS alone: gusts to 75".
Checked against stations at the long leads (8 runs from 25 November to
16 December 2026, about 3,400 station-days each for days 4 to 6 and 7 to 9, wind only, own fits): the word's mean miss, in
steps, is 0.88 without the two models and 0.87 with them on days 4 to 6, and 1.11 and 1.09 on days 7 to 9. With GFS's
gusts counted it was 0.96 and 1.16, as the highest gust set Strong and Blown out then. Until one of the
two has its own fit, the tables say "no fit yet: raw wind, not counted" under its name.

## Snow transport (v2, an indicator, not an avalanche forecast)

Map view "Snow transport" (Show → Snow transport). The ingest (`snow.py`) writes, for every stored hour
of every model, `snow/{model}/{key}.bin`: int16 [ny][nx][8] (× `snow_scale`), the transport
vector (where the snow went, east/north) over the 24 h before that hour for the 10 m and the
700 hPa wind, then the same for the 7 days before that. Per model sample:
`rate = (max(0, U − 15 km/h) / 35)³` × `available`, where `available = 0.15 + 0.85·min(1, new snow / 15 cm)`.
New snow is the model's snowfall at ~2200 m, decaying over ~2 days and halved per warm (> 0 °C) hour.
One unit = one hour of 50 km/h wind over loose snow.

The browser blends 10 m and 700 hPa by elevation like the wind and compares the transport
direction with each 30 m slope's downslope direction (slopes ≥ 15°): within 45° of downslope =
**loading** (lee), within 45° of upslope = **scouring**, otherwise **cross-loading**. **Reverse
loading** (yellow stripes) = loading now on a slope the week before scoured. The point panel says
the same for the clicked slope (`lib/snow.ts`; heights mixed by the pipeline's `mapWind`, as in the shader).
Not modelled: deposition distance in very strong wind (snow carried well past the immediate lee
above ~75 km/h), terrain features smaller than 30 m, the real snowpack.

## WindNinja terrain adjustment at pins and stations (v2)

`windninja/` builds [WindNinja](https://github.com/firelab/windninja) 4.0 (US Forest Service fire
lab; CLI only, mass-consistent solver) and runs `worker.py` as the `windninja` service: for every
pin (from the pins API) and every station, it clips 12 × 12 km of MRDEM around the spot, solves
for 16 inflow directions at a 100 m mesh (~25 s per spot), and keeps the 10 m speed ratio and
direction turn at the spot in `windninja/tables.json`. The point view of a pin or station then
reshapes every model's 10 m wind with that table ("Terrain-adjusted (WindNinja)", on by default),
and the pin list does the same. The verification scores it too (`windninja` in `skill.json`).

Spike (2026-12-07, one week of HRDPS at 8 stations, `windninja/spike.py`; tables in
`windninja/spike-tables-2026-12-07.json`), speed MAE km/h:

| station | obs mean | HRDPS 10 m | + WindNinja | blend | 700 hPa |
|---|---|---|---|---|---|
| Nakiska Ridgetop | 28.6 | 17.6 | **11.1** | 11.3 | 12.0 |
| MacDonald W Shoulder | 17.5 | 12.6 | 11.3 | **10.2** | 18.2 |
| Bosworth Upper | 23.4 | 17.6 | 12.9 | **11.8** | **11.8** |
| Vulture Peak | 18.0 | 7.6 | **6.2** | 16.5 | 16.5 |
| Asulkan | 9.2 | **5.7** | 5.8 | 8.2 | 20.9 |
| Rogers Pass (valley) | 6.2 | **3.2** | 3.8 | **3.2** | 28.1 |
| Tangle Ridge | 18.8 | 17.0 | **15.3** | 17.4 | 17.4 |
| Lookout | 12.6 | 9.2 | **8.4** | 22.2 | 22.2 |

Limits: neutral stability only (no thermal, drainage or katabatic flow), and the mass-consistent
solution is symmetric under reversing the wind (0° and 180° give the same speed-up: no lee-side
flow separation).

## Gap flow (v2.x): valleys, basins and passes

Some valleys run wind far above any model's 10 m wind (Lac des Arcs in the Bow gap, Chester and
Burstall Lakes, Ptarmigan Lake). The models can't resolve those valleys but do get the pressure field,
so the ingest stores every model's mean-sea-level pressure (`mslp/{model}/*.bin`, int16 (hPa − 1000) × 100;
HRDPS `PRMSL_MSL`, RDPS/GDPS `Pressure_MSL`, RRFS `MSLET`, ECMWF `msl`; ~100 MB/day) and `gap.py` builds:

- `gap/sites.json`: per pin and station, from the DEM, the valley axis, wall heights (median over a
  ±45° fan of lines per side), a 16-direction rise and flat-fetch profile, and the class: **valley**,
  **basin** (one open outlet; the head is opposite), **pass** (walled across, ground falling away both
  ways along the axis: Ptarmigan Lake/Boulder Pass, Highwood, Bow-Crow, Sunwapta), bowl or open.
- `gap/site/{pin_<id>|st_<id>}.json`: per model and hour, the pressure difference along the axis
  (points ±20 km), the gap-flow estimate `k·√(2Δp/ρ)` (k = 0.17, `SW_GAP_K`), its direction (from the
  high-pressure end), the 700 hPa wind along the axis and a Froude number from the 2 m / 700 hPa
  potential temperatures. The browser multiplies the estimate by a smooth-surface factor (log law,
  frozen lake / snow z0 0.5 mm vs 0.5 m, up to ×1.43 after 3 km of flat fetch upwind).
- verification table `gap` (stations), scored as `gap` and `gap_max` (max of 10 m wind and estimate).

Fit (2026-12-07, one week of HRDPS MSLP back-filled from the ECCC mirror): observed wind correlates
0.75 (Bow Valley, by Lac des Arcs) and 0.69 (Banff) with √Δp; a Δp fit gives MAE 4.2 and 2.1 km/h
vs HRDPS 10 m 4.3 and 7.7. Only HRDPS is calibrated: RRFS and RDPS reduce pressure differently
(about twice HRDPS's differences). A WindNinja spike (30 km domain, stable alpha) gave no
along-valley speed-up at these sites: a mass-consistent solver from one uniform wind has no pressure
difference to drive gap flow. The point view shows a "Gap flow" line, a dashed estimate on the
total-wind chart (toggle "Gap-flow estimate"), and flags for wind well above the model's, flow
toward a basin head, and downslope-windstorm conditions (Froude 0.6–1.6, strong flow along the axis).

## Windgram (0.34.0)

The point view's second page, beside Charts (URL `cv=gram`): one model's wind, temperature, humidity and cloud on
pressure levels (1000–500 hPa, those above the spot's elevation) against time, like canadarasp.com's
windgrams. Cells are coloured by speed against the kite filter's range (or by cloud), arrows show where
the wind blows, dashed line = 0 °C. The plot shows one local day, the one the cursor is on (dragging past midnight moves on to the next day; the day chips pick a day); hover, click or drag sideways for every level at that hour. The data comes from
Open-Meteo's forecast API, fetched **by the browser** for the clicked point (`lib/windgram.ts`; CSP
`connect-src` allows `api.open-meteo.com`), because the ingest keeps only 10 m and 700 hPa and a full
profile for the whole domain would be tens of GB/day. Models: HRDPS, RDPS, GDPS, ECMWF (RRFS falls back
to HRDPS). Raw model, no corrections. Open-Meteo fills levels under the model's ground with
near-surface values, so only levels at or above the spot's DEM elevation are drawn. Credit: CC BY 4.0.

## Point view (0.15.0)

The point view shows the wind big (104 px slope glyph, speed, gust, up/cross slope) and, under it, how
that number was made, one row per step with before → after: the model's 10 m (or 700 hPa) wind, the
height blend toward 700 hPa (1,600–2,600 m), then WindNinja's terrain factor (toggle), plus the
gap-flow estimate as a separate row (toggle; dashed on the chart). WindNinja's ratio applies to the 10 m wind and
replaces the height blend (0.15.0 multiplied the blend instead, which counts the ridge twice: Lookout
+61 km/h bias vs −5 for 10 m × WindNinja; reverted in 0.15.1).

Default level is Fitted since 0.44 (URL key `lev`; links without it get Fitted, links with `lev=0` keep 10 m;
a model with no fit shows plain 10 m or the blend, whichever scored better). It was 10 m from 0.15.1 (the old
`lv` is ignored; those links all carried `lv=2`). Verification, HRDPS first 24 h, stations ≥ 2,200 m: bias 10 m −5, 10 m ×
WindNinja −3, blend +26, 700 hPa +31 km/h. Sheltered high stations: 10 m within 3, blend +30.
Exposed ridgetops (Nakiska, Bosworth Upper, Tangle, Lookout): 10 m × WindNinja 10–20 low, blend
15–30 high. Next: fit a per-site blend from verification (exposure-dependent).

The point chart's wind view has two line sets (URL `ln=corr`): **All models** at the chosen level, or
**every correction** of the selected model: 10 m, 10 m × WindNinja, the blend (left out where it
equals 10 m or 700 hPa), 700 hPa and the gap-flow estimate, with the station's observations, on the
total-wind panel. The reader judges which fits the spot.

## Point view and the correction pipeline (0.18)

The point view opens on a summary (`components/SpotSummary`): a word for the wind at the selected time
(`lib/verdict.ts` SCALE, from the middle model's mean wind alone: Light from 12 km/h, Good light 20, Good strong 30,
Strong 39, Very strong 51, Extreme 62, Blown out 75). Gusts are a warning beside the word: Gusty from 45 and Very gusty from
55 when at least 1.4 times that wind, and always Very gusty from 75. One model far above the word, and far more
wind at another hour of the day, are said beside it, not followed.
A good day is Good light to Very strong with gusts under 75 (90 when Very strong); Extreme is for experts only. A great day is Good light to Strong with every hour's gusts under 45; a day whose gusts reach 45 at
an hour other than the verdict's says the peak on its chip and Outlook cell) beside the speed and gusts, whether the
direction suits the pin, whether the models agree, the weather, a pin's reference station if it names one,
and a strip of day verdicts with the direction the wind comes from, ✕ where the spot doesn't work in it (tap one to go to that day; a sun marks a great day, and a day the forecast only
partly covers is labelled; today is judged from the current hour on). A provisional site has its researched
winds as directions. Everything below is behind **More detail**, closed until opened and remembered
in this browser.

The detail no longer follows the map's model. It shows **every model** at the selected time, one
row each (wind, direction, gust, up/cross slope, a small slope glyph, gap-flow estimate), under the
models' range and whether they agree. The **corrections** (height blend, fitted to stations, WindNinja,
gap flow, or the 700 hPa wind instead) are switches shared by all models and with the map panel's
Corrections list (under Model, where WindNinja and gap flow are marked pins and stations only, and WindNinja's switch says that it changes nothing on the Fitted level); each has an "i" with what it does, its source and its limits. With a spot open the list also says what each one did to
one model's wind there (first the model its card shows; `lib/spotcorr.ts`), including the parts without a switch: the direction
turn, the latest reading and the gust's scaling. Opening a model's row shows
how its number was made, step by step, including the corrections that are off and what they would give.
The map's model is only marked ("map"); weather is shown as the models' range (per model on tap).
Night (sunset to sunrise; darker after civil twilight) is shaded on the point chart and as a strip
under the time slider (`lib/sun.ts`, NOAA's solar position).

All corrections live in `web/src/lib/pipeline.ts`, one entry each: what it does to the state
`k · ((1 − w) · S + w · F)` (S the surface wind, F the 700 hPa wind, w its share, k a scale; plus a
gust factor), what it conflicts with, and its popover text. The point steps, the chart lines, the
"every correction" presets, pins and the cursor all run the same chain. Since 0.20 a map-wide correction
also carries its GPU twin in the same entry (`gpu`: a few GLSL statements on the same state, and its
uniforms); the layer shader's `chain()` is generated from those (`mapShaderChain`), and the arrows and
snow view call `mapWind`, the CPU twin. See `docs/REVIEW-2026-12.md` for the next ones
(lee-side flow separation / shelter) and their cost.

## Not in v1

HRDPS West 1 km (not public), offline mode, snow-transport hint.

## Thanks

[Andrew Leopold](https://github.com/AndrewLoeppky).
