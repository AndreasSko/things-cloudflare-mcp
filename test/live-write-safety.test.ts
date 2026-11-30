import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { runLiveWriteTool, replayKnownLiveCommand, verifyCommittedWrite, type WriteToolRequest } from "../src/tools/write";
import { encodeBase58 } from "../src/things/identifiers";
import { FAKE_THINGS_BASE_URL, FAKE_THINGS_EMAIL, FAKE_THINGS_PASSWORD, installFakeThingsCloud } from "./helpers/fake-things-cloud";

const fakeEnv = { THINGS_BASE_URL: FAKE_THINGS_BASE_URL, THINGS_EMAIL: FAKE_THINGS_EMAIL, THINGS_PASSWORD: FAKE_THINGS_PASSWORD };
const safety = {};

function createRequest(commandId = "create-1"): WriteToolRequest {
  return { name: "create_task", arguments: {
    commandId, title: "[MCP TEST] Canary", areaId: "area-home", notes: "Private canary note",
  }, safety };
}

async function fixture() {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`write-safety-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO areas (id, title, payload_json) VALUES ('area-home', 'Test Area', '{}')");
    state.storage.sql.exec("INSERT INTO sync_state (key, value) VALUES ('history_key_id', 'active-history'), ('server_index', '5') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    state.storage.sql.exec("INSERT INTO history_keys (id, latest_index, selected) VALUES ('active-history', 5, 1)");
  });
  return stub;
}

describe("live write uncertainty and verification", () => {
  it("requires a durable command ID before sending a live commit", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const request = createRequest();
    delete request.arguments.commandId;
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(result).toMatchObject({ isError: true, error: { code: "write_command_id_missing" } });
    expect(cloud.commits).toHaveLength(0);
  });

  it("does not repeat an accepted POST when its response is lost, even with a budget of three", async () => {
    const cloud = installFakeThingsCloud();
    const originalFetch = cloud.fetchSpy.getMockImplementation()!;
    cloud.fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      if (init?.method === "POST") throw new TypeError("Response was lost after commit acceptance");
      return response;
    });
    const stub = await fixture();
    const request = createRequest("lost-response");
    const first = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    const second = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(first).toMatchObject({ status: "outcome_unknown", outcomeUnknown: true, commandId: "lost-response", taskId: expect.any(String) });
    expect(second).toMatchObject({ status: "outcome_unknown", taskId: first.taskId, idempotentReplay: true });
    const differentId = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, createRequest("wrong-new-id"), fakeEnv));
    expect(differentId).toMatchObject({ outcomeUnknown: true, taskId: first.taskId, error: { code: "write_uncertainty_unresolved" } });
    expect(cloud.commits).toHaveLength(1);
    expect(Object.keys(cloud.commits[0]!.body)).toEqual([first.taskId]);
    const audit = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("SELECT * FROM operation_log").toArray());
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain("Private canary note");
    expect(JSON.stringify(audit)).not.toContain("confirmationToken");
  });

  it("preserves a commit's ten-minute Retry-After deadline and includes the persisted floor on replay", async () => {
    const cloud = installFakeThingsCloud({ failures: [{ pathIncludes: "/commit", times: 1, status: 429, retryAfter: "600" }] });
    const stub = await fixture();
    const before = Date.now();
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, createRequest("rate-limited"), fakeEnv));
    expect(result).toMatchObject({ outcomeUnknown: true, retryAt: expect.any(Number) });
    expect(result.retryAt as number).toBeGreaterThanOrEqual(before + 600_000);
    expect(result.retryAt as number).toBeLessThanOrEqual(Date.now() + 600_000);
    // AccountDurableObject persists the returned floor for alarms and reads.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO sync_state (key, value) VALUES ('sync_retry_at', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(result.retryAt));
    });
    const replay = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, createRequest("rate-limited"), fakeEnv));
    expect(replay).toMatchObject({ outcomeUnknown: true, retryAt: result.retryAt, taskId: result.taskId });
    expect(cloud.requests.filter(request => request.method === "POST")).toHaveLength(1);
    const requestCount = cloud.requests.length;
    const cached = await runInDurableObject(stub, (_instance, state) => replayKnownLiveCommand(state.storage.sql, createRequest("rate-limited")));
    expect(cached).toMatchObject({ outcomeUnknown: true, retryAt: result.retryAt, taskId: result.taskId });
    expect(cloud.requests).toHaveLength(requestCount);
  });

  it("preserves all sixteen identity bytes when random IDs begin with zero bytes", async () => {
    expect(encodeBase58(new Uint8Array(16))).toBe("1".repeat(16));
    expect(encodeBase58(new Uint8Array([0, 0, 1]))).toBe("112");
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: Uint8Array) => {
      array.fill(0);
      array[15] = 1;
      return array;
    }) as typeof crypto.getRandomValues);
    try {
      const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, createRequest("zero-prefix"), fakeEnv));
      expect(result).toMatchObject({ committed: true, taskId: `${"1".repeat(15)}2` });
      expect(Object.keys(cloud.commits[0]!.body)).toEqual([`${"1".repeat(15)}2`]);
    } finally {
      random.mockRestore();
    }
  });

  it("returns the original successful result on retries without consuming another budget slot", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const request = createRequest("successful");
    const first = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    const second = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(first).toMatchObject({ committed: true, postWriteResync: { minServerIndex: 6 } });
    expect(second).toMatchObject({ committed: true, taskId: first.taskId, idempotentReplay: true, serverHeadIndex: 6 });
    expect(cloud.commits).toHaveLength(1);
  });

  it("rejects reuse of an ID for changed notes or another operation", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const request = createRequest("same-id");
    await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    const changed = { ...request, arguments: { ...request.arguments, notes: "Different note" } };
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, changed, fakeEnv));
    expect(result).toMatchObject({ isError: true, error: { code: "write_command_id_conflict" } });
    expect(cloud.commits).toHaveLength(1);
  });

  it("keeps the reservation if updating an uncertain audit fails", async () => {
    const cloud = installFakeThingsCloud();
    const originalFetch = cloud.fetchSpy.getMockImplementation()!;
    cloud.fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      if (init?.method === "POST") throw new TypeError("Lost response");
      return response;
    });
    const stub = await fixture();
    const request = createRequest("failed-unknown-audit");
    const first = await runInDurableObject(stub, (_instance, state) => {
      const sql = new Proxy(state.storage.sql, { get(target, property) {
        if (property === "exec") return (query: string, ...values: SqlStorageValue[]) => {
          if (query.startsWith("UPDATE operation_log")) throw new Error("Audit unavailable");
          return target.exec(query, ...values);
        };
        return Reflect.get(target, property);
      } });
      return runLiveWriteTool(sql, request, fakeEnv);
    });
    const second = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(first).toMatchObject({ outcomeUnknown: true, taskId: expect.any(String), auditWarning: expect.any(String) });
    expect(second).toMatchObject({ outcomeUnknown: true, taskId: first.taskId, idempotentReplay: true });
    expect(cloud.commits).toHaveLength(1);
  });

  it("returns a known accepted task ID even when post-commit bookkeeping fails", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const request = createRequest("failed-accepted-audit");
    const result = await runInDurableObject(stub, (_instance, state) => {
      const sql = new Proxy(state.storage.sql, { get(target, property) {
        if (property === "exec") return (query: string, ...values: SqlStorageValue[]) => {
          if (query.startsWith("UPDATE operation_log")) throw new Error("Audit unavailable");
          return target.exec(query, ...values);
        };
        return Reflect.get(target, property);
      } });
      return runLiveWriteTool(sql, request, fakeEnv);
    });
    expect(result).toMatchObject({ committed: true, taskId: expect.any(String), serverHeadIndex: 6, auditWarning: expect.any(String) });
    const replay = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(replay).toMatchObject({ outcomeUnknown: true, taskId: result.taskId });
    expect(cloud.commits).toHaveLength(1);
  });

  it("does not verify until the commit cursor and every requested field match", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, createRequest("verification"), fakeEnv));
    const taskId = result.taskId as string;
    const payload = (cloud.commits[0]!.body[taskId] as { p: Record<string, unknown> }).p;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO tasks (id, title, ss, tp, tr, area_id, payload_json, notes_text) VALUES (?, ?, 0, 0, 0, 'area-home', ?, ?)", taskId, payload.tt as string, JSON.stringify(payload), "Wrong projected note");
    });
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result)))
      .toEqual({ verified: false, reason: "write_commit_not_mirrored" });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE sync_state SET value='6' WHERE key='server_index'"));
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result)))
      .toEqual({ verified: false, reason: "write_field_mismatch:nt" });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET notes_text=? WHERE id=?", "Private canary note", taskId));
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result)))
      .toEqual({ verified: true, reason: "requested_fields_mirrored" });
  });

  it("replays completion after the target is no longer active", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO tasks (id,title,ss,tp,tr,area_id,payload_json) VALUES ('owned','[MCP TEST] Owned',0,0,0,'area-home','{\"rr\":null,\"rp\":null}')");
      state.storage.sql.exec(`INSERT INTO operation_log
        (id, tool_name, mode, status, ancestor_history_key_id, ancestor_server_index,
        ancestor_server_head, operation_count, redacted_argument_keys_json, conflict_retry_json, post_write_resync_json)
        VALUES ('owned', 'create_task', 'live', 'verified', 'active-history', 4, 5, 1, '[]', '{}', '{}')`);
    });
    const request: WriteToolRequest = { name: "complete_task", arguments: { commandId: "complete-1", taskId: "owned" }, safety };
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET ss=3 WHERE id='owned'"));
    const replay = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(result).toMatchObject({ committed: true });
    expect(replay).toMatchObject({ committed: true, taskId: "owned", idempotentReplay: true });
    expect(cloud.commits).toHaveLength(1);
  });

  it("reserves one task ID across concurrent callers with the same command ID", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const results = await runInDurableObject(stub, async (_instance, state) => Promise.all([
      runLiveWriteTool(state.storage.sql, createRequest("concurrent"), fakeEnv),
      runLiveWriteTool(state.storage.sql, createRequest("concurrent"), fakeEnv),
    ]));
    expect(cloud.commits).toHaveLength(1);
    expect(new Set(results.map(result => result.taskId)).size).toBe(1);
    expect(results.some(result => result.committed === true)).toBe(true);
  });
});
