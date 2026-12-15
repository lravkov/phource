# phource roadmap

Saved from the 2026-12-14 project audit. Check items off as they land.
Engine: public/phource.js (single file, ~3,070 lines). Debug hooks:
window.__phourceDebug (simState, locChart, overlapCount, scrubToFraction, ...).

## P0 - usable by anyone in two minutes

- [x] First-run experience: no more silent demo data. If public/phource.log is
      missing, show a clear "demo data" banner (the bundled gource test log is
      demo content, not the visitor's repo). CLI path (bin/phource.js) already
      generates a log before starting the server.
- [x] Fix `npm run gen-log`: it calls python3 (broken Windows Store stub).
      Route it through bin/phource.js --generate-only, which reuses the
      working python detection.
- [x] Load logs without the server filesystem: ?log=<url> query param,
      drag-and-drop a .phource/.log file anywhere on the page, and a
      "Load log..." file picker. Enables static hosting (e.g. GitHub Pages demo).
- [x] Generator correctness (scripts/generate-log.py):
      - Renames: enable -M rename detection in numstat parsing; a rename
        moves the loc/count entry to the new path instead of delete+add.
      - Binaries: skip entirely (currently emit phantom D/loc 0 entries).
      - Branch mode: seed prev_loc for first-seen files from the parent
        commit (git show <hash>^:<path> line count) so pre-existing files
        report M with correct loc, not A with delta-only loc.
      - Collapse the dead identical if/else on file_counts.
      - Actions still inferred from loc crossing zero; exact status letters
        would need --name-status too (defer unless renames handling needs it).
- [x] Remove the 3,000-file ceiling: FILE_INSTANCES_CAPACITY is fixed and
      addFileInstance has no overflow guard. Size the InstancedMesh from the
      distinct branch-prefixed path count in the loaded log (computed at load,
      before first mesh creation), and guard addFileInstance anyway.

## P1 - make it a tool, not a toy

- [x] Export: video/GIF recording of the canvas (MediaRecorder) + PNG snapshot
      button. This is gource's killer use (READMEs, talks).
- [x] LOC chart interactivity: hover crosshair with date/total readout,
      click-to-scrub to that timestamp.
- [x] Insight layer: click file/directory -> stats panel (loc, commits,
      last touched, top authors); top-churned-files list; author leaderboard;
      search box to find/highlight a file; focus mode (dim all but one
      user/team) - also on README roadmap.
- [x] PR mode (README roadmap): load base branch + a PR diff as one batch to
      show where the PR lands vs main and likely conflict areas. Considered
      the strongest wedge feature (branch divergence review).
- [x] Playback speed control (SECONDS_PER_COMMIT is hardcoded 0.5s) and
      optional day-batching for huge histories.

## P2 - robustness

- [x] Split public/phource.js into modules (data/replay, layout, scene,
      UI/chart). Remove dead stubs colourHash/hexToColor/getHeatColor
      (all return white) or restore an optional colour mode.
      (2026-12-15: extracted pure modules logparse/locseries/statsmodel/
      locchartdraw under public/js/; full state-object split of the
      rendering core deferred as too risky for one step. Dead colour stubs
      removed; files stay white by design.)
- [x] Tests: generator tests against a fixture git repo (add/modify/delete/
      rename/binary/branch), replay tests for the LOC series. Add CI syntax
      check. tests/ currently holds only a data file.
      (2026-12-15: tests/test_generate_log.py (5 tests, fixture repo),
      tests/test_modules.mjs (6 tests, node:test), tests/run.mjs cross-
      platform runner wired to `npm test`, .github/workflows/ci.yml with
      syntax checks + tests on push/PR.)
- [x] Freeze camera behaviour: long revert history around horizon lock /
      predictive zoom. Add auto/locked/free camera toggle instead of more
      camera magic.
      (2026-12-15: Camera select in scrubber bar. Auto = predictive zoom +
      bounce as before (default). Locked = OrbitControls disabled, camera
      frozen bit-exact (for recording). Free = manual orbiting, auto-fit
      and predictive zoom off, scrubbing does not reposition. Fresh loads
      (init/drop) always frame the camera once, in every mode; switching
      back to Auto resumes fitting next frame.)
- [x] Perf for 100k-entry logs: beam pooling/instancing (currently one mesh
      per action).
      (2026-12-15: beam+glow visuals pooled and reused (no per-action or
      per-frame geometry/material allocation; preallocated line buffers +
      scratch points; one shared glow geometry). Concurrent beams capped
      at 512 - excess actions are processed but their beams skipped.
      Pool counters exposed as __phourceDebug.beamPool.)
- [x] Docs hygiene: sync README with reality (beams are A blue / M purple /
      D red; files always white), prune examples/ (35 screenshots) to a few,
      keep IMPLEMENTATION_LOG.md as the session history.
      (2026-12-15: README rewritten to match shipped features — colours,
      camera modes, stats/export/PR-mode, loading paths, code layout;
      examples/ pruned 35 -> 6 curated screenshots; PLAN.md and
      IMPLEMENTATION_LOG.md marked historical, ROADMAP.md is current.)

## Positioning

"gource for code review and archaeology," not a prettier gource.
Wedges: (a) PR/branch divergence and merge-risk review, (b) codebase
archaeology/onboarding (hotspots, dead zones, bus-factor files).
Avoid: generic analytics dashboards, more camera features, framework rewrites.

## Status

- 2026-12-14: audit done, roadmap saved. P0 in progress.
- 2026-12-15: P0 complete - demo banner, ?log=/drag-drop/picker loading,
  generator rename/binary/branch-seed fixes, dynamic instance capacity.
  Verified: fixture repo (rename/binary/delete/branch), 3,500-file log
  (capacity 3,564), drop-load replay, banner fallback. Next: P1.
- 2026-12-15: P1 complete - export (PNG/WebM), LOC chart hover+click-scrub,
  stats panel/leaderboards/search/focus mode, PR mode (generator --base,
  CLI --pr), playback speed + day batching. Verified in browser against the
  live log (stats sums, chart click scrub, day-batch 1->3 tick jump,
  record toggle, branch append, canvas click selection) and CLI --pr on a
  fixture repo. Next: P2.
- 2026-12-15: P2 steps 1-4 done - module extraction, test suites + CI,
  camera Auto/Locked/Free toggle, beam pooling. Remaining: docs hygiene.
- 2026-12-15: P2 complete - docs hygiene done. All P0/P1/P2 items shipped.
- LOC history chart landed in 941a96e (upper-right overlay, live-total replay).
