# 0.51: spot view fixes after 0.50

Status: done 2026-12-21

Authority: merge and deploy as you go (Bryce, 2026-12-21, for these fixes).

## Status
- S1 spot view: one chart page, no gusts, one table, corrections button, slide cursor, pinned cursors · deps none · integrated (#91 merged ca01d35; review ready after 1 fix cycle; CI pass)
- S2 windgram: day/night clearer, pinned cursor lines, relative slide · deps none · integrated (#90 merged; CI pass on 23f6060; review ready + 3 fixes)
- S3 TimeBar pin button: icon only, no wrap on phone · deps none · integrated (#89 merged f57effd; CI build pass; verifier pass)
- R release 0.51.0 (tag, homelab pin, verify live) · deps S1 S2 S3 · integrated (v0.51.0 run 50935684827 success; homelab #100 9e36ab0; slope-wind-web-1 0.51.0 healthy; http://cube:8097 200; new strings in bundle)

Verifier (all blocks): `cd web && npm run typecheck && npm test && npm run build`. Review: yes (reviewer subagent).

## Request (Bryce, verbatim, 2026-12-21)
There is now a "look down wind" button. It doesn't work ant I don't want it.
The pin button spills onto another row when viewed on my phone. Make that stop and remove the "pin" text, the icon is enough.
Also the wind charts are always squished to the bottom due to the gusts being spikey.. can we remove gusts from that plot?
Also the pin feature SHOULD be adding cursor lines to the plots
the correction pane should be removed from the spot view. We can provide the same correction selector button that the other menu has?
In the spot view, there is a legend above a table that displays the same data but with numbers. The legend should be removed.
In that same table when the "HRDPS: every correction" option is selected, the label column is truncated, even though there is plenty of whitespace.
Also in the spot view, the data table is written twice. We could remove the upper one completely I think.
Also can we enable panning on the plots? I didn't want a fat finer to send me to a random date, but now it only pans over a single day.. I should be able to slide the cursor around ideally.
Can we also combine wind and temp/precip/fzl plots into one page? and also the cloud cover, except only total cloud cover.
The windgram needs to show day time hours more clearly.

## Decisions
- Upper model table goes. The table under the chart stays (phone and desktop), follows the cursor, and its rows open that model's correction steps (the trace that the upper table's rows used to open) and set the "every correction" focus model.
- Drag = relative slide: dragging anywhere moves the cursor by the drag distance, across all days; a tap never moves it. Day chips stay.
- Gusts leave the wind plot (line/area and y-axis scaling). The gust number can stay in the table.
- One chart page: wind + temp/precip/FZL + total cloud only. The view switch becomes Charts | Windgram.
- Corrections: the same CorrectionsButton + CorrectionsModal as the map controls.
- Pinned times (s.pt) draw labelled vertical lines (A/B/C, as on the TimeBar) on the charts and the windgram.

## Log
- 2026-12-21: plan written; Bryce answered table, drag and authority questions.
- 2026-12-21: S3 #89, S2 #90, S1 #91 merged; combined main typecheck ok, 249 tests pass, build ok. Released 0.51.0, live on cube.
  Not checked by a person: 360 px layouts (pin row, readout table), touch slide, windgram colours. Reviewer notes left: pin letters at bottom axis can overlap a day label just after midnight; every-correction table is longer (corrections rows then model weather rows).
