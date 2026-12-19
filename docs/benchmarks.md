# Benchmarks

`npm run bench` generates deterministic synthetic sensor data (seeded LCG, see `scripts/bench.ts`) at several
sizes and times each stage of the studio's pipeline, using the same DuckDB-Wasm engine as the browser
(the Node blocking bundle).

```bash
npm run bench                          # 10k, 100k, 500k rows
npm run bench -- --sizes 10000,100000  # what CI runs
```

## Stages

| Column | Meaning |
|---|---|
| import + types | parse CSV bytes, propose and apply the schema, build typed columns |
| profile | per-column statistics and warnings |
| load into DuckDB | write the normalized table into the engine |
| first frame | every query for the default 6-panel dashboard, cold cache |
| same frame again | the same frame, answered from the fingerprint cache |
| after a selection | the frame after one bar selection (only changed queries run) |

## Results

Node v22.23.5, Intel Xeon @ 2.10 GHz, 4 cores, Linux x64:

| rows | CSV size | import + types | profile | load into DuckDB | first frame (6 panels) | same frame again (cache) | after a selection |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 10,000 | 0.4 MiB | 69 ms | 26 ms | 128 ms | 122 ms | 3 ms | 39 ms |
| 100,000 | 3.8 MiB | 491 ms | 115 ms | 275 ms | 173 ms | 3 ms | 122 ms |
| 500,000 | 19.2 MiB | 2917 ms | 452 ms | 1308 ms | 531 ms | 2 ms | 353 ms |

## Notes

- Numbers vary by a few percent between runs. In the studio, import runs on the main thread and the
  engine stages run in a Web Worker.
- Import is the largest cost at 500k rows. Moving parsing into a worker and streaming Arrow batches
  (plan C07) is the main planned improvement.
- The scatter never draws more than 20,000 exact marks; above that it switches to a binned grid, so render
  time does not grow with row count.
