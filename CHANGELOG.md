# Changelog

## 1.0.0 (2026-12-18)

Built out from the beta toward the full design plan.

### Added

- **Dashboard** with up to 12 panels on a 12-column grid: line (with series and envelopes), bar, scatter,
  histogram, density heatmap, statistics and table. Add, edit, move and resize panels with the mouse or the
  keyboard; undo and redo for layout and filters.
- **Frame planner**: every panel is computed from one filter snapshot; each panel keeps its own selection as
  context; stale frames are dropped by an epoch gate.
- **Linked selection** from bar clicks (shift-click adds), histogram and scatter brushes; chips, clear all.
- **WebGL2 scatter** with a precision mapping and an SVG fallback; renderer-neutral scenes and an SVG renderer.
- **Import**: delimiter sniffing (`, ; tab |`), quarantine of rows with the wrong number of cells, column
  profiles and warnings.
- **Lookup joins** from a second CSV with duplicate-key refusal and match reporting.
- **Portable archives** (`.datacanvas.zip`) with digests, zip limits and recipe replay; workspace spec v2 with
  migration from v1.
- **Static HTML report** with inline SVG, summaries and sample rows, under a strict CSP.
- **Verify** button: engine against the independent reference evaluator across several query kinds.
- **Engine** timeouts, restart with reload, stats and a query trace; diagnostics tab.
- **CLI**: `profile`, `query`, `chart`, `report`, `pack`, `verify`.
- **Benchmark** script with synthetic data at 10k, 100k and 500k rows.
- New studio design: light and dark themes, sample picker, row inspector, narrow-screen layout.
- 10-stage demo (`npm run demo`); the original first-slice demo is `npm run demo:slice`.
- Dockerfile (nginx, unprivileged, read-only), compose file, Makefile, GitHub Actions CI.
- Playwright browser tests (16) and screenshot generation; many more unit and integration tests.
- Docs: architecture, CLI, benchmarks, testing, threat model, accessibility, decision records, contributing.

### Changed

- Canvas2D scatter and fixed histogram replaced by the dashboard and scene renderer.
- Lint moved to oxlint (TypeScript 7 compatible).
- Node 22.12 or newer is required.

## 0.1.0-beta (2026-12-17)

First beta of DataCanvas, covering the plan's first vertical slice:

- Two-step CSV import (propose schema, user accepts or overrides types) with SHA-256 identity, stable row ids, unit labels and strict parsing.
- Typed formula language with static type checking; derived columns; compiler to parameterized DuckDB SQL; independent reference evaluator.
- DuckDB-Wasm engine in a Web Worker (browser) or in-process (Node), with a fingerprint LRU cache.
- Linked filters with epochs: scatter x-brush drives counts, histogram, statistics and the table; stale results are dropped.
- Canvas scatter (exact marks or binned grid), histogram with conservation counts, exact statistics, virtualized table.
- Workspace revisions in IndexedDB (browser) or files (CLI) with optimistic concurrency and digest checks.
- Exact CSV export with a manifest.
- 56 tests, headless first-slice demo.
