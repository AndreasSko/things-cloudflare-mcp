# ADR 0005: Keep Commands Guarded and Auditable

## Status

Accepted. The self-imposed write ceremony it later grew (scope split,
confirmation token, write caps, test-Area fence) is superseded by
[ADR 0006](0006-lean-write-model.md); the auditable, idempotent, dry-run-first
command path described here remains.

## Context

Commands need ancestor-index handling, conflict retry, post-command resync, and
redacted audit trails. They also carry much higher risk than reads because the
Things Cloud commit API is reverse-engineered.

## Decision

Provide command schemas, dry-run command drafts, and redacted audit rows before
adding any live commit execution.

## Consequences

Future command work has a reserved boundary and testable contracts. Operators
can validate tool schemas and audit behavior before enabling mutation.

Live commit support remains a separate, explicit implementation step.

