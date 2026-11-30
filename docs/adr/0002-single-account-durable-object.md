# ADR 0002: Use One Account Durable Object

## Status

Accepted.

## Context

Things Cloud history sync has a mutable cursor, local folded state, raw history
retention, alarm scheduling, and future command ancestry concerns. Those pieces
should not race.

## Decision

Route all account work to one Durable Object named with `idFromName("default")`.

## Consequences

The Durable Object gives a serialized boundary for sync and reads. It also keeps
SQLite close to the alarm lifecycle.

This intentionally supports one Things account per Worker deployment. Multi-user
hosting would require a different account-routing and isolation design.

