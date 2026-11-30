# ADR 0001: Use a Custom MCP Transport

## Status

Accepted.

## Context

Cloudflare's `agents` package provides `McpAgent`, but this project also needs
a single account Durable Object with direct SQLite ownership, alarms, explicit
bearer auth, Origin validation, and predictable routing through
`idFromName("default")`.

## Decision

Use a small custom MCP transport in `src/mcp.ts`.

## Consequences

The MCP protocol surface stays visible and testable in this repository. The
account Durable Object keeps ownership of mirror state, sync state, diagnostics,
and command auditing.

The tradeoff is that this code must maintain its own MCP session and HTTP
handling instead of delegating that to `McpAgent`.

