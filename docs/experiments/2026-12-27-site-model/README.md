# Land cover site model at pins: offline result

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
