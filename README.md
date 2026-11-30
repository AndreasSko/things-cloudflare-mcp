# Things Cloud MCP

An [MCP](https://modelcontextprotocol.io) server that lets an AI assistant read
and edit your [Things](https://culturedcode.com/things/) tasks from any machine.
You host it yourself on a Cloudflare Worker and connect it to ChatGPT, Claude,
or any other MCP client.

Ask for today's tasks, add a task to an Area, Project or tag, triage your
Inbox, set reminders and deadlines, or create repeating tasks.

> **Unofficial.** Things has no public API. This server uses the same private
> endpoint the Things apps use, worked out from community projects (see
> [ADR 0004](docs/adr/0004-reverse-engineered-things-contract.md)). Cultured
> Code can change it at any time, which would break writes, and there is some
> account risk. Writes are off by default. Keep a backup and use at your own
> risk.

## How it works

```
MCP client ──POST /mcp──▶ Cloudflare Worker ──▶ AccountDurableObject (SQLite mirror)
                                                     │
                                          background sync keeps it fresh
                                                     ▼
                                            Things Cloud (private API)
```

The Worker keeps a copy of your Things data (a "mirror") in a small SQLite
database inside one Durable Object. Reads come from the mirror, so they are
fast and keep working even when Things Cloud is slow. A background job refreshes
it. A write is sent to Things Cloud as a single commit, then read back to
confirm it landed. One deployment holds one Things account. See
[ARCHITECTURE.md](docs/ARCHITECTURE.md) for details.

## Tools

**Read (15)**, answered from the mirror. Every response says how fresh it is.

`get_overview`, `get_today`, `get_inbox`, `get_upcoming`, `get_anytime`,
`get_someday`, `get_logbook`, `get_projects`, `get_project`, `get_repeating`,
`get_task`, `get_areas`, `get_tags`, `search_tasks`, `get_sync_status`.

**Write (33)**, off until you [enable writes](#enable-writes):

- Capture and schedule: `create_task`, `create_project`, `schedule_task`,
  `move_to_today`, `set_task_deadline`, `set_task_reminder`
- Organize: `move_task`, `rename_task`, `update_task_notes`, `set_task_tags`,
  `add_task_tags`, `remove_task_tags`
- State: `complete_task`, `reopen_task`, `cancel_task`, `trash_task`,
  `restore_task`
- Checklists: `add_checklist_item`, `rename_checklist_item`,
  `set_checklist_item_completed`, `remove_checklist_item`
- Projects and headings: `update_project`, `complete_project`,
  `create_heading`, `rename_heading`
- Recurrence: `create_repeating_task`, `update_repeating_task`,
  `pause_repeating_task`, `complete_repeating_occurrence`
- Batch, up to 50 tasks in one commit: `batch_move`, `batch_complete`,
  `batch_schedule`, `batch_trash`

Every real write carries a unique `commandId`, so sending it again returns the
saved result instead of writing twice. It is sent once and never retried, it
requires the mirror to be up to date first, and it is read back afterwards to
confirm it landed. In a batch, if one task can't be changed, nothing changes.
[ARCHITECTURE.md](docs/ARCHITECTURE.md#writes) describes the write path.

## Deploy to Cloudflare

You need a Cloudflare account, Node.js 22 or newer, and your Things Cloud
login. [OPERATIONS.md](docs/OPERATIONS.md#free-tier-quotas) covers what to
expect on the Workers Free plan.

The commands use `npx wrangler`. That runs the Wrangler CLI which `npm install`
puts into this project, so you don't install anything globally.

### 1. Install and sign in

```bash
git clone https://github.com/AndreasSko/things-cloudflare-mcp.git
cd things-cloudflare-mcp
npm install
npx wrangler login
```

### 2. Create your config

```bash
cp wrangler.example.toml wrangler.toml
```

Open `wrangler.toml` and set `THINGS_TIMEZONE` to your time zone. The file is
gitignored because it ends up holding your own identifiers.

### 3. Deploy

```bash
npx wrangler deploy
```

The first deploy creates the Worker, its Durable Object and a KV namespace
that stores sign-in data. Wrangler writes the namespace's id into
`wrangler.toml`. At the end it prints the Worker's URL. Keep it at hand for
the next steps:

```bash
export WORKER_URL="https://things-cloudflare-mcp.<your-subdomain>.workers.dev"
```

### 4. Add your secrets

```bash
npx wrangler secret put MCP_BEARER_TOKEN
npx wrangler secret put THINGS_EMAIL
npx wrangler secret put THINGS_PASSWORD
```

Each command asks for the value and applies it to the deployed Worker right
away. `MCP_BEARER_TOKEN` is the password MCP clients send to this server, so
make it long and random, for example with `openssl rand -hex 32`.

### 5. Check that it works

```bash
curl -sS "$WORKER_URL/health"
curl -sS -H "Authorization: Bearer <MCP_BEARER_TOKEN>" "$WORKER_URL/internal/sync"
```

The first call returns `{"ok":true}`. The second signs in to Things Cloud and
runs a sync. `"ok":true` in its answer means the login works. A large account
needs several runs to load its full history, and the background sync carries on
from there.

The server is now usable read-only at `$WORKER_URL/mcp`. Go to
[Connect a client](#connect-a-client), or continue with the optional steps.

### Enable writes

Writes are controlled by two settings under `[vars]` in `wrangler.toml`:

```toml
ENABLE_WRITE_TOOLS = "true"   # offer the write tools
WRITE_DRY_RUN = "false"       # really write; otherwise a write returns a preview
```

Set `ENABLE_WRITE_TOOLS` alone first if you want to look at the previews, then
add `WRITE_DRY_RUN`. Run `npx wrangler deploy` after each change.

### Sign in from ChatGPT or Claude

ChatGPT and Claude connectors sign in with OAuth instead of the bearer token.
The server uses GitHub to check that it is you, so this needs a GitHub OAuth
app. Skip this if you only use clients that can send the bearer token.

1. On GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth
   App**. Set "Authorization callback URL" to `$WORKER_URL/oauth/callback`,
   register the app, and generate a client secret.
2. In `wrangler.toml`, set `MCP_PUBLIC_URL` to `$WORKER_URL/mcp` and
   `GITHUB_ALLOWED_USER_ID` to your numeric GitHub user ID. That is the `id`
   field at `https://api.github.com/users/<your-username>`.
3. Store the app's credentials and deploy again:

   ```bash
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler deploy
   ```

Only the account in `GITHUB_ALLOWED_USER_ID` can sign in. GitHub is used only
to check that ID, and its token is then discarded.

## Connect a client

- **ChatGPT or Claude:** add a custom connector pointing at `$WORKER_URL/mcp`
  and sign in with GitHub. If writes are enabled, the sign-in page asks whether
  the connector may edit. Without that approval the connection stays read-only.
- **Other clients (e.g. Codex):** use `$WORKER_URL/mcp` and send the header
  `Authorization: Bearer <MCP_BEARER_TOKEN>`.

## Configuration

Secrets are set with `npx wrangler secret put <NAME>`:

| Secret | Purpose |
| --- | --- |
| `MCP_BEARER_TOKEN` | Password for clients that send a bearer token. Required. |
| `THINGS_EMAIL`, `THINGS_PASSWORD` | Things Cloud login. Required. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub OAuth app, for ChatGPT/Claude sign-in. |

Everything else goes under `[vars]` in `wrangler.toml` and takes effect on the
next `npx wrangler deploy`:

| Variable | Purpose |
| --- | --- |
| `THINGS_TIMEZONE` | Time zone for relative dates like "today". Required. |
| `ENABLE_WRITE_TOOLS` | `"true"` offers the write tools. Off by default. |
| `WRITE_DRY_RUN` | `"false"` makes writes real. By default a write returns a preview. |
| `AUTO_SYNC_ENABLED` | `"false"` pauses background sync and rejects writes. |
| `MCP_PUBLIC_URL` | Public `https://…/mcp` URL of the Worker, for ChatGPT/Claude sign-in. |
| `GITHUB_ALLOWED_USER_ID` | The one GitHub account that may sign in. |
| `OAUTH_ALLOWED_CLIENT_HOSTS` | Connectors that may sign in. Default `chatgpt.com,claude.ai`. |
| `ALLOWED_ORIGINS` | Extra browser origins that may call `/mcp`, comma-separated. |

## Develop

```bash
npm run dev         # local server at http://localhost:8787/mcp
npm run typecheck
npm test
```

`npm run dev` needs a `wrangler.toml` (see [step 2](#2-create-your-config)) and
reads secrets from a gitignored `.dev.vars` file:

```bash
MCP_BEARER_TOKEN="a-long-random-token"
THINGS_EMAIL="you@example.com"
THINGS_PASSWORD="your Things Cloud password"
```

It keeps its mirror in a local database, but it talks to your real Things
account. Tests use fake Things Cloud data and run in the Cloudflare Workers
Vitest pool, so Durable Objects, SQLite and alarms behave like the real
runtime.

## More

- [Architecture](docs/ARCHITECTURE.md) · [Operations](docs/OPERATIONS.md) ·
  [Decision records](docs/adr/)
- Credits. Informed by community Things Cloud projects:
  [arthursoares/things-cloud-sdk](https://github.com/arthursoares/things-cloud-sdk),
  [mattydsmith/things-cloud-mcp](https://github.com/mattydsmith/things-cloud-mcp),
  [wbopan/things-cloud-mcp](https://github.com/wbopan/things-cloud-mcp),
  [evanpurkhiser/things3-cloud](https://github.com/evanpurkhiser/things3-cloud),
  [disrupted/things-cloud-api](https://github.com/disrupted/things-cloud-api).
  These are behavioral references, not an official contract.
