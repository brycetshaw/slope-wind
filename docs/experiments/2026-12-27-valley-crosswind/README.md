# Valley turn: winds across the valley (27 Dec 2026)

**Why.** At Sunshine Meadows (valley axis 131°/311° from the terrain) every model had 218–228° for noon on 28 Dec, and
the pin showed SSE for some and WNW for others: the turn went 80 % of the way to whichever end of the axis was nearer,
and square to it that is a coin toss.

**Test.** `fade_test.py`: the calibration's own hidden-station test (rule chosen on 3 of 4 station groups, scored on the
fourth; hours of 15 km/h or more) on the 30 days of pairs the app serves. The turn is multiplied by a fade: full up to
some angle off the axis, nothing at 90°.

| Model | Mean gain now | Fade from 45° | Mean error, hours ≥ 75° off the axis: unturned | turned now | fade from 45° |
|---|---|---|---|---|---|
| AIFS | 3.8° | 3.5° | 34° | 36° | 33° |
| ECMWF | 4.6° | 3.7° | 32° | 35° | 32° |
| GDPS | 2.4° | 2.7° | 30° | 33° | 30° |
| GFS | 3.8° | 3.0° | 31° | 33° | 30° |
| HRDPS | 1.5° | 1.4° | 29° | 29° | 28° |
| RDPS | 2.8° | 2.9° | 31° | 32° | 31° |
| RRFS | 1.8° | 1.4° | 36° | 37° | 35° |

The gain is the mean over the stations each rule covers, and the rules cover different numbers of stations.

**Decision.** Fade from 45°, fixed, not another thing to fit. Starting at 30° or 60°, or cos², gave much the same.
The 3° gate is unchanged, so models near it (RDPS, GDPS, GFS) may lose the turn at a calibration.

**Not done.** Leaving out high ground. At stations from 1,900 m the models don't agree on whether the turn helps (with
the fade: RRFS +3.2°, GFS +2.0°, ECMWF +0.5°, HRDPS −0.4°, GDPS −0.9°, AIFS −1.0°, RDPS −1.2°), and that is 15–22
stations a model, too few to set a limit by.
