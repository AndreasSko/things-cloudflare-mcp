# ADR 0006: Lean Write Model

## Status

Accepted. Supersedes the write-ceremony aspects of
[ADR 0005](0005-guarded-command-path.md).

## Context

The first live-write implementation wrapped commits in heavy ceremony: a
canary-vs-general scope split, a per-command confirmation token, a cap of 20
live writes per UTC day plus a per-run lifetime cap, a dedicated test Area and
`[MCP TEST]` title fence, and a requirement that updates only touch tasks the
server itself had created and verified.

For a single-user personal assistant this fought everyday use. Research
confirmed the caps were self-imposed, not a Things Cloud or Cloudflare limit,
and the confirmation token duplicated protection the bearer token and OAuth
`mcp:write` scope already provide. Inbox triage in particular needs many writes
in one session, which the daily cap made impossible.

## Decision

Run writes in one mode. Gate them with `ENABLE_WRITE_TOOLS` and `WRITE_DRY_RUN`
and authorize them with the bearer token or an OAuth `mcp:write` scope. Drop the
scope split, confirmation token, write caps, title/Area fences and
create-provenance requirement. Any active ordinary task, project, area or tag
in the mirror is a valid target; recurring templates and occurrences remain
restricted to the dedicated recurrence tools.

Keep the guarantees that actually protect the account: a unique `commandId`
with durable idempotent replay, a single-attempt POST, a mirror-synced-to-head
precondition, and post-commit readback verification. Add batch tools with a
structural per-call cap (50) and a `confirm: true` requirement on bulk trash,
sent as one commit through the same guarded write path, so a batch is
validated, committed and verified as a unit.

## Consequences

Everyday editing and triage work without artificial friction, while a lost or
uncertain commit is still never silently retried or doubled. Safety now rests
on authentication, idempotency and readback rather than on narrow scope fences.
The server trusts the authenticated caller, so write access must be granted
deliberately.
