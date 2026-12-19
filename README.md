# DataCanvas

[![CI](https://github.com/Ariovistas/DataCanvas/actions/workflows/ci.yml/badge.svg)](https://github.com/Ariovistas/DataCanvas/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-149eca?logo=react&logoColor=white)
![DuckDB-Wasm](https://img.shields.io/badge/engine-DuckDB--Wasm-fff000?logo=duckdb&logoColor=black)
![Runs offline](https://img.shields.io/badge/runs-offline%2C%20in%20your%20tab-2e7d6b)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

**Explore. Compute. See clearly.** Drop a CSV into your browser and get a linked dashboard, exact statistics,
typed formulas and lookup joins, all computed on DuckDB-Wasm inside the tab. Nothing is uploaded.

DataCanvas is a private analytical visualization studio. It checks the schema with you before it imports
anything, compiles every formula to parameterized SQL (your text never becomes SQL text), keeps every
panel on one filter snapshot so charts never disagree, and can prove its answers: an independent reference
evaluator recomputes the same queries without SQL and compares. Workspaces save as content-addressed
revisions and travel as portable archives that are verified before they are trusted.

It is built from the DataCanvas design plan.

![DataCanvas studio: weather stations dashboard](docs/screenshots/dashboard.png)

---

## Try it in one command

```bash
git clone https://github.com/Ariovistas/DataCanvas.git && cd DataCanvas
npm ci && npm run demo        # headless tour of every subsystem, writes demo-output/
npm run dev                   # the studio at http://127.0.0.1:5173
```

Or with Docker (static build behind nginx with a strict Content-Security-Policy):

```bash
docker compose up --build     # http://127.0.0.1:8080
```

Then click **Weather stations**, **Store sales**, **Messy readings** or **Readings + station details**.

## Features

| | |
|---|---|
| **Import with consent** | Delimiter sniffing (`, ; tab \|`), SHA-256 identity, proposed types (`boolean`, `int64`, `float64`, `date`, `timestamp`, `text`) with units from `name [unit]` headers. You accept or override every type. Rows with the wrong number of cells can be **set aside in a quarantine list** instead of failing the import. |
| **Profiling** | Per-column nulls, distinct counts, min/max, samples and warnings (mixed types, unit clashes, high-cardinality labels). |
| **Typed formulas** | `temp_f = temperature * 9 / 5 + 32`, `station IN ('north','south') AND valid`. Static type checks with error positions, three-valued logic, 7 functions. Compiled to parameterized SQL with generated identifiers. |
| **Lookup joins** | Add columns from a second CSV by key, like a spreadsheet lookup. Duplicate keys are refused so rows can never multiply; matched, unmatched and unused counts are reported. |
| **Dashboard** | Up to 12 panels on a 12-column grid: line (with series), bar, scatter, histogram, density heatmap, statistics and a virtualized table. Add, edit, resize and move panels with the mouse or `Alt` + arrows (`Alt+Shift` + arrows to resize). Undo and redo for layout and filters. |
| **Linked selection** | Click bars (shift-click to add), brush a histogram or scatter range. Every other panel follows from one filter snapshot; a panel keeps its own selection as context. Late results from an older epoch are dropped, never shown as current. |
| **Honest rendering** | WebGL2 scatter up to 20,000 exact marks with an SVG fallback, then a labelled binned grid (no hidden sampling). Statistics always use every matching row. Each chart has a text summary for screen readers. |
| **Verify** | One button runs count, rows, statistics, histogram, bar and correlation queries through both the engine and the reference evaluator and reports how many match. |
| **Save, reopen, share** | Revisions in IndexedDB with digest checks; a second tab saving over a stale revision is refused (**Save as copy** instead). Export a portable `.datacanvas.zip` archive, a static HTML report (no scripts, strict CSP), or exact CSV with a manifest. |
| **Recovery and diagnostics** | Query log with timings and cache hits, engine restart that reloads the data and gives the same answers, query timeouts. |
| **CLI** | `profile`, `query`, `chart`, `report`, `pack` and `verify` from the terminal, using the same engine in Node. |

## Screenshots

| Linked selection | Dark mode |
|---|---|
| ![Two stations selected in the bar chart; other panels follow](docs/screenshots/linked-selection.png) | ![Dashboard in dark mode](docs/screenshots/dashboard-dark.png) |
| **Import review with quarantine** | **Diagnostics and verification** |
| ![Schema review of a messy file with two bad rows set aside](docs/screenshots/import-review.png) | ![Query log, engine stats and reference check](docs/screenshots/diagnostics.png) |

Charts exported by `npm run demo` (self-contained SVG, no scripts):

| | |
|---|---|
| ![Temperature over time by station](docs/images/temperature-over-ts.svg) | ![Mean temperature by station](docs/images/mean-temperature-by-station.svg) |
| ![Temperature readings scatter](docs/images/temperature-readings.svg) | ![Distribution of temperature](docs/images/distribution-of-temperature.svg) |

The static HTML report: [screenshot](docs/screenshots/report.png).

## Architecture

```mermaid
flowchart TB
  subgraph Tab["Browser tab (nothing leaves it)"]
    UI["React studio<br/>src/ui"] -->|dashboard spec + filter state| Planner["Frame planner<br/>engine/dashboard-frame.ts"]
    UI -->|CSV bytes| Import["Import + profile<br/>core/csv, dataset, profile"]
    Import -->|typed columns, quarantine| Engine
    Planner -->|typed query specs| Compiler["Query compiler<br/>core/query, compile"]
    Compiler -->|SQL text + bound params + fingerprint| Engine["Engine coordinator<br/>serial queue, LRU cache, timeouts, restart"]
    Engine --> Worker["DuckDB-Wasm<br/>Web Worker"]
    Engine -->|results| Gate{"Epoch gate"}
    Gate -->|current epoch only| Scene["Scene builder<br/>viz/scene"] --> Render["WebGL2 scatter / SVG / table"]
    Oracle["Reference evaluator<br/>core/oracle (no SQL)"] -.->|Verify| Engine
    UI --> Store["Revisions<br/>core/workspace + IndexedDB"]
    Store --> Archive["Archive / report / CSV export<br/>core/archive, viz/report"]
  end
```

- `src/core` is plain TypeScript (no React, no DOM, no engine). It owns the data contracts, the formula
  language, the compiler, the reference evaluator, filters, revisions and archives.
- `src/engine` runs DuckDB-Wasm in a Web Worker (browser) or in-process (Node, for tests, the demo and the CLI).
- `src/viz` turns query results into renderer-neutral scenes, then into SVG, WebGL, summaries and reports.
- The UI never builds SQL. It sends typed query specs.

More in [docs/architecture.md](docs/architecture.md).

## Quick start

Requires Node.js 22.12 or newer.

```bash
npm ci
npm run dev          # studio with hot reload
npm run build        # production build in dist/ (injects a same-origin CSP)
npm run preview      # serve dist/ at http://127.0.0.1:4173
npm run check        # lint + typecheck + unit and integration tests
```

Shortcuts are in the [Makefile](Makefile) (`make check`, `make demo`, `make e2e`, `make docker`).

## Demo walkthrough

`npm run demo` runs ten stages against the bundled synthetic data and prints what happened:

```text
[1/10] Import sensors.csv: sniff the delimiter, infer types, profile every column
  delimiter ",", 2,000 rows
  temperature  float64   [°C]    nulls=72 distinct=1324
[2/10] Import a messy file with bad rows set aside instead of failing the whole import
  kept 6 rows, set aside 2 (row 4: expected 4 cells, found 3; row 7: expected 4 cells, found 5)
[3/10] Join station details from stations.csv (a lookup join that never adds or drops rows)
  matched 2,000 of 2,000 rows; unmatched keys: none; unused lookup rows: 1
[4/10] Typed formulas compile to parameterized SQL and agree with the independent reference evaluator
  params : ["9","5","32","Coast"]
  engine and reference agree on 3 groups: true
[5/10] Plan one dashboard frame: every panel from one filter snapshot
  6 panels, 13 queries, 1,534 of 2,000 rows after the filter
[6/10] Linked selection: pick two stations in the bar chart; every other panel follows
  rows now 768 (was 1,534); late frame from epoch 1 dropped as stale
[7/10] Render each chart panel to a self-contained SVG
[8/10] Write a static HTML report (strict CSP, no scripts)
[9/10] Pack a portable archive, open it as untrusted input, and replay the recipe
  reopened: digests verified, rebuilt revision matches=true
  a tampered copy was refused: data/....csv does not match the manifest
[10/10] Engine diagnostics and recovery: restart the worker, reload data, same answers
  count before=768 after restart=768; restarts=1
Demo complete.
```

Open `demo-output/report.html` in a browser to see the report. `npm run demo:slice` runs the smaller
first-slice demo from the plan.

## CLI

```bash
npm run cli -- profile fixtures/sales.csv
npm run cli -- query fixtures/sensors.csv --join fixtures/stations.csv --by region --measure mean:temperature
npm run cli -- query fixtures/sensors.csv --by ts --bucket day --where "valid" --json
npm run cli -- chart fixtures/sensors.csv --kind histogram --x temperature --out temp.svg
npm run cli -- report fixtures/sensors.csv --join fixtures/stations.csv --out report.html
npm run cli -- pack fixtures/sensors.csv --where "station != 'east'" --out weather.datacanvas.zip
npm run cli -- verify weather.datacanvas.zip
```

See [docs/cli.md](docs/cli.md) for every option.

## Formula reference

| Kind | Syntax |
|---|---|
| Columns | `temperature`, or `[name with spaces]` |
| Arithmetic | `+ - * /` (division gives float64; divide by zero gives NULL) |
| Compare | `== != < <= > >=` (also `=` and `<>`) |
| Logic | `AND OR NOT` (three-valued; filters keep TRUE rows) |
| Nulls and sets | `x IS NULL`, `x IS NOT NULL`, `x IN ('a','b')`, `x BETWEEN lo AND hi` (closed) |
| Functions | `abs`, `round(x[, digits])`, `coalesce`, `lower`, `upper`, `year`, `month` |
| Dates | compare with text, e.g. `ts >= '2026-01-05 06:00'` (UTC) |

## Performance

Measured with `npm run bench` on a 4-core 2.1 GHz Xeon, Node 22 (DuckDB-Wasm, same engine as the browser):

| rows | CSV size | import + types | profile | load into DuckDB | first frame (6 panels) | same frame again (cache) | after a selection |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 10,000 | 0.4 MiB | 69 ms | 26 ms | 128 ms | 122 ms | 3 ms | 39 ms |
| 100,000 | 3.8 MiB | 491 ms | 115 ms | 275 ms | 173 ms | 3 ms | 122 ms |
| 500,000 | 19.2 MiB | 2917 ms | 452 ms | 1308 ms | 531 ms | 2 ms | 353 ms |

Details and method in [docs/benchmarks.md](docs/benchmarks.md).

## Testing

| Suite | Command | What it covers |
|---|---|---|
| Unit and integration (Vitest) | `npm test` | import, quarantine, profiling, formula parser and compiler, engine vs reference evaluator, joins, filters, dashboard reducer and history, frame planner, scenes and SVG, precision, revisions, archives (including tampering and zip limits), engine recovery, CLI, demos |
| Browser end to end (Playwright, Chromium) | `npm run e2e` | samples, linked selection, brushing, formulas, import review, quarantine, joins, panel editing and keyboard moves, save and reopen, archive round trip, report CSP, verify, restart, dark mode, narrow layout |
| Screenshots | `SCREENSHOTS=1 npx playwright test e2e/screenshots.spec.ts` | regenerates `docs/screenshots/` |

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs lint, typecheck, tests, the demo, a CLI
round trip and a small benchmark on Node 22 and 24, the browser suite in Chromium, and a Docker build with
a smoke test of headers and MIME types. See [docs/testing.md](docs/testing.md).

## Plan coverage

The plan defines 18 capabilities (C01 to C18). Status in this version, also in
[registry/capabilities.json](registry/capabilities.json):

| Capability | Status |
|---|---|
| C01 Application shell | done: studio shell, samples, URL state, light and dark |
| C02 Local ingestion | done for CSV (delimiters, strict parsing, quarantine, SHA-256); Parquet not yet |
| C03 Schema and profiling | done |
| C04 Typed formulas and compiler | done |
| C05 Relational transforms and joins | done: derived columns, filters, one-to-one lookup joins with guards |
| C06 Statistics and numerical semantics | done: exact stats, correlation, conservation counts, int64 safety |
| C07 Query orchestration | done: serial queue, LRU cache, epochs, timeouts, restart; JSON rows instead of Arrow batches |
| C08 Visualization specification | done: renderer-neutral scenes |
| C09 WebGL scatter and fallback | done: WebGL2 with precision mapping, SVG fallback, binned grid above 20,000 marks |
| C10 Line, bar, histogram, density | done |
| C11 Linked selection | done: bar picks, range brushes, chips, undo |
| C12 Virtualized table and inspection | done: sortable virtual table, row inspector |
| C13 Dashboard layout and editing | done: grid editing, keyboard moves and resize, undo and redo |
| C14 Persistence and revisions | done: IndexedDB revisions, digest checks, stale-parent refusal; no quota UI yet |
| C15 Export and archives | done: archive, HTML report, SVG, CSV + manifest; PNG export not yet |
| C16 Accessibility | partial: labels, keyboard layout and brush inputs, chart text summaries, live status; no formal audit |
| C17 Privacy, limits, recovery | done: offline, CSP, input and query caps, engine restart |
| C18 Distribution and diagnostics | done: Docker image, query log, engine stats, benchmarks |

## Limits

- Input files up to 128 MiB, 2,000,000 rows and 512 columns. Lookup tables up to 100,000 rows.
- Statistics are exact over all matching rows; very large int64 values are exact in the table, export and
  min/max, but means and quantiles are computed in float64.
- Saved workspaces live in the browser's IndexedDB, which is not encrypted at rest.
- All sample data is synthetic, generated by `npm run fixtures` with fixed seeds.

## Documentation

[Architecture](docs/architecture.md) · [CLI](docs/cli.md) · [Benchmarks](docs/benchmarks.md) ·
[Testing](docs/testing.md) · [Threat model](docs/threat-model.md) · [Accessibility](docs/accessibility.md) ·
[Decisions](docs/adr/) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## License

MIT. See [LICENSE](LICENSE).

---

Part of [my software portfolio](https://ariovistas.github.io): projects across AI, security, cloud, DevOps, backend and web.
