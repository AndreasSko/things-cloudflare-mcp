# ADR 0003: Serve Reads From a Local Mirror

## Status

Accepted.

## Context

MCP tools should be responsive and should not call Things Cloud every time an
assistant asks for Today, Inbox, or search. Things Cloud is also
reverse-engineered, so rate-limited or transient failures should not make every
read unusable.

## Decision

Mirror Things history into Durable Object SQLite and serve normal read tools
from that cache. Use alarms and bounded foreground sync to refresh the mirror.

## Consequences

Reads are fast and include freshness metadata. Sync failures are explainable
through diagnostics rather than hidden inside every tool call.

The cost is more local state and a need for careful cursor handling,
retention, migrations, and diagnostics.

