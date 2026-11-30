import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  runDryRunWriteTool, runLiveWriteTool,
  type WriteToolRequest,
} from "../src/tools/write";
import { FAKE_THINGS_BASE_URL, FAKE_THINGS_EMAIL, FAKE_THINGS_PASSWORD, installFakeThingsCloud } from "./helpers/fake-things-cloud";

const fakeEnv = { THINGS_BASE_URL: FAKE_THINGS_BASE_URL, THINGS_EMAIL: FAKE_THINGS_EMAIL, THINGS_PASSWORD: FAKE_THINGS_PASSWORD };
const general = {};

async function fixture() {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`general-write-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO areas (id, title, payload_json) VALUES ('area-other', 'Other Area', '{}')");
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('history_key_id', 'active-history'), ('server_index', '5') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    sql.exec("INSERT INTO history_keys (id, latest_index, selected) VALUES ('active-history', 5, 1)");
    sql.exec(`INSERT INTO tasks (id,title,tp,ss,tr,area_id,project_id,heading_id,payload_json) VALUES
      ('inbox','Ordinary Inbox task',0,0,0,NULL,NULL,NULL,'{}'),
      ('project','Ordinary Project',1,0,0,'area-other',NULL,NULL,'{}'),
      ('heading','Ordinary heading',2,0,0,NULL,'project',NULL,'{}'),
      ('child','Ordinary project task',0,0,0,NULL,'project','heading','{}')`);
  });
  return stub;
}

function create(commandId: string, extra: Record<string, unknown> = {}, safety = general): WriteToolRequest {
  return { name: "create_task", arguments: { title: "Ordinary temporary task", commandId, ...extra }, safety };
}

function update(taskId: string): WriteToolRequest {
  return { name: "update_task_notes", arguments: { taskId, notes: "Replacement note", commandId: `update-${taskId}` }, safety: general };
}

async function audit(stub: Awaited<ReturnType<typeof fixture>>, id: string, createdAt: string, status = "verified", mode = "live") {
  await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec(`INSERT INTO operation_log
    (id, tool_name, mode, status, ancestor_history_key_id, ancestor_server_index,
      ancestor_server_head, operation_count, redacted_argument_keys_json, conflict_retry_json, post_write_resync_json, created_at)
    VALUES (?, 'complete_task', ?, ?, 'active-history', 4, 5, 1, '[]', '{}', '{}', ?)`, id, mode, status, createdAt));
}

describe("general write mode", () => {
  it("creates a nonprefix Inbox task with no configured Area or provenance", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, create("general-inbox", {}, {}), fakeEnv));
    expect(result).toMatchObject({ committed: true, taskId: expect.any(String) });
    expect(cloud.commits).toHaveLength(1);
    expect((cloud.commits[0]!.body[result.taskId as string] as { p: object }).p).toMatchObject({ tt: "Ordinary temporary task", ar: [], pr: [] });
  });

  it("updates an existing ordinary task in a Project and heading without MCP create provenance", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, update("child"), fakeEnv));
    expect(result).toMatchObject({ committed: true, taskId: "child" });
    expect(cloud.commits).toHaveLength(1);
  });

  it("validates Area and Project create destinations in the actual mirror", async () => {
    const stub = await fixture();
    for (const destination of [{ areaId: "area-other" }, { listId: "project" }, {}]) {
      expect(await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, create("destination", destination)))).toMatchObject({ status: "dry_run" });
    }
    for (const destination of [{ areaId: "missing" }, { listId: "missing" }, { listId: "heading" }, { listId: "inbox" }, { listId: "project", areaId: "area-other" }]) {
      expect(await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, create("bad-destination", destination)))).toMatchObject({ isError: true, error: { code: "write_scope_violation" } });
    }
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE areas SET deleted_at=CURRENT_TIMESTAMP WHERE id='area-other'"));
    for (const destination of [{ areaId: "area-other" }, { listId: "project" }]) {
      expect(await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, create("deleted-area", destination)))).toMatchObject({ isError: true });
    }
  });

  it.each([
    ["completed", "ss=3"], ["canceled", "ss=2"], ["trashed", "tr=1"],
    ["deleted", "deleted_at=CURRENT_TIMESTAMP"], ["Project", "tp=1"], ["heading", "tp=2"],
    ["template", `payload_json='{"rr":{}}'`], ["recurring instance", `payload_json='{"rp":"template"}'`],
    ["recurring relationship", `payload_json='{"rt":["instance"]}'`], ["malformed recurrence", `payload_json='{"rt":{}}'`],
    ["malformed payload", `payload_json='[]'`],
  ])("rejects %s targets without a cloud request", async (_label, change) => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec(`UPDATE tasks SET ${change} WHERE id='inbox'`));
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, update("inbox"), fakeEnv));
    expect(result).toMatchObject({ isError: true, error: { code: "write_scope_violation" } });
    expect(cloud.requests).toHaveLength(0);
  });

  it.each([
    "UPDATE tasks SET ss=3 WHERE id='project'", "UPDATE tasks SET tr=1 WHERE id='project'",
    "UPDATE tasks SET deleted_at=CURRENT_TIMESTAMP WHERE id='project'", "UPDATE tasks SET payload_json='{\"rr\":{}}' WHERE id='project'",
    "UPDATE tasks SET tp=0 WHERE id='project'", "UPDATE tasks SET project_id='missing' WHERE id='heading'",
    "UPDATE tasks SET deleted_at=CURRENT_TIMESTAMP WHERE id='heading'", "UPDATE areas SET deleted_at=CURRENT_TIMESTAMP WHERE id='area-other'",
  ])("rejects inaccessible or inconsistent parents: %s", async (query) => {
    const stub = await fixture();
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec(query));
    expect(await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, update("child")))).toMatchObject({ isError: true, error: { code: "write_scope_violation" } });
  });

  it("preserves an old unknown-outcome block across the daily reset", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    await audit(stub, "old-unknown", "2020-01-01 00:00:00", "outcome_unknown");
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, create("new-after-reset"), fakeEnv));
    expect(result).toMatchObject({ outcomeUnknown: true, taskId: "old-unknown", error: { code: "write_uncertainty_unresolved" } });
    expect(cloud.requests).toHaveLength(0);
  });
});
