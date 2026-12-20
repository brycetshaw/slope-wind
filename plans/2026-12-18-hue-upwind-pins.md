# Day buttons, true pin slopes, one hue scale, upwind kiting

Status: done 2026-12-19 (approved 2026-12-18). Base: `origin/main` at 0.39.0 (local `main` is behind it).
Authority: PR per block; merge once review and CI pass, and deploy each block as it lands (Bryce, 2026-12-18).

## The upwind relation (confirmed)
- Idea: each metre climbed upwind costs lift (weight × sin slope) plus air drag (grows with wind²). What you can pull is fixed, and at max wind on the flat drag uses all of it.
- **sin(steepest) = sin(15°) × (Vmax² − V²) / (Vmax² − 25²)** for V of 25 and up. V is only the part of the wind blowing down the slope at you; Vmax is the filter's max wind (70).
- Below 25 the limit rises smoothly from 15° to the filter's max slope (25°) at V = 0: sin(steepest) = sin(25°) − (sin(25°) − sin(15°)) × (V / 25)². So a pure crosswind is fine on slopes up to 25°.
- Example, 40 km/h wind: straight across → 25°; 20° past cross-slope (V = 14) → 22°; straight down the slope (V = 40) → 11.5°.
- Result: 25 km/h → 15°, 35 → 13°, 45 → 10°, 55 → 6.5°, 65 → 2°, 70 → flat only.
- It is fitted to your two points, not a full kite model.
- Terrain passes if it meets today's rule (5–25°, within 60° of upslope) **or** this one. Total wind must still be in range.
- New fields: "Upwind: up to 15° against 25 km/h", saved in the link. 0° turns it off.

## Blocks
**B1 · Day buttons** (sonnet)
- Next three days right of Now (today: Sat, Sun, Mon). They keep the local hour, also across clock changes; disabled past the forecast's end.
- Owns `TimeBar.tsx`, `keytimes.ts` + spec, time bar CSS.

**B2 · Pins show their real slope** (sonnet)
- Cause, checked on the live pins: the list reads coarse terrain until you zoom in. At the coarsest level 19 of 27 pins are under 4° (flat); at 30 m only 8 are.
- Loading 30 m tiles for every pin is about 22 MB, so the ingest writes a small file with each pin's 30 m terrain. A pin not in it yet loads its own tile, and shows "…" until then, not "flat".
- Each pin's slope, aspect and elevation are then kept in local storage, keyed by its coordinates and the terrain version, so later visits show them at once and fetch nothing. The ingest file only spares each device's first visit the 22 MB.
- Owns a new ingest module and its hook, new `pinterrain.ts` (cache) + spec, `queries.ts`, pin code in `App.tsx`, `PinsTab.tsx`.

**B3 · One hue scale** (opus, shader; after B1, B2)
- Green = straight upslope, through yellow to red = cross-slope, through purple to blue = straight downslope. Hue is the angle only.
- Strength is total wind, shown by transparency and darkness: nearly transparent below the filter's minimum wind (15), then more solid and darker up to the "Full colour at" speed (40). The base map shows through where it's too calm to kite.
- Terrain with enough wind that fails the kite filter for another reason stays washed out in pale grey. Pin arrows stay solid so they're readable; they take the hue and darkness only.
- Flat ground becomes green, the same green as straight upslope, replacing yellow: it's easy to travel in any direction. It fades and darkens with wind like the slopes.
- Same colours on the map, pin arrows, lists, legend and how page. The left/right cross-slope view, A − B and snow keep theirs.
- Owns `layer.ts`, `glyph.ts`, `legend.ts`, new `slopecolor.ts` + spec, CSS, `public/how`, README.

**B4 · Upwind kite filter** (opus; after B3)
- The relation above in new `upwind.ts` + spec and in the shader, plus settings, fields, legend and how page. Newly allowed downslope terrain shows blue, with wind stripes.

**B5 · Final live check** (sonnet; after all): each block already ships with its own version bump, deploy and health check; this one checks everything together on the live site, and that every pin matches its point view.

Verify each: `cd web && npm ci && npm run typecheck && npm test && npm run build`, plus phone and desktop screenshots; B2 also `cd ingest && python3 -m slopewind selftest`. Each PR gets a fresh review.

## Decisions (Bryce, 2026-12-18)
- Q1 Curve as written. Q2 Vmax is the filter's max wind. Q3 only the downslope part of the wind counts; light direct upwind may pass above 15 degrees. (Q1-Q3: started on the stated defaults.)
- Q4 Make PRs, merge them, deploy as you go.
- Branches `block/hue-B<n>`, always from fresh `origin/main`. Releases are git tags `vX.Y.Z`, pinned in homelab `stacks/slope-wind`.

## Status
| Block | Title | Depends | Status | Evidence |
|---|---|---|---|---|
| B1 | Day buttons | none | integrated | PR #64 merged as 82e1bbd; review pass (clicked at 390 and 1280 px, 198 tests), CI green; live in web 0.40.0 (homelab #89, 95056ec): healthy, site 200, new code served |
| B2 | Pins show their real slope | none | integrated | PR #65 merged as 6704ddd; live in 0.41.0 (homelab #90, 9789774); pinterrain.json has all 27 pins, each slope equal to its 30 m tile; re-review pass at 958a5a8 (outage recovers without a reload, all 27 pins match 30 m terrain), CI and ingest selftest green |
| B3 | One hue scale | B1, B2 | integrated | PR #66 merged as 9aaa95a; live in web 0.42.0 (homelab #91, bc8bee7): healthy, site 200, served how-page code equals the tag; re-review pass at a73d284 (TS and shader within 0.70/255, snow and A − B unchanged, 209 tests), CI green; tag v0.42.0 |
| B4 | Upwind kite filter | B3 | integrated | PR #67 merged as 8c7862f; live in web 0.43.0 (homelab #92, ec8293c): healthy, site 200, new settings in the served bundle; review pass at 0aab5c0 (shader matches the formula, 0° identical to before, nothing lost at the defaults, 215 tests), CI green; tag v0.43.0 |
| B5 | Final live check | B1-B4 | integrated | Live 0.43.0 in headless Chromium at 1280 and 390 px: day buttons keep 4 pm; 27 of 27 pins match the terrain file, 15 point views opened and all match; colours, filter, old links and how page pass; no console errors |

## Log
- 2026-12-18: approved; B1 and B2 started in parallel.
- 2026-12-18: B1 follow-ups for B3 (owns the CSS): the day buttons cut the status text short on desktop when comparing models (TimeBar.tsx:81); Now is 28 px tall beside 36 px day buttons on phones (style.css:184).
- 2026-12-18: web-only blocks bump only the web image in homelab, so the ingest keeps running.
- 2026-12-18: B2 review (PR #65, 6cb6c87): CI and ingest selftest pass; blocking: a pin whose tile fails to load is never retried and stays on "…" until a reload. Back to the worker, fix cycle 1 of 2.
- 2026-12-19: B2 fix pushed (958a5a8): one query per pin, retried with back-off; outage test recovers without a reload. In re-review.
- 2026-12-19: B2 merged, v0.41.0 tagged (web and ingest both change). B3 started. B2 follow-up, not blocking: two pins at identical coordinates make a duplicate-query warning (queries.ts:166).
- 2026-12-19: 0.41.0 live (homelab #90, 9789774): ingest and web on 0.41.0, web healthy, site 200. data/pinterrain.json still to appear after the first pass.
- 2026-12-19: B3 review (PR #66, 2fec158): shader matches the TS colours within rounding, snow and A − B unchanged; blocking: the how-page demo readout still says gold and uses 2° instead of 4°. Fix cycle 1 of 2, with two small edge cases (no fall line, legend labels).
- 2026-12-19: asked Bryce, not blocking: make the pale grey wash more solid on the topo map when zoomed out?
- 2026-12-19: first 0.41.0 pass done in 32 min, 27 pins computed, 0 failed, ingest peak 372 MB. B3 fixes at a73d284 in re-review.
- 2026-12-19: B3 re-review pass, merged, v0.42.0 tagged (web only). B4 started.
- 2026-12-19: web 0.42.0 live; ingest stayed on 0.41.0 and kept running. Not tested on a real phone or GPU.
- 2026-12-19: B4 built (PR #67, 0aab5c0), verifier passes (215 tests); in review. Consequence of the approved rule: at the defaults, "Off upslope" and the minimum slope no longer exclude anything. Follow-up: the how page is wider than a 390 px screen (also before this plan).
- 2026-12-19: B4 review pass, merged, v0.43.0 tagged (web only). README clause on crosswinds goes in the closing docs PR.
- 2026-12-19: web 0.43.0 live. B5 started.
- 2026-12-19: B5 pass; plan done. Untested: real phones and GPUs, Safari and Firefox, the filter in 3D.
- Left for Bryce to decide: a more solid grey wash on the topo map when zoomed out; whether "Off upslope" should limit crosswinds again.
- Follow-ups: duplicate-query warning for two pins at the same coordinates (queries.ts:166); with "Flat ground below" at 0, level ground's text shows a made-up direction (data.ts, terrainAt); the upwind hint is wrong when its wind is set to 0 km/h; the how page measures 520 px wide on a 390 px screen (clipped, no visible problem).
