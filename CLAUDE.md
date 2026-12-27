# slope-wind: notes for Claude

A kite-skiing wind map for BC and Alberta. README.md explains how everything works; read the section you are about to change.
This repository is public: no server addresses, server paths, secrets or personal details in code, docs, plans or PRs.

## Layout
- `ingest/` Python + GDAL: downloads models and stations, writes grids, series, scores and fits.
- `web/` Vite + React + TypeScript + MapLibre. The per-pixel maths runs on the GPU. `web/public/how/` is the course.
- `pins/` the shared pin list service. `windninja/` terrain adjustment service.
- `plans/` one file per effort, with a Status section that is the record of what shipped. `docs/` reviews and experiments.

## Verify
- Web: `cd web && npm run typecheck && npm test && npm run build`. For UI changes, also look at it at 390 px and at desktop width.
- Ingest: `python3 -m venv .venv && .venv/bin/pip install numpy`, then
  `cd ingest && ../.venv/bin/python -m slopewind selftest --no-gdal` (names what it skips), and for all of it
  `docker build -t sw-ingest ingest`, which runs the selftest.
- Pins: `python3 pins/test_server.py`.
- Tests are few and test behaviour, not implementation.

## Rules
- Wind corrections go in `web/src/lib/pipeline.ts`, verdict words in `verdict.ts`, slope colours in `slopecolor.ts`, units in
  `units.ts`. One definition each; the map, charts and lists all use it. Everything inside the app is km/h.
- A new correction ships only if it wins on hidden weeks by the margin in `calib.py` (0.3 km/h). Look in `docs/experiments` and
  `plans/` first: many ideas were tested and lost.
- Never average models together. Show the spread, and keep the actual numbers next to any verdict word.
- Every correction the app applies is named and explained where it is shown.
- The browser drops a model whose series files and manifest disagree, so they change together (`ingest.publish`).
- When behaviour changes, update the README section and the course in the same PR.

## Release
Push to `main` builds `:latest`. A tag `vX.Y.Z` builds the versioned images, which the homelab repo then pins and deploys.
