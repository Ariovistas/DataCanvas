# ADR 0004: Content-addressed revisions and verifiable archives

Status: accepted

## Context

A saved workspace must reopen to exactly the same view, and a workspace someone sends you must not be
trusted just because it opens.

## Decision

A workspace revision is a spec (sources by SHA-256, import options, joins, formulas, filters, dashboard) plus
its digest. Saving needs the current parent; a stale parent is refused. An archive is a zip of the spec, the
source bytes and a manifest of digests. Opening an archive checks names, sizes, compression ratio and every
digest, then replays the recipe from the raw bytes and requires the same revision id.

## Consequences

- Reopen and share are reproducible, and tampering is detected.
- Archives carry the data, so they can be large; limits protect against zip bombs.
- Spec versions are migrated forward (`migrateSpec`), tested from v1.
