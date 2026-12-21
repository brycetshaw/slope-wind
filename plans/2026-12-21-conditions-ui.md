# 0.37–0.40: clearer conditions UI, Beaufort, merged spots, multi-cursor

Status: approved 2026-12-21

Authority: merge and deploy as you go (Bryce, 2026-12-21).

## Status
- M1 mockups · done; picks recorded (see Decisions)
- M2 spot review doc · deps none · done, awaiting Bryce edits (https://claude.ai/artifact/Q3HEFAKe1qBCRNwTVQZe9G; 80 provisional + 28 live pins, 8 matched, Burstall dup flagged)
- B4 snow delta bug · superseded by upstream #61 (depthChange); PR #69 closed. Bosworth numbers on #61 unverified - check in B13
- B1 model grid labels · integrated (#74 merged 80b926a; live in web 0.45.0, homelab #94 e4ce674: healthy, 200, "HRDPS (2.5km)" in served bundle)
- B2 phone chart fixes · integrated (#71 merged 5f2d89a; live in web 0.44.0 (homelab #93 8a58e93: healthy, site 200, new code in served bundle))
- B3 station view · integrated (#70 merged a7b678a; live in web 0.44.0 (homelab #93 8a58e93: healthy, site 200, new code in served bundle))
- B5 corrections default + modal · integrated (#72 merged 88f3f85; live in web 0.44.0 (homelab #93 8a58e93: healthy, site 200, new code in served bundle); Detail.tsx toggles pending Bryce)
- B6 Beaufort lib · integrated (#73 merged 18cb28a; live in web 0.44.0 (homelab #93 8a58e93: healthy, site 200, new code in served bundle))
- B7 slope diagram (1A) + "Fresh breeze (5)" · integrated (#77 merged 6743a25; live in web 0.46.0, homelab #95 75d63b4: healthy, 200, new strings in served bundle)
- B8 pin curved dot rail (4C) + km/h card · integrated (#78 merged fb1a843; live in web 0.46.0, homelab #95 75d63b4: healthy, 200, new strings in served bundle)
- B9a spots merge: schema (acceptable/preferred/description/approved) + one list + kiteable-first sort · integrated (#82 merged 4b53775; live in 0.48.0, homelab #97 e1647a2: web+pins healthy, 200, /api/pins returns 28 with new fields, 28/28 approved)
- B9b import Bryce-approved spot doc data · deps M2 edits · todo
- B16 drop up/down + cross-slope chart panels · integrated (#83 merged; live in 0.48.0, homelab #97 e1647a2: web+pins healthy, 200, /api/pins returns 28 with new fields, 28/28 approved)
- B17 units selector km/h (default) / kt / m/s, persisted in settings+URL, all speed displays (Bryce 2026-12-21) · integrated (#85 merged; live in web 0.49.0, homelab #98)
- B18 map heading indicator when rotated/pitched ("looking S = what a N wind faces") (Bryce 2026-12-21) · integrated (#84 merged df362ac; live in web 0.49.0, homelab #98: healthy, 200, strings in bundle)
- B10 add-pin flow (8: low-key button, A2 crosshair, B chips) · integrated (#86 merged a4aa6d7; live in web 0.50.0, homelab #99)
- B11 windgram sky row (5C) + Beaufort barbs · integrated (#79 merged 029a089; live in web 0.46.0, homelab #95 75d63b4: healthy, 200, new strings in served bundle)
- B14 phone chart 9B: day chips, taps stay inside chosen day · integrated (#81 merged; live in web 0.47.0, homelab #96 7caa369: healthy, 200, day-chips in bundle)
- B15 station view time label + snow bars · integrated (#80 merged 0ddf1ac; live in web 0.46.0, homelab #95 75d63b4: healthy, 200, new strings in served bundle)
- B12 multi-cursor (7A flags + column per time) · integrated (#87 merged; live in web 0.50.0, homelab #99 3ccf141: healthy, 200, strings in bundle)
- B13 snow investigation · integrated (#75 merged c58671a, docs)
- B13b new-snow row in StationDetail · integrated (#76 merged 3d5be89; live in web 0.45.0, homelab #94: "New snow"/"Net change" in served bundle)

Target repo: slope-wind (web/ Vite+React, pins/server.py SQLite). Verifier for web blocks:
`cd web && npm run typecheck && npm test && npm run build`. PRs only; no merge/deploy without your OK.
Blocks are in priority order, so if tokens run out the most useful parts have already landed. Each block is one PR, and the status table lives in `plans/2026-12-21-conditions-ui.md`.

## Phase 0: mockups and docs (nothing shipped)
- M1 · Mockups artifact (opus): one HTML page with 2–3 options each for: slope-aspect wind diagram
  (replacing upslope/cross numbers), corrections icon and modal, map pin with Beaufort dot rail (10 dots,
  open→solid), windgram cloud background (per-level band and total-cover strip), 4–5 arrow styles
  (width/colour-by-Beaufort, barbs, feathered, opacity), merged spot list with acceptable/preferred
  badges, 2–3 day cursors ("Sat vs Sun"), add-pin crosshair flow, and a snow "accumulated vs settled" chart.
- M2 · Spot review doc (sonnet): a Claude Doc listing every pin and provisional site with its description,
  acceptable directions and preferred directions, for you to edit and approve. Directions are seeded from provisional.json `winds[]`.

## Phase 1: quick wins (high value, low risk)
- B1 · Model grid labels: "RRFS (3km)", "HRDPS (2.5km)" etc. in one label map (haiku).
- B2 · Phone chart fixes: thin out time-axis ticks by width; switch Chart.tsx click-to-pick to
  tap-and-drag with a threshold, or a separate scrubber, so a stray tap can't jump 4 days (sonnet).
- B3 · Station view: hide the future day buttons in the station context. Change "latest report 2 d earlier" to
  "latest report: <time>" with a neutral tone when the selected time is in the future (sonnet).
- B4 · Snow delta bug: work out why the 48 h figure is wrong (nearest-sample window in stations.ts:60), then fix it
  and add a behavioural test (sonnet).
- B5 · Corrections default: evaluate the `fit` correction against the stations (`slopewind verify`), make `fit` the default if it
  wins, and move all toggles behind an icon and modal that shows each correction's effect (sonnet, opus review).

## Phase 2: the core of the redesign
- B6 · Beaufort lib: force numbers and names, kiteable band (3–8) and colours, shown in the detail header and list (sonnet).
- B7 · Slope-aspect diagram that replaces the upslope/cross numbers in Detail.tsx and PinsTab (sonnet, using your M1 choice).
- B8 · Map pin Beaufort dot rail under the direction glyph (glyph.ts/Glyph.tsx) (sonnet).
- B9 · Spots merge: add `acceptable`, `preferred` and `approved` (default false, hidden) to pins; migrate approved provisional
  entries in from M2; one list, with kiteable spots (Beaufort 3–8 from an acceptable direction ±45°) sorted to the top (sonnet).
- B10 · Add-pin flow: an "Add pin" button below "How it works", a centre crosshair with ✓/✗, then a modal for
  directions and description. Remove "add this pin" from Detail (sonnet).

## Phase 3: richer views
- B11 · Windgram cloud background (per-level, using low/mid/high and total) plus the arrow style chosen in M1 (sonnet).
- B12 · Multi-cursor: 2–3 pinned times; the list shows a column per cursor, "good on Sat / Sun" (opus plan, sonnet build).
- B13 · Snow investigation: estimate new snow from rises after settling (sum of positive steps above a noise
  floor, or peak-to-trough) and propose a display. Writeup first, then UI (opus).

## Open questions
- Which mockup options win? I'll ask after M1.
- Decided: the kiteable band is Beaufort 3–8, gentle breeze to fresh gale, with no separate tier. It only affects list order.
- Decided: the default is the best correction stack we have. B5 adds the "fitted" variant to the /skill page,
  scores it against WN, gap flow and raw, and makes the winner the default (expected: fitted). Where a model or area
  has no fit, it falls back to the next-best stack.

## Log
- 2026-12-21: plan approved by Bryce; Beaufort 3–8 kiteable; default = best-scoring correction stack.
- 2026-12-21: local main was 22 commits behind origin; fast-forwarded to 241b4e8. B3/B4/M1 told to rebase onto origin/main. Check B9 against the hue/upwind/pins plan already merged (#64-68).
- 2026-12-21: Phase 1 PRs open #70-#76. Waiting on Bryce: mockup picks (M1), spot doc edits (M2), Detail.tsx correction toggles, merges.
- 2026-12-21: Bryce: "merge and deploy as you go". Merged #70-73,#75; tagged v0.44.0 (web only). #74/#76 rebasing.
- 2026-12-21: 0.44.0 live (homelab #93): web healthy, site 200, bundle has "Fresh gale" and "Reset to best". #76 merged.
- 2026-12-21: 0.45.0 live (homelab #94 e4ce674): web healthy, 200. Phase 1 done. Phase 2 blocked on Bryce: M1 picks, M2 doc edits, Detail.tsx toggles question.

## Decisions (Bryce, 2026-12-21, mockup picks)
- 1A slope plan view. 2A icon+modal (live). 3A "RRFS (3km)" (live).
- 4C curved rail; the pin card shows the actual km/h; spot list label "Fresh breeze (5)".
- 5C sky row with icons; arrows = wind barbs coloured by Beaufort.
- 6A compass badge + "Good now" group. 7A time-bar flags + column per time.
- 8: add-pin button low-key like "How it works"; A2 crosshair step; direction picker = B (two rows of 8-point chips).
- 9B day chips; taps stay inside the chosen day.
- 10: station view must say which time the values are for and how long ago that is.
- 11A depth line + new-snow bars; keep the current line plot.
- 2026-12-21: 0.46.0 live (homelab #95): web healthy, 200; bundle has "Total cover", "Wind blowing up the slope", "No reading at". B14 (#81) in review.
- 2026-12-21: 0.47.0 live (homelab #96). Remaining blocked on Bryce: B9/B10/B12 need spot doc; Detail toggles + slope chart panels questions.
- 2026-12-21: 0.48.0 live (homelab #97). Pins migrated: 11 columns, 28/28 approved, backups pins.db.pre-spots.bak + pins-pre-0.48.db. Komodo procedure "github-ci" reported FAIL at 19:30 (curl timeout during reconcile); DeployStack ok.
- 2026-12-21: 0.49.0 live (homelab #98 e1b2f3b): units selector + heading indicator; combined main 245 tests pass.
- 2026-12-21: usage limit hit mid B10/B12; both workers resumed after reset.
- 2026-12-21: 0.50.0 live (homelab #99): add-pin flow + pinned times; combined main 248 tests. Only B9b (import spot-doc edits) remains, waiting on Bryce.
