# Operations

A short runbook for deploying and running the server.

## Deploy

```bash
npm run typecheck && npm test
npx wrangler deploy
curl -sS https://your-worker.workers.dev/health
curl -sS -H "Authorization: Bearer $MCP_BEARER_TOKEN" \
  https://your-worker.workers.dev/internal/diagnostics
```

Secrets (`THINGS_EMAIL`, `THINGS_PASSWORD`, `MCP_BEARER_TOKEN`,
`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`) are set with
`npx wrangler secret put`. Non-secret vars (`THINGS_TIMEZONE`,
`AUTO_SYNC_ENABLED`, `GITHUB_ALLOWED_USER_ID`, `OAUTH_ALLOWED_CLIENT_HOSTS`,
`MCP_PUBLIC_URL`) live in `wrangler.toml` (copy it from
`wrangler.example.toml`); re-run `npm run types` after changing them.

Query-string redaction for logs is set via the Cloudflare API, not Wrangler.
Verify it after deploys, since OAuth callback URLs carry authorization codes.

## Enabling writes

Writes are off until `ENABLE_WRITE_TOOLS=true`. They run as dry runs while
`WRITE_DRY_RUN=true`; set it to `false` to commit for real. Enable writes only
once reads look correct, and consider leaving `WRITE_DRY_RUN=true` for a first
pass to inspect drafts.

## Things Cloud compatibility stop

A newly observed unsupported response schema, history discriminator (including a
new version of a known prefix), or history operation durably blocks all live
commands, including batches. An explicit incompatible response schema or malformed
history entry stops that sync before the page is folded. Unknown entity/operation
entries are skipped in the read projection; the latch is stored atomically with
the page cursor. Dry runs, read-only diagnostics and background refresh remain
available where the known protocol permits them. Cached read results are
marked stale because the projection may be incomplete. The diagnostics field
`writeCompatibility` reports `blocked` and the first reason; writes return
`write_compatibility_blocked`. A successful, empty or later compatible poll,
log pruning, and snapshot restore do not clear the latch. Historical warning
rows are not retroactively latched.

The guard also checks object-form history-key responses and captured history
tails during restore. If the commit response itself is incompatible, Things
may already have applied the command. Its outcome remains unknown, and the
block prevents further live commands. Inspect the task in Things before
considering another write. Replaying the same command ID never resends it.

Populated and empty history pages have been observed with numeric
`schema: 301`. Only the items endpoint accepts that value. Schema 1 and
omitted schemas remain supported. The outgoing commit header alone does
not establish response compatibility. On sync failure, check
`lastSync.diagnostics.compatibilityIssue` for the endpoint, failure kind
and numeric schema (or `absent` / `invalid`). This guard cannot detect a semantic change
that leaves all observed version markers and envelope shapes unchanged. It is
not proof of Things 3.26 compatibility.

If blocked, keep `ENABLE_WRITE_TOOLS=false` while investigating. Back up the
original Things database, verify the upstream protocol with a separate test
account and fixtures, update the supported formats, and review/rebuild the
derived mirror before explicitly clearing the `write_compatibility_block` row
in `sync_state` through an operator-controlled repair. Never clear it just
because the latest sync reports success. There is no MCP bypass or reset tool.

## Free-tier quotas

On the Workers Free plan a SQLite-backed Durable Object allows about
**5,000,000 row reads** and **100,000 row writes** per UTC day (reset at
00:00 UTC), plus 100k Worker requests/day. Everyday use stays well under this:
reads touch hundreds of rows, incremental sync writes a handful. The limit only
bites during the one-time initial backfill of full history and index creation,
which can spread across more than one day on the Free plan. Avoid full
re-folds/re-indexes in migrations to stay clear of it.

## Pausing sync

Set `AUTO_SYNC_ENABLED=false` to stop background alarms and reject live writes
(`sync_paused`). Reads still serve cached data. Re-enable to resume.

## Cache repair (rare)

`POST /internal/mirror-restore` applies a validated snapshot diff in one
transaction. It is disabled unless the `MIRROR_RESTORE_SHA256` pin secret is
set, and should be removed again afterwards. This is an operator tool of last
resort for a corrupted derived cache; prefer a local full replay for
account-wide reconstruction.

## A blocked write

If a commit's outcome was lost (network cut after the POST), the server records
that command as uncertain and refuses new live writes until it is reconciled,
to avoid acting on a wrong picture of the account. A normal sync does not clear
it. To recover: look at the exact task in Things and in `get_task`, decide
whether the commit landed, and clear the pending `operation_log` row for that
command in the Durable Object (or let the owner confirm the state) before
sending new commands. This is rare and only affects writes; reads keep working.

## Credentials

Keep Things credentials out of chat and shared logs. Rotate the Things Cloud
password if it was ever exposed. The server reads the password server-side only
and never returns it in diagnostics.
