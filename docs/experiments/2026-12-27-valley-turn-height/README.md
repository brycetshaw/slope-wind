# Valley turn: not on high ground (27 Dec 2026)

**Why.** With the crosswind fade live, Sunshine Meadows (2,375 m, valley axis 131°/311°) still looked wrong for 15:00 CST
on 27 Dec: HRDPS and RRFS had WSW and SW, the others WNW. Before the valley turn every counted model had 236–260°.
A wind from 252–260° is 51–59° off that axis: the fade starts at 45°, so most of the turn is left.

**Test.** `height_test.py`: the calibration's own hidden-station test (rule chosen on 3 of 4 station groups, scored on the
fourth; hours of 15 km/h or more; fade from 45°) on the 30 days of pairs the app serves, split by station elevation.
In brackets the 90 % range from resampling stations.

| Model | Gain at ≥ 1,900 m | Stations | Gain below 1,900 m, rule refitted there |
|---|---|---|---|
| AIFS | −0.8° [−4.5, 2.8] | 20 | 3.9° [2.3, 5.5] |
| ECMWF | 0.5° [−3.9, 5.1] | 22 | 4.1° [2.6, 5.5] |
| GDPS | −0.7° [−4.6, 3.3] | 22 | 3.0° [1.7, 4.4] |
| GFS | 1.5° [−3.3, 5.8] | 20 | 2.8° [1.2, 4.4] |
| HRDPS | −0.6° [−3.2, 2.0] | 22 | 1.5° [0.6, 2.6] |
| RDPS | −1.0° [−4.7, 2.7] | 22 | 3.2° [2.0, 4.6] |
| RRFS | 2.5° [−0.7, 5.4] | 19 | 1.0° [0.1, 1.8] |

A limit of 1,700 or 2,100 m gives the same picture: no model with a gain clear of zero above, the gain kept below. One band goes the other way: GFS gains 9.4° [4.6, 14.5] at 1,900–2,200 m, but on 7 stations, and
loses 2.7° above that.

**Effect on the 3° gate.** `axis.valley_turn` itself on the same pairs (it averages over the stations the rule covers; the
table above counts the others as 0):

| Model | All stations | Below 1,900 m |
|---|---|---|
| AIFS | 3.4° | 3.9° |
| ECMWF | 3.7° | 4.3° |
| GFS | 3.0° | 3.5° |
| RDPS | 2.9° (fails) | 3.3° |
| GDPS | 2.7° (fails) | 3.2° |
| HRDPS | 1.3° (fails) | 1.6° (fails) |
| RRFS | 1.5° (fails) | 1.3° (fails) |

So with the limit RDPS and GDPS keep the turn at low pins, where they would have lost it.

**Decision.** No valley turn from 1,900 m up, in the test and at pins. The crosswind note of the same day left high
ground in because there were too few stations to set a limit by. That had the burden the wrong way round: a
correction ships only where it wins. The 3° gate is unchanged.

**Also looked at** (not in the script). How enclosed a spot is (`hmean`): nearly all of the gain is at stations with `hmean` of 4° or more, but a
limit there didn't raise the hidden gain for most models, and Sunshine Meadows (4.1°) is on the edge of it. Fading the turn
earlier (30–60° or 20–45° off the axis) gave up a third to two thirds of the gain. Few high stations sit in a hollow
(5–6 with `hmean` ≥ 2°), so the turn is untested for enclosed high valleys: those pins now show the model's direction.
