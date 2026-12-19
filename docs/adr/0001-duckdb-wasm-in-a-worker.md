# ADR 0001: DuckDB-Wasm in a Web Worker as the only engine

Status: accepted

## Context

The plan asks for exact answers over files of a few million rows, entirely in the browser, with no server.

## Decision

Run DuckDB-Wasm in a dedicated Web Worker in the browser, and the same DuckDB-Wasm build in-process in Node
for tests, the demo, the CLI and benchmarks. All queries go through one coordinator with a serial queue.

## Consequences

- One SQL dialect and one set of numerical semantics in every environment, so Node tests describe browser
  behaviour.
- The main thread stays responsive while queries run.
- The wasm bundle is large (tens of MB); it is cached by the browser and served with long-lived cache headers.
- Results cross the worker boundary as JSON rows, not Arrow batches. Arrow transport is planned (C07).
