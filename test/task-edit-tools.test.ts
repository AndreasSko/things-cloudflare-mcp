import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  runDryRunWriteTool, runLiveWriteTool,
  validateWriteToolArguments, verifyCommittedWrite,
  type WriteToolName, type WriteToolRequest,
} from "../src/tools/write";
import { FAKE_THINGS_BASE_URL, FAKE_THINGS_EMAIL, FAKE_THINGS_PASSWORD, installFakeThingsCloud } from "./helpers/fake-things-cloud";

const fakeEnv = { THINGS_BASE_URL: FAKE_THINGS_BASE_URL, THINGS_EMAIL: FAKE_THINGS_EMAIL, THINGS_PASSWORD: FAKE_THINGS_PASSWORD };
const safety = {};

async function fixture(status = 0, schedule = 1) {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`task-edit-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO areas (id, title, payload_json) VALUES ('area', 'Active Area', '{}')");
    sql.exec("INSERT INTO tags (id, title, payload_json) VALUES ('tag-one', 'One', '{}'), ('tag-two', 'Two', '{}')");
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('history_key_id', 'active-history'), ('server_index', '5') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    sql.exec("INSERT INTO history_keys (id, latest_index, selected) VALUES ('active-history', 5, 1)");
    sql.exec("INSERT INTO tasks (id,title,tp,ss,st,tr,area_id,payload_json) VALUES ('project','Project',1,0,1,0,'area','{}')");
    sql.exec(`INSERT INTO tasks (id,title,tp,ss,st,tr,area_id,payload_json) VALUES ('task','Existing task',0,?,?,0,'area',?)`, status, schedule,
      JSON.stringify({ tt: "Existing task", tp: 0, ss: status, st: schedule, sr: 123, tir: 456, sb: 1, dd: 789, sp: status === 3 ? 500 : null, ar: ["area"], pr: [], agr: [], tg: ["tag-one"], rr: null, rp: null, rt: [] }));
  });
  return stub;
}

function request(name: WriteToolName, args: Record<string, unknown> = {}): WriteToolRequest {
  return { name, arguments: { taskId: "task", commandId: `${name}-command`, ...args }, safety };
}

function payload(result: Record<string, unknown>): Record<string, unknown> {
  return ((result.command as { payload: { body: Record<string, { p: Record<string, unknown> }> } }).payload.body.task!).p;
}

describe("ordinary task edit tools", () => {
  it("validates nullable calendar deadlines, tag arrays, exact destinations and unknown arguments", () => {
    const base = { taskId: "task" };
    for (const deadline of [null, "2028-02-29", "2026-12-31"]) expect(validateWriteToolArguments("set_task_deadline", { ...base, deadline })).toMatchObject({ valid: true });
    for (const deadline of [undefined, 0, {}, "2026-02-29", "tomorrow", ""]) expect(validateWriteToolArguments("set_task_deadline", { ...base, deadline })).toMatchObject({ valid: false });
    for (const tagIds of [[], ["tag-one"], ["tag-two", "tag-one"]]) expect(validateWriteToolArguments("set_task_tags", { ...base, tagIds })).toMatchObject({ valid: true });
    for (const tagIds of [null, "tag-one", [""], [42], ["tag-one", "tag-one"]]) expect(validateWriteToolArguments("set_task_tags", { ...base, tagIds })).toMatchObject({ valid: false });
    for (const args of [{ destination: "inbox" }, { destination: "area", areaId: "area" }, { destination: "project", listId: "project" }]) expect(validateWriteToolArguments("move_task", { ...base, ...args })).toMatchObject({ valid: true });
    for (const args of [{ destination: "inbox", areaId: "area" }, { destination: "area" }, { destination: "area", areaId: "area", listId: "project" }, { destination: "project", listId: "" }, { destination: "other" }]) expect(validateWriteToolArguments("move_task", { ...base, ...args })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("rename_task", { ...base, title: "" })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("trash_task", { ...base, permanently: true })).toMatchObject({ valid: false });
  });

  it("renames, sets/clears deadlines and replaces/clears direct tags with narrow mutations", async () => {
    const stub = await fixture();
    const cases: [WriteToolName, Record<string, unknown>, Record<string, unknown>][] = [
      ["rename_task", { title: "Renamed task" }, { tt: "Renamed task" }],
      ["set_task_deadline", { deadline: "2026-12-31" }, { dd: Date.UTC(2026, 11, 31) / 1000 }],
      ["set_task_deadline", { deadline: null }, { dd: null }],
      ["set_task_tags", { tagIds: ["tag-two"] }, { tg: ["tag-two"] }],
      ["set_task_tags", { tagIds: [] }, { tg: [] }],
    ];
    for (const [name, args, expected] of cases) {
      const result = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request(name, args)));
      expect(result).toMatchObject({ status: "dry_run" });
      expect(payload(result)).toEqual({ md: expect.any(Number), ...expected });
    }
  });

  it("moves between Area/Project preserving When and deadline, clearing old containers and heading", async () => {
    const stub = await fixture();
    for (const [args, expected] of [
      [{ destination: "area", areaId: "area" }, { ar: ["area"], pr: [], agr: [] }],
      [{ destination: "project", listId: "project" }, { ar: [], pr: ["project"], agr: [] }],
    ] as const) {
      const result = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("move_task", args)));
      expect(payload(result)).toEqual({ md: expect.any(Number), ...expected });
      for (const unchanged of ["st", "sr", "tir", "sb", "dd"]) expect(payload(result)).not.toHaveProperty(unchanged);
    }
  });

  it("files Inbox tasks as Anytime and moves tasks to Inbox clearing When but preserving deadline", async () => {
    const stub = await fixture(0, 0);
    const filed = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("move_task", { destination: "project", listId: "project" })));
    expect(payload(filed)).toEqual({ md: expect.any(Number), ar: [], pr: ["project"], agr: [], st: 1 });
    const inbox = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("move_task", { destination: "inbox" })));
    expect(payload(inbox)).toEqual({ md: expect.any(Number), ar: [], pr: [], agr: [], st: 0, sr: null, tir: null, sb: 0 });
    expect(payload(inbox)).not.toHaveProperty("dd");
  });

  it("general scheduling to Inbox clears containers/heading while Anytime only clears Today/date", async () => {
    const stub = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO tasks (id,title,tp,ss,st,tr,project_id,payload_json) VALUES ('heading','Heading',2,0,1,0,'project','{}')");
      state.storage.sql.exec("UPDATE tasks SET project_id='project', heading_id='heading' WHERE id='task'");
    });
    const inbox = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("schedule_task", { when: "inbox" })));
    expect(payload(inbox)).toEqual({ md: expect.any(Number), st: 0, sr: null, tir: null, sb: 0, ar: [], pr: [], agr: [] });
    expect(payload(inbox)).not.toHaveProperty("dd");
    const anytime = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("schedule_task", { when: "anytime" })));
    expect(payload(anytime)).toEqual({ md: expect.any(Number), st: 1, sr: null, tir: null, sb: 0 });
    for (const preserved of ["ar", "pr", "agr", "dd"]) expect(payload(anytime)).not.toHaveProperty(preserved);
  });

  it("reopens completed/canceled tasks and permits active/completed trash", async () => {
    for (const status of [0, 2, 3]) {
      const stub = await fixture(status);
      const reopen = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("reopen_task")));
      const trash = await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("trash_task")));
      if (status === 2 || status === 3) expect(payload(reopen)).toEqual({ md: expect.any(Number), ss: 0, sp: null });
      else expect(reopen).toMatchObject({ isError: true });
      if (status !== 2) expect(payload(trash)).toEqual({ md: expect.any(Number), tr: true });
      else expect(trash).toMatchObject({ isError: true });
      if (status !== 0) expect(await runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, request("rename_task", { title: "Changed" })))).toMatchObject({ isError: true });
    }
  });

  it.each([
    ["set_task_tags", { tagIds: ["missing"] }, "SELECT 1"],
    ["set_task_tags", { tagIds: ["tag-one"] }, "UPDATE tags SET deleted_at=CURRENT_TIMESTAMP WHERE id='tag-one'"],
    ["move_task", { destination: "area", areaId: "missing" }, "SELECT 1"],
    ["move_task", { destination: "project", listId: "project" }, "UPDATE tasks SET ss=3 WHERE id='project'"],
    ["move_task", { destination: "project", listId: "project" }, "UPDATE tasks SET payload_json='{\"rr\":{}}' WHERE id='project'"],
  ] as const)("validates live mirror destinations for %s", async (name, args, query) => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec(query));
    expect(await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request(name, args), fakeEnv))).toMatchObject({ isError: true, error: { code: "write_scope_violation" } });
    expect(cloud.requests).toHaveLength(0);
  });

  it.each([
    ["rename_task", { title: "Renamed" }, 0],
    ["set_task_deadline", { deadline: null }, 0],
    ["set_task_tags", { tagIds: ["tag-two"] }, 0],
    ["move_task", { destination: "inbox" }, 0],
    ["reopen_task", {}, 3],
    ["trash_task", {}, 0],
  ] as const)("verifies exact fields and safely replays %s after mutation", async (name, args, status) => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture(status);
    const command = request(name, args);
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, command, fakeEnv));
    expect(result).toMatchObject({ committed: true, taskId: "task" });
    const fields = (cloud.commits[0]!.body.task as { p: Record<string, unknown> }).p;
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const prior = JSON.parse(sql.exec<{ payload_json: string }>("SELECT payload_json FROM tasks WHERE id='task'").toArray()[0]!.payload_json);
      const merged = { ...prior, ...fields };
      sql.exec("UPDATE tasks SET payload_json=?, ss=?, tr=? WHERE id='task'", JSON.stringify(merged), merged.ss, merged.tr === true ? 1 : 0);
      sql.exec("UPDATE sync_state SET value='6' WHERE key='server_index'");
    });
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toEqual({ verified: true, reason: "requested_fields_mirrored" });
    const replay = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, command, fakeEnv));
    expect(replay).toMatchObject({ committed: true, taskId: "task", idempotentReplay: true });
    expect(cloud.commits).toHaveLength(1);
    if (name === "reopen_task") {
      await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.sp',500) WHERE id='task'"));
      expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toEqual({ verified: false, reason: "write_field_mismatch:sp" });
    }
    if (name === "trash_task") {
      const row = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("SELECT ss, tr, deleted_at FROM tasks WHERE id='task'").toArray()[0]);
      expect(row).toMatchObject({ tr: 1, deleted_at: null });
      expect(Number(row!.ss)).toBe(0);
    }
  });

  it("rejects recurrence instances and templates for all six tools", async () => {
    const cloud = installFakeThingsCloud();
    for (const recurrence of [{ rr: {} }, { rp: "template" }, { rt: ["instance"] }]) {
      const stub = await fixture(3);
      await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET payload_json=? WHERE id='task'", JSON.stringify(recurrence)));
      for (const name of ["rename_task", "set_task_deadline", "set_task_tags", "move_task", "reopen_task", "trash_task"] as const) {
        const args = name === "rename_task" ? { title: "Changed" } : name === "set_task_deadline" ? { deadline: null } : name === "set_task_tags" ? { tagIds: [] } : name === "move_task" ? { destination: "inbox" } : {};
        expect(await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request(name, args), fakeEnv))).toMatchObject({ isError: true, error: { code: "write_scope_violation" } });
      }
    }
    expect(cloud.requests).toHaveLength(0);
  });

  it("never retries a trash POST when the accepted response is lost", async () => {
    const cloud = installFakeThingsCloud();
    const original = cloud.fetchSpy.getMockImplementation()!;
    cloud.fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await original(input, init);
      if (init?.method === "POST") throw new TypeError("Lost accepted response");
      return response;
    });
    const stub = await fixture();
    const first = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request("trash_task"), fakeEnv));
    const replay = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request("trash_task"), fakeEnv));
    const other = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request("rename_task", { title: "Changed" }), fakeEnv));
    expect(first).toMatchObject({ outcomeUnknown: true, taskId: "task" });
    expect(replay).toMatchObject({ outcomeUnknown: true, taskId: "task", idempotentReplay: true });
    expect(other).toMatchObject({ outcomeUnknown: true, error: { code: "write_uncertainty_unresolved" } });
    expect(cloud.commits).toHaveLength(1);
  });
});
