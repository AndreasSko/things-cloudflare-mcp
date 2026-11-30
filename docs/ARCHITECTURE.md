# Architecture

A Cloudflare Worker exposes MCP over HTTP and keeps a single-account Things
Cloud mirror in a SQLite-backed Durable Object.

```
MCP client ──POST /mcp──▶ Worker ──stub idFromName("default")──▶ AccountDurableObject ──▶ SQLite
```

The Worker is a thin HTTP boundary. All account state lives in one Durable
Object so sync, cached reads, alarms and writes share a single serialized
state boundary ([ADR 0002](adr/0002-single-account-durable-object.md)).

## Routes

- `GET /health` — public liveness.
- `GET /internal/status`, `/internal/diagnostics`, `/internal/sync` —
  bearer-protected status, redacted diagnostics, manual sync.
- `POST /internal/mirror-restore` — operator-only atomic cache repair, disabled
  unless a SHA-256 pin secret is set.
- `POST /mcp` — streamable HTTP JSON-RPC. `GET`/`DELETE` return 405; `OPTIONS`
  handles preflight.
- GitHub OAuth discovery/authorize/token/callback wrap the OAuth clients.

## MCP transport

`src/mcp.ts` is a small custom transport
([ADR 0001](adr/0001-custom-mcp-transport.md)): bearer and OAuth auth, Origin
and protocol-version validation, stateless signed session IDs, and
`initialize` / `ping` / `tools/list` / `tools/call`. Tool execution is routed
to the Durable Object, keeping session handling separate from account data.

## Things HTTP client

`src/things/client.ts` talks to the private Things Cloud API with a spoofed
Things-app user agent and headers. The password is sent in the `Authorization`
header as its exact UTF-8 bytes. ASCII passwords go through standard `fetch`;
non-ASCII passwords use a small TLS socket transport
(`src/things/utf8-transport.ts`), because workerd's `fetch` does not transmit
non-ASCII header bytes verbatim, so the exact password bytes would otherwise
never reach Things Cloud. Using an ASCII password removes the need for that
transport. Header control characters are rejected. GET requests retry with
bounded backoff; every POST commit is sent **once** and never retried, because
a lost response can still have committed.

## Durable Object

`src/account-do.ts` (`AccountDurableObject`) owns schema migration, manual and
alarm-driven sync, cached read state, redacted diagnostics, the dry-run and
live write paths, and the pinned cache-restore route. `idFromName("default")`
means one deployment mirrors one account.

## SQLite schema

Main tables: `schema_meta`, `sync_state`, `history_keys`, `raw_history_items`,
`tasks`, `areas`, `tags`, `checklist_items`, `task_tags`, `sync_events`,
`sync_runs`, `operation_log`.

`raw_history_items` keeps a bounded slice of source history for diagnostics and
replay. The folded tables (`tasks`, `areas`, `tags`, `checklist_items`) are
what reads query. `tasks.notes_text` holds reconstructed note text while the
raw `nt` payload stays in `payload_json`. Deletes are soft deletes; read tools
exclude `deleted_at IS NOT NULL`. `operation_log` records redacted write
command IDs, fingerprints, target IDs, expected field hashes and outcomes,
without copying note text.

## Sync flow

`src/sync/engine.ts` `syncNow()`: load the cursor, verify the account, select
the account history key, fetch history metadata, fetch a bounded page batch
from the saved index, apply pages in short synchronous SQLite transactions,
and advance the cursor only after a page applies. Budgets
(`MAX_PAGES_PER_SYNC`, `MAX_ITEMS_PER_SYNC`, `MAX_SYNC_DURATION_MS`) keep runs
bounded; an unfinished run is marked `partial` and an alarm follows up.

Full notes and incremental patches are decoded into `notes_text`; patches use
UTF-8 byte offsets and are CRC32-verified, and a bad checksum aborts the page
transaction and preserves the prior cursor ([ADR 0004](adr/0004-reverse-engineered-things-contract.md)).
A changed history identity or a regressing head fails closed with an integrity
error that requires explicit reconstruction.

## Alarms

Durable Object alarms keep the mirror fresh: ~5 min after a normal success
(jittered), ~30 s after a partial sync, ~1 min after a retryable failure, ~30
min after a terminal auth/config failure. An in-memory guard coalesces
overlapping work, and a persisted server retry deadline is a lower bound on
every retry path.

## Reads

`src/tools/read.ts` serves read tools from SQLite. Every response includes
`syncedAt`, `serverIndex`, `stalenessSeconds` and cache status. Fresh reads do
not contact Things Cloud; stale reads return cached data and schedule a
background sync. Freshness requires cursor equality with the known head and no
integrity error.

## Writes

`src/tools/write.ts` (plus `advanced-write.ts` and `recurrence.ts`) defines
command schemas, dry-run drafts and the live commit path; `src/account-do.ts`
runs them ([ADR 0005](adr/0005-guarded-command-path.md)). Writes are gated by
`ENABLE_WRITE_TOOLS` and run as dry runs under `WRITE_DRY_RUN`. A live write:

1. returns the recorded result if its `commandId` was already used (idempotent
   replay, no second dispatch),
2. syncs the mirror to the current head and checks the remote head,
3. durably records the `commandId` as pending, then sends one commit, and
4. syncs again and reads the changed fields back from the mirror to verify.

An unknown outcome blocks further writes until reconciled. A batch tool is one
such write: every target is validated first, and the per-task updates are
merged into a single commit under one `commandId`, so a batch costs the same
fixed number of upstream requests as a single write (about nine) and stays
within the Workers Free limit of 50 subrequests per invocation. If any target
is not eligible, nothing is sent.

## Atomic cache restore

`src/sync/restore.ts` validates a full snapshot of the derived tables, checks a
SHA-256 pin and the current remote head, and applies a diff in one synchronous
transaction. It exists for bounded cache repair instead of a full Cloud
backfill and is disabled unless its pin secret is set.

## Diagnostics

Diagnostics are operational, never content: config readiness (no secret
values), cursor and selected history, last sync result, alarm schedule, table
and page-kind counts, approximate storage, retention status, soft-delete
counts, cache freshness and recent error codes. They never expose titles,
notes, credentials or raw payloads.
