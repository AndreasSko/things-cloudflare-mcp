import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleMcp } from "../src/mcp";
import {
  FAKE_THINGS_BASE_URL,
  FAKE_THINGS_EMAIL,
  FAKE_THINGS_PASSWORD,
  installFakeThingsCloud,
} from "./helpers/fake-things-cloud";

const authHeaders = { authorization: "Bearer test-token" };
const authJsonHeaders = {
  ...authHeaders,
  "content-type": "application/json",
};
const initializeRequest = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "vitest", version: "0.0.0" },
  },
};

async function initializeMcp(): Promise<string> {
  const response = await SELF.fetch("https://worker.local/mcp", {
    method: "POST",
    headers: authJsonHeaders,
    body: JSON.stringify(initializeRequest),
  });

  const sessionId = response.headers.get("mcp-session-id");
  expect(response.status).toBe(200);
  expect(sessionId).toBeTruthy();
  return sessionId ?? "";
}

describe("worker baseline", () => {
  const expectedTables = [
    "schema_meta",
    "sync_state",
    "history_keys",
    "raw_history_items",
    "tasks",
    "areas",
    "tags",
    "checklist_items",
    "task_tags",
    "sync_events",
    "sync_runs",
    "operation_log",
  ];
  const expectedTaskColumns = [
    "id",
    "title",
    "st",
    "sr",
    "tir",
    "ti",
    "sb",
    "ss",
    "tp",
    "deadline",
    "area_id",
    "project_id",
    "heading_id",
    "tr",
    "payload_json",
    "deleted_at",
    "deleted_by_history_index",
    "updated_at",
    "ix",
    "sr_iso",
    "tir_iso",
    "notes_text",
  ];
  const expectedTagColumns = [
    "id",
    "title",
    "shortcut",
    "parent_tag_id",
    "payload_json",
    "deleted_at",
    "deleted_by_history_index",
    "updated_at",
  ];
  const expectedIndexes = [
    "idx_raw_history_items_slot",
    "idx_tasks_not_deleted",
    "idx_checklist_items_task",
    "idx_task_tags_tag",
    "idx_sync_events_run",
    "idx_operation_log_created",
  ];

  it("returns health status", async () => {
    const response = await SELF.fetch("https://worker.local/health");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("requires bearer auth for the internal status route", async () => {
    const response = await SELF.fetch("https://worker.local/internal/status");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
  });

  it("returns account durable object status", async () => {
    const response = await SELF.fetch("https://worker.local/internal/status", {
      headers: authJsonHeaders,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      schemaVersion: 9,
      tables: expect.arrayContaining(expectedTables),
    });
  });

  it("stores schema metadata in sqlite durable object storage", async () => {
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);

    const response = await stub.fetch("https://account.local/status");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      schemaVersion: 9,
    });

    const state = await runInDurableObject(stub, (_instance, durableState) => {
      const rows = durableState.storage.sql
        .exec("SELECT value FROM schema_meta WHERE key = 'version'")
        .toArray();
      const tables = durableState.storage.sql
        .exec(
          `SELECT name FROM sqlite_master
            WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
            ORDER BY name`,
        )
        .toArray()
        .map((row) => row.name);
      const indexes = durableState.storage.sql
        .exec(
          `SELECT name FROM sqlite_master
            WHERE type = 'index' AND name NOT LIKE 'sqlite_%'
            ORDER BY name`,
        )
        .toArray()
        .map((row) => row.name);
      const taskColumns = durableState.storage.sql
        .exec("PRAGMA table_info(tasks)")
        .toArray()
        .map((row) => row.name);
      const tagColumns = durableState.storage.sql
        .exec("PRAGMA table_info(tags)")
        .toArray()
        .map((row) => row.name);
      const syncRunColumns = durableState.storage.sql
        .exec("PRAGMA table_info(sync_runs)")
        .toArray()
        .map((row) => row.name);
      const operationLogColumns = durableState.storage.sql
        .exec("PRAGMA table_info(operation_log)")
        .toArray()
        .map((row) => row.name);

      return {
        indexes,
        operationLogColumns,
        syncRunColumns,
        tables,
        tagColumns,
        taskColumns,
        version: rows[0]?.value,
      };
    });

    expect(state.version).toBe("9");
    expect(state.tables).toEqual(expect.arrayContaining(expectedTables));
    expect(state.taskColumns).toEqual(expectedTaskColumns);
    expect(state.tagColumns).toEqual(expectedTagColumns);
    expect(state.syncRunColumns).toEqual(expect.arrayContaining([
      "items_processed",
      "pages_processed",
      "diagnostics_json",
    ]));
    expect(state.operationLogColumns).toEqual(expect.arrayContaining([
      "tool_name",
      "mode",
      "ancestor_server_index",
      "redacted_argument_keys_json",
      "conflict_retry_json",
      "post_write_resync_json",
    ]));
    expect(state.indexes).toEqual(expect.arrayContaining(expectedIndexes));
  });

  it("can rerun schema bootstrap without duplicating metadata", async () => {
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);

    await stub.fetch("https://account.local/status");
    const response = await stub.fetch("https://account.local/status");

    expect(response.status).toBe(200);

    const schemaRows = await runInDurableObject(stub, (_instance, state) => {
      return state.storage.sql
        .exec("SELECT value FROM schema_meta WHERE key = 'version'")
        .toArray();
    });

    expect(schemaRows).toEqual([{ value: "9" }]);
  });

  it("advertises OAuth when MCP has no bearer token", async () => {
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://worker.local/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("accepts bearer auth for the mcp route", async () => {
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: authJsonHeaders,
      body: JSON.stringify(initializeRequest),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-protocol-version")).toBe("2025-11-25");
    expect(response.headers.get("mcp-session-id")).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "things-cloudflare-mcp",
        },
      },
    });
  });
});

describe("milestone 2 safety checks", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("challenges missing and invalid bearer tokens through OAuth", async () => {
    const missing = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
    });
    const invalid = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { authorization: "Bearer wrong-token" },
    });

    expect(missing.status).toBe(401);
    expect(invalid.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(invalid.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("allows absent, deployment, localhost, and configured MCP origins", async () => {
    const absentOrigin = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: authJsonHeaders,
      body: JSON.stringify(initializeRequest),
    });
    const deploymentOrigin = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, origin: "https://worker.local" },
      body: JSON.stringify(initializeRequest),
    });
    const localhostOrigin = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, origin: "http://localhost:8787" },
      body: JSON.stringify(initializeRequest),
    });
    const configuredOrigin = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, origin: "https://trusted.example" },
      body: JSON.stringify(initializeRequest),
    });

    expect(absentOrigin.status).toBe(200);
    expect(deploymentOrigin.status).toBe(200);
    expect(localhostOrigin.status).toBe(200);
    expect(configuredOrigin.status).toBe(200);
    expect(configuredOrigin.headers.get("access-control-allow-origin")).toBe(
      "https://trusted.example",
    );
  });

  it("rejects disallowed MCP origins", async () => {
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authHeaders, origin: "https://evil.example" },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "forbidden" });
  });

  it("defaults absent MCP protocol version and accepts supported versions", async () => {
    const absent = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: authJsonHeaders,
      body: JSON.stringify(initializeRequest),
    });
    const current = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify(initializeRequest),
    });
    const previous = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-protocol-version": "2025-03-26" },
      body: JSON.stringify(initializeRequest),
    });

    expect(absent.status).toBe(200);
    expect(current.status).toBe(200);
    expect(previous.status).toBe(200);
    expect(absent.headers.get("mcp-protocol-version")).toBe("2025-11-25");
  });

  it("rejects invalid and unsupported MCP protocol versions", async () => {
    const invalid = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authHeaders, "mcp-protocol-version": "not-a-date" },
    });
    const unsupported = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authHeaders, "mcp-protocol-version": "2024-11-05" },
    });

    expect(invalid.status).toBe(400);
    expect(unsupported.status).toBe(400);
    await expect(invalid.json()).resolves.toEqual({
      error: "unsupported_mcp_protocol_version",
    });
    await expect(unsupported.json()).resolves.toEqual({
      error: "unsupported_mcp_protocol_version",
    });
  });

  it("logs request metadata without credentials or task contents", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: {
        ...authHeaders,
        "content-type": "application/json",
        "content-length": "42",
        "x-request-id": "test-request-id",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { notes: "private task note" },
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("test-request-id");
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        counts: { requestContentLength: 42 },
        event: "request",
        requestId: "test-request-id",
        route: "/mcp",
        status: 200,
        tool: null,
      }),
    );

    const loggedJson = JSON.stringify(info.mock.calls);
    expect(loggedJson).not.toContain("test-token");
    expect(loggedJson).not.toContain("private task note");
    expect(loggedJson).not.toContain("authorization");
  });
});

describe("milestone 3 mcp surface", () => {
  it("stubs GET and DELETE streamable HTTP session endpoints", async () => {
    const get = await SELF.fetch("https://worker.local/mcp", {
      method: "GET",
      headers: authJsonHeaders,
    });
    const del = await SELF.fetch("https://worker.local/mcp", {
      method: "DELETE",
      headers: authHeaders,
    });

    expect(get.status).toBe(405);
    expect(del.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, OPTIONS");
    expect(del.headers.get("allow")).toBe("POST, OPTIONS");
  });

  it("handles browser preflight for allowed origins without auth", async () => {
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "OPTIONS",
      headers: {
        origin: "https://trusted.example",
        "access-control-request-method": "POST",
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://trusted.example",
    );
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version",
    );
    expect(response.headers.get("access-control-expose-headers")).toBe(
      "Mcp-Session-Id, Mcp-Protocol-Version",
    );
  });

  it("rejects browser preflight from disallowed origins", async () => {
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
      },
    });

    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("checks auth before method support for unauthenticated requests", async () => {
    const get = await SELF.fetch("https://worker.local/mcp", { method: "GET" });
    const del = await SELF.fetch("https://worker.local/mcp", { method: "DELETE" });

    expect(get.status).toBe(401);
    expect(del.status).toBe(401);
  });

  it("requires application/json content type for POST requests", async () => {
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(initializeRequest),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_content_type" });
  });

  it("returns a JSON-RPC parse error for malformed JSON", async () => {
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: authJsonHeaders,
      body: "{not valid json",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
  });

  it("requires a valid session after initialize", async () => {
    const missing = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: authJsonHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const invalid = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": "not-a-session" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });

    expect(missing.status).toBe(400);
    expect(invalid.status).toBe(400);
    await expect(missing.json()).resolves.toEqual({ error: "invalid_mcp_session" });
    await expect(invalid.json()).resolves.toEqual({ error: "invalid_mcp_session" });
  });

  it("does not respond to JSON-RPC notifications", async () => {
    const sessionId = await initializeMcp();
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
  });

  it("lists read and write tools with read-only annotations on read tools", async () => {
    const sessionId = await initializeMcp();
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: {
        tools: expect.arrayContaining([
          expect.objectContaining({
            name: "get_today",
            annotations: expect.objectContaining({ readOnlyHint: true }),
          }),
          expect.objectContaining({
            name: "create_task",
            inputSchema: expect.objectContaining({
              required: ["title"],
            }),
            annotations: expect.objectContaining({ readOnlyHint: false }),
          }),
        ]),
      },
    });
  });

  it("returns cached mirror data for read tool calls", async () => {
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);
    await stub.fetch("https://account.local/status");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.transactionSync(() => {
        state.storage.sql.exec("DELETE FROM tasks");
        state.storage.sql.exec("DELETE FROM sync_runs");
        state.storage.sql.exec("DELETE FROM sync_state");
        state.storage.sql.exec(
          `INSERT INTO sync_state (key, value) VALUES ('server_index', '10')`,
        );
        state.storage.sql.exec(
          `INSERT INTO sync_runs
            (id, trigger, status, started_at, finished_at, end_index)
            VALUES ('baseline-read', 'manual', 'success',
              '2026-06-28 08:59:00', '2026-06-28 09:00:00', 10)`,
        );
      });
    });

    const sessionId = await initializeMcp();
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_overview", arguments: {} },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      result: {
        structuredContent: {
          serverIndex: 10,
          syncedAt: "2026-06-28 09:00:00",
          totals: { inbox: 0, today: 0, upcoming: 0, projects: 0 },
        },
      },
    });
  });

  it("validates read tool arguments before returning stubs", async () => {
    const sessionId = await initializeMcp();
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "search_tasks", arguments: { limit: 0 } },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 5,
      result: {
        isError: true,
        structuredContent: {
          error: { code: "invalid_tool_arguments" },
        },
      },
    });
  });

  it("returns a structured tool error for unknown tool names", async () => {
    const sessionId = await initializeMcp();
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "missing_tool", arguments: {} },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 6,
      result: {
        isError: true,
        structuredContent: {
          error: { code: "unknown_tool" },
        },
      },
    });
  });

  it("keeps write tools registered but unable to mutate state", async () => {
    const sessionId = await initializeMcp();
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "create_task", arguments: { title: "No writes yet" } },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: 4,
      result: {
        isError: true,
        structuredContent: {
          error: { code: "write_not_enabled" },
        },
      },
    });
  });

  it("keeps write tools disabled unless explicitly enabled", async () => {
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);
    await stub.fetch("https://account.local/status");

    const sessionId = await initializeMcp();
    const response = await SELF.fetch("https://worker.local/mcp", {
      method: "POST",
      headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "create_task", arguments: { title: "No writes yet" } },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      result: {
        isError: true,
        structuredContent: {
          error: { code: "write_not_enabled" },
        },
      },
    });

    const auditRows = await runInDurableObject(stub, (_instance, state) => {
      return state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM operation_log")
        .toArray();
    });
    expect(auditRows).toEqual([{ count: 0 }]);
  });

  it("requires Things credentials before live write execution", async () => {
    const writeEnv = {
      ...env,
      ENABLE_WRITE_TOOLS: "true",
      THINGS_EMAIL: "",
      THINGS_PASSWORD: "",
      WRITE_DRY_RUN: "false",
    };
    const sessionId = await initializeMcpWithEnv(writeEnv);
    const response = await handleMcp(
      jsonRpcRequest(
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "create_task",
            arguments: {
              title: "[MCP TEST] Still guarded",
              commandId: "no-credentials-create",
              areaId: "area-home",
            },
          },
        },
        sessionId,
      ),
      writeEnv,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      result: {
        isError: true,
        structuredContent: {
          error: { code: "things_credentials_missing" },
        },
      },
    });
  });

  it("prepares dry-run write commands without committing to Things", async () => {
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);
    await stub.fetch("https://account.local/status");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.transactionSync(() => {
        state.storage.sql.exec("DELETE FROM operation_log");
        state.storage.sql.exec("DELETE FROM sync_state");
        state.storage.sql.exec("DELETE FROM history_keys");
        state.storage.sql.exec(
          `INSERT INTO sync_state (key, value) VALUES
            ('history_key_id', 'write-test-history'),
            ('server_index', '77')`,
        );
        state.storage.sql.exec(
          `INSERT INTO history_keys (id, latest_index, selected)
            VALUES ('write-test-history', 88, 1)`,
        );
        state.storage.sql.exec(
          `INSERT INTO tasks (id, title, tp, ss, tr, payload_json)
            VALUES ('mcp-write-test-list', 'Write test project', 1, 0, 0, '{}')`,
        );
      });
    });

    const writeEnv = {
      ...env,
      ENABLE_WRITE_TOOLS: "true",
      WRITE_DRY_RUN: "true",
    };
    const sessionId = await initializeMcpWithEnv(writeEnv);
    const response = await handleMcp(
      jsonRpcRequest(
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "create_task",
            arguments: {
              title: "[MCP TEST] Dry run only",
              listId: "mcp-write-test-list",
            },
          },
        },
        sessionId,
      ),
      writeEnv,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { structuredContent: Record<string, unknown> };
    };
    expect(body).toMatchObject({
      result: {
        structuredContent: {
          status: "dry_run",
          committed: false,
          command: {
            dryRun: true,
            payload: {
              ancestor: {
                historyKeyId: "write-test-history",
                serverIndex: 77,
                serverHead: 88,
              },
              operations: [{ type: "create_task", fields: ["listId", "title"] }],
            },
            conflictRetry: {
              retryOn: "never",
              resyncBeforeRetry: false,
            },
            postWriteResync: {
              required: true,
              trigger: "write_success",
            },
            audit: {
              redactedArgumentKeys: ["listId", "title"],
            },
          },
        },
      },
    });
    const command = body.result.structuredContent.command as {
      payload: { body: Record<string, { e: string; p: Record<string, unknown>; t: number }> };
    };
    const [[taskId, envelope] = []] = Object.entries(command.payload.body);
    expect(taskId).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);
    expect(envelope).toMatchObject({
      e: "Task6",
      t: 0,
      p: {
        md: null,
        nt: { _t: "tx", ch: 0, v: "", t: 1 },
        pr: ["mcp-write-test-list"],
        st: 1,
        tt: "[MCP TEST] Dry run only",
        xx: { _t: "oo", sn: {} },
      },
    });

    const auditRows = await runInDurableObject(stub, (_instance, state) => {
      return state.storage.sql
        .exec<{
          tool_name: string;
          mode: string;
          status: string;
          ancestor_server_index: number;
          redacted_argument_keys_json: string;
        }>(
          `SELECT tool_name, mode, status, ancestor_server_index,
            redacted_argument_keys_json
            FROM operation_log`,
        )
        .toArray();
    });
    expect(auditRows).toEqual([
      {
        tool_name: "create_task",
        mode: "dry_run",
        status: "prepared",
        ancestor_server_index: 77,
        redacted_argument_keys_json: "[\"listId\",\"title\"]",
      },
    ]);
  });

  it("commits one live create into a validated Area", async () => {
    const cloud = installFakeThingsCloud();
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);
    await stub.fetch("https://account.local/status");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.transactionSync(() => {
        state.storage.sql.exec("DELETE FROM operation_log");
        state.storage.sql.exec("DELETE FROM sync_state");
        state.storage.sql.exec("DELETE FROM history_keys");
        state.storage.sql.exec("DELETE FROM areas");
      });
    });

    const writeEnv = {
      ...env,
      ENABLE_WRITE_TOOLS: "true",
      THINGS_BASE_URL: FAKE_THINGS_BASE_URL,
      THINGS_EMAIL: FAKE_THINGS_EMAIL,
      THINGS_PASSWORD: FAKE_THINGS_PASSWORD,
      WRITE_DRY_RUN: "false",
    };
    const sessionId = await initializeMcpWithEnv(writeEnv);
    const response = await handleMcp(
      jsonRpcRequest(
        {
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: {
            name: "create_task",
            arguments: {
              title: "[MCP TEST] Live write",
              commandId: "live-create",
              notes: "hello",
              areaId: "area-home",
            },
          },
        },
        sessionId,
      ),
      writeEnv,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      result: {
        structuredContent: {
          committed: true,
          command: { dryRun: false },
          serverHeadIndex: 6,
          status: "committed_unverified",
          sync: { ok: true },
        },
      },
    });
    expect(cloud.commits).toHaveLength(1);
    expect(cloud.commits[0]).toMatchObject({
      ancestorIndex: "5",
      count: "1",
      request: {
        appId: "com.culturedcode.ThingsMac",
        contentEncoding: "UTF-8",
        contentType: "application/json; charset=UTF-8",
        pushPriority: "5",
        schema: "301",
      },
    });
    const [[taskId, envelope] = []] = Object.entries(cloud.commits[0]?.body ?? {}) as [
      string,
      { e: string; p: Record<string, unknown>; t: number },
    ][];
    expect(taskId).toMatch(/^[1-9A-HJ-NP-Za-km-z]+$/);
    expect(envelope).toMatchObject({
      e: "Task6",
      t: 0,
      p: {
        nt: { _t: "tx", ch: 907060870, v: "hello", t: 1 },
        ar: ["area-home"],
        pr: [],
        ix: 1,
        st: 1,
        tt: "[MCP TEST] Live write",
      },
    });

    const auditRows = await runInDurableObject(stub, (_instance, state) => {
      return state.storage.sql
        .exec("SELECT tool_name, mode, status FROM operation_log")
        .toArray();
    });
    expect(auditRows).toEqual([
      { tool_name: "create_task", mode: "live", status: "committed" },
    ]);
  });

  it("does not replay an uncertain Area create or permit a second live attempt", async () => {
    const cloud = installFakeThingsCloud({
      failures: [{ pathIncludes: "/commit", times: 1, status: 503 }],
    });
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);
    await stub.fetch("https://account.local/status");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.transactionSync(() => {
        state.storage.sql.exec("DELETE FROM operation_log");
        state.storage.sql.exec("DELETE FROM sync_state");
        state.storage.sql.exec("DELETE FROM history_keys");
        state.storage.sql.exec("DELETE FROM areas");
      });
    });

    const writeEnv = {
      ...env,
      ENABLE_WRITE_TOOLS: "true",
      THINGS_BASE_URL: FAKE_THINGS_BASE_URL,
      THINGS_EMAIL: FAKE_THINGS_EMAIL,
      THINGS_PASSWORD: FAKE_THINGS_PASSWORD,
      WRITE_DRY_RUN: "false",
    };
    const sessionId = await initializeMcpWithEnv(writeEnv);
    const command = {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "create_task",
        arguments: {
          title: "[MCP TEST] Uncertain create",
          commandId: "uncertain-create",
          areaId: "area-home",
        },
      },
    };
    const first = await handleMcp(jsonRpcRequest(command, sessionId), writeEnv);
    await expect(first.json()).resolves.toMatchObject({
      result: {
        isError: true,
        structuredContent: { error: { code: "write_outcome_unknown" } },
      },
    });
    expect(cloud.requests.filter((request) => request.url.includes("/commit"))).toHaveLength(1);
    expect(cloud.commits).toHaveLength(0);

    const second = await handleMcp(jsonRpcRequest(command, sessionId), writeEnv);
    await expect(second.json()).resolves.toMatchObject({
      result: {
        isError: true,
        structuredContent: { error: { code: "write_outcome_unknown" }, idempotentReplay: true },
      },
    });
    expect(cloud.requests.filter((request) => request.url.includes("/commit"))).toHaveLength(1);
    const auditRows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT mode, status FROM operation_log").toArray(),
    );
    expect(auditRows).toEqual([{ mode: "live", status: "outcome_unknown" }]);
  });

});

async function initializeMcpWithEnv(
  workerEnv: Parameters<typeof handleMcp>[1],
): Promise<string> {
  const response = await handleMcp(
    new Request("https://worker.local/mcp", {
      method: "POST",
      headers: authJsonHeaders,
      body: JSON.stringify(initializeRequest),
    }),
    workerEnv,
  );

  const sessionId = response.headers.get("mcp-session-id");
  expect(response.status).toBe(200);
  expect(sessionId).toBeTruthy();
  return sessionId ?? "";
}

function jsonRpcRequest(body: unknown, sessionId: string): Request {
  return new Request("https://worker.local/mcp", {
    method: "POST",
    headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
    body: JSON.stringify(body),
  });
}
