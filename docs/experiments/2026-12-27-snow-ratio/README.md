# Snow depth from forecast water: does a settled ratio or in-step temperature help?

Plan block B15. No app code changes here. The result decides what B16 ships.

## Pass rules (written and committed before any forecast was downloaded or scored)

Known beforehand: an audit with **measured** pillow water found 0.72 cm per mm beats 10:1 (24 h error 5.44 to
4.20 cm, fitted 2025-26, scored 2026-27). Its step-end temperature comparison was against hourly steps, not depth.
Neither used forecast water. Only observation coverage was looked at to choose the numbers below.

### Data
- BC automated snow weather stations (pillows): depth (SD), water (SW), air temperature (TA). A day is the 24 h
  ending 16:00 UTC. Seasons: fit 2 Oct 2025 to 30 Apr 2026, score 2 Oct 2026 to 26 Dec 2026.
- Forecasts: Open-Meteo previous-runs API, HRDPS and ECMWF IFS, hourly precipitation and 2 m temperature at the
  pillow's elevation. "Lead 0" is the stitched newest run; "day 1/2/3" are the runs from 1/2/3 days earlier.
- Measured new snow ("truth"): the app's station rule (`newSnow`: spike filter, 3 h median, rises above 1.5 cm)
  over the 24 h window, or over 72 h for three-day totals. 80 % of the hours must be there.
- Shown new snow: hourly forecast water x the app's snow fraction (all snow at -0.5 C, all rain at 1.5 C) x the ratio,
  summed over the window. 23 of 24 forecast hours must be there.

### Stations (deterministic, from observation coverage only)
- Eligible: a valid truth and water reading on at least 145 days of 2025-26 (fit) or 60 days of 2026-27 (score).
- "Rockies": region `columbia_kootenay`, plus any pillow within 150 km of the straight line from 53.8 N 120 W to
  49 N 114.1 W (the Alberta border south of 53.8 N, approximated).
- Ordered by the SHA-1 of the station id. 20 fit stations (6 of them Rockies) are taken first. Scoring stations are the
  others that are eligible to score: all the Rockies ones, then more in that order, up to 64. Fit and score never share
  a station.

### Candidates
Ratio (cm of settled new snow per mm of snow water; baseline 1.0):
- **M (measured water)**: the constant minimising the 24 h absolute error when the input is the pillow's own water gain,
  fitted on every eligible 2025-26 station that is not a scoring station, days with gain >= 5 mm and day-mean TA < -0.5 C.
  It answers: how deep is a millimetre of water that did fall.
- **F (forecast water)**: the constant minimising the 24 h absolute error with HRDPS lead 0 as input, fit stations,
  2025-26 event days. It answers: what multiplier on the forecast number lands closest to the depth sensor. It folds in
  the model's water bias and its errors, so it is not a property of snow.

Temperature inside long steps (ratio 1.0): HRDPS and ECMWF hourly water summed into 3 h and into 6 h steps aligned to
the window end. **Baseline** takes the snow fraction at the step's end temperature (the app now). **Candidate** takes
temperature linear from the previous step end to this one, and averages the snow fraction at each hour end. Nothing is
fitted. Days with measured day-mean TA from -3 to +4 C and at least 1 mm of forecast precipitation.

### Scoring
- Scored days for the ratio: forecast snow water >= 2 mm (that model's own) or measured new snow >= 5 cm.
  Three-day totals: non-overlapping windows with forecast snow water >= 5 mm or measured >= 5 cm; for the step test,
  windows with mean TA -3 to +4 C and at least 1 mm of precipitation.
- Error: mean absolute error in cm. Gain = baseline error minus candidate error.
- Interval: 95 %, 2,000 two-way bootstrap draws (stations and calendar weeks resampled independently), seed 1.

### A candidate ships only if all of these hold, at lead 0
1. HRDPS 24 h: the interval of the gain is wholly above zero.
2. HRDPS three-day totals: error no worse than the baseline.
3. HRDPS 24 h at the Rockies scoring stations: error no worse than the baseline.
4. ECMWF: 24 h, three-day and Rockies errors all no worse than the baseline (one ratio serves every model).

For the step test the candidate must pass 1 to 4 for both 3 h and 6 h steps.
If both M and F pass, M ships, unless F's error is lower than M's with an interval clear of zero.

### Reported but not part of the rules
Bias and total shown / total measured (absolute error favours under-calling when the forecast is poor, so this is
what tells "closer" from "right"); error by lead (day 1 to 3); the 25-75 % range of measured cm per mm; other truths
(net depth change; a 2.5 cm floor); the sensors' false new snow on dry days; agreement of 3 h and 6 h steps with
hourly ones.

## Budget
At most 1,500 weighted Open-Meteo calls; about 1,420 planned.

---

## Results (27 December 2026)

| Candidate | By the rules above |
|---|---|
| Ratio M, measured water (0.58 cm/mm) | **Don't ship.** ECMWF three-day totals and Rockies are worse than 10:1. |
| Ratio F, forecast water (0.58 cm/mm) | **Don't ship.** Same, and it is the same number as M. |
| Temperature inside 3 and 6 h steps | **Don't ship.** HRDPS 24 h gains +0.06 [-0.04, +0.16] and +0.12 [-0.12, +0.38] cm: not clear of zero. |

Both ratios pass every HRDPS rule. The requirement that ECMWF be no worse (rule 4) is stricter than the plan's
wording; it was fixed before scoring, and it is what fails them.

### Ratio, lead 0, 2026-27 at 64 held-out stations (21 Rockies)

Error in cm, 10:1 to candidate, and the gain with its 95 % interval.

| 0.58 cm/mm (M) | n | 10:1 | 0.58 | gain |
|---|---|---|---|---|
| HRDPS 24 h | 1589 | 5.43 | 4.69 | +0.74 [+0.20, +1.37] |
| HRDPS 3 days | 906 | 8.62 | 8.41 | +0.21 [-0.86, +1.56] |
| HRDPS 24 h Rockies | 587 | 4.86 | 4.60 | +0.26 [-0.19, +0.72] |
| ECMWF 24 h | 1755 | 4.89 | 4.54 | +0.34 [-0.15, +0.90] |
| ECMWF 3 days | 944 | 8.14 | 8.31 | -0.17 [-1.28, +1.04] |
| ECMWF 24 h Rockies | 612 | 4.57 | 5.05 | -0.48 [-0.94, +0.01] |

F, fitted on HRDPS, also came out at 0.58 (1,391 station-days, 20 stations); its rows differ by at most 0.02 cm.
M was fitted on 1,247 station-days at 36 stations. The same forecast fit with ECMWF gives 0.67 (report only).

**Closer is not the same as right.** The gain comes from calling less:

| 2026-27, held-out stations | 10:1 | 0.58 | measured |
|---|---|---|---|
| Total shown / total measured, HRDPS, all / Rockies | 1.01 / 0.85 | 0.58 / 0.49 | 1 |
| Total shown / total measured, ECMWF, all / Rockies | 1.02 / 0.75 | 0.59 / 0.43 | 1 |
| Event-day bias, HRDPS (cm) | +1.04 | -2.46 | 0 |
| Mean on the 199 days with 15 cm or more, HRDPS (cm) | 21.8 | 12.6 | 22.4 |
| Mean on the same days, ECMWF (cm) | 19.0 | 11.0 | 22.4 |

A forecast that misses where and when it snows has less absolute error if it says less. With 0.58 a big day would
show as about half of what the sensor records, and Rockies totals, already low at 10:1, as under half.

### Which cm per mm? (25-75 % range)

| Water | Stations, season | 25-75 % | median | n (station-days) |
|---|---|---|---|---|
| Measured (pillow) | all, 2025-26 | 0.40-0.93 | 0.64 | 3340 |
| Measured (pillow) | all, 2026-27 | 0.44-1.00 | 0.71 | 1138 |
| Measured (pillow) | Rockies, 2025-26 / 2026-27 | 0.42-0.94 / 0.50-1.00 | 0.67 / 0.75 | 1256 / 429 |
| Forecast HRDPS | scoring set, 2026-27 | 0.37-1.05 | 0.69 | 828 |
| Forecast ECMWF | scoring set, 2026-27 | 0.36-1.18 | 0.74 | 853 |
| Forecast HRDPS / ECMWF | fit set, 2025-26 | 0.29-0.96 / 0.31-1.23 | 0.63 / 0.72 | 814 / 806 |

Days with 5 mm or more of water; measured-water rows also need a day mean below -0.5 C. The range is about twofold,
and about threefold or more with forecast water. On cold days HRDPS had 0.87 (fit) and 0.92 (score) of the pillow's
water, ECMWF 0.75 and 0.92.

M is below the audit's 0.72 mainly by method: the audit kept only days where the depth rose and took a plain
median (0.67 here on 2025-26), while M keeps days with no rise and weights by water, as the error does.

### By lead (2026-27, same days for every lead the archive has)

| Model, lead | n | error 10:1 / 0.58 (cm) | bias 10:1 / 0.58 (cm) |
|---|---|---|---|
| HRDPS 0 | 1589 | 5.43 / 4.69 | +1.04 / -2.46 |
| HRDPS day 1 | 1589 | 5.84 / 4.79 | +1.40 / -2.25 |
| ECMWF 0 | 1755 | 4.89 / 4.54 | +0.60 / -2.49 |
| ECMWF day 1 | 1755 | 5.11 / 4.68 | +0.45 / -2.58 |
| ECMWF day 2 | 1755 | 5.07 / 4.76 | +0.10 / -2.78 |
| ECMWF day 3 | 1755 | 5.33 / 4.98 | -0.06 / -2.88 |

HRDPS has no day 2 or 3 in this archive. These are autumn and early winter only.

### Temperature inside 3 and 6 h steps (ratio 1.0, 2026-27, 64 stations)

| Model, step | against depth, 24 h: gain (cm) | 3 days | Rockies 24 h | against hourly steps: error (mm), step end to interpolated |
|---|---|---|---|---|
| HRDPS 3 h | +0.06 [-0.04, +0.16] | +0.14 [-0.03, +0.38] | +0.09 [+0.01, +0.23] | 0.33 to 0.26 |
| ECMWF 3 h | +0.03 [-0.02, +0.08] | +0.05 [-0.02, +0.12] | +0.03 [-0.01, +0.08] | 0.19 to 0.10 |
| HRDPS 6 h | +0.12 [-0.12, +0.38] | +0.26 [-0.12, +0.81] | +0.17 [-0.00, +0.51] | 0.67 to 0.46 |
| ECMWF 6 h | +0.10 [-0.01, +0.22] | +0.20 [+0.04, +0.41] | +0.09 [-0.01, +0.26] | 0.49 to 0.28 |

n = 1,135 (HRDPS) and 1,402 (ECMWF) station-days. Every gain is positive, and against hourly steps the change
clearly helps (all four intervals above zero; 6 h days off by 3 mm or more fall from 5.9 to 2.6 % for HRDPS and
3.1 to 0.8 % for ECMWF). The depth sensors cannot resolve a 0.1 cm change on a 4 cm error. The rule asked for
that, so the answer is "don't". Shipping it as an arithmetic fix would be a separate decision.
On 2025-26 at the fit stations (not part of the rules) the signs are mixed around zero for HRDPS 24 h and 3 days.

### Sensor noise, and what "measured" means

- On cold days with a dry gauge and a steady pillow, the station rule still reports 0.75 cm (2025-26) and 0.99 cm
  (2026-27) of new snow a day on average; 24 and 29 % of days are above zero and 8 and 12 % are 3 cm or more.
  Some may be snow the gauge missed. It adds error to the baseline and the candidates alike.
- "Is 10:1 too high?" depends on the depth rule. HRDPS total shown at 10:1 over total measured is 1.01 with the
  station rule, 1.16 with a 2.5 cm floor and 1.54 with net 24 h depth rise (which lets settling of the old snow
  cancel new snow). ECMWF: 1.02, 1.17, 1.55.
- Refitted on other truths: net rise gives M 0.47, F 0.44; 2.5 cm floor gives M 0.56, F 0.55. The gain of 0.58
  over 10:1 stays positive under both (+1.71 and +0.96 cm, HRDPS 24 h), so the direction of the day-to-day result
  does not hinge on the rule. The size of the best ratio does.

### Looked at after scoring (not part of the rules; no decision rests on it)

The audit's 0.72, on the same held-out days: HRDPS 24 h +0.77 [+0.37, +1.23], three days +0.63 [-0.15, +1.62],
Rockies +0.44 [+0.08, +0.79]; ECMWF 24 h +0.43 [+0.09, +0.82], three days +0.32 [-0.44, +1.18], Rockies
-0.21 [-0.51, +0.09]. It would also fail rule 4 (ECMWF Rockies), and it also under-calls totals. It is a
candidate to test on new data, not one to ship from this run.

### What this cannot say
- The scoring season is 2 October to 26 December 2026: one autumn, no midwinter or spring.
- Pillows in BC only, in sheltered clearings: nothing about Alberta or wind-loaded slopes.
- Temperature is Open-Meteo's 2 m value at the pillow's elevation, not the app's ground-to-700 hPa interpolation.
  ECMWF's hourly values are themselves filled in from longer native steps.
- Lead 0 is a stitched short-lead series and flatters the models.
- The station rule was reimplemented in Python (with the depth-jump limit), not run from the web code.
- No candidate covers the other models (RDPS, GDPS, GFS, AIFS, RRFS).

## Re-running

    python snow_ratio.py score <data>/audit-2026-12-27 <data>/b15-snow-ratio

`<data>` is the local data folder kept outside git. It takes about 10 seconds and needs numpy. `fetch` with the
same arguments downloads what is missing; `stations` lists the station choice. This run used **1,404 weighted
Open-Meteo calls** (36 requests, all answered). Forecasts from Open-Meteo (CC BY 4.0). Contains information
licensed under the Open Government Licence - British Columbia.
