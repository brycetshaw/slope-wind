# Land cover site model at pins: offline result

## Answer: don't build it yet. Too few stations at kite-spot height to tell.

At 1500-2200 m, where the kite spots are, **one or two stations decide the result.** The 18 stations sit in 12 blocks
(largest 4) and 10 improve. Without the best one (station 14, 62 windy hours, one winter) the gain of -0.50 [-1.19,
+0.04] becomes -0.30 [-0.85, +0.17]; without the best two, -0.14 [-0.79, +0.56]. It cuts both ways: without the worst one it is -0.69 [-1.54, -0.07], without
the worst two -0.82 [-1.77, -0.24]. All 9 reruns with other tree seeds
and block splits gain (-1.07 to -0.47), 3 of them clearly enough to pass the gate: not evidence against the model, only
too little to judge it. Across all open stations the gain is clear. By the rules below: **data missing** for `trees`
and `linear`, don't ship for `table`.

All numbers: change in windy-hour MAE, km/h, negative is better, [95 % interval]. E2 and E3 are against the app's fit.

**Faulty sensors** (found in review). Rule: a month with mean reading at least 45 km/h and at least 3 times the HRDPS
10 m mean drops that station's winter. It drops stations 123, 124 and 125, winter 2024-25 (124 and 125 read a mean at
or above their gust; 125 is Waterton townsite, 123 Maligne). 125 was in E2, so every figure was rerun. With it in, the
band read -0.58 [-1.24, -0.01] and the rules said ship.

| all open stations | E2 2024-25 | E2 2025-26 | E2 all hours | E2 1500-2200 m | E3 | gates (today's and B11's) |
|---|---|---|---|---|---|---|
| `table` | +0.10 [-0.04, +0.25] | +0.07 [-0.09, +0.24] | -0.05 | +0.19 [-0.61, +0.77] | -0.03 [-0.21, +0.18] | fail |
| `linear` (numpy only) | -0.58 [-0.86, -0.29] | -0.68 [-0.97, -0.41] | -0.28 | -0.13 [-0.82, +0.47] | -0.24 [-0.53, +0.05] | pass E2, fail E3 |
| `trees` | -1.09 [-1.40, -0.76] | -0.98 [-1.27, -0.68] | -0.26 | -0.50 [-1.19, +0.04] | -0.80 [-1.11, -0.54] | pass |
| `trees, no GIS` | -0.59 [-0.84, -0.33] | -0.64 [-0.93, -0.36] | +0.02 | -0.33 [-1.13, +0.70] | -0.61 [-0.91, -0.33] | pass |

181 stations (baseline 11.04 km/h) in E2, 152 (11.53) in E3.

| what `trees` owes to | all stations | 1500-2200 m |
|---|---|---|
| land cover alone (against `trees, terrain only`) | -0.31 [-0.49, -0.11] | -0.05 [-0.67, +0.43] |
| land cover and terrain (against `trees, no GIS`) | -0.38 [-0.67, -0.12] | -0.09 [-1.14, +0.64] |

- **Kite height:** nothing shows that land cover or terrain helps there. In E3 the no-GIS trees do better in the band
  (-1.39 [-2.32, -0.39] against -0.96 [-1.64, -0.29], 23 stations). Both are clear gains over the app's fit, on one autumn.
- **Above 2200 m** (12 stations) the trees read worse, not clearly: `trees` +0.46 [-0.55, +0.98], `trees, no GIS`
  +0.56 [-0.09, +2.01]; `terrain only` is clearly worse, +0.29 [+0.01, +0.61]. No tree-cover class is worse with `trees`.
- **Go/no-go barely moves:** "20-62 km/h" hit / false-alarm rate 0.48 / 0.30 today, 0.49 / 0.29 `trees`, 0.48 / 0.27
  `linear`.
- **Running it:** `trees` needs scikit-learn to train; exported as arrays they would need only numpy (not built).
- **Day-ahead** (E1): `trees` -1.95 [-2.56, -1.38], in the band -3.66 [-4.95, -2.58], but against a 10 m scale fit far
  weaker than the app's, so it says nothing about shipping.
- **The audit reproduces** (E0): land cover day-ahead -0.42 [-0.74, -0.09] (audit -0.50, faulty sensors in), against
  a 700 hPa fit -1.21 [-1.48, -0.93] (audit -1.17).

**Next**
1. **More open stations at 1500-2200 m:** about three times as many to judge a gain of 0.6 four times in five (a
   square-root estimate).
2. **The rest of the winter at short lead** (21 January to 30 April, both winters): about 1,800 weighted calls.
3. **Winter 2026-27**, which the live ingest is archiving: rerun in April 2027 as a third winter.
4. **Exploratory, not a result:** `linear` is not the way (fails both gates in E3, nothing clear in the band). A review suggested a
   small numpy correction from only the 10 m, 700 hPa and fitted speeds, but chose it after seeing these data. Write it
   down first, then test it beside the land cover trees on 2026-27.

**Limits.** All scores are at stations. Not compared: WindNinja, pins that borrow a reference station, longer lead
against the app's fit. The short-lead set covers only the 250 windiest stations. The audit had already seen 2025-26, E3's
autumn and 2024-25 day-ahead. "Open" stations are picked from their whole record. The 90 m elevation model behind the
terrain features has no recorded source; the ingest's 30 m one would differ.

**Departures from the rules below:** the sensor rule; trees train on every third row (as in the audit); the app's fit
is refitted per window of about 56 days on 3-hourly rows; reruns and leave-out checks were added after the first
scores. git shows that the rules predate the scores, not the code: `run.py` was first committed with results (its tree
settings match PR #48's).

**Re-run** (from the repo root; `DATA` is the private data folder, never committed)

```
cd docs/experiments/2026-12-27-site-model
pip install numpy pandas pyarrow scikit-learn          # made with 2.5.5, 3.1.2, 26.0.1, 1.10.0
python fetch.py DATA                                   # once: 1,014 weighted calls, 9 minutes
python run.py DATA --audit --robust                    # 9 minutes, 4 processes; without the flags, 2 minutes
```

**Credits.** Land cover: ESA WorldCover 2021 v200, CC BY 4.0 (ESA WorldCover project / contains modified Copernicus
Sentinel data (2021) processed by the ESA WorldCover consortium). Forecasts: HRDPS, Environment and Climate Change
Canada, through Open-Meteo (CC BY 4.0). Observations: Environment and Climate Change Canada, BC Wildfire Service, BC
Ministry of Transportation and Infrastructure, Parks Canada, Avalanche Canada, Kananaskis Country and the other
station owners. The method, the features and the input pairs files come from PR #48 (closed; branch
`block/B2`: `research/build_pairs.py`, `research/gis.py`).

---

## Fixed before scoring

Written and committed before any score of this block was computed. The result goes above this section; this section
is not edited afterwards except to mark a deviation as one.

**Question.** Should a correction learned from terrain and 10 m land cover at open stations go on top of the app's
global HRDPS fit at places with no station?

**Comparisons** (HRDPS only, no model averaging; trained on open stations, scored on open stations; a scored station's
~100 km block and its winter are never trained on unless stated):

| | data | baseline | role |
|---|---|---|---|
| E2 | short lead with 700 hPa, 1 Oct to 20 Jan, winters 2024-25 and 2025-26, each trained on the other | the app's fit (`calib.fit_global`) | **decides** |
| E3 | 26 Oct to 10 Dec 2026, trained on both E2 winters | the app's fit | check |
| E1 | day-ahead, two whole winters, each trained on the other | a 10 m scale fit (no 700 hPa exists at this lead, so not the app's fit) | information |
| E0 | the audit's two numbers, rebuilt its way | as in the audit | reproduction |

In E1-E3 the baseline is refitted in the scored period (about 45-day windows, stations outside the scored block), as
the app does, and every candidate is a correction **on top of that same fit**, learned relative to it in the training
winter. Candidate and baseline differ only by the correction. 2024-25 short-lead data is downloaded for this block
and nobody has looked at it. The other data were seen by the audit, which also set the tree model's features and
settings.

**Forms** (settings in `run.py`, not tuned):
- `table`: one factor per cell, terrain position (3) x tree cover (3).
- `linear`: about 17 coefficients, least absolute error, numpy only. `linear, no GIS` drops terrain and land cover.
- `trees`: the gradient boosting of PR #48 (scikit-learn). `trees, no GIS` and `trees, terrain only` separate the parts.
  "No GIS" still has height above model ground, lapse rate, hour, gust and elevation: the small gains together.

**Score.** Windy-hour MAE, km/h, one vote per station; windy = observed, HRDPS 10 m or the fixed blend at least 20.
95 % bootstrap over ~100 km blocks.

**Gates.** Today's: windy at least 0.3 better, all hours at most 0.3 worse. B11's: windy at least 0.15 better with the
whole interval below zero, all hours at most 0.3 worse.

**Verdict.** A form ships only if all hold:
1. E2 passes B11's gate in both directions on all open stations;
2. 1500-2200 m (where the kite spots are), both directions pooled, passes B11's gate on its own;
3. no elevation band or tree cover class is clearly worse in E2 pooled (interval above zero);
4. E3 has windy change below zero and all hours at most 0.3 worse.

The smallest passing form is the one to build (`table`, then `linear`, then `trees`). If 1, 3 and 4 hold and only 2 is
undecided (interval spans zero), the answer is **data missing**, not ship: no elevation switch is chosen after seeing
the scores. Otherwise **don't ship**.
