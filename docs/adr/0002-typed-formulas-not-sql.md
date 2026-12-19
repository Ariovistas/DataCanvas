# ADR 0002: Typed formulas compiled to parameterized SQL, never raw SQL

Status: accepted

## Context

Users need derived columns and filters. Letting them type SQL is flexible but makes injection, type
confusion and engine-specific behaviour part of the product.

## Decision

A small formula language parsed into a typed AST, type-checked with error positions, and lowered to SQL
by the compiler. Identifiers become generated ids (`c0`, `d1`); every literal becomes a `$n` parameter with an
explicit cast. An independent evaluator (`core/oracle.ts`) gives the same answers without SQL.

## Consequences

- No user text ever reaches SQL text; this is enforced by a test.
- Fingerprints describe meaning, not formatting, so equivalent formulas share cache entries.
- The language is deliberately small (7 functions). New functions need an implementation in both the
  compiler and the oracle, plus tests that they agree.
