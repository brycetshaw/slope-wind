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
