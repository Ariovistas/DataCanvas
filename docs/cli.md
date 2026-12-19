# Command line

The CLI uses the same import, compiler, engine (DuckDB-Wasm in Node) and renderers as the studio.

```bash
npm run cli -- <command> <file> [options]
# or
npx tsx scripts/cli.ts <command> <file> [options]
```

## Commands

| Command | What it does | Options |
|---|---|---|
| `profile <file.csv>` | Column types, units, missing values, distinct counts, ranges, warnings | `--json` |
| `query <file.csv>` | Grouped aggregate, checked against the reference evaluator | `--by <col>` (required), `--measure op:<col>` (`count`, `sum`, `mean`, `min`, `max`; default `count`), `--bucket` (`hour`, `day`, `week`, `month`, `year`) for time keys, `--where "<formula>"`, `--join <lookup.csv>`, `--json` |
| `chart <file.csv>` | One self-contained SVG chart | `--kind histogram\|bar\|line\|scatter`, `--x <col>`, `--y <col>`, `--by <col>`, `--title "..."`, `--out chart.svg` |
| `report <file.csv>` | Static HTML report with the default dashboard (no scripts, strict CSP) | `--join`, `--where`, `--title`, `--out report.html` |
| `pack <file.csv>` | Portable `.datacanvas.zip` archive: spec, source bytes, lookup bytes, digests | `--join`, `--where`, `--out workspace.datacanvas.zip` |
| `verify <archive.zip>` | Opens an archive as untrusted input: checks every digest and the zip limits, replays the recipe, compares engine and reference | `--json` |

Common options for every command that reads a CSV:

- `--delimiter <char>`: skip sniffing and use this delimiter (`,`, `;`, `|` or a tab).
- `--quarantine`: set rows with the wrong number of cells aside instead of refusing the file.

Exit code is `0` on success and `1` on any error (missing file, bad formula, digest mismatch).

## Examples

```bash
npm run cli -- profile fixtures/sales.csv
npm run cli -- profile fixtures/sensors-dirty.csv --quarantine
npm run cli -- query fixtures/sensors.csv --join fixtures/stations.csv --by region --measure mean:temperature
npm run cli -- query fixtures/sensors.csv --by ts --bucket day --where "valid AND temperature IS NOT NULL" --json
npm run cli -- chart fixtures/sensors.csv --kind bar --x station --y temperature --out by-station.svg
npm run cli -- report fixtures/sensors.csv --join fixtures/stations.csv --out report.html
npm run cli -- pack fixtures/sensors.csv --where "station != 'east'" --out weather.datacanvas.zip
npm run cli -- verify weather.datacanvas.zip
```
