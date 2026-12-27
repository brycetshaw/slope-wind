# Land cover site model at pins: offline result

## Answer: not yet. The data at kite-spot height is missing.

Do not build it from this evidence. Across all open stations a terrain and land-cover correction clearly beats the
app's own fit. At 1500-2200 m, where the kite spots are, the gain is not established: 18 stations, and the pass
depends on the random seed. The rules below, taken literally, say **ship** for `trees` (and data missing for
`linear`, don't ship for `table`). That pass clears zero by 0.01 km/h, and a check added after seeing it does not hold
it up, so the answer here is more cautious than the rules.

**1500-2200 m** (change in windy MAE, km/h, negative is better; 95 % interval)

| `trees` against | result | stations |
|---|---|---|
| the app's fit, short lead, two winters (E2) | -0.58 [-1.24, -0.01], all hours +0.20 | 18 |
| the same, 9 reruns (seed, block split) | -1.07 to -0.53; passes B11's gate in **4 of 9** | 18 |
| the same, one block left out at a time | -0.71 to -0.43; interval below zero in 3 of 12 | 17 or fewer |
| the app's fit, autumn 2026 (E3) | -1.02 [-1.90, -0.13] | 23 |
| itself without terrain and land cover, E2 | -0.23 [-1.20, +0.50]: **land cover adds nothing shown here** | 18 |

**All open stations**, against the app's fit (E2, 181 stations, baseline 11.19 km/h; E3, 152 stations, 11.53)

| form | E2 2024-25 | E2 2025-26 | E2 all hours | E3 | today's gate | B11's gate |
|---|---|---|---|---|---|---|
| `table` | +0.08 [-0.06, +0.24] | +0.08 [-0.08, +0.26] | -0.06 | -0.03 [-0.22, +0.18] | fail | fail |
| `linear` (numpy only) | -0.58 [-0.86, -0.29] | -0.80 [-1.09, -0.52] | -0.27 | -0.25 [-0.54, +0.04] | E2 pass, E3 fail | E2 pass, E3 fail |
| `trees` | -1.11 [-1.42, -0.78] | -1.22 [-1.59, -0.85] | -0.17 | -0.87 [-1.17, -0.60] | pass | pass |
| `trees, no GIS` | -0.62 [-0.87, -0.35] | -0.70 [-1.04, -0.36] | +0.02 | -0.61 [-0.93, -0.31] | pass | pass |

- **Land cover and terrain** are worth -0.49 [-0.74, -0.23] of the trees' -1.18 (both winters pooled). The rest is the
  small gains together: height above model ground, lapse rate, hour, gust, elevation.
- **Forest:** no tree-cover class or elevation band is clearly worse with `trees`. Above 2200 m it reads worse (+0.66
  [-0.45, +1.21], 12 stations). `table` makes 800-1500 m and 30-60 % tree cover clearly worse.
- **Go/no-go barely moves:** for "20-62 km/h" the hit / false-alarm rate is 0.48 / 0.31 today, 0.50 / 0.30 with
  `trees`, 0.48 / 0.27 with `linear`.
- **Smallest form:** neither small form is good enough (`table` does nothing, `linear` fails at 1500-2200 m: +0.13
  [-0.29, +0.64]). `trees` needs scikit-learn to train. Running it needs only numpy if the trees are exported as
  arrays (not built or tried here).
- **Day-ahead** (E1, two whole winters) `trees` gains -2.14 [-2.78, -1.51], -4.13 [-5.47, -2.87] at 1500-2200 m, but
  against a 10 m scale fit that is much weaker than the app's, so it says nothing about shipping.
- **The audit's numbers reproduce** (E0): -0.56 [-0.92, -0.21] for land cover day-ahead (audit -0.50) and -1.21
  [-1.48, -0.93] against a 700 hPa fit, weeks hidden (audit -1.17).

**What is missing, in the order to get it**
1. **More open stations at 1500-2200 m.** With 18 the interval is about ±0.6 to ±0.8. To judge a gain of 0.6 four times
   in five would take about three times as many (a square-root estimate, not tested).
2. **The rest of the winter at short lead.** E2 stops at 20 January. 21 January to 30 April for both winters is about
   1,800 weighted Open-Meteo calls, over this block's cap.
3. **Winter 2026-27**, which the live ingest is already archiving: run this again in April 2027 as a third winter.
4. **Real pins.** Every score is at stations. Not compared: WindNinja, pins that borrow a reference station, lead
   beyond the first hours against the app's fit.

**Other limits.** "Open" stations are picked from their whole record, scored winter included. The 90 m elevation
model used for the terrain features has no recorded source, and the ingest's 30 m one would give somewhat different
features. E3's autumn and the 2025-26 winter had been seen by the audit; 2024-25 at short lead had not.

**Departures from the rules below:** the trees train on every third row (as in the audit; set for run time before
any score was seen); the app's fit is refitted per window of about 56 days on 3-hourly rows; the reruns and
leave-one-out checks were added after the first scores and made the answer more cautious.

**Re-run** (from the repo root; `DATA` is the private data folder, never committed)

```
cd docs/experiments/2026-12-27-site-model
pip install numpy pandas pyarrow scikit-learn          # made with 2.5.5, 3.1.2, 26.0.1, 1.10.0
python fetch.py DATA                                   # once: 1,014 weighted calls, 9 minutes
python run.py DATA --audit --robust                    # 9 minutes, 4 processes; without the flags, 2 minutes
```

The plain run takes 2 minutes, not 1: most of it is fitting trees and the app's fit per hidden block.

**Credits.** Land cover: ESA WorldCover 2021 v200, CC BY 4.0 (ESA WorldCover project / contains modified Copernicus
Sentinel data (2021) processed by the ESA WorldCover consortium). Forecasts: HRDPS, Environment and Climate Change
Canada, through Open-Meteo (CC BY 4.0). Observations: Environment and Climate Change Canada, BC Wildfire Service, BC
Ministry of Transportation and Infrastructure, Parks Canada, Avalanche Canada, Kananaskis Country and the other
station owners. The method and features start from PR #48.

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
