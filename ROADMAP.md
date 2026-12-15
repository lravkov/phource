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

## P3 - distribution, wedge, proof (drafted 2026-12-15 from second audit, for review)

Theme: the viewer is complete; now make it reachable ("anyone with node+git
in under a minute"), sharpen the one job it does better than anything else
(PR merge-risk preview), and prove the scale claims. Suggested order:
distribution first (unblocks all marketing), then wedge + shareability,
then scale proof. Items are step-sized for review-between-steps pacing.

### P3.1 Distribution unblock

- [x] Port the generator from Python to Node (`bin/generate-log.js` or a
      `public/js`-style module reused by CLI + tests): same git commands
      (--numstat -M, hash seeding, --base PR range), same output format.
      The Python fixture tests become the port's parity oracle - port them
      first, watch them fail, then implement. Keep the Python script in
      repo as reference until parity is proven, then remove it and update
      CI (drop setup-python).
      (2026-12-15: bin/generate-log.js added (CJS), bin/phource.js now calls
      it (findPython removed from CLI path). Parity: byte-identical stdout
      vs Python on fixture + this repo (220 entries) after fixing colour
      hash byte order. tests/test_generator.mjs mirrors the Python fixture
      tests; npm test = 5 python + 11 node, all green. Python script kept
      in repo for now; removal + CI setup-python drop comes with the next
      sub-step.)
- [x] Fix CLI output paths: generated logs go to a temp dir (or cwd), not
      the install directory's public/. Server must serve the chosen log
      path (env var / query / explicit route) so a globally installed or
      npx-run phource works from a read-only install location.
      (2026-12-15: server mode writes logs to a per-session temp dir and
      passes PHOURCE_LOG_PATH/PHOURCE_BRANCH_LOG_PATH to index.js, which
      serves them ahead of static files; env only set for logs that were
      actually generated, so plain `node index.js` still falls back to
      public/phource.log. --generate-only now writes ./phource.log in cwd
      (or -o <path>). Python generator + tests removed, CI setup-python
      dropped, README updated. Verified e2e: CLI --pr serves both temp
      logs, public/ untouched.)
- [x] Publish to npm as `phource` (name verified free 2026-12-15) and
      verify `npx phource <repo>` end-to-end from a clean directory with
      no clone. README quickstart leads with npx.
      (2026-12-15: published phource@0.1.0 by maintainer (npm 2FA via
      security-key browser auth). Verified: registry serves 0.1.0 and
      `npx --yes phource <fixture>` from a clean cwd generated + served
      the fixture log with all assets 200. README quickstart now leads
      with npx.)
      (Prep done 2026-12-15: LICENSE added, lean `files` allowlist
      (334KB tarball, 15 files - no examples/GIF), unused `three` Node dep
      dropped, npm page metadata added. Verified locally: `npm pack` +
      `npx --package <tarball> phource <fixture>` from a clean cwd serves
      generated log + all assets. Publish itself awaits the maintainer's
      npm credentials - the one step that can't be delegated.)
- [x] Hosted demo on GitHub Pages: static public/, sample log preloaded
      via ?log= (bundled gource log or a CI-generated log of a public
      repo), linked from README + repo sidebar. Zero-install first
      impression; the GIF becomes interactive.
      (2026-12-15: completely fictional "NovaStore" demo generated by
      scripts/make-demo-log.js (scripted git history, invented authors,
      deterministic regeneration verified byte-identical; committed as
      public/demo.log - no real project data). pages.yml deploys public/
      with demo.log staged as the default phource.log; ?demo=1 shows a
      fictional-data banner and ?speed= sets playback speed. Verified
      locally against the exact staged tree. Live URL
      lravkov.github.io/phource/ goes live once the workflow's first run
      completes - configure-pages uses enablement:true, otherwise one
      click in Settings -> Pages -> GitHub Actions.)

### P3.2 The wedge: PR preview + shareability

- [x] Paste-a-PR-URL flow: user pastes a GitHub PR URL, gets base + PR
      side-by-side. Decide backend first (small hosted service that
      shallow-clones and runs the Node generator vs GitHub API plumbing -
      API is rate-limited and per-commit-file-expensive; clone backend is
      simpler and reuses the generator). Includes abuse/rate basics if
      hosted (public repos only, size caps, timeouts).
      (Decision 2026-12-15, maintainer: implement BOTH modes, no paid
      hosting. A) Self-hosted local backend: the phource server (npx/local)
      gains a PR endpoint that clones (or uses a local path) into temp and
      runs the real generator - accurate, localhost-bound only. B) GitHub
      API browser mode: works on the static Pages demo with no backend -
      PR commits/files via REST, LOC seeded from base-tree contents where
      feasible, base shown as a snapshot log; degraded fidelity and rate
      limits accepted/documented in UI. Both paths emit the standard
      paired main+branch logs, so the viewer has one code path.)
      (2026-12-15 Mode A shipped: server-pr.js (localhost-bound, serialized,
      temp-clone cleanup, cache by head SHA), generator refactored to a
      reusable generateLogLines core, paste-URL input + Load PR in viewer.
      Verified: unit/integration tests (local-path + file:// clone modes),
      live clone of octocat/Hello-World#11923 through the backend and the
      browser UI. Mode B shipped 2026-12-15: public/js/prlog.js pure
      builders (unit-tested), loadPrViaApi in the viewer (PR metadata +
      paginated commits + per-commit files, base-content LOC seeding with
      binary detection capped at 120 files, base snapshot via trees API
      with size-estimated LOC), optional token in localStorage, automatic
      backend-first-then-API fallback in the same paste box. Verified on
      static hosting (no backend): Hello-World#11923 loaded via API mode
      with the same seeded result as clone mode.)
- [x] Shareable view state in the URL: log source, time fraction, camera
      mode, focus author, selected file - round-tripped on load and
      updated (debounced) on change. Every screenshot/GIF post can then
      link to the exact moment.
      (2026-12-15 shipped: params log/branchLog/pr/demo/t/cam/focus/sel/
      speed/day round-tripped via replaceState on discrete changes
      (camera, focus, selection, scrub, play/pause, speed, day, PR load);
      restored on load in cam->focus->day->t->sel order; ?pr= deep link
      skips the default log and loads the PR directly. Token never enters
      the URL. Verified by browser round-trip.)
- [x] In-app GIF export: productize the frame capture used for the README
      GIF (captureFrame + Recorder-style loop) with a client-side GIF
      encoder; offer GIF alongside PNG/WebM in the scrubber bar.
      (2026-12-15 shipped: public/js/gifenc.js dependency-free GIF89a
      encoder (global median-cut palette + LZW, spec-decoder round-trip
      tested); GIF button plays history from start at boosted speed with
      camera locked, captures every 100ms (max 240 frames), restores
      time/camera/speed/pause afterwards, downloads phource.gif.
      Verified in-browser on demo log: 29 frames/253KB, state restored.)
- [x] Legend/help overlay ("?" button): beam colours, camera modes,
      focus, day-batching, keyboard shortcuts (add space=play/pause,
      arrow keys=scrub, 1/2/3=camera modes while in there).
      (2026-12-15 shipped: ? button + overlay (beam legend, controls,
      keyboard, URL sharing), backdrop/Esc/Close dismissal; shortcuts
      Space=play/pause (via the real button handler), ←/→ scrub (Shift
      =10% steps), 1/2/3 camera modes, ? toggle help; suppressed while
      typing in inputs/selects. Verified in-browser incl. input guard.)
- 2026-12-15: P3.2 complete (PR paste flow both modes, shareable URL
  state, GIF export, legend/help + keyboard).

### P3.3 Scale + layout proof
2026-12-15: P3.3 complete (100k-entry benchmark + scrub optimization,
small-repo layout fixes, merge policy, generated-file noise presets).

- [x] 100k-entry benchmark: synthetic log (generate via fixture script),
      measure load time, playback fps, scrub latency. Fix what breaks;
      candidate fix if scrub is slow: periodic full-state snapshots every
      N commits so resetToTime replays only from the nearest snapshot.
      Publish the numbers in README (or drop scale claims).
      (2026-12-15 done: scripts/make-scale-log.js — 100,390 entries,
      10,000 commits, 5,200 files, 60 authors. Load to chart-ready ~1s.
      Scrub was 2.1–3.9s (resolveOverlaps pass volume in rebuildLayout +
      settle sync); fixed via convergence early-exit, single orbital
      resolve call, scale-aware pass budgets, time-sliced+paced async
      settle, numeric grid keys, scratch-color reuse -> scrub 271–560ms.
      Replay itself was never the bottleneck (25k entries in ~30ms).
      Playback FPS not measurable in headless harness (timer throttling;
      CPU profile showed idle main thread — JS frame cost is not the
      limiter; render is GPU-bound in real browsers). Numbers in README.
      NOTE: at this density ~31k file pairs still overlap after settling
      (ring placement capacity ignores actual file sizes) — placement
      spacing by size is a future layout improvement, not a perf blocker.)
- [x] Small-repo layout: repos with few files collapse to a thin band
      (seen in the first GIF attempt on the phource repo itself). Improve
      minimum presence (e.g. scale-aware padding/radii for low file
      counts) so first impressions on small repos don't look broken.
      (2026-12-15 shipped: root cause was a vendored mega-file placed at
      ringRadius + buildingWidth/2 — three.module.js (bw~35k units) was
      exiled ~17.5k units out, stretching bounds 4x and shrinking the
      auto-fit tree. Fixes: cap placement radial contribution at 300;
      sqrt-scaled ring spacing below 600 files; visual file-size boost
      <=2.2x for <600 files (spacing forceSize unchanged). All no-ops at
      >=600 files (tnom look unchanged). phource repo bounds 11410 ->
      2904 wide; span ~33% -> ~44% of frame.)
- [x] Merge-commit policy: decide and document handling (git log
      --numstat shows nothing for merges; side-branch commits still
      count). Implement if a clean option exists (e.g. --diff-merges
      first-parent), else document in README.
      (2026-12-15: implemented --diff-merges=first-parent in branch mode
      only (merged diff lands on the merge commit; side commits excluded
      by --first-parent, no double-counting); default/PR modes unchanged.
      Fixture tests for both modes; policy documented in README.)
- [x] Generated-file noise presets: default exclusions for lockfiles /
      minified / vendored paths in the generator, with a --no-default-
      excludes escape hatch; surface active filters in the UI somewhere.
      (2026-12-15 shipped: DEFAULT_EXCLUDE_PATTERNS + resolveExclusions
      (CLI --exclude > .stat_exclude (replaces) > defaults >
      --no-default-excludes); flag plumbed through bin/phource.js incl.
      PR mode; generator prints the active source. Tests for all three
      modes. UI surfacing deviation: the viewer can't know how a log was
      generated, so the source is surfaced at generation time (stderr +
      server log) and documented in README instead.)

### P3.4 Polish, trust, launch

- [ ] Remove or repurpose the legacy "Heat" value in file tooltips (it no
      longer maps to any colour; either drop it or show commits/max as a
      labelled stat).
- [ ] README media: add short GIFs for PR mode and for stats-panel
      click-through next to their feature bullets; link the hosted demo.
- [ ] Launch (non-code): Show HN / dev.to post built around the demo GIF
      and the merge-risk story; submit to awesome-git /
      awesome-data-visualization style lists. One launch, then maintain
      docs from real user questions.

### Deferred until after P3 (noted 2026-12-15 at maintainer's request)

- [ ] User tetrahedra must not overlap: when multiple committers are
      active, their rolling tetrahedron avatars currently have no
      separation constraint and can interpenetrate. Add user-user
      repulsion/separation in the avatar movement physics.
      *** REMINDER TRIGGER: when starting this fix, ASK the maintainer
      about their surface texture-mapping idea for the triangles -
      reference it as "codex glow" so they recall the specific idea
      they mentioned on 2026-12-15. Do not start the texture work
      until they've described it. ***

### Explicitly out of scope for P3

Mobile/touch-first UX, VS Code extension, analytics dashboards, more
layout/camera research, framework rewrites.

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
- 2026-12-15: second audit done; P3 roadmap drafted (distribution, wedge,
  scale proof, launch) - awaiting review before starting.
- 2026-12-15: P3.1 complete - Node generator (byte-parity with Python),
  temp-dir CLI log paths, npm phource@0.1.0 published + npx verified,
  GitHub Pages demo live (fictional NovaStore). Also fixed CI (never
  green: timezone-naive fixture dates) and Pages deploy (artifact
  propagation retry, relative importmap for subpath hosting).
- LOC history chart landed in 941a96e (upper-right overlay, live-total replay).
