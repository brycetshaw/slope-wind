# New snow from a settling snow depth

Investigation for plan block B13 (2026-12-21). No UI change yet. Script:
`docs/experiments/snow_new_2026-12-21.py <cache-dir> [end-iso] [stations.json]`. It fetches 15 days of hourly
Avalanche Canada measurements (public, read-only), ports `depthChange` and runs four estimators on them.
Data: API pulls of 21 Dec ~18Z, plus the live `/data/stations.json` from `slope-wind-web-1` for the ECCC gauge at
Yoho Park (WYL), 1.5 km from Bosworth Lower. The API series matched the live file reading for reading.

## Why the table says +4 cm / 24 h and −3 cm / 48 h

`depthChange` (web/src/lib/stations.ts) is the *net* change: the median of the 3 readings nearest the window's end
minus the median of the 3 nearest its start. Bosworth Lower, newest reading 21 Dec 17Z (94.0 cm):

| window | start median (readings) | end median | net | what happened in between |
|---|---|---|---|---|
| 24 h | 90.3 (20 Dec 16–18Z: 90.6, 90.3, 90.2) | 94.2 | **+3.9** | sank to 88.2 at 03Z, then rose 6 cm by 15Z |
| 48 h | 97.3 (19 Dec 16–18Z: 97.3, 98.2, 97.2) | 94.2 | **−3.1** | start sits on the top of the 19 Dec pulse; settled 9 cm, then the 6 cm of 21 Dec |
| 72 h | 72.7 (18 Dec 16–18Z) | 94.2 | +21.5 | ≈ 34 cm fell 18–21 Dec, ≈ 13 cm of it has settled |
| 7 d | 76.3 | 94.2 | +17.9 | — |

So the 48 h figure is right as a net change and useless as a snowfall figure: the window opens on the 19 Dec
peak, and the 18–19 Dec snow settled faster than the 21 Dec snow refilled it. Yoho Park's gauge says it snowed
7.1 mm in that 24 h and 7.4 mm in 48 h. Net change will always read low after a storm, because new snow settles
at tens of percent a day. Bryce's reading (a dip to ≈88.5, then 94) is the right one: the dip-to-peak rise is the
new snow.

## The source has no HN24 board

Avalanche Canada's `newSnow` field is the hour's rise of `snowHeight`, rounded to whole cm, given only on rising
hours (18 Dec 19Z: HS +11.6 → `newSnow` 11; 20Z: +7.5 → 8). It is not an independent board, and it carries every
sensor glitch (below). ECCC SWOB gives depth only. Nothing in our feeds is a manual HN24/HST.

## Noise in the real series

- **Jitter**: ±0.3–0.6 cm hour to hour at Bosworth (0.1 cm resolution); ±1 cm at Sunshine and Fidelity (whole cm).
  Summing raw positive steps counts it as snow: Bosworth 7 d raw sum 53.7 cm vs 39.9 smoothed.
- **Fixed-value spikes**: single readings of 220.9 / −253.5 / −204.1 / −198.7 (Bow Summit, 6 times in 15 days), 314.7
  (Burstall, 3 times), 328 and 286 (Sunshine, 19 Dec). Summed raw they make 598 cm of "new snow" at Bow Summit.
  They are always isolated: a 5-reading median test (drop anything >10 cm off it) removes every one.
- **Wind**: Bosworth Lower has no anemometer. Bosworth Upper (535 m higher) blew 70 km/h, gusts 127, from the west
  at 18 Dec 20Z, the hour Lower rose 7.5 cm after 11.6 cm the hour before. Yoho Park's gauge caught 11.1 mm in the
  same two hours and its own depth rose 53→70 cm, so this was mostly real snowfall; how much was drift into the
  site can't be told from depth alone. Scouring shows as a drop, deposition as a rise.

## Four estimators

All run on the cleaned series (spike test, then a centred 3 h median), except (d).

- **(a) Ratchet, 1 cm floor** (shipped with 1.5 cm, rises counted only when *more* than that above the base, to kill whole-cm flicker). A base follows the series down at once, and up only when the series is ≥1 cm above
  it. Each such rise counts. Slow snow (0.3 cm/h) still adds up, jitter below the floor does not. Settling between
  pulses is credited, because the base follows it down. Wind: a scour-then-refill cycle is counted again.
  The floor hardly matters after smoothing: Bosworth 7 d is 39.6 / 39.9 / 39.2 / 38.0 cm at 0.5 / 1 / 1.5 / 2 cm.
- **(b) Storm rise.** Storm total = highest − lowest before it. Only new highs count. The storm ends after 12 h
  with no new high, or when the depth drops below its low. It doesn't count dips (drift cycles, jitter) inside a
  storm, but it also misses settling between pulses, so it reads a little low in long storms.
- **(c) Settlement-adjusted.** (a), plus the settling hidden inside the rising hours. Each rise leaves
  f × rise of settleable snow that sinks at k per day. Fitted on Bosworth's quiet 12–15 Dec decay:
  HS = 71.1 + 22.9·e^(−0.63 t/day), so k = 0.63/day and f = 22.9 / (95.1 − 52.5) = 0.54. The adjustment only
  goes into hours that already show a rise. An earlier version added it back every hour, and settling then fed on
  itself into 300 cm a week. Wind: same as (a).
- **(d) Avalanche Canada `newSnow` summed.** Unsmoothed rises: jitter counts, spikes count in full.

New snow (cm) up to 21 Dec 17–18Z; the gauge column is precipitation in mm:

| station | window | net `depthChange` | (a) ratchet | (b) storm | (c) settled | (d) newSnow | gauge mm |
|---|---|---|---|---|---|---|---|
| Bosworth Lower | 24 h | +3.9 | 5.6 | 5.8 | 6.1 | 7 | 7.1 (Yoho Park) |
| Bosworth Lower | 48 h | −3.1 | 5.6 | 5.8 | 6.1 | 9 | 7.4 (Yoho Park) |
| Bosworth Lower | 72 h | +21.5 | 34.6 | 30.4 | 36.6 | 42 | 24.6 (Yoho Park) |
| Bosworth Lower | 7 d | +17.9 | 39.9 | 37.1 | 42.0 | 56 | 27.3 (Yoho Park) |
| Fidelity | 48 h | −20 | 0 | 0 | 0 | 13 | 3.3 |
| Fidelity | 7 d | +24 | 70 | 65 | 79.5 | 96 | 80.2 |
| Sunshine | 7 d | +16 | 38 | 34 | 41.3 | 510 | — |
| Bow Summit | 7 d | +5.6 | 25.4 | 25.2 | 26.5 | 598 | — |
| Burstall Pass | 7 d | +10.1 | 33.2 | 34.1 | 34.5 | 274 | — |

Bosworth Lower by local (MST) day, (a) / (b) / (c) / (d), and Yoho Park mm: 18 Dec 27/26/28/32 (16.2 mm),
19 Dec 4/2/4/6 (2.4), 20 Dec 0/1/0/3 (0.2), 21 Dec 6/5/6/5 (6.9). Densities implied by (a) against the gauges
are 70–120 kg/m³, which is plausible for cold snow at −6 to −9 °C. That is a sanity check, not a calibration.

What the numbers say:
- (a), (b) and (c) agree within about 20% everywhere (closest at Bosworth 24 h, widest at Fidelity 7 d). They differ in how they fail, not in level.
- (c) adds 4–15%, which is about the settling that happens inside rising hours at hourly resolution. It needs k
  and f fitted from one storm at one station. Not worth that yet.
- (d) and raw sums are unusable without the spike filter. Once filtered they are (a) without smoothing, and read
  high from jitter.
- Fidelity shows the problem clearly: net −20 cm over 48 h while the gauge caught 3.3 mm. The estimators say 0
  new, which is the right answer.

## Display options

**Option 1: a "New snow" row in the station view's totals table.** It goes under "Snow depth", with the same
24 h / 48 h / 72 h / 7 days columns. Bosworth now would read `≈6 cm` / `≈6 cm` / `≈35 cm` / `≈40 cm` in that row,
and keep `+3.9` / `−3.1` / `+21.5` / `+17.9` labelled "Net depth change". Hint line: "New snow: the depth's rises
added up (one wild reading and sub-cm wobble ignored). Settling hides some, so it reads low. Wind-blown snow
counts." The Stations tab's 24 h column can switch to new snow, e.g. "6 new · +4 net". Cost: one function next to
`depthChange` and one table row.

**Option 2: new-snow bars on the snow-depth chart.** Keep the depth line and draw a bar of (a)'s new snow per
local day (or per 6 h) under it, labelled in cm. Add a storm caption from (b): "18–19 Dec: ≈30 cm, settled to
+21". This shows snow falling while the pack settles, which a number can't. It needs a second y-scale or a bar
lane in `Chart`.

**Recommendation: Option 1 with estimator (a).** It answers the question the 24/48 h columns raise, in the place
the user is already looking, at about the cost of `depthChange`. (a) is the simplest of the three that agree. It
needs no fitted constants and works on 3-hourly feeds too: the 3 h median then spans 3 readings, which is the same
trade `depthChange` already makes. Option 2 makes a good follow-up once the function exists.

Sketch for `stations.ts`: `newSnow(st, hours, now): number | null`. Take readings in the window plus 2 before it.
Drop any >10 cm off the median of its 5 neighbours (or outside 0–500). Take a centred median of 3. Ratchet with a
1 cm floor. Sum the rises that end inside the window. Return null when fewer than 80% of the window's expected
readings exist, or when `depthChange` says "jump". Two behavioural tests: a settling-only series gives 0, and a
series with one 314.7 spike plus a 6 cm rise gives ≈6.

## Unverified / open

- Five Rockies stations and one storm cycle (8–21 Dec). Not checked: coastal wet snow, rain-on-snow (the depth
  drops while it is precipitating), or sparse 3-hourly MoTI feeds.
- Drift vs snowfall is unresolved at stations without a nearby gauge. The "wind-blown snow counts" caveat stays.
- k = 0.63/day and f = 0.54 come from one storm at one site. Literature settling rates vary with temperature.
- Whole-cm feeds (Sunshine, Fidelity) read 0–1 cm on quiet days. A slow 1 cm oscillation lasting several hours
  could still pass the 3 h median. Watch for false 1–2 cm "new" in quiet weeks.
