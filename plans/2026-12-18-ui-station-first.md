# UI/UX: key times, past precipitation, station-first views

Status: done 2026-12-18 (B6 blocked, waiting on Bryce)
Authority: one PR per block; may merge and deploy as blocks pass (Bryce, 2026-12-18)
Branches: `block/ui-B<n>` (`block/B2` on origin belongs to the accuracy plan's PR #48; leave it alone)
Base: `origin/main` at 0.38.0 (local `main` is 5 commits behind).
Goal: find a useful time fast, see what precipitation has already done, and see exactly what a station reported.
Done when: all seven requests work on phone (390 px) and desktop.
Constraints: fits, scores and the snow map keep their hourly data. Few, behavioural tests.

**Verify, web blocks:** `cd web && npm ci && npm run typecheck && npm test && npm run build`, plus phone and desktop screenshots.

## What I found
- Model precipitation is kept for 7 past days by default. The chart just starts its total at the current hour, so this is a web-only fix.
- Station feeds do offer precipitation, but our ingest drops it. In a live sample, 28 of 29 Environment Canada stations had hourly amounts, as did most Parks and BC Wildfire stations (rain only) and 3 of 8 Avalanche Canada stations. One of those 8 reported snow water equivalent (SWE).
- The windgram already has a "Colour: cloud" switch, but it replaces the wind colours. You can't see both at once.

## Blocks

### B1 · Kite range up to 70 km/h
- Do: change the default max from 35 to 70 in settings, README and the how page. Fix the windgram colours and legend, which assume the max is below 60.
- Bookmarks containing `smax=35` would stay at 35, so rename that URL key; custom maximums in old links reset too.
- Owns: `lib/settings.ts`, `lib/windgram.ts`, `Windgram.tsx` legend, their specs, README, `public/how`
- Done when: a bare URL and an old `smax=35` link both show 15–70, with correct legend colours.
- Depends: none · sonnet / low · review: yes

### B2 · Timeline in key times
- Do: the slider, ‹ ›, arrow keys and play move between 02:00, 09:00, 12:00, 16:00 and 20:00 Mountain time, with labelled stops. Spacing stays true to time, so the night shading still lines up.
- "Now", shared links and tapping a chart can still land on any exact hour.
- Owns: `TimeBar.tsx`, `App.tsx` key handling, new `lib/keytimes.ts` + spec, `style.css` time bar
- Done when: five steps cover a day, including across a clock change.
- Depends: none · sonnet / medium · review: yes

### B3 · Past precipitation at pins and map points
- Do: start the running total 48 h before now and mark "now" on the chart. Add a line with the last 24, 48 and 72 h and the next 24 h, split into rain and snow.
- Label the past part as modelled, not measured. Show "not enough data" if hours are missing.
- Owns: `lib/met.ts`, `lib/point.ts`, `lib/chart.ts`, `Chart.tsx`, weather line in `Detail.tsx`
- Done when: the past totals match a hand-summed spec case.
- Depends: B10 for correct past totals (deploy together) · sonnet / medium · review: yes

### B4 · Collect station precipitation and SWE
- Do: add hourly precipitation and SWE to `stations.json` for the 7 days already kept. Mark rain-only gauges, since they under-read snow. Missing stays null, never 0.
- Keep partner stations that have no wind sensor (dropped today), without letting them into wind fits or scores.
- Check what Avalanche Canada's `hourlyPrecip` and `totalPrecip` mean (hourly or running total) before using them.
- Owns: `ingest/slopewind/stations.py`, `checks.py`, `web/src/lib/types.ts`
- Done when: one real station per network matches its source; wind calibration inputs are unchanged.
- Verify: `cd ingest && python3 -m slopewind selftest`
- Depends: none · sonnet / high (messy feeds) · review: yes

### B5 · Station view shows only the station
- Do: remove model rows, corrections, model snow, cloud and windgram from station views. Show the latest reading with its age, then charts of wind and gust, temperature, precipitation, snow depth and SWE.
- Add a raw table, newest first: hourly, 7 days, all columns, gaps shown as "–".
- List what the station doesn't report, e.g. "No wind or SWE data in the last 7 days". Keep the "sensor suspect" flag.
- By default only what the station has reported. A "Model forecast here" button loads the current model view on demand; nothing from the models is shown or computed before that.
- Owns: new `StationDetail.tsx`, `lib/stations.ts`, `Detail.tsx`, `App.tsx`, `StationsTab.tsx`, `StationMarker.tsx`
- Done when: stations with no wind, no precipitation and no snow sensor each read clearly.
- Depends: B2, B3, B4 · opus / medium (main design change) · review: yes

### B6 · Cloud icons in the windgram
- Do: draw cloud-shaped icons at each height layer over the wind colours, spaced so they stay legible on a phone. No new data is needed.
- Cloud cover sets how much cloud is drawn: none when clear, small and faint when partial, large and solid when overcast.
- Wind at that layer sets the shape: puffy when calm, then stretched and leaning, then flat streaks when strong. Use fixed km/h steps, not the kite range.
- Make it the default; keep wind-only and cloud-only. The legend explains both scales. Wind arrows must stay readable, and keep growing to 120 km/h (they stop at 60 today).
- Owns: `Windgram.tsx`, `lib/windgram.ts`
- Done when: a cloud layer is visible at its height, calm and windy layers look different, and the kite range is still readable.
- Depends: B1 · sonnet / medium · review: yes

### B10 · Keep precipitation at each run's start hour (found in B3's review)
- Do: a run's lead 0 has no accumulated precipitation, yet it overwrites the older run's hour with 0. Take that hour's rate from the older run instead, and repair the stored hours where the older run can still be downloaded.
- Format: a lead-0 `met` entry in the manifest is `[run, 0, precipRun]` when its precipitation is real. `[run, 0]` means precipitation is missing for that step, not zero.
- Owns: `ingest/slopewind/ingest.py`, `met.py`, `sources.py` if needed, `snow.py` (missing is not dry), `checks.py` (own section)
- Done when: no lead-0 frame is stored as dry without evidence; a steady-rain case sums correctly across several runs.
- Verify: `cd ingest && python3 -m slopewind selftest`
- Depends: none · opus / high (changes live data) · review: yes

### B9 · Wind arrows keep growing to 120 km/h
- Do: arrows that are sized by speed keep growing to 120 km/h instead of stopping early: map wind arrows and pin/cursor glyphs. Up to 60 km/h they look as they do today. Windgram arrows get the same change inside B6.
- Owns: `lib/glyph.ts`, `lib/map.ts` arrows, a spec for each, the arrow wording in `public/how` if any
- Done when: 60, 90 and 120 km/h look different and nothing is clipped.
- Depends: none · sonnet / low · review: yes

### B11 · Wind-direction stripes on kite-suitable terrain
- Bryce, 2026-12-18: "can we add stripes on the kite suitable terrain layer, indicating the wind direction?"
- Do: on terrain that passes the kite filter (the `ok` test in the map shader), draw thin stripes running along the wind at that spot. Nothing on washed-out terrain, in A − B, or in snow transport (it has its own stripes).
- Stripes alone can't tell west from east, so each one is a dash that fades towards its upwind end, like a comet tail pointing downwind.
- Direction comes from the same corrected wind as the colours. Hold it constant over small patches so stripes don't smear where the wind turns. Keep them fixed to the map when panning, and about the same size on screen at every zoom, also in 3D.
- A "Wind stripes" checkbox beside "Wind arrows", on by default, kept in the URL. One legend line.
- Owns: `lib/layer.ts`, `lib/legend.ts`, `lib/settings.ts`, the checkbox in `Controls.tsx`, the layer parameters in `App.tsx`, specs, README and how-page wording
- Done when: direction is readable at a glance on slopes and lakes, the up/down colours still read, and the map stays smooth on a phone.
- Depends: none · opus / medium (shader work) · review: yes

### B12 · Snow depth change follows storms (from B5's second review)
- Do: take the median of the 3 readings nearest each end instead of everything in a 4 to 6 h window, so fresh snow shows within an hour or so and stations that report every few hours still get a value. One wild reading must still not matter.
- Owns: `lib/stations.ts` depth functions and their spec, README wording
- Done when: 45 cm in the last 6 h reads close to 45 (30 today); Yoho Park and Summit Lake stay sensible.
- Depends: B5 · sonnet / medium · review: yes

### B7 · Corrections beside the model selector
- Do: replace "Wind level" in the map panel with the point view's corrections list, directly under Model. Both use one shared component and the same settings.
- Mark WindNinja and gap flow "pins and stations only", because the map can't apply them.
- Owns: `Controls.tsx`, new `Corrections.tsx`, `Detail.tsx`
- Done when: a change in either place shows in the other and on the map.
- Depends: B5, B11 · sonnet / medium · review: yes

### B8 · Release
- Do: one version bump and one deploy of the `slope-wind` stack for everything.
- Verify: `cube stack slope-wind`, `cube url <url>`, and a live station showing precipitation.
- Depends: B1–B7, B9–B11 · sonnet / low · review: no

Order: B1–B4 in parallel, then B5 and B6, then B7, then B8.

## Decisions (Bryce, 2026-12-18)
- Q1 Merge and deploy as blocks pass: yes.
- Q2 Stations show only their own reports by default; a forecast button can load the model view.
- Q3 Overnight stop is 02:00: yes.
- Q4 Snow pillows on the map: not right now.
- Windgram: cloud-shaped icons at each layer, changing with the amount of wind.

## Status
| Block | Title | Depends | Status | Evidence |
|---|---|---|---|---|
| B1 | Kite range up to 70 | none | integrated | PR #54 merged as 74d3459; CI green; review finding fixed; live in 0.39.0 |
| B2 | Timeline in key times | none | integrated | PR #52 merged as 97b318a; review findings fixed, CI green; live in 0.39.0; check the point view above the taller bar on a phone in B5 |
| B3 | Past precipitation | B10 | integrated | PR #53 merged as 9a584ee; CI green; live in 0.39.0 |
| B4 | Station precipitation and SWE | none | integrated | PR #56 merged as 3e664e9; re-review pass, CI green; live in 0.39.0 |
| B5 | Station-only view | B2, B3, B4 | integrated | PR #59 merged as f986cef; CI green; review: click race closed, sparse-feed limit accepted and handled in B12; live in 0.39.0 |
| B6 | Cloud icons in the windgram | B1 | blocked | PR #57 57f93e2; 2 of 2 fix cycles used; all earlier findings closed; left: icon size stops showing cover (Windgram.tsx:179), a narrow last slice can drop its icon (Windgram.tsx:180, windgram.ts:255), torn shape looks like an animal; waiting on Bryce for a third round |
| B7 | Corrections beside the model selector | B5, B11 | integrated | PR #62 merged as 00060df; review pass (240 presses, 0 missed), CI green; live in 0.39.0 |
| B12 | Snow depth change follows storms | B5 | integrated | PR #61 merged as aa1e9a0; review pass, CI green; live in 0.39.0 |
| B11 | Wind-direction stripes | none | integrated | PR #60 merged as 8a97b32; review pass, CI green; live in 0.39.0; phone smoothness unverified |
| B10 | Precipitation at run start hours | none | integrated | PR #58 merged as c566cca; review pass (selftest 136, outage and crash tests), CI green; live in 0.39.0 |
| B9 | Wind arrows grow to 120 km/h | none | integrated | PR #55 merged as d550a71; review pass, CI green; live in 0.39.0 |
| B8 | Release | B1-B7, B9-B12 | integrated | v0.39.0 on 00060df (without B6); homelab #88 cfb79ab; both containers on 0.39.0, web healthy, 0 restarts, site 200; 318 of 407 stations have precipitation; Rogers Pass opened live at 390 and 1280 px: 19.9 mm and +16 cm in 24 h, no page errors, no model requests; ingest peak 1.4 GB of 3 in the first pass, before any calibration |

## Log
- 2026-12-18: drafted from three code briefs and a live check of the station feeds.
- 2026-12-18: Bryce answered Q1-Q4, asked for cloud icons (B6); approved. B2, B3, B4 started (max 3 at once).
- 2026-12-18: B1 review: how-page demo still filtered at 35 (course.js), back to worker. Follow-up, not in this plan: calib.py scores 'kiteable' as 10-60 km/h, and changing it would alter historical scores.
- 2026-12-18: Bryce: wind arrows should keep growing to 120 km/h. Added B9; windgram arrows folded into B6.
- 2026-12-18: B2 review: the range is ~17 days, so stop labels under the slider are unreadable. Design changed: slider picks the day, five buttons (2am, 9am, 12pm, 4pm, 8pm) pick the time on it; day labels thinned.
- 2026-12-18: B9 review passed. Accepted: at 120 km/h map arrows overlap more than today when zoomed out (below about z8.5); a sparser arrow grid there is a possible follow-up.
- 2026-12-18: B3 review on live data: every lead-0 past frame it checked had 0 precipitation, so 24 h totals lose 2 h (HRDPS), 6 h (RRFS, RDPS, GDPS) or 12 h (ECMWF). It also reaches the snow-transport map. Added B10.
- 2026-12-18: B4: new fields pcp (mm/h), swe (mm), rain_only; wind-less stations go in a separate `no_wind` list, which B5 must merge into the web's station list.
- 2026-12-18: B10 may add a 3-line selftest hook to ingest/slopewind/__main__.py (outside its owned paths), so its checks run in the Docker build.
- 2026-12-18: B4 review: hourly amounts repeated on 15-minute rows (Clanwilliam 141.8 vs 35.3 mm) and small negatives dropped (Toby Creek 13.9 vs 9.1 mm). Decision: keep small negatives as reported, since the station view shows what the station said; B5 includes them in sums.
- 2026-12-18: B4: QA -10 means suppressed by the provider (SWOB-ML User Guide v8.2), so values with QA <= 0 are null. Ten of 16 Parks Canada fire-weather stations have no usable precipitation in winter; B5 must say so rather than show dry.
- 2026-12-18: B4 follow-up, not blocking: Clanwilliam's on-the-hour row is sometimes late or missing and corrected at :15 (about 1 mm a week).
- 2026-12-18: deploy note from B3's review: stored [run, 0] entries that B10 can't repair stop the chart's running total for up to 48 h after release, and the 72 h summary for up to 72 h. Check this on live data in B8.
- 2026-12-18: B10 hand-back: repairs reach back 7 days for HRDPS, RDPS and GDPS, about 3 for ECMWF and 1 for RRFS. After deploy HRDPS needs about 4 passes (~75 MB) to repair its week. Check in B8 that the live server sets no SW_*_LEADS overrides, and watch ingest memory.
- 2026-12-18: paused: usage limit reached. To resume: (1) B6, read the final review verdict on PR #57 at 57f93e2 (ask for it again if it was cut off), then merge on green CI; (2) B10, opus review of PR #58, merge; (3) finish B5 and B11 from their branches, then review; (4) B7; (5) B8. Nothing from this plan is deployed yet; B3 must not go live without B10.
- 2026-12-18: B5 design for resuming: no terrain or model queries until "Model forecast here" is pressed; merge no_wind in loadStations; extend Chart.tsx with bars, direction dots and no-data shading; table in page flow, grouped by day. From reading, untested: #detail has no max-height or scrolling on desktop; on phones --tb-h can miss the safe-area padding. Live stations.json has no new fields until the release, so render with stub data.
- 2026-12-18 14:20: resumed. B6 final check, B10 review, B5 and B11 running.
- 2026-12-18: B6 final check: two new findings from the slot layout. Asked Bryce: one more round (recommended), or release without the clouds.
- 2026-12-18: B10 review: ingest can go live before the web (0.38.0 copes with -1 and the third element).
- 2026-12-18: B5 defaults kept: a total reads incomplete when over 10 % of its hours are missing; Avalanche Canada stations link to the general stations page.
- 2026-12-18: B11 follow-ups, not blocking: skip stripe cells with no overview terrain (edge of the DEM, US side); test P.compare rather than !diff when model B has no frame (layer.ts:170, 535); in Blend and Fitted a ridge stripe can differ from the fine-terrain wind, as the arrows do.
- 2026-12-18: B10: backlog after deploy estimated at about 5 passes (RRFS, HRDPS, RDPS, GDPS) and about 10 for ECMWF (2-3 h); ECMWF drops about 1 request in 6. Check progress in B8.
- 2026-12-18: B12 follow-up, not blocking: cap how far the start of a window may slip on irregular feeds (stations.ts:120).
- 2026-12-18: B10 review, for B8: the first passes after deploy may take 10-15 min longer while snow tiles rebuild (forecasts are published first); ECMWF's reachable backlog is 6 of 14 frames and clears in about 3-7 h, the other 8 stay missing until they age out.
- 2026-12-18: for B8: the live server sets SW_GDPS_LEADS=0:120:3 (2 runs a day per model). The homelab checkout is on another branch (music-metadata) with Bryce's work: release from a separate worktree based on origin/main.
- 2026-12-18: B7 follow-ups, not blocking: #detail scroll padding only on phones (style.css:103); popover title 19 px under the header when moving from Fitted to Gap flow (Info.tsx:17); first Esc goes to an open panel popover (Info.tsx:23).
- 2026-12-18: 0.39.0 live. After the first pass, run-start hours repaired: HRDPS, RDPS, GDPS 8 of 13, RRFS 3 of 13, ECMWF 4 of 12; the remaining RRFS and ECMWF hours are mostly past retention. Still to look at: memory after the next calibration, and the no_wind list, which is empty on live data.
- 2026-12-18: follow-up: partner gauges allow 100 mm an hour, Environment Canada 30 (stations.py:349): Plummer Hut shows 93 mm in one hour. Haines Pass adds up to 999 mm in a week from a gauge that looks faulty.
