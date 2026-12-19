# Architecture

```
React studio (src/ui)
   | dashboard spec + filter state (core/dashboard, core/filters) -> immutable snapshot + epoch
   v
Frame planner (engine/dashboard-frame.ts): one snapshot -> typed query specs for every panel,
   |                                         each panel excludes its own selection (context)
   v
Query compiler (core/query + core/compile) -> SQL text + bound, typed parameters + fingerprint
   v
Engine coordinator (engine/engine.ts): serial queue, LRU cache by fingerprint, timeouts,
   |                                   restart + reload, stats and a query trace
   v
DuckDB-Wasm (browser: Web Worker, engine/duckdb-browser.ts | Node: engine/duckdb-node.ts)
   v
Epoch gate: a frame is committed only if its epoch is still current
   v
Scenes (viz/scene.ts) -> WebGL2 scatter (ui/GlScatter) | SVG (viz/svg, ui/SceneView) | table | text summaries

Workspace revisions (core/workspace) -> IndexedDB (ui/idb-store) or files (engine/file-store)
Recipe (core/recipe) -> rebuild a revision from its spec; archives (core/archive) carry spec + data + digests
Report (viz/report) -> static HTML with inline SVG and a strict CSP
```

## Module map

| Module | Responsibility |
|---|---|
| `core/csv.ts`, `core/dataset.ts` | Delimiter sniffing, strict RFC 4180 parsing, schema proposal, typed columns, quarantine of bad rows, SHA-256 identity, input caps |
| `core/profile.ts` | Column profiles and warnings |
| `core/expr.ts`, `core/compile.ts`, `core/query.ts` | Formula parser and type checker, query specs, lowering to parameterized SQL, fingerprints |
| `core/oracle.ts`, `core/compare.ts` | Reference evaluator over in-memory rows (no SQL) and tolerant result comparison |
| `core/transforms.ts` | Derived columns and one-to-one lookup joins with key and size guards |
| `core/stats.ts`, `core/values.ts` | Exact statistics, histogram conservation, value formatting, int64 safety |
| `core/filters.ts` | Filter algebra: global formula + per-panel selections, `predicateFor(state, exclude)`, history |
| `core/dashboard.ts` | Panel specs, default dashboard, layout reducer (add, edit, move, resize, remove), undo and redo |
| `core/workspace.ts`, `core/recipe.ts` | Content-addressed revisions, spec migration, optimistic concurrency, rebuild from spec |
| `core/archive.ts`, `core/export.ts` | Portable zip archives with digest checks and zip-bomb limits; exact CSV export with manifest |
| `engine/*` | Engine coordinator, DuckDB runners, frame planner, file store |
| `viz/*` | Scenes, SVG renderer, WebGL precision mapping, chart summaries, HTML report |
| `ui/*` | React components, IndexedDB store, styles |
| `scripts/*` | Demo, first-slice demo, CLI, benchmark, fixture generator |

## Data flow for one interaction

1. The user clicks a bar. `reduceFilters` adds a selection for that panel and bumps the epoch.
2. `runDashboardFrame` builds one query per panel from the same snapshot. The bar panel's own selection is
   left out of its query (`predicateFor(state, panelId)`) so it still shows every group as context.
3. Each spec compiles to SQL with bound parameters and a fingerprint. Cached fingerprints return at once.
4. The engine runs the rest one at a time. When the whole frame is back, the epoch gate checks it is still the
   newest; if the user clicked again meanwhile, the frame is dropped.
5. Scenes are built and rendered. Each chart also gets a one-sentence text summary.

## Boundaries

- `src/core` is plain TypeScript: no React, no engine, no DOM. It owns the data contracts.
- `src/core/oracle.ts` evaluates the same query specs over in-memory rows without SQL. Tests and the
  in-app "Check against reference" button compare the engine to it.
- The UI never builds SQL. It sends query specs.

## Row identity

`__row_id` is the 0-based line order at import. The engine table is created from a normalized CSV that
carries this id, with explicit column types (no auto-detection). Every ordered query ends with
`__row_id` as the final tie-break, so paging and line order are stable.

## Types

| Type | JS value | DuckDB |
|---|---|---|
| boolean | boolean | BOOLEAN |
| int64 | bigint (never coerced to Number) | BIGINT |
| float64 | number | DOUBLE |
| date | `'YYYY-MM-DD'` | DATE |
| timestamp | UTC epoch ms | TIMESTAMP (UTC) |
| text | string | VARCHAR |

## Semantics worth knowing

- Division always returns float64; division by zero returns NULL.
- `AND`/`OR`/`NOT` use three-valued logic; a filter keeps rows where it is TRUE.
- Comparing with NULL is a type error; use `IS NULL`.
- Integer overflow is an error in both engine and oracle.
- Statistics exclude NULL and non-finite values and report how many were excluded. Variance uses n-1 and
  is undefined for n < 2. Quantiles are continuous (position p*(n-1)).
- Histogram bins are half-open except the last; out-of-range and missing values are counted separately,
  so bins + out of range + missing = rows.
