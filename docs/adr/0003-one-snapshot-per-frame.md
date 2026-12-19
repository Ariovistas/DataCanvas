# ADR 0003: One filter snapshot per dashboard frame, with an epoch gate

Status: accepted

## Context

Linked views go wrong in two common ways: panels computed from different filter states, and slow results
from an older interaction replacing newer ones.

## Decision

Every interaction produces an immutable filter snapshot with a new epoch. The frame planner derives every
panel's queries from that one snapshot (each panel leaves out its own selection so it keeps context). A frame
is committed only if its epoch is still the newest; otherwise it is dropped.

## Consequences

- Panels never disagree with each other or with the row count.
- Rapid clicking costs some wasted queries, reduced by the fingerprint cache.
- The demo and tests check that a late frame is dropped.
