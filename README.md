# phource

3D git commit history visualization combining gource's time-based animation with city-blocks' loc-proportional file volumes. Shows **which files are being churned** and **how branches diverge** — things gource cannot display.

<p align="center">
  <img src="examples/phource-demo.gif" alt="phource demo animation">
</p>

<p align="center"><em>Live playback of a real repository's history (8x speed): files materialize as they are committed, colored beams (blue = add, purple = modify, red = delete) trace each author's actions, and the directory tree grows and shifts as the codebase evolves.</em></p>

## What problem does this solve?

A static bar chart tells you *how much* was committed. A gource animation tells you *when* files were touched. But neither tells you **which files are most actively churned** or **how two branches diverge**.

phource fills both gaps in a single 3D visualization:

- **File churn at a glance**: Each file is rendered as a 3D building whose size encodes cumulative lines of code × commit count. A heavily-modified file grows large and tall. A stale file stays small. One look tells you where the action is.
- **Branch comparison**: Compare two git branches side by side in a shared timeline. See where they diverge, which areas each branch touches, and how they might merge — without switching context.

## Features

- 3D city-blocks-style visualization with LOC-proportional file volumes (files are always pure white; size/height encode LOC × churn)
- Per-user actors with colored action beams (blue = add, purple = modify, red = delete)
- Time scrubbing (bottom bar), play/pause, playback speed (0.25x–10x), and optional day-batching for huge histories
- Total-LOC history chart (upper right) with hover readout and click-to-scrub
- Stats panel: click any file/directory for LOC, commit counts, first/last touched and top authors; top-author and most-churned-file leaderboards; file search; focus mode to isolate one author
- Export: PNG snapshot and WebM canvas recording (great for READMEs and talks)
- Camera modes: Auto (predictive zoom with bounce), Locked (frozen frame, for recording), Free (manual orbiting only)
- Predictive camera zoom with 5-commit lookahead (Auto mode)
- Hover tooltips for files and directories
- Multi-branch side-by-side comparison — load two branch logs to visualize them as two offset 3D tree universes in a shared timeline, including PR-diff mode (see below)
- Load logs three ways: generated into `public/` by the CLI, via `?log=<url>` URL param, or by dragging-and-dropping / picking a log file in the browser (works on static hosting)

## Quickstart

**Live demo (no install): https://lravkov.github.io/phource/?demo=1** — plays a fictional sample repository's history in your browser. Drag & drop your own log file onto that page to view your own history the same way.

```bash
npx --yes phource /path/to/your/repo   # generates the log, starts the server, opens the browser
```

Then open `http://localhost:3000` in your browser (the CLI opens it for you unless `--no-browser` is passed). Only requirements: Node 18+ and git.

Scale: benchmarked on a synthetic 100k-entry / 10,000-commit / 5,200-file log (`scripts/make-scale-log.js`) — loads in ~1s, scrubbing through history ~0.3–0.4s.

Prefer a permanent install? `npm install -g phource`, then run `phource /path/to/your/repo` anywhere.

From a clone instead: `npm install && node bin/phource.js /path/to/your/repo`.

You can also just preview the bundled demo data (a gource repository log, clearly bannered as demo):

```bash
node index.js
```

### Loading your git history

The CLI generates a log from any git repository (Node + git only, no other dependencies):

```bash
node bin/phource.js /path/to/your/repo          # log the repo's current branch
node bin/phource.js /path/to/your/repo --port 8080
npm run gen-log                                  # generate ./phource.log only (current directory's repo)
```

Or generate a log file yourself and load it in the browser three ways — drag & drop it anywhere on the page, click "Load log...", or point the viewer at a URL: `http://localhost:3000/?log=<url-to-log>` (add `&branchLog=<url>` for a second comparison log). The drag & drop / picker paths work on plain static hosting with no server at all.

### Comparing two branches / PR mode

Generate logs for each branch and place them in `public/`:

```bash
node bin/phource.js /path/to/repo --generate-only
node bin/generate-log.js /path/to/repo --branch feature-branch --output public/phource-branch.log
```

For a PR review, generate the base history plus only the PR's own commits (`base..branch`, with pre-existing files seeded to their true LOC):

```bash
node bin/phource.js /path/to/repo --pr main --branch feature-branch
```

phource will automatically load both and display them side-by-side with dynamic offsetting based on each tree's bounding box. In the viewer, "Load branch log..." appends a second log as the comparison branch.

**Merge commits:** in single-branch mode (`--branch`, which follows first-parent history) a merge commit shows the entire merged diff — work appears to land on the branch at merge time, and the side-branch commits are not listed separately (no double-counting). In full-history and PR-diff modes, side-branch commits are shown individually and merge commits themselves emit no entries.

**Generated-file noise:** by default the generator excludes lockfiles (`*.lock`, `*-lock.json/yaml`), minified bundles (`*.min.js/css`), sourcemaps (`*.map`), and `node_modules/`, `dist/`, `build/`, `vendor/` trees. Pass `--no-default-excludes` to keep them, `--exclude <glob>` (repeatable) for your own patterns, or drop a `.stat_exclude` file in the repo root (one glob per line) to replace the defaults entirely. The generator prints which exclusion source was active.

## Screenshots

![phource mid-animation](examples/phource-tnombot-bugs-mid.png)

*Mid-animation: full git history of a 1882-commit repository (master branch). Colored action beams (blue=add, purple=modify, red=delete), user tracking triangle. No road crossings, no flickering.*

![phource settled view](examples/phource-tnombot-bugs-final.png)

*Settled view after full simulation: 1638 file buildings rendered as pure white 3D volumes. Only 14 residual overlaps after 50 settle passes (down from 381 before fixes). Zero road crossings, zero JS errors.*

## How it works

phource reads an extended gource custom log format:

```
timestamp|username|action|filepath|loc|count|colour_hex|branch
```

- `timestamp` — Unix epoch seconds
- `username` — Git author name
- `action` — A (added), M (modified), D (deleted)
- `filepath` — Full path
- `loc` — Lines of code at that commit
- `count` — Cumulative commit count for that file
- `colour_hex` — Author's commit colour
- `branch` — Git branch name (8th field, added in v2)

Each file is rendered as a 3D box whose width/depth = `loc * count^(-p/2)` and height = `loc * count^p` (p=0.2). This means:
- **Large files** appear wide
- **Frequently-touched files** appear tall
- **Volume = loc³** — a single metric combining size and churn

### Branch comparison

When two log files are loaded (`phource.log` for `main` and `phource-branch.log` for a secondary branch), each branch's files are namespaced under a top-level directory named after the branch (e.g., `feature-branch/src/file.js`). After the orbital layout positions both trees, `offsetBranchTrees()` computes each subtree's bounding box and offsets them horizontally side-by-side with padding, so both trees are always visible without overlap.

The camera centers on the combined scene bounds, and the predictive zoom accounts for both trees' growth.

## Code layout

- `public/phource.js` — main visualization engine (scene, orbital layout, users/beams, camera, stats UI)
- `public/js/logparse.js` — phource log format parsing (pure)
- `public/js/locseries.js` — total-LOC-over-history replay + formatting (pure)
- `public/js/statsmodel.js` — lifetime per-file/per-author statistics (pure)
- `public/js/locchartdraw.js` — LOC chart rendering onto a 2D canvas
- `bin/generate-log.js` — git history → phource log (rename-aware, binary-skipping, `--branch` and PR-diff `--base` modes; no Python required)
- `bin/phource.js` — CLI: generate log, start server, open browser (`--pr <base> --branch <name>` for PR reviews)

Tests: `npm test` runs the generator tests (fixture git repo) and the pure-module tests. Development history and the current roadmap live in `IMPLEMENTATION_LOG.md` and `ROADMAP.md`.

## Roadmap

See [ROADMAP.md](ROADMAP.md) for the full P0/P1/P2 plan and status. Done so far: log loading everywhere (URL param, drag & drop, picker), generator correctness fixes, dynamic file-instance capacity, LOC chart with hover/click-scrub, stats panel with search and focus mode, PNG/WebM export, PR-diff mode, playback speed + day batching, camera Auto/Locked/Free toggle, beam pooling, module extraction, tests + CI.

## License

MIT
