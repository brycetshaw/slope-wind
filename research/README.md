# research/: training set and scoring for the learned site correction (block B2)

Offline, on a Mac. Nothing here changes `ingest/` or `web/`. Large files live in
`SW_RESEARCH_DATA` (default: a sibling folder `../slope-wind-data` of the repo checkout), never in Git.

Question: the 45-day spike found that a learned correction using terrain + 10 m land cover cuts windy-hour error ~7 % at places
with no station. Does that hold over 2-3 winters and at true forecast lead?

## Setup
```
export SW_RESEARCH_DATA=/path/to/slope-wind-data      # optional
python3 -m venv $SW_RESEARCH_DATA/.venv
$SW_RESEARCH_DATA/.venv/bin/pip install -r research/requirements.txt
cd research ; PY=$SW_RESEARCH_DATA/.venv/bin/python
```

## Pipeline
| step | command | output (in the data directory) |
|---|---|---|
| station history | `$PY obs.py eccc`, `obs.py bcws`, `obs.py avcan`, `obs.py report` | `obs_hist.sqlite` (station, obs, fetch_log) |
| forecast history | `$PY om.py plan`, `om.py run`, `om.py status` | `fc_hist.sqlite` (fc, ground, task, ledger) |
| GIS features | `$PY gis.py all` | `gis_terrain.parquet`, `gis_lc.parquet`, `gis_chm.parquet` |
| pairs (obs x forecast, QC) | `$PY build_pairs.py hist short` (or `prev1`, `mixed`); `build_pairs.py spike` | `pairs_*.parquet` |
| scores | `$PY score.py spike`; `$PY score.py hist prev1 --scheme both` | stdout |

All downloaders are resumable (fetch_log / task tables; BC Wildfire files resume with HTTP Range). Re-running skips finished work.

## Sources
| source | what | access | notes |
|---|---|---|---|
| ECCC `api.weather.gc.ca/collections/climate-hourly` | hourly wind, direction (tens of degrees, x10 here), temperature | open | local standard time; the API's `UTC_DATE` is local standard + a constant offset (checked across the March DST change), used as is. No gust field. |
| BC Wildfire datamart `for.gov.bc.ca/ftp/HPR/external/!publish/BCWS_DATA_MART` | hourly wind, gust, direction, temperature; yearly CSVs 2023-25, daily CSVs for 2026 | open | stamps are PST (UTC-8); checked against the live feed, see below |
| Avalanche Canada `weather.prod.avalanche.ca/stations` | what the product's own `avcan` feed uses: BC MoTI, Parks Canada, Kananaskis, Alberta Government, Yukon stations | open, no key | 30-day requests, 0.5 s apart |
| PCIC PCDS (`services.pacificclimate.org/met-data-portal-pcds`) | BC MoTI and others | metadata open; data API answered 503 during this work | not needed: the MoTI stations come through the Avalanche Canada feed with the same ids as the spike. Revisit if gaps matter. |
| Alberta ACIS | Alberta stations | download needs an application | skipped, as instructed. The Alberta Government stations in the Avalanche Canada feed are included. |
| Open-Meteo historical-forecast and previous-runs APIs | HRDPS, ECMWF IFS 0.25 at the stations | free tier, CC BY 4.0 | quota rules below |
| ESA WorldCover 2021 v200 | 10 m land cover | open, **CC BY 4.0** (credit: ESA WorldCover project / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium) | windowed reads of the 3-degree COG tiles on AWS |
| Meta + WRI canopy height (AWS Open Data, `dataforgood-fb-data`) | 1 m canopy height | open, **CC BY 4.0** | windowed reads of quadkey-9 COG tiles work (a few seconds per station) |

Every station id matches the spike's `v.sqlite` where it is the same site (`eccc-<TC id>`, `bcws-<code>`, the Avalanche Canada
station number); `station.spike_id` says so. Raw readings are stored; QC is applied at pairing time
(`build_pairs.py`) with `ingest/slopewind/qc.py` itself (loaded by path) plus the spike's `base.py` filters.

## Quota (Open-Meteo)
A call is charged the `X-RateLimit-Cost` header Open-Meteo returns. Checked 2026-12-12: the header is their own count. Their
pricing/terms page says calls are fractional ("2 weeks with 15 variables = 1.5 calls, 4 weeks = 3.0"), and the header follows
`per location max(1, variables x days / 140)`: 50 sites x 56 days x 4 variables gave `X-RateLimit-Cost: 79.99996` (the brief's formula says 200);
2 sites x 14 days x 2 variables gave `2.0`. Other headers on the same replies: `X-RateLimit-Limit: 600.0`, `X-RateLimit-Remaining: 588.0`,
`X-RateLimit-Window: 60` (per-minute window), `X-RateLimit-Reset: <unix time>`. The terms allow "less than 10,000 API calls per day, 5,000 per hour and 600
per minute" for free non-commercial use. The ledger (`fc_hist.sqlite`, table `ledger`) stores header, brief's formula and charged weight for every call,
probes, errors and retries included; calls without a header (errors, timeouts) are charged the formula. Cap: **4,000 charged per UTC day**; two 429s in a row
stop all runs until `python om.py run --clear-429`. `python om.py plan` prints weight and days per slice; `om.py status` what is done (and today's spend in both measures).
No scheduler is installed; resume by running `python om.py run` on a later UTC day (it stops at the cap by itself).

The previous-runs API has **no pressure-level variables** (700 hPa wind/temperature/geopotential are rejected with HTTP 400, checked
2026-12-12) and ECMWF has no gusts there. So the true-lead data are 10 m wind, direction, gusts (HRDPS) and 2 m temperature. `build_pairs.py`
offers `prev1` (strict true lead; the 700 hPa blend collapses to the 10 m wind) and `mixed` (true-lead 10 m + short-lead 700 hPa, which is not
true lead). Only HRDPS and ECMWF are downloaded, so "4 models" in the spike becomes "2 models" in the history.

**Stations downloaded.** Each slice has a part A (the 250 stations of the winter with the most windy hours) and a part B (the rest, ~254). None of the B stations is an "open" station, so A alone is biased towards windy sites; the gate needs both. Order of work (`om.py` SLICES): HRDPS day-ahead 2025-26 A, B, 2024-25 A, B (the slices that decide B3's gate), then the short-lead slices, then ECMWF, then 2023-24.

## Scoring (`score.py`)
Same method as the spike (scripts `build.py`, `exp2.py`, `exp5.py` in `docs/experiments/accuracy-2026-12-11` of the main slope-wind checkout, not in this branch), nothing tuned on test folds: hidden = ~100 km block and whole week
both unseen, windy = observed or HRDPS >= 20 km/h, stations weigh equally, baseline = the global HRDPS fit chosen on training folds, learned
variants = gradient boosting on its residual (the spike's hyper-parameters). The headline is per station (mean of each station's own windy-hour MAE); the pooled number (the spike's table, windy hours weighted 1/station hours) is printed beside it and labelled. Intervals bootstrap ~100 km blocks, for each variant vs the fit and for GIS vs no-GIS, with the share of blocks and stations that get worse and breakdowns by region, elevation and tree cover. With two or more winters it also holds a whole
winter out; `python score.py gate` (code in `gate.py`) is B3's gate exactly as the plan's B3 block states it; it has no options (winters pinned to 2024-25 and 2025-26, stride 7). It scores nothing and prints no verdict until every task of the four day-ahead slices is done and `pairs_hist_prev1.parquet` is newer than the downloads. Main result = stations present in both winters, one vote each, all stations beside it; each direction reported with its own block interval; open stations, tree classes and elevation bands (1500-2200 m on its own line) are judged on the final predictions after the forest switch-off; the short-lead check (4) must pass or the verdict is NOT PASSED. Training weights come from training rows only (history and gate; the spike reproduction keeps the original all-rows weights). Variants: HRDPS-only vs all models, with and without terrain, land cover, canopy height.



## Credits (CC BY 4.0, needed if anything derived is shown or shipped)
- Land cover: ESA WorldCover 2021 v200 (c) ESA WorldCover project / Contains modified Copernicus Sentinel data (2021) processed by the ESA WorldCover consortium.
- Canopy height: High Resolution Canopy Height Maps (CHM) by WRI and Meta, source imagery (c) 2016 Maxar; AWS Open Data `dataforgood-fb-data`.
- Forecasts: Open-Meteo.com (CC BY 4.0) with data from Environment and Climate Change Canada (HRDPS) and ECMWF (IFS).
- Observations: Environment and Climate Change Canada (Open Government Licence - Canada), BC Wildfire Service datamart (Open Government Licence - British Columbia), Avalanche Canada weather station feed.

## Results so far (2026-12-12)
Station history (`obs.py report`; stations with >= 1000 QC-passing hourly readings): 465 / 504 / 504 stations in winters 2023-24 / 24-25 / 25-26; 502 in at least
two winters, 451 in all three (ECCC 120, BC Wildfire 273, Avalanche Canada 109 with two winters); 8.1 M hourly rows from 570 stations. Two Avalanche Canada
station-winters (90 in 2024-25, 128 in 2023-24) return empty bodies. BC Wildfire stamps are PST (shift 0 matches the live feed to 0.08 km/h over 28.8 k hours);
ECCC shift 0 is best (MAE 1.9, r 0.97).

The 45-day table reproduces (`score.py spike`). Rows are POOLED windy MAE km/h (the spike's measure), plan -> here: fit 10.90 -> 10.90, mean of 4 fits 11.48 -> 11.48,
4 models 11.01 -> 11.01, +terrain 10.52 -> 10.52, +land cover 10.14 -> 10.14, oracle 7.43 -> 7.43, no-upper-limit QC 13.02 -> 13.02; all stations 11.66 -> 9.90 plan, 11.67 -> 9.92 here.
The same run prints the per-station numbers (one vote per station).

Day-ahead (HRDPS previous_day1, 10 m only), winter 2025-26, 498 stations, 404 scored, whole weeks x ~100 km blocks hidden, trained on all stations:
| | per station | pooled |
|---|---|---|
| global fit | 12.95 | 14.84 |
| learned, no GIS | 12.59 (-2.8 %) | 13.58 (-8.5 %) |
| + terrain | 12.02 (-7.2 %) | 12.39 (-16.5 %) |
| + terrain + land cover | 11.60 (-10.5 %, block interval -12.8 to -8.1) | 11.43 (-23.0 %) |
GIS vs no GIS, per station: -7.9 % [-10.2, -5.7] (blocks worse 23 %, stations worse 32 %). Forest (> 60 % trees within 500 m): -2.4 % [-5.5, +0.7], 45 % of stations worse.
Elevation 1500-2200 m: +4.7 % [-1.5, +12.7] (62 % of stations worse). The baseline is weak at true lead (no 700 hPa), so "vs the fit" overstates; GIS vs no GIS is the number to use.

Gate: see Scoring above. The numbers in this section were produced before training weights were taken from training rows only, so they differ slightly from a re-run.

## Note for B3 (not part of the gate)
The mid-elevation loss (1500-2200 m) comes mostly from forested ridge stations: tree cover is read as shelter even on summits well above the model's ground, so the correction cuts the wind where the site is actually exposed. A tree-cover feature needs a height-above-ground or ridge-position companion, or the forest switch-off needs an elevation condition.

## Tests
`python -m unittest test_quota test_pacing test_gate` from `research/`. `test_gate` has synthetic tables with known answers and one forced failure per gate condition (1 interval, 1 average, 2 open, 3 tree class, 3b elevation band, 4 missing and failed short lead, main-result station set, completeness and stale pairs), plus two end-to-end runs on synthetic pairs (a learnable site factor is found in both directions; an unlearnable second winter fails condition 1).
