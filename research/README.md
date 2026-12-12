# research/: training set and scoring for the learned site correction (block B2)

Offline, on a Mac. Nothing here changes `ingest/` or `web/`. Large files live in
`/Users/bryceshaw/Projects/slope-wind-data/` (override with `SW_RESEARCH_DATA`), never in Git.

Question: the 45-day spike found that a learned correction using terrain + 10 m land cover cuts windy-hour error ~7 % at places
with no station. Does that hold over 2-3 winters and at true forecast lead?

## Setup
```
python3 -m venv /Users/bryceshaw/Projects/slope-wind-data/.venv
/Users/bryceshaw/Projects/slope-wind-data/.venv/bin/pip install -r research/requirements.txt
cd research ; PY=/Users/bryceshaw/Projects/slope-wind-data/.venv/bin/python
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
Weight of a call = max(sites x max(1, days/14) x max(1, variables/10), the `X-RateLimit-Cost` header). `common.Ledger` writes every call,
probes and errors included, to `fc_hist.sqlite` and refuses a call that would push the UTC day past **4,000**. Two 429s in a row stop all runs
until `python om.py run --clear-429`. `python om.py plan` prints the total weight and days per slice; `python om.py status` what is done.
No scheduler is installed; resume by running `python om.py run` again on a later UTC day (it stops at the cap by itself).

The previous-runs API has **no pressure-level variables** (700 hPa wind/temperature/geopotential are rejected with HTTP 400, checked
2026-12-12) and ECMWF has no gusts there. So the true-lead data are 10 m wind, direction, gusts (HRDPS) and 2 m temperature. `build_pairs.py`
offers `prev1` (strict true lead; the 700 hPa blend collapses to the 10 m wind) and `mixed` (true-lead 10 m + short-lead 700 hPa, which is not
true lead). Only HRDPS and ECMWF are downloaded, so "4 models" in the spike becomes "2 models" in the history.

## Scoring (`score.py`)
Same method as the spike (`docs/experiments/accuracy-2026-12-11`), nothing tuned on test folds: hidden = ~100 km block and whole week
both unseen, windy = observed or HRDPS >= 20 km/h, stations weigh equally, baseline = the global HRDPS fit chosen on training folds, learned
variants = gradient boosting on its residual (the spike's hyper-parameters), bootstrap by station. With two or more winters it also holds a whole
winter out. Variants: HRDPS-only vs all models, with and without terrain, land cover, canopy height.

## Test
`python -m unittest test_quota` (ledger cap and the two-429 stop).
