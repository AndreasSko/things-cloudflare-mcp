# ADR 0004: Treat Things Cloud as Reverse-Engineered

## Status

Accepted.

## Context

Things Cloud is not documented as a public API. Community projects provide
valuable behavioral references, but live responses can differ from fixtures and
older assumptions.

## Decision

Preserve unknown source fields, normalize observed variants at the client/type
boundary, and expose redacted diagnostics for unknown item kinds.

## Consequences

The mirror can survive new fields and many discriminator changes without data
loss. Maintainers get enough operational evidence to update classifiers without
exposing private task content.

Tests should include both fixture assumptions and live-shape regressions when a
new variant is discovered.

