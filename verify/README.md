# Merge-consistency verification probes

These scripts exercise the collision-merge synchronization work end to end. They
are not part of `npm test` (the regression suite lives in `../test/mergeSync.test.js`).

## Logic / stability probe (no browser needed)

```sh
node verify/stress-merge.js [sequentialCycles] [collapseBodies]
```

Runs two furnaces:

1. `sequential pairwise furnace` — repeatedly merges a fresh head-on pair while the
   live population stays at two bodies. Asserts `mergeCount` equals the number of
   delivered `MERGE` impact records (exactly one event per merge, no duplicates),
   that impact drains stay within `MAX_IMPACTS`, and that per-cycle cost does not
   grow with the historical merge count.
2. `dense collapse` — thousands of overlapping bodies accrete into one; impact
   batches stay sampled at `MAX_IMPACTS * IMPACT_STRIDE` numbers and the body count
   shrinks.

Exit code is non-zero on any failed assertion.

## Browser probe (real Worker + WebGL 2)

```sh
node verify/merge-browser.js
```

Starts the repo's isolated static server, launches Playwright's Chromium, and
checks, in the actual app (`window.nbody`):

- a selected/followed body is retargeted to the exact merge result in the next
  frame; the inspector shows the merged mass/speed and the HUD body count updates
  immediately;
- the merged body's trail is continuous with the parents' path (pixel coverage of
  the approach / junction / post-merge corridor), while one merge produces exactly
  one impact record and one flash;
- pausing freezes `client.time` and the WebGL trail canvas (zero differing pixels),
  and resuming stays consistent;
- a long `disk` run at 8× with permanent trails performs hundreds of merges with a
  bounded body count, responsive frame times and zero page errors.

Writes `merge-browser-report.json` and screenshots to `shots/`.

If the pinned Playwright browser is unavailable, point the launcher at any
compatible Chromium, e.g.:

```sh
PLAYWRIGHT_CHROMIUM_EXE="/path/to/chrome.exe" node verify/merge-browser.js
```

The same override is honored by `test/e2e/app.e2e.js` via
`PLAYWRIGHT_CHROMIUM_EXE`.

## Paused-merge probe (acceptance A3, exact trigger)

```sh
node verify/paused-merge.js
```

Pauses the app, drops an already-overlapping pair, selects/follows one body, then
uses the single-step action (`. ` / `N` / the step API) to perform exactly one
physics step that merges the pair while paused. It asserts the selection,
inspector and HUD retarget to the merge result, the simulated clock and the WebGL
trail canvas stay frozen while paused (zero pixel diff), and resuming advances
time with the merged body and selection intact.

## Automated regression tests

```sh
npm test            # all node:test unit/integration tests, including test/mergeSync.test.js
npm run check       # eslint + prettier + tsc (checkJs) + npm test
```
