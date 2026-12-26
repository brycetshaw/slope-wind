# 0.52: a plain answer per spot, and a useful long-range forecast

Status: done 2026-12-26

Authority: merge and deploy as blocks pass review (Bryce, 2026-12-25: "yes merge and deploy as they pass review").

## Request (Bryce, verbatim, 2026-12-25)
I am finding the slope app project hard to parse and its not surfacing long range forecasts very well. On december 23rd, vermillion was excellent, lac des arcs was blown out, but I totally expected light-mod winds.
Also the longer range forecast isn't doing much for me, can we add more models?
Also the pin/spot view is showing a lot of numbers for winds.. can we distill it down to a more simple result (and surface an expanded view if someone clicks a button)?
I have worked partway throught editing this page.. can you remove from the site the things I have deleted there (spot review doc)

## Evidence: Dec 23 (km/h, 11:00-17:00 MST)
| | measured nearby, wind (gust) | model 10 m wind at the pin | model gust at that station |
|---|---|---|---|
| Lac des Arcs | Bow Valley, 9 km: 18-31 (45-55) | HRDPS 21-24, RRFS 23-32, ECMWF 12-15, RDPS/GDPS 7-11 | HRDPS 38-50, ECMWF 39-47, RDPS 14-29, GDPS 15-20 |
| Vermillion Lakes | Banff CS, 4 km: 8-20 (22-37) | every model 2-8 | ECMWF 26, HRDPS 2-25, RDPS/GDPS 4-8 |

- Lac des Arcs: the gusts gave it away, and the app hides them. The spot headline, the ranking and the kite filter use
  mean wind only, and gusts left the wind plot in 0.51. ECMWF carries gusts to 10 days.
- Vermillion: every model misses the valley wind. Banff CS's own fit lifts them to 7-14, still under the 20 measured.
- Pins use the province-wide fit. Borrowing the nearest station's fit is NOT a general answer: tried on the last
  30 days, hours with 15+ km/h measured, stations with a donor 5-10 km away and within 250 m of height: worse for
  HRDPS (8.9 -> 14.2 km/h typical miss), better at only 3 of 23. Same direction in every model and distance band tried.
- Days ahead (Open-Meteo previous runs, 10 m wind at the pin): 5 days out ICON said 21-22 at Lac des Arcs, GFS 13-14,
  AIFS 13-14, ECMWF 8-10, GDPS 5. One day at two spots: a hint, not a ranking.
- GDPS is cut to 5 days by SW_GDPS_LEADS in the homelab compose file; its files go to at least 240 h.

## Models to add (checked 2026-12-25)
| model | reaches | source | state |
|---|---|---|---|
| ECMWF AIFS (AI model) | 15 days | same open-data server and index format as our ECMWF | files present; has 10 m and 700 hPa wind, no gust in the index |
| NOAA GFS 0.25° | 16 days | NOMADS, .idx byte ranges like RRFS | f240 index present with 10 m and 700 mb wind; gust to confirm |
| ECMWF IFS, existing | 10 -> 15 days, 3-hourly early on | current source | 3 h and 360 h files present |
| GDPS, existing | 5 -> 7 days or more | current source | setting only |
| ICON | 7 days | DWD open data | parked: its directories answered 404 from here |

## Status
- S0 remove spots deleted in the review doc · deps none · integrated (#99 fd1cef7, reviewer ready), live in 0.52.0; pins Parker Ridge and Burstall Lake soft-deleted live
- A1 verdict rules (wind + gust) · deps none · integrated (#100 e6bbadc, reviewer ready after 2 fix cycles), live in 0.52.0
- A2 simple spot view with "More detail" · deps A1, V1 · integrated (#102 a71a640, reviewer ready after 1 fix cycle, 13,161 replayed verdicts match), live in 0.53.0 (homelab #106 313728c; healthy, page 200, new strings in bundle)
- A3 10-day outlook, spots by day · deps A1, A2 · integrated (#103 eb0bcc4, reviewer ready after 1 fix cycle, 303 tests + build pass, 1470 live day cells match the spot view), live in 0.54.0 (homelab #107 20a4bb5; healthy, page 200, new strings in bundle)
- M1 GDPS to 7 days, ECMWF to 15 days · deps none · integrated (#105 966114f, reviewer ready first time), live in 0.56.0 (homelab #109 5ef3d0b; 19:31Z: ECMWF 118 hours to Jan 9, GDPS 111 to Jan 1, all with gusts, files match the manifest)
- M2 add AIFS and GFS · deps M1 · integrated: step 1 live as 0.61.0 (#111 cf61f51, homelab #113 6029212), step 2 live 07:54Z Dec 26 (homelab #114 b9e8cc0): first pass 1741 s, no errors; own fits 09:14Z (369 stations each)
- V1 reference station for chosen spots · deps none · integrated (#101 776b713, reviewer ready after 1 fix cycle), live in 0.52.0; no pin paired yet
- F1 series files and manifest change together · deps none · integrated (#104 f3366f8, reviewer ready after 2 fix cycles, selftest 151 PASS), live in 0.55.0 (homelab #108 55cd117; full pass on cube: 281 checks, 0 mismatches, no errors logged, `state/publish` empty, container memory peak 1.2 GB)
- D1 gust limit 55, direction and peak gust on the day chips · deps A3 · integrated (#106 44d3476, reviewer ready after 1 fix cycle, 307 tests + build pass; live: Gusted out 18 to 3, great 4 to 4), live in 0.57.0 (homelab #110 1cacc88; healthy, page 200, new strings in bundle)
- D2 daily view with avalanche forecast · deps D1 · integrated (#107 8eb9ba3, reviewer ready after 1 fix cycle, 329 tests + build pass), live in 0.58.0 (homelab #111 eb2dd2e; healthy, page 200); avalanche section is a plain link until Bryce chooses
- D3 daily view leftovers · deps D2 · merged (#108 65c66c5, reviewed parts only, 333 tests + build pass), deployed as 0.59.0 (homelab #112 4f64368) · integrated (healthy, page 200, pins 26)
- D4 re-read failed files in open views · deps D3, M2 · integrated (#112 402135c, reviewer ready after 1 fix cycle, 347 tests; live as web 0.62.0, homelab #115 578c316, 22:30Z: healthy, page 200, pins 26)
- D5 avalanche ratings and highlights in the daily view · deps D2, D3 · integrated (#113, reviewer ready after 2 fix cycles, 352 tests; live as web 0.63.0)
- F2 prune old hours every 6 h, not hourly · deps F1 · integrated (#109 e968373; live in 0.61.0, homelab #113 6029212, 21:54Z: ingest up, page 200, pins 26, files match manifest); pass 230 s with nothing new (was 61 min), full IFS pass 21 min (was 112)
- F3 retry a failed snow build next pass · deps F2 · integrated (#110 4f3c766; live in 0.61.0)
- R release and verify live · deps all wanted blocks · integrated: web 0.63.0, pins 0.52.0, ingest 0.61.0, 7 models, page 200, 26 pins, files match manifest; live check of 43 spots x 11 days on Dec 26

## Blocks

### A1 · Verdict rules
- Goal: one pure function turns every model's wind and gust at a spot and time into: a word (Too light, Light, Good, Strong,
  Blown out), a wind range, a gust figure, a direction and whether it suits the spot, and a confidence (models agree or not).
  Gusts can raise the word: Dec 23 at Lac des Arcs must read Strong or Blown out, not light to moderate.
- When models disagree it says so and names the spread; it never averages it away. Missing gusts are "unknown", not calm.
- The word is added to the wind speed, never instead of it: the function returns the numbers too.
- Sky: a separate flag from total cloud over the daylight hours, sunny / mixed / overcast / unknown. Good wind (Good or Strong,
  from a direction that suits the spot) with a sunny sky is "Great day", the top mark. Overcast never lowers a good-wind day:
  it stays Good. Sun never lifts a day whose wind is wrong. Missing cloud data is unknown, not sunny.
- Spot ranking (`lib/spots.ts`) uses the same function, so list and spot view can't disagree.
- Owned: `web/src/lib/verdict.ts` + spec, `web/src/lib/spots.ts` + spec, and the calls into spots.ts in `PinsTab.tsx`, `usePinnedWinds.ts` (to pass gusts). Model/effort: opus/medium. Review: yes.
- Verifier: `cd web && npm run typecheck && npm test && npm run build`; spec has the Dec 23 numbers above as cases.

### A2 · Simple spot view
- Goal: the spot opens on the verdict word beside the actual wind speed number (Bryce: keep the number) with gusts, a direction badge, one confidence line, a weather line, and a day
  strip of verdicts. Everything there now (model table, charts, windgram, corrections, precipitation) sits behind
  "More detail", closed by default and remembered.
- Owned: `web/src/components/Detail.tsx`, new `SpotSummary.tsx`, `web/src/style.css`, `lib/settings.ts`. Model/effort: sonnet/medium. Review: yes.
- Verifier: as A1, plus screenshots at 390 px and desktop.

### A3 · 10-day outlook
- Also wires gusts into the spot list (A1 left `WindNow.gust` optional, as map frames carry no gusts), so a gust-blown spot
  can't show as "Good now". Adds `PinsTab.tsx`, `usePinnedWinds.ts` to the owned paths.
- Goal: a view with spots as rows and days as columns, each cell the best daylight verdict of that day; good days stand
  out, and sunny days with good wind ("Great day") pop out most, with a sun mark and not colour alone; each cell keeps its wind speed; tapping a cell opens that spot at that time. Days covered by coarse models only are marked lower confidence.
- Owned: new `web/src/components/Outlook.tsx`, `lib/outlook.ts` + spec, the tab entry in `App.tsx`. Model/effort: sonnet/high. Review: yes.
- Verifier: as A2.

### M1 · Longer ECMWF and GDPS
- Goal: GDPS to 7 days; ECMWF 3-hourly to 6 days, then 6-hourly to 15. Measure MB per run and pass time before and after.
- Owned: homelab `stacks/slope-wind/compose.yaml`, defaults in `ingest/slopewind/sources.py`. Model/effort: sonnet/medium. Review: yes.
- Verifier: `python -m slopewind selftest`; one ECMWF run fetched in a scratch data directory; container memory stays under its 3 GB.

### M2 · AIFS and GFS
- Goal: both as normal models: map, chart, verdicts, scoring. Labels in `web/src/lib/models.ts` and a colour in `point.ts`.
  A model with no fit yet shows its raw wind and says so.
- Owned: `ingest/slopewind/sources.py`, `archive.py`, `web/src/lib/models.ts`, `web/src/lib/point.ts`. Model/effort: opus/medium. Review: yes.
- Verifier: selftest; `once --models aifs,gfs --max-hours 12` in a scratch data directory; values at Banff CS within 1 km/h of the source file.

### V1 · Reference station for chosen spots
- Goal: a pin can name a station that stands for it (Vermillion -> Banff CS, Lac des Arcs -> Bow Valley). The spot then uses that
  station's fits and shows its live reading. Hand-picked only, because automatic borrowing failed above.
- The pair is shown on the spot ("uses Banff CS, 4 km"). Bryce picks the pairs (Q3).
- Owned: `pins/server.py` + test, `web/src/lib/pipeline.ts`, `web/src/lib/calib.ts`. Model/effort: opus/medium. Review: yes.
- Verifier: `python -m unittest` in pins/, web verifier, and Dec 23 replayed for both spots.

### F1 · Series files and manifest change together
- Found 2026-12-25: ingest rewrites a model's series files in place, then met, cloud, gust and snow, and only then saves the
  manifest. The browser drops a model whose file and manifest disagree. HRDPS is rebuilt hourly (48 times in 48 h, mostly to prune
  one old hour), so it vanishes from spot charts, verdicts and the outlook for minutes each hour.
- Goal: a browser never sees files and manifest that disagree for more than a moment, whatever step fails or restarts midway.
- Owned: `ingest/slopewind/ingest.py`, `series.py`, `store.py`, `checks.py`, README. Model/effort: opus/medium. Review: yes.
- Verifier: `python -m slopewind selftest`, with a check that fails on today's order.

### D1 · Gust limit 55, direction on the day chips
- Bryce, 2026-12-25: "a lot of the days called 'gusted out' are probably viable"; "the day-ly assessments should include a direction".
- Goal: gusts make a spot Blown out from 55 km/h (was 45); a mean wind of 45 still does. 39 to 54 in the gusts reads Strong gusts.
  Each day chip in the spot view shows the direction the wind comes from and marks a wrong one.
- Owned: `web/src/lib/{verdict,spotsummary,outlook}.ts` + specs, `SpotSummary.tsx`, `spotsummary.css`, `Outlook.tsx` (text only), README.
  Model/effort: sonnet/medium. Review: yes. Verifier: web typecheck, test, build.

### D2 · Daily view
- Bryce, 2026-12-25: tapping a day should open a daily view: when the wind is strong, gusty, dropping off; 10 m and 700 mb winds; direction,
  whether it turns through the day and is the same at all levels; what each model says; cloud, rising or falling, high or low; temperature;
  the region's avalanche forecast.
- Owned: new `DayView.tsx`, `dayview.css`, `lib/dayview.ts` + spec, `lib/avalanche.ts` + spec; wiring in `SpotSummary.tsx`, `Detail.tsx`,
  `App.tsx`, `Outlook.tsx`; README. Model/effort: sonnet/high. Review: yes. Verifier: web typecheck, test, build; headless screenshots.
- Avalanche source: `api.avalanche.ca/forecasts/en/products/point?lat=&long=` (JSON, CORS open, checked 2026-12-25).

### R · Release
- Tag, homelab pin, then: new images running, healthy, URL answers 200, new strings in the bundle.

## Not in this plan
- Importing descriptions, directions, day size and visibility from the review doc: no row is marked Approved yet.
- ICON, until a source that works is found. ECMWF ensemble odds: a sensible next step after A3.

## Decisions (Bryce, 2026-12-25)
- "add the assessment but do not remove the actual wind speed number" (simple spot view).
- Outlook, more models and reference stations: "sound good".
- "good wind with clear skies should pop out as really good (we can kite in overcast conditions, but sunny skies with good wind
  are notible".
- Not answered, so the proposed defaults stand and are easy to change: blown out at gusts of 45 km/h or more; Banff CS for
  Vermillion and Bow Valley for Lac des Arcs. Merge and deploy: not given, so PRs only.

## Log
- 2026-12-25: Dec 23 checked against live data; plan drafted. Directions saved on Columbia Icefield, Wilcox Pass and Lake
  Minnewanka before their source sites were removed.
- 2026-12-25: Bryce approved with the changes above; handed to /run-plan.
- 2026-12-25: is one model's 45+ gust enough for Blown out? Checked on 30 days, 163 open stations, 77,366 hours with 3+ model
  gusts (mostly short leads): any one model catches 67 % of real 45+ hours and is right 59 % of the time (says so 19.4 % of hours,
  really 17.2 %); needing two models catches 50 %, right 70 %. Kept: any one model, with the confidence line showing the split.
- 2026-12-25: V1 replay of Dec 23. Vermillion with Banff CS: models 4-9 -> 8-14 km/h (measured 8/20/19), but gusts shrink with the
  fit (17:00 HRDPS 29 -> 11, measured 36). Lac des Arcs with Bow Valley: mixed, only GDPS clearly gains, ECMWF gets worse.
- 2026-12-25: should gusts stop scaling with the fit? Checked on 30 days with the app's own rule (linear scale; arrow and power fits
  approximated). No: at open stations the scaling helps or is even for GDPS, HRDPS, RDPS and catches more 45+ hours in all four
  station fits (HRDPS 39 -> 50 %); only ECMWF station fits run high (typical miss 10.2 -> 12.4). Left as it is.
- 2026-12-25: integration/0.52 = main + #99 + #100 + #101, all three ready but unmerged (PRs only). Merges clean; typecheck, 286
  tests and build pass. A2 and A3 branch from it and open PRs against it.
- 2026-12-25: A1 leftovers for A3: exact speed ties between models depend on their order; a day after lost gusts can still be great
  on a tiny rise when another model has safe gusts, so A2/A3 show gustsLost beside the mark.
- 2026-12-25: Bryce: "yes merge and deploy as they pass review". #100, #101, #99 squashed to main (identical to integration/0.52); tagged v0.52.0; pins db backed up first.
- 2026-12-25: 0.52.0 live (homelab #105 e1fc817): web and pins healthy, page 200, 26 pins unchanged with an empty station field, deleted sites gone from the live bundle.
- 2026-12-25: A3 choices: today = hours left; good wind at a spot with no directions ranks below confirmed good days. Outlook load for 26 pins: 350 requests, 7.0 MB. Follow-ups: share data.ts's block read instead of A3's copy; an unpinned site's view shows coordinates, not its name.
- 2026-12-25: follow-ups from the A3 review, both older than this plan: an open spot view doesn't re-read failed files (`hooks/queries.ts:92`); failed weather and cloud reads are cached as none until the manifest changes (`lib/point.ts:77`), so sunny or great can differ from the outlook after a failure.
- 2026-12-25: F1 follow-ups: refuse before building when a leftover `next` can't be cleared (`ingest.py:119`); prune every 6 h instead of hourly (author's estimate: saves about 3 h of work and 70-90 GB of writes a day). First pass on cube: check `state/publish` is empty, peak memory, and how long deleting the old series takes.
- 2026-12-25: F1 first HRDPS update on cube: built 16:50-17:00Z, published 17:00:39Z (213 to 212 hours), no mismatch seen in checks every 10 s.
- 2026-12-25: M1 review: ECMWF gust windows are 1 h to step 90, 3 h for 93-144 (10fg3), 6 h from 150, so gusts tend to step up at days 4 and 6. Expect about +7 GB disk for ECMWF and +1.5 GB for GDPS. README's ECMWF size per step is out of date (about 6.6 MB); fix with M2.
- 2026-12-25: gust rule on live data, 26 pins, 5 days back and 5 ahead (286 spot-days): Gusted out 18 at 45 km/h, 7 at 50, 3 at 55, 1 at 60; 5 when the middle model has to reach 45. Chose 55: Lac des Arcs on Dec 23 (model gusts to 47) then reads Strong gusts, while the middle-model rule would call it Light.
- 2026-12-25: paused at the usage limit. M2 left: short-range verdict replay (scratchpad `m2/zzreplay.spec.ts`), GFS check at Banff CS, `once --max-hours 12`, a full GFS pass, calibration memory with 7 models under 3 GB, web build, credits in `Controls.tsx`, `windgram.ts`, rebase, PRs, review. The image turns both models on by default. Per run about 370 MB AIFS, 830 MB GFS; disk about +8 and +12 GB.
- 2026-12-25: also left: check the first long ECMWF run on cube (hours to 360, gusts for 93-144). D2 follow-ups: "reaching the ground in gusts" at gusts under 20 (`dayview.ts:313`); only one end of a gust gap named (`:159`); before switching avalanche ratings on: `DayView.tsx:235` and `:248`, `avalanche.ts:111`, one live API check, and their terms ask for written consent. Docker on the Mac is partly hung (`sw-m2-a` won't stop). Then close out: commit this plan, remove worktrees and merged branches.
- 2026-12-25: Bryce decided: avalanche ratings + highlights on (Bryce contacts Avalanche Canada); copy the 7 spots' directions from the review doc; pair Vermillion Lakes with Banff CS.
- 2026-12-25: the first pass with the long ECMWF run took 4962 s (83 min), peak RSS 471 MB. Watch the next 12Z and 00Z passes before adding M2's two models.
- 2026-12-25: pass time: 44 IFS leads took 40 min on cube. Before M2 goes live: IFS from ECMWF's Google mirror (in M2) and F2. Target: a pass with 7 models under 40 min.
- 2026-12-25: AIFS and GFS in verdicts, replayed. Days 0-3: 25 of 172 day words change, all 13 great marks go (extra cloud data). Against 849 past station-days at short leads the word is right 58.0% now, 56.7% with both. Days 4-7: 36 of 172 change, all down. Days 8-10: 7 of 86 change, 3 models instead of 1. Decision: they count, sky included, only on days with fewer than three of the present models; always listed in the model table.
- 2026-12-25: F3 follow-up, only if it ever happens: a snow build that always fails is retried every pass (about 10 min for HRDPS); store the failure time in `snow_due` and back off to hourly.
- 2026-12-25: M2 with own fits: days 0-3 unchanged (0 of 172 words, 13 great); days 4-7 change 6 of 172, days 8-9 16 of 86. Against about 3,400 measured station-days per range, mean miss in word steps: days 4-6 0.88 now, 0.96 with both, 0.87 without GFS gusts; days 7-9 1.11, 1.16, 1.09. So the gain in accuracy is about nil; the use is a second and third opinion. Release in two steps: image with the IFS mirror first, then switch the models on.
- 2026-12-25: last pass on 0.56.0 with a full 85-lead IFS run took 6701 s (112 min), 644 MB, peak 1430 MB: the figure to beat. 0.61.0 deployed 21:54Z.
- 2026-12-25: first pass on 0.61.0, nothing new to fetch: 439 s, peak 424 MB, no errors (3672 s on 0.56.0). Full IFS pass still to be timed.
- 2026-12-25: D4 follow-up, already so on main: `Outlook.tsx:212` says "data missing" / "judged without it" on every row when all new files fail, though the cells are the complete older forecast; it should say the forecast is older.
- 2026-12-25: passes on 0.61.0 with nothing new: 439 s, then 230 s and 230 s, no errors.
- 2026-12-25: pins: directions saved on Bow Lake, Bow-Crow Pass, Molar Meadows, Spray Lakes, Vermillion Lakes, Chester Lake, Haig Glacier (preferred only); Vermillion Lakes paired with eccc-WZG. All were empty before. Open: Bow Lake's description says SW and W, its columns W and S.
- 2026-12-26: full IFS pass (run 2026122600, 85 leads) on 0.61.0: 07:32-07:53Z, 21 min against 112; 84 of 85 hours with gusts (step 0 has none); container at 1.43 of 3 GB; 356 GB free. Under the 40 min target, so step 2 goes ahead.
- 2026-12-26: live check with 7 models: days 0-3 identical (172 verdicts); days 4-10 change 98 of 301 words (47 up, 51 down), and the 172 days that had one model now have three (128 agree). GFS is light above 1,800 m (0.58 of the others; NOAA's own file says the same). A single model can still make a day Strong or Blown out, by design (verdict.ts): Plateau Mountain day 8 is Blown out on GFS's 59 km/h mean alone.
- Follow-ups, none urgent: (1) `chart.ts:310`: the table shows the nearest 6-hour step, the summary interpolates, so they can differ (22 against 26 km/h); (2) outlook says "data missing" on a complete older forecast; (3) `spread.ts:89`: "gusts not known" when only GFS has gusts under 55; (4) back-off for a snow build that always fails; (5) no WindNinja box for AIFS and GFS; (6) whether one model alone should make a day beyond day 4 Blown out.
