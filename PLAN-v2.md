# slope-wind v2 plan

Drafted 2026-12-07, after v0.8.0. Status: in progress. Shipped: 0.9.0 (verification archive, gusts, spread), 0.10.0 (RDPS, ECMWF),
0.11.0 (snow transport map view, first version: no ridge/TPI term yet),
0.12.0 (WindNinja terrain tables at pins and stations; spike results in the README).
0.14.0 (gap flow: valley channelling from the models' pressure difference along each valley, basin heads,
smooth lake fetch, Froude flag; MSLP archived for all models; scored in verification. See README.)

Decisions (Bryce, 2026-12-07): snow transport goes straight onto the public site (few users);
the ECMWF CC-BY-4.0 credit line is fine; ensembles wait for v3 (the model spread is enough for now);
WindNinja at pinned spots is worth a spike.

## The guiding idea

From Bryce's weather-expert friend:

> All models are poor at forecasting location-specific surface wind, especially in complex terrain.
> They have vastly different resolutions, so they are likely to fail in opposite directions;
> averaging between them could be virtually meaningless. Ground-truth them; some models should be
> weighted much heavier than others. Some spots won't correlate at all if the wind is driven by
> terrain smaller than the model resolution.

So v2 is about **knowing how wrong each model is**, not just adding models. Concretely:

1. Never show a plain average across models. Show models side by side, their spread, and whether
   they agree.
2. We already have ground truth: 55 stations (Avalanche Canada network + ECCC), several on ridgetops
   (Nakiska Ridgetop, Parks Canada high stations). Start archiving forecasts *at those stations* and
   the observations *now*, because verification needs weeks of data and the clock only starts when we
   start collecting. This is v2, not v3.
3. Only when there is a score do we weight or bias-correct, and the app says where the score comes from.
4. User wind-meter readings (v3) extend the same verification machinery to kite spots that have no station.

## What the sources publish (probed 2026-12-07)

| model | grid | gust field | 700 hPa | notes |
|---|---|---|---|---|
| HRDPS (have) | 2.5 km | `GUST_AGL-10m`, `GUST-Max`/`-Min` | yes | |
| RRFS (have) | 3 km / 13 km | `GUST:surface` in `2dfld_awipsubset` (same file we already read) | yes | gust is nearly free |
| GDPS (have) | 15 km | `WindGust_AGL-10m`, `-Max`/`-Min` | yes | |
| RDPS (new) | 10 km | `WindGust_AGL-10m` | yes | same Datamart pipeline as HRDPS/GDPS: cheapest model to add; 84 h |
| ECMWF IFS (new) | 0.25° (~28 km here) | `10fg` (max gust since last step) | `u`,`v` on pressure levels | open data, `.index` byte ranges like NOMADS; 00/12Z to 15 d (06/18Z to 90 h); CC-BY-4.0 attribution |
| ECMWF ENS (later) | 0.25°, 51 members | `10fg` | yes | real ensemble, for uncertainty only |
| REPS (later) | 10 km, 21 members | | | ECCC regional ensemble |

Not planned: GFS (ECMWF is the better global), NAM (superseded), HRRR (being replaced by RRFS and
clipped at the north of our area), Open-Meteo (point-only, and it does not add independent physics).

## Phases

### 2.0 Measure first (start immediately)

**A. Verification archive (ingest)** — the most important item, because it needs time to accumulate.
- Persist observations past the 7-day `stations.json` window: `verify/obs.sqlite` (station, valid
  time, avg, gust, dir, temp; deduped). One row per station-hour, tiny.
- For every ingested run and lead, sample each model at every station: 10 m u/v, 700 hPa u/v, gust,
  the model's ground height there, and the station's real elevation. Store in `verify/fc.sqlite`
  (model, run, lead, station, …). ~55 stations × 5 models × ~50 leads × 4 runs/day ≈ 55 k rows/day.
- Record the model-vs-station elevation mismatch: a ridgetop station inside a 15 km cell whose
  ground is 1000 m lower is exactly the "terrain smaller than the grid" case.
- `python -m slopewind verify` prints MAE/bias per model × station × lead bucket (0–12 h, 12–24,
  24–48, 48+) for speed, gust and direction (direction only when obs ≥ 10 km/h).

**B. Gusts**
- Ingest gust for HRDPS, RRFS, GDPS (and RDPS/ECMWF as added) into the wind files as a fifth plane.
- Map: "Gust" choice next to 10 m / 700 hPa / Blend, coloured on the same scale.
- Chart: gust as a dashed line per model; point panel and pins show "28 km/h, gust 45".
- **Gust factor** (gust ÷ mean). For kiting this matters more than the gust itself: ≥ 1.5 reads as
  "gusty", ≥ 1.8 "very gusty". Stations give the observed factor, so we can check the models on it.
- Caveat in the UI: model gusts are a parameterisation; verification tells us which to believe.

**C. Honest multi-model display**
- Chart: models side by side (as now), plus a light band from the lowest to highest model, plus an
  **agreement** marker per hour: models agree if speeds are within ~30 % and directions within 45°.
- Point header: "Models agree: 25–32 km/h W" or "Models disagree (12–40 km/h)", never one averaged number.
- Each model's line labelled with its grid size so it's obvious which can see the terrain.

### 2.1 More models
- RDPS 10 km: reuse the ECCC source class (wind, gust, met, cloud).
- ECMWF IFS 0.25°: new source using the `.index` byte ranges; earth-relative winds (no rotation);
  700 hPa from pressure-level `u`/`v`. Best at days 3–10; the point chart extends to 10 days for it.
- Storage/download: RDPS ~1 MB/step, ECMWF byte-ranged ~0.5 MB/step. Fine.

### 2.2 Use the scores — first pass shipped in 0.17 (2026-12-08)

Done early because Open-Meteo's archive gives weeks of model history at once (see README
"Calibration"): Fitted wind level (global blend rule + per-station fits with shrinkage, used only
where they win out of sample), the /skill page (scores, history, tuning), nearest-observation
pairing fix, Parks Canada / BC Wildfire / Holfuy stations. Still open from the list below:
corrections by direction sector and stability, a direction offset, weighted consensus, and
"models don't capture this site". Follow-ups: refit with our own 0–24 h forecasts only once there
are ~4 weeks of them (the archive is short-lead), Alberta 511 key (ask Bryce), user wind readings
feeding the same tables.

Original plan:
- **Stations tab → Skill**: per station, each model's speed MAE and bias over the last 30 days and
  which level (10 m / 700 hPa / blend) matches the station best. This also tunes the Blend
  elevations (1600–2600 m today, a guess).
- **Bias-corrected line** at a station: per model, a simple linear correction of speed (and a mean
  direction offset) fitted on that station's history. Shown as "RRFS (corrected at Nakiska)".
- **Weighted consensus**, only near stations and only with enough data: weights ∝ 1/MSE of the
  corrected models for that station, lead bucket and wind-direction sector. Away from stations the
  app falls back to side-by-side with a note on which model has done best at the most similar
  station (similar elevation and exposure), not a blended number.
- Where every model scores badly at a station, say so: "models don't capture this site".

### 2.3 Snow transport (indicator, not an avalanche forecast)
Built from what we already have: wind at ridge level, recent snowfall (precip as snow), temperature,
and our 30 m downslope vectors.

- **Transport potential** per hour, from ridge-level wind (700 hPa or blend at the ridge):
  little below ~15 km/h; rising to a maximum around 30–60 km/h; above ~70–80 km/h snow is stripped and
  carried far down-slope (scouring, deposits lower). Scaled by **snow available**: new snow in the
  last 72 h from the model (more weight for cold, dry snow; little once it has been warm or rained on).
- **Per slope**, from the angle between the wind's *to* direction and the slope's downslope direction:
  - lee (< 45°): **loading**
  - 45–135°: **cross-loading** (sidewalls of gullies, flanks of ribs)
  - windward (> 135°): **scouring**
- **Accumulate** over a window (12/24/48 h), since loading builds up; the map shows the sum, not one hour.
- **Reverse loading**: loading of slopes that, over the previous ~7–14 days, were windward (scoured).
  The ingest keeps a daily per-pixel "loading direction" summary so the browser can compare the
  window with the weeks before. In the Rockies this flags easterly/upslope events loading W/SW aspects.
- Needs one new terrain input: ridge/lee position (a topographic position index from the DEM), since
  deposits form just below ridges and in gullies, not uniformly on a lee face.
- Clear label: "wind-transport indicator, check avalanche.ca". Link to the Avalanche Canada forecast
  for the region.

## Gap flow follow-ups (after 0.14.0)

- Refit k per station and per model once windy weeks are in the `gap` table (`verify` prints `MAE gap`);
  RRFS/RDPS/GDPS/ECMWF need their own k (different sea-level reductions).
- Land cover (NRCan 2020, 30 m) for real roughness: lakes vs forested flats, and for the smooth-fetch factor.
- Pressure points that follow the valley floor (flow path on the DEM) instead of a straight line.
- Lac des Arcs has no station: Bow Valley (3 km east, at the gap exit) stands in; user readings at
  Chester, Burstall and Ptarmigan Lakes would give those basins their own fit.
- WindNinja's momentum solver or gridded-model initialisation at gap sites (the mass-consistent spike found none).

## v3 and later

**User wind measurements at spots** (the ground truth the friend is describing).
- Simplest: a "Log wind" form on a pin: time, average, gust, direction, **meter height** (hand-held
  at ~2 m reads roughly 70–80 % of the 10 m standard; we store the height and correct with a log
  wind profile), averaging period (ask for a 2-minute average, gust = max), and a note
  ("overpowered on 9 m kite" is useful data too). Stored by the pins service, with the same abuse
  limits.
- Feeds the same verification tables as stations, so a spot with a dozen readings gets its own
  per-model scores and correction, and the app can say "this spot doesn't follow any model".
- Hardware: any handheld (Kestrel etc.) works with manual entry. Bluetooth meters
  (WeatherFlow WEATHERmeter, Kestrel LiNK) could log straight from the phone on Android via Web
  Bluetooth; iOS Safari has no Web Bluetooth, so that would need a native wrapper. Manual first.
- A cheap fixed station at a favourite spot (e.g. a Holfuy or a DIY ESP32 + anemometer) is the gold
  standard for a site that matters.

**Terrain downscaling at pins: WindNinja** (US Forest Service fire lab, open source, v4.0.0
Aug 2026; CLI `WindNinja_cli`, no official Docker image, so we'd build one from its Ubuntu build
script). It takes a DEM and an inflow wind and solves for a mass-consistent wind field at 30–100 m
that flows around the terrain: the direct answer to "terrain smaller than the model grid".

Running it for every model hour at every pin is too slow, but we don't need to. The
mass-consistent solver (no diurnal/stability option) is close to linear in the inflow speed, so
each pin gets a **lookup table** computed once:
- domain ~8 × 8 km around the pin at 50–100 m mesh, from our MRDEM DEM
- 16 inflow directions (every 22.5°) at one reference speed, "domain average" initialisation
- store, per direction, the pin's **speed-up ratio** and **direction turn** (and a small 100 m
  grid of the same, for a map overlay around the pin)
- ~16 runs × tens of seconds per pin, done by a worker when a pin is added or moved

Then the browser applies the table to any model's wind at any hour: take the model's wind
above the pin (ridge-level/blend), interpolate the table by direction, multiply/turn. That makes a
"WindNinja-adjusted" line per model on the pin's chart and a downscaled arrow on the pin, at
no ingest cost per hour. The same tables computed at the **stations** let us verify whether the
adjustment beats the raw model, using the 2.0A archive; if it doesn't at a site, we say so.
Limits: neutral stability only (no cold-air pooling or thermal drainage, which matter in valleys
at night), and it can't fix a model that has the synoptic wind wrong.
Phase: a spike right after 2.0 (build the image, run one pin and two stations, compare),
then a v2.x feature if it verifies.

**Katabatic / drainage winds** (Bryce, 2026-12-07: "a very strong mechanism for our purposes").
None of our models resolve them well: they are tens of metres deep and follow terrain far finer
than 2.5–25 km. WindNinja's mass-consistent solver is a wildland-fire tool and, run plainly, has
none of it. It does have a "diurnal winds" option that adds a simple slope-flow and valley-flow
parameterisation from time of day, cloud cover and air temperature: worth turning on in the
spike. But it doesn't do cold-air pooling, glacier winds or drainage that collects over a whole
basin. We can estimate those ourselves from what we already have:

- **What drives it**: a slope surface colder than the air beside it (clear-sky radiative cooling at
  night; **snow and glaciers all day**) makes dense air run downhill. It is strongest with a clear
  sky, weak synoptic wind, snow cover, a long fetch, and where many slopes drain into one
  gully or valley. Typical slope flows are 5–20 km/h. **Glacier winds** (Columbia Icefield,
  Wapta/Waputik, Illecillewaet, all in our area) blow downslope through the afternoon too. Valley
  exit jets can be stronger.
- **Terrain input, computed once**: *flow accumulation* from the DEM (D-infinity: how much upslope
  area drains through each 30 m cell; this is where cold air funnels), plus slope and downslope
  vector (already have) and a glacier mask (Randolph Glacier Inventory / CanVec).
- **Weather input per hour, already ingested**: cloud cover; the 2 m vs 700 hPa temperature
  (inversion strength, which we already flag); synoptic wind speed (strong wind mixes it away); sun
  (time and aspect); snow (precipitation as snow / snow depth).
- **A physical estimate, not a black box**: treat it as a gravity current.
  `u ≈ k · sqrt(g · (Δθ/θ) · h · sin α)` with Δθ the surface cooling (from cloud and the inversion),
  h the cold-layer depth (grows with fetch, i.e. flow accumulation, capped at a few tens of m),
  α the slope, and k ~ 0.5 fitted to observations. Prandtl's slope-flow model gives the same scaling
  and a jet a few metres above the snow. Then damp it by the synoptic wind.
- **Output**: a "drainage" map mode (blue downslope arrows where katabatic potential is high,
  e.g. evenings and on glaciers), a "katabatic potential" line on the point chart, and, for kiting,
  a caution where it opposes the forecast upslope wind.
- **Verification**: split the 2.0A station scores by night / day, cloud and synoptic speed: if
  the models are biased in calm, clear nights at valley stations, that's the drainage signal. The
  v3 user wind meters are the real test, because drainage is so local that it barely reaches the
  stations.
- **Phase**: after WindNinja (whose diurnal option gives a first comparison), as a v2.x/v3 item.

**Ensembles**: ECMWF ENS / REPS spread at ridge level as the uncertainty for days 2–7.

**More stations**: Parks Canada / BC Wildfire partner stations on GeoMet (PC-NRMB, BC-FOR, not yet
added), ski-area summit stations, Holfuy paragliding stations (Golden/Mt 7). More stations = more
verification.

## Order of work

1. 2.0A verification archive (ship first, small, starts the clock)
2. 2.0B gusts (ingest plane + UI)
3. 2.0C spread/agreement in the chart
4. 2.1 RDPS, then ECMWF IFS (each also feeds the archive)
5. WindNinja spike (pins + two stations)
6. 2.3 snow transport (can run in parallel with waiting for data)
7. 2.2 skill tab, corrections, weighted consensus (once ~3–4 weeks of data)

## Review (2026-12-08, with 0.18)

Assumption checks, the correction pipeline and the cost of lee-side flow separation: `docs/REVIEW-2026-12.md`.

## Open questions for Bryce

- Which spots do you most want verified? We can check which stations are closest/most similar.

## First numbers (2026-12-07, 2 hours × 55 stations, so only a smoke test)

10 m wind MAE ~6 km/h for all three models; 700 hPa MAE ~35 km/h and blend MAE 12–17 km/h, both
biased high. Most stations sit below or in the trees, so the 1600–2600 m blend looks too eager to
use 700 hPa wind. Recheck after a few weeks before changing anything.
