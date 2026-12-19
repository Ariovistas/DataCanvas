# Security

DataCanvas is a local, single-user tool. Data never leaves the browser tab or, for the CLI, the machine it
runs on. See [docs/threat-model.md](docs/threat-model.md) for the full model.

## Design

- **No raw SQL.** Formulas are parsed into a typed AST. Only enumerated operations are lowered to SQL; every
  literal is a bound, explicitly cast parameter and every identifier is a generated id (`c0`, `d1`). User
  column labels never appear in SQL text, and a test enforces it.
- **No eval.** No `eval`, `Function`, user shaders or plugins.
- **No network.** DuckDB-Wasm, its workers and the sample data are bundled. The production build and the
  Docker image send a Content-Security-Policy that only allows same-origin loads (`connect-src 'self'`,
  `object-src 'none'`, `frame-ancestors 'none'`).
- **Bounded work.** File size (128 MiB), rows (2,000,000), columns (512), formula size (256 nodes, depth 24),
  row pages (10,000), groups (200), exact scatter marks (20,000, then a binned grid), histogram bins (256),
  lookup rows (100,000) and query time are capped.
- **Untrusted archives.** Archives are opened with known entry names only, size and compression-ratio limits
  checked before inflating, every file checked against its digest, and the recipe replayed and compared.
- **Integrity.** Saved workspaces are content-addressed: the source file's SHA-256 and the manifest digest are
  checked on reopen; a second writer with a stale parent is refused.
- **Container.** The image runs nginx as an unprivileged user on port 8080; compose runs it read-only with all
  capabilities dropped and `no-new-privileges`.

## Known limits

- IndexedDB is not encrypted at rest. Clearing site data deletes saved workspaces.
- Same-origin code (for example a browser extension) is trusted.

## Reporting a problem

Please open a private security advisory on the repository (Security tab, "Report a vulnerability"), or an
issue for anything that is not sensitive. Include the version, browser and steps to reproduce.

## Supported versions

| Version | Supported |
|---|---|
| 1.0.x | yes |
| 0.1.0-beta | no |
