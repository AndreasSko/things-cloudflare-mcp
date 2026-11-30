import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { validateWriteToolArguments, batchItems, type WriteToolRequest } from "../src/tools/write";
import { FAKE_THINGS_BASE_URL, FAKE_THINGS_EMAIL, FAKE_THINGS_PASSWORD, installFakeThingsCloud } from "./helpers/fake-things-cloud";

type JsonObject = Record<string, unknown>;
const liveEnv = { THINGS_BASE_URL: FAKE_THINGS_BASE_URL, THINGS_EMAIL: FAKE_THINGS_EMAIL, THINGS_PASSWORD: FAKE_THINGS_PASSWORD };

async function fixture() {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`batch-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO areas (id,title,payload_json) VALUES ('area','Area','{}')");
    sql.exec("INSERT INTO sync_state (key,value) VALUES ('history_key_id','active-history'),('server_index','5') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    sql.exec("INSERT INTO history_keys (id,latest_index,selected) VALUES ('active-history',5,1)");
    for (const [id, status] of [["t1", 0], ["t2", 0], ["t3", 0], ["done", 3]] as const) {
      sql.exec("INSERT INTO tasks (id,title,tp,ss,st,tr,area_id,payload_json) VALUES (?,?,0,?,1,0,'area',?)", id, id, status,
        JSON.stringify({ tt: id, tp: 0, ss: status, st: 1, tr: false, ar: ["area"], pr: [], agr: [] }));
    }
  });
  return stub;
}

type Stub = Awaited<ReturnType<typeof fixture>>;

async function post(stub: Stub, name: string, args: JsonObject, dryRun = false): Promise<JsonObject> {
  const response = await stub.fetch("https://account.local/internal/write-tool", {
    method: "POST", body: JSON.stringify({ name, arguments: args, dryRun, env: liveEnv, safety: {} }),
  });
  return response.json() as Promise<JsonObject>;
}

function rows(stub: Stub) {
  return runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ id: string; ss: number; tr: number }>(
    "SELECT id, CAST(ss AS INTEGER) AS ss, tr FROM tasks WHERE id IN ('t1','t2','t3') ORDER BY id").toArray());
}

describe("batch write tools", () => {
  it("validates item caps, uniqueness, destinations, when and the trash confirmation", () => {
    expect(validateWriteToolArguments("batch_complete", { taskIds: [] })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("batch_complete", { taskIds: ["a", "a"] })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("batch_complete", { taskIds: Array.from({ length: 51 }, (_, i) => `t${i}`) })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("batch_complete", { taskIds: ["a", "b"] })).toMatchObject({ valid: true });
    expect(validateWriteToolArguments("batch_trash", { taskIds: ["a"] })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("batch_trash", { taskIds: ["a"], confirm: true })).toMatchObject({ valid: true });
    expect(validateWriteToolArguments("batch_move", { taskIds: ["a"], destination: "area" })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("batch_move", { taskIds: ["a"], destination: "area", areaId: "area" })).toMatchObject({ valid: true });
    expect(validateWriteToolArguments("batch_schedule", { taskIds: ["a"], when: "nope" })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("batch_schedule", { taskIds: ["a"], when: "today" })).toMatchObject({ valid: true });
  });

  it("maps each task to its single-task write without a command ID of its own", () => {
    const request: WriteToolRequest = { name: "batch_move", arguments: { taskIds: ["t1", "t2"], destination: "inbox", commandId: "triage" }, safety: {} };
    const items = batchItems(request);
    expect(items.map((item) => item.name)).toEqual(["move_task", "move_task"]);
    expect(items.map((item) => item.arguments)).toEqual([
      { taskId: "t1", destination: "inbox" }, { taskId: "t2", destination: "inbox" },
    ]);
  });

  it("drafts one commit for the whole batch on a dry run without touching Things", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const result = await post(stub, "batch_schedule", { taskIds: ["t1", "t2", "t3"], when: "anytime" }, true);
    expect(result).toMatchObject({ status: "dry_run", committed: false });
    const body = (result.command as { payload: { body: JsonObject } }).payload.body;
    expect(Object.keys(body)).toEqual(["t1", "t2", "t3"]);
    expect(cloud.commits).toHaveLength(0);
  });

  it("writes nothing and names the rejected IDs when any task is ineligible", async () => {
    const cloud = installFakeThingsCloud({ applyCommits: true });
    const stub = await fixture();
    const result = await post(stub, "batch_complete", { taskIds: ["t1", "done", "missing"], commandId: "mixed" });
    expect(result).toMatchObject({ isError: true, error: { code: "batch_targets_rejected" } });
    expect((result.rejected as JsonObject[]).map((item) => item.taskId)).toEqual(["done", "missing"]);
    expect(cloud.commits).toHaveLength(0);
    expect(await rows(stub)).toEqual([{ id: "t1", ss: 0, tr: 0 }, { id: "t2", ss: 0, tr: 0 }, { id: "t3", ss: 0, tr: 0 }]);
  });

  it("commits the batch once, verifies every task by readback and replays idempotently", async () => {
    const cloud = installFakeThingsCloud({ applyCommits: true });
    const stub = await fixture();
    const args = { taskIds: ["t1", "t2", "t3"], commandId: "done-all" };
    const result = await post(stub, "batch_complete", args);
    expect(result).toMatchObject({ committed: true, status: "verified", verification: { verified: true } });
    expect((result.affectedEntities as JsonObject[]).map((entity) => entity.id)).toEqual(["t1", "t2", "t3"]);
    expect(cloud.commits).toHaveLength(1);
    expect(Object.keys(cloud.commits[0]!.body)).toEqual(["t1", "t2", "t3"]);
    expect(await rows(stub)).toEqual([{ id: "t1", ss: 3, tr: 0 }, { id: "t2", ss: 3, tr: 0 }, { id: "t3", ss: 3, tr: 0 }]);

    const replay = await post(stub, "batch_complete", args);
    expect(replay).toMatchObject({ committed: true, idempotentReplay: true, status: "verified" });
    expect(cloud.commits).toHaveLength(1);
  });

  it("rejects a reused command ID with a different task list instead of writing the difference", async () => {
    const cloud = installFakeThingsCloud({ applyCommits: true });
    const stub = await fixture();
    await post(stub, "batch_trash", { taskIds: ["t1", "t2"], confirm: true, commandId: "trash-two" });
    expect(await rows(stub)).toEqual([{ id: "t1", ss: 0, tr: 1 }, { id: "t2", ss: 0, tr: 1 }, { id: "t3", ss: 0, tr: 0 }]);
    const widened = await post(stub, "batch_trash", { taskIds: ["t1", "t2", "t3"], confirm: true, commandId: "trash-two" });
    expect(widened).toMatchObject({ isError: true, error: { code: "write_command_id_conflict" } });
    expect(cloud.commits).toHaveLength(1);
    expect(await rows(stub)).toEqual([{ id: "t1", ss: 0, tr: 1 }, { id: "t2", ss: 0, tr: 1 }, { id: "t3", ss: 0, tr: 0 }]);
  });

  it("reports an unverified batch as unverified when readback does not match", async () => {
    // Without applyCommits the fake accepts the commit but never reflects it,
    // so readback cannot confirm the change.
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const result = await post(stub, "batch_complete", { taskIds: ["t1", "t2"], commandId: "unreflected" });
    expect(result).toMatchObject({ committed: true, status: "committed_unverified", verification: { verified: false } });
    expect(cloud.commits).toHaveLength(1);
  });
});
