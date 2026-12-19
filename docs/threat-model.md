# Threat model

DataCanvas is a single-user, local tool. The assets are the user's data files and saved workspaces.
There is no server, account or telemetry. The Docker image only serves static files.

## Trust boundaries

| Input | Treated as | Controls |
|---|---|---|
| CSV files the user opens | Untrusted bytes | Strict parser, size caps (128 MiB, 2,000,000 rows, 512 columns), labels never reach SQL or HTML unescaped |
| Formulas the user types | Untrusted text | Parsed into a typed AST; only enumerated operations; size (256 nodes) and depth (24) caps; literals become bound parameters |
| Archives (`.datacanvas.zip`) | Untrusted, possibly hostile | Known entry names only, no paths, entry and total size caps, compression-ratio cap checked before inflating, every file checked against the manifest digest, recipe replayed and compared with the recorded revision |
| Saved revisions in IndexedDB | Same-origin, may be stale or corrupted | Source SHA-256 and manifest digest checked on reopen; stale-parent writes refused |
| HTML reports | Shared with others | No scripts, inline SVG only, escaped text, strict `Content-Security-Policy` meta tag |

## Threats and mitigations

- **SQL injection through labels or formulas.** The compiler emits generated identifiers (`c0`, `d1`) and
  `$n` parameters only. A test asserts that labels and literal values never appear in SQL text.
- **Script injection through column labels or cell values.** React escapes text; the SVG renderer and the
  report escape every string; the production build and the nginx image send a CSP that blocks inline
  scripts and every non-same-origin load.
- **Data exfiltration.** CSP `connect-src 'self'`; no network calls in the code; DuckDB-Wasm and its worker
  are bundled, not loaded from a CDN.
- **Resource exhaustion.** Input caps, row page caps (10,000), group caps (200), exact mark caps (20,000
  then a binned grid), query timeouts and an engine restart.
- **Tampered or malicious archives.** See the table above. Opening an archive never runs code from it.
- **Lost updates between tabs.** Revisions are content-addressed with a parent pointer; a save with a stale
  parent is refused and the user can save as a copy.

## Out of scope

- Encryption at rest of IndexedDB (the browser profile is the boundary).
- Other code running on the same origin (browser extensions, a compromised host page).
- Very large files beyond the caps, which are refused with a clear message.
