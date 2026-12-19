# Testing

## Suites

| Suite | Command | Count |
|---|---|---|
| Lint (oxlint) | `npm run lint` | src, scripts, tests, e2e with warnings as errors |
| Types (TypeScript 7) | `npm run typecheck` | whole project |
| Unit and integration (Vitest) | `npm test` | 163 tests in 15 files |
| Browser end to end (Playwright, Chromium) | `npm run e2e` | 16 tests in `e2e/studio.spec.ts` |
| Screenshots | `SCREENSHOTS=1 npx playwright test e2e/screenshots.spec.ts` | 6 images into `docs/screenshots/` |

`npm run check` runs lint, typecheck and the Vitest suite.

## What the important tests prove

- **Engine vs reference.** `engine-oracle.test.ts` runs the same query specs through DuckDB-Wasm and
  through `core/oracle.ts` (plain TypeScript over rows, no SQL) for many filters and formulas (NULLs, int64
  arithmetic and overflow, division by zero, dates, functions), statistics, histograms, scatter, density and
  correlation, and requires the results to match.
- **No user text in SQL.** `expr-compile.test.ts` checks that labels and literals only ever appear as bound
  parameters and generated identifiers.
- **Stale frames are dropped.** `dashboard-frame.test.ts` and `filters-workspace.test.ts` check epochs, the
  per-panel exclusion of a panel's own selection, and that a late frame never replaces a newer one.
- **Joins never multiply rows.** `join.test.ts` covers matched and unmatched keys, duplicate keys
  (refused), type mismatches and column limits.
- **Archives are untrusted.** `archive-recipe.test.ts` changes a data file, the recipe or a
  digest, removes a file, adds path traversal and unexpected entries, and builds a zip bomb, and requires each
  to be refused; a good archive
  must replay to the same revision.
- **Recovery.** `engine-recovery.test.ts` restarts the engine mid-session and requires the same answers.
- **Demos and CLI.** `ui-render.test.ts` runs both demo scripts end to end; `cli.test.ts` runs every command.

## Running the browser tests

With a local browser:

```bash
npx playwright install --with-deps chromium
npm run build
npm run e2e          # starts `vite preview` on 127.0.0.1:4173
```

Without installing a browser, using the Playwright image (Linux, host networking):

```bash
npm run build
npx vite preview --host 127.0.0.1 --port 4173 &
docker run --rm --network host -e E2E_NO_SERVER=1 \
  -v "$PWD":/work/app -w /work/app mcr.microsoft.com/playwright:v1.66.1-noble \
  npx playwright test
```

To run the same tests against the Docker image instead of `vite preview`, start the container
(`docker compose up -d`) and add `-e E2E_PORT=8080`.
