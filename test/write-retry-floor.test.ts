import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { handleMcp } from "../src/mcp";
import { installFakeThingsCloud } from "./helpers/fake-things-cloud";

it("persists POST Retry-After and returns the same uncertain identity without any intervening cloud request", async () => {
  const cloud = installFakeThingsCloud({ failures: [{ pathIncludes: "/commit", times: 1, status: 429, retryAfter: "600" }] });
  const writeEnv = { ...env, MCP_BEARER_TOKEN: "test-token", ENABLE_WRITE_TOOLS: "true",
    THINGS_EMAIL: "person@example.test", THINGS_PASSWORD: "correct horse battery staple",
    THINGS_BASE_URL: "https://things.test/version/1", THINGS_TIMEZONE: "Europe/Berlin" as const,
    WRITE_DRY_RUN: "false" };
  const request = (body: unknown, session?: string) => new Request("https://worker.local/mcp", {
    method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json",
      ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(body),
  });
  const initialized = await handleMcp(request({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } }), writeEnv);
  const session = initialized.headers.get("mcp-session-id")!;
  const body = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_task",
    arguments: { title: "[MCP TEST] Retry floor", areaId: "area-home", commandId: "retry-floor-create" } } };
  const first = await (await handleMcp(request(body, session), writeEnv)).json() as { result: { structuredContent: Record<string, unknown> } };
  expect(first.result.structuredContent).toMatchObject({ outcomeUnknown: true, commandId: "retry-floor-create", taskId: expect.any(String), retryAt: expect.any(Number) });
  const requestsBeforeReplay = cloud.requests.length;
  const replay = await (await handleMcp(request(body, session), writeEnv)).json() as typeof first;
  expect(replay.result.structuredContent).toMatchObject({ outcomeUnknown: true, idempotentReplay: true,
    taskId: first.result.structuredContent.taskId, commandId: "retry-floor-create" });
  expect(cloud.requests).toHaveLength(requestsBeforeReplay);
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("default"));
  const floor = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec(
    "SELECT key, value FROM sync_state WHERE key IN ('sync_retry_at', 'sync_not_before')").toArray());
  expect(floor).toHaveLength(2);
  expect(Number(floor[0]?.value)).toBeGreaterThan(Date.now() + 599000);
});
