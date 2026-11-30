import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { decodeThingsNote } from "../src/things/notes";
import { buildRecurrenceRule } from "../src/things/recurrence";
import { ADVANCED_WRITE_TOOL_NAMES } from "../src/tools/advanced-write";
import { runDryRunWriteTool, runLiveWriteTool, validateWriteSafety, validateWriteToolArguments, verifyCommittedWrite, type WriteToolName, type WriteToolRequest } from "../src/tools/write";
import { FAKE_THINGS_BASE_URL, FAKE_THINGS_EMAIL, FAKE_THINGS_PASSWORD, installFakeThingsCloud } from "./helpers/fake-things-cloud";

const fakeEnv = { THINGS_BASE_URL: FAKE_THINGS_BASE_URL, THINGS_EMAIL: FAKE_THINGS_EMAIL, THINGS_PASSWORD: FAKE_THINGS_PASSWORD };
const safety = { timeZone: "Europe/Berlin" };
const original = "Existing notes\nwith a 🐢 and trailing spaces  ";

async function fixture() {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`advanced-write-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO sync_state (key, value) VALUES ('history_key_id', 'active-history'), ('server_index', '5') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    sql.exec("INSERT INTO history_keys (id, latest_index, selected) VALUES ('active-history', 5, 1)");
    sql.exec("INSERT INTO areas (id,title,payload_json) VALUES ('area','Area','{}')");
    sql.exec("INSERT INTO tags (id,title,payload_json) VALUES ('one','One','{}'), ('two','Two','{}')");
    for (const [id, type, project] of [["task", 0, null], ["project", 1, null], ["heading", 2, "project"]] as const) {
      const payload = { tt: id, tp: type, ss: 0, tr: false, st: 1, sr: null, tir: null, sb: 0, dd: 123, ato: null, rmd: null, rr: null, rp: null, rt: [], pr: project ? [project] : [], ar: [], agr: [], tg: ["one"], nt: null, sp: null };
      sql.exec("INSERT INTO tasks (id,title,tp,ss,tr,st,project_id,payload_json,notes_text) VALUES (?,?,?,0,0,1,?,?,?)", id, id, type, project, JSON.stringify(payload), type === 0 ? original : "");
    }
    sql.exec("INSERT INTO checklist_items (id,task_id,title,status,position,payload_json) VALUES ('item','task','Item',0,10,?)", JSON.stringify({ ts: ["task"], tt: "Item", ss: 0, sp: null, ix: 10 }));
  });
  return stub;
}
function command(name: WriteToolName, args: Record<string, unknown>): WriteToolRequest {
  return { name, arguments: { commandId: `${name}-command`, ...args }, safety };
}
function body(result: Record<string, unknown>): Record<string, { t: number; e: string; p: Record<string, unknown> }> {
  return (result.command as { payload: { body: Record<string, { t: number; e: string; p: Record<string, unknown> }> } }).payload.body;
}
async function draft(stub: Awaited<ReturnType<typeof fixture>>, name: WriteToolName, args: Record<string, unknown>) {
  return runInDurableObject(stub, (_instance, state) => runDryRunWriteTool(state.storage.sql, command(name, args)));
}

async function mirror(stub: Awaited<ReturnType<typeof fixture>>, commit: Record<string, unknown>) {
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    for (const [id, raw] of Object.entries(commit)) {
      const entry = raw as { e: string; t: number; p: Record<string, unknown> };
      const table = entry.e === "Task6" ? "tasks" : "checklist_items";
      if (entry.t === 2) {
        sql.exec(`UPDATE ${table} SET deleted_at=CURRENT_TIMESTAMP, deleted_by_history_index=5 WHERE id=?`, id);
        continue;
      }
      const prior = sql.exec<{ payload_json: string; notes_text?: string | null }>(`SELECT * FROM ${table} WHERE id=?`, id).toArray()[0];
      const p = { ...(prior ? JSON.parse(prior.payload_json) : {}), ...entry.p };
      if (entry.e === "Task6") {
        const decoded = decodeThingsNote(p.nt);
        const notes = decoded.ok ? decoded.text : prior?.notes_text ?? null;
        sql.exec(`INSERT INTO tasks (id,title,tp,ss,tr,st,area_id,project_id,heading_id,payload_json,notes_text)
          VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,tp=excluded.tp,ss=excluded.ss,tr=excluded.tr,st=excluded.st,area_id=excluded.area_id,project_id=excluded.project_id,heading_id=excluded.heading_id,payload_json=excluded.payload_json,notes_text=excluded.notes_text`,
          id, p.tt, p.tp, p.ss, p.tr === true ? 1 : 0, p.st, p.ar?.[0] ?? null, p.pr?.[0] ?? null, p.agr?.[0] ?? null, JSON.stringify(p), notes);
      } else {
        sql.exec(`INSERT INTO checklist_items (id,task_id,title,status,position,payload_json) VALUES (?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,title=excluded.title,status=excluded.status,position=excluded.position,payload_json=excluded.payload_json`, id, p.ts[0], p.tt, p.ss, p.ix, JSON.stringify(p));
      }
    }
    sql.exec("UPDATE sync_state SET value='6' WHERE key='server_index'");
  });
}

describe("advanced ordinary writes", () => {
  it("validates civil reminders and nullable Project fields", () => {
    const base = { taskId: "task" };
    for (const time of ["00:00", "18:45", "23:59", null]) expect(validateWriteToolArguments("set_task_reminder", { ...base, time })).toMatchObject({ valid: true });
    for (const time of ["24:00", "9:00", "12:60", "2027-01-01T12:00Z", 12, undefined]) expect(validateWriteToolArguments("set_task_reminder", { ...base, time })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("set_task_reminder", { ...base, time: null, when: "today" })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("set_task_reminder", { ...base, time: "18:45", when: "anytime" })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("update_project", { projectId: "project" })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("update_project", { projectId: "project", deadline: null, notes: "" })).toMatchObject({ valid: true });
  });

  it("appends to the fresh projected notes verbatim and refuses unknown note bases", async () => {
    const stub = await fixture();
    const first = await draft(stub, "update_task_notes", { taskId: "task", notes: "\nAppended ä🦊", mode: "append" });
    const decoded = decodeThingsNote(body(first).task!.p.nt);
    expect(decoded).toMatchObject({ ok: true, text: original + "\nAppended ä🦊" });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET notes_text=NULL, payload_json=json_set(payload_json,'$.nt',json('{\"t\":2,\"p\":[]}')) WHERE id='task'"));
    expect(await draft(stub, "update_task_notes", { taskId: "task", notes: "more", mode: "append" })).toMatchObject({ isError: true, error: { code: "write_notes_unavailable" } });
  });

  it("adds/removes direct tags preserving unmentioned tags and rejecting nonexistent IDs", async () => {
    const stub = await fixture();
    expect(body(await draft(stub, "add_task_tags", { taskId: "task", tagIds: ["two", "one"] })).task!.p).toEqual({ md: expect.any(Number), tg: ["one", "two"] });
    expect(body(await draft(stub, "remove_task_tags", { taskId: "task", tagIds: ["two"] })).task!.p).toEqual({ md: expect.any(Number), tg: ["one"] });
    expect(body(await draft(stub, "remove_task_tags", { taskId: "task", tagIds: ["one"] })).task!.p).toEqual({ md: expect.any(Number), tg: [] });
    expect(await draft(stub, "add_task_tags", { taskId: "task", tagIds: ["missing"] })).toMatchObject({ isError: true });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tags SET payload_json='{\"tr\":true}' WHERE id='two'"));
    expect(await draft(stub, "add_task_tags", { taskId: "task", tagIds: ["two"] })).toMatchObject({ isError: true });
  });

  it("sets reminder ato in civil seconds, requires a date, and clears without touching When/deadline", async () => {
    const stub = await fixture();
    expect(await draft(stub, "set_task_reminder", { taskId: "task", time: "18:45" })).toMatchObject({ isError: true, error: { code: "write_reminder_date_missing" } });
    const set = await draft(stub, "set_task_reminder", { taskId: "task", time: "18:45", when: "2027-01-01" });
    expect(body(set).task!.p).toEqual({ md: expect.any(Number), ato: 67500, st: 2, sr: Date.UTC(2027, 0, 1) / 1000, tir: Date.UTC(2027, 0, 1) / 1000, sb: 0 });
    const clear = await draft(stub, "set_task_reminder", { taskId: "task", time: null });
    expect(body(clear).task!.p).toEqual({ md: expect.any(Number), ato: null });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.sr',1798761600) WHERE id='task'"));
    expect(body(await draft(stub, "set_task_reminder", { taskId: "task", time: "00:00" })).task!.p).toEqual({ md: expect.any(Number), ato: 0 });
  });

  it("creates/updates Projects and headings without touching child actions", async () => {
    const stub = await fixture();
    const project = body(await draft(stub, "create_project", { title: "Project", notes: "Note", areaId: "area" }));
    expect(Object.values(project)[0]!.p).toMatchObject({ tp: 1, st: 1, ar: ["area"], pr: [], agr: [] });
    const heading = body(await draft(stub, "create_heading", { projectId: "project", title: "Heading" }));
    expect(Object.values(heading)[0]!.p).toMatchObject({ tp: 2, st: 1, ar: [], pr: ["project"], agr: [] });
    const update = body(await draft(stub, "update_project", { projectId: "project", title: "Changed", deadline: null, when: "anytime" }));
    expect(update.project!.p).toEqual({ md: expect.any(Number), tt: "Changed", dd: null, sb: 0, sr: null, st: 1, tir: null });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET project_id='project' WHERE id='task'"));
    expect(await draft(stub, "complete_project", { projectId: "project" })).toMatchObject({ isError: true });
    // A task filed only under one of the Project's headings blocks completion too.
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET project_id=NULL, heading_id='heading' WHERE id='task'"));
    expect(await draft(stub, "complete_project", { projectId: "project" })).toMatchObject({ isError: true });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET ss=3 WHERE id='task'"));
    const complete = body(await draft(stub, "complete_project", { projectId: "project" }));
    expect(Object.keys(complete)).toEqual(["project"]);
    expect(complete.project!.p).toEqual({ md: expect.any(Number), ss: 3, sp: expect.any(Number) });
  });

  it("moves to an exact heading and rejects a heading from another Project", async () => {
    const stub = await fixture();
    expect(body(await draft(stub, "move_task", { taskId: "task", destination: "project", listId: "project", headingId: "heading" })).task!.p).toEqual({ md: expect.any(Number), ar: [], pr: ["project"], agr: ["heading"] });
    expect(await draft(stub, "move_task", { taskId: "task", destination: "project", listId: "project", headingId: "task" })).toMatchObject({ isError: true });
  });

  it("uses native ChecklistItem3 fields, exact parent identity and permanent child tombstone removal", async () => {
    const stub = await fixture();
    const add = body(await draft(stub, "add_checklist_item", { taskId: "task", title: "New item" }));
    expect(Object.values(add)[0]).toEqual({ t: 0, e: "ChecklistItem3", p: { cd: expect.any(Number), ix: 11, lt: false, md: null, sp: null, ss: 0, ts: ["task"], tt: "New item", xx: { sn: {}, _t: "oo" } } });
    const done = body(await draft(stub, "set_checklist_item_completed", { taskId: "task", checklistItemId: "item", completed: true }));
    expect(done.item).toEqual({ t: 1, e: "ChecklistItem3", p: { md: expect.any(Number), ss: 3, sp: expect.any(Number) } });
    const reopen = body(await draft(stub, "set_checklist_item_completed", { taskId: "task", checklistItemId: "item", completed: false }));
    expect(reopen.item!.p).toEqual({ md: expect.any(Number), ss: 0, sp: null });
    const removal = body(await draft(stub, "remove_checklist_item", { taskId: "task", checklistItemId: "item" }));
    expect(removal).toEqual({ item: { t: 2, e: "ChecklistItem3", p: {} } });
    expect(await draft(stub, "remove_checklist_item", { taskId: "task", checklistItemId: "missing" })).toMatchObject({ isError: true });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE checklist_items SET task_id='other' WHERE id='item'"));
    expect(await draft(stub, "rename_checklist_item", { taskId: "task", checklistItemId: "item", title: "Changed" })).toMatchObject({ isError: true });
  });

  it.each([
    ["add_task_tags", { taskId: "task", tagIds: ["two"] }],
    ["remove_task_tags", { taskId: "task", tagIds: ["one"] }],
    ["add_checklist_item", { taskId: "task", title: "New item" }],
    ["rename_checklist_item", { taskId: "task", checklistItemId: "item", title: "Changed" }],
    ["set_checklist_item_completed", { taskId: "task", checklistItemId: "item", completed: true }],
    ["remove_checklist_item", { taskId: "task", checklistItemId: "item" }],
    ["set_task_reminder", { taskId: "task", time: "18:45", when: "2027-01-01" }],
    ["cancel_task", { taskId: "task" }],
    ["restore_task", { taskId: "task" }],
    ["create_project", { title: "New Project", areaId: "area" }],
    ["update_project", { projectId: "project", notes: "Project note", deadline: null }],
    ["complete_project", { projectId: "project" }],
    ["create_heading", { projectId: "project", title: "New heading" }],
    ["rename_heading", { projectId: "project", headingId: "heading", title: "New heading" }],
  ] as const)("reserves, verifies per-entity fields and safely replays %s", async (name, args) => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    if (name === "restore_task") await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET tr=1,payload_json=json_set(payload_json,'$.tr',json('true')) WHERE id='task'"));
    const request = command(name, args);
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(result).toMatchObject({ committed: true, affectedEntities: expect.any(Array) });
    await mirror(stub, cloud.commits[0]!.body);
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toEqual({ verified: true, reason: "requested_fields_mirrored" });
    const replay = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(replay).toMatchObject({ committed: true, taskId: result.taskId, affectedEntities: result.affectedEntities, idempotentReplay: true });
    if (name.includes("checklist_item")) expect(replay).toHaveProperty("checklistItemId", result.checklistItemId);
    expect(cloud.commits).toHaveLength(1);
    const audit = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("SELECT expected_fields_json FROM operation_log WHERE mode='live'").toArray());
    expect(JSON.stringify(audit)).not.toContain("Project note");
    expect(JSON.stringify(audit)).not.toContain(original);
    if (name === "remove_checklist_item") {
      const row = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("SELECT deleted_at FROM tasks WHERE id='task'").toArray()[0]);
      expect(row).toEqual({ deleted_at: null });
    }
  });

  it("verifies child identity and fields instead of treating a parent-only sync as success", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, command("add_checklist_item", { taskId: "task", title: "Child" }), fakeEnv));
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE sync_state SET value='6' WHERE key='server_index'"));
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: false });
    await mirror(stub, cloud.commits[0]!.body);
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE checklist_items SET payload_json=json_set(payload_json,'$.tt','Wrong child') WHERE id=?", String(result.checklistItemId)));
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: false });
  });

  it("requires a mirrored tombstone for checklist removal and stops after an uncertain POST", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, command("remove_checklist_item", { taskId: "task", checklistItemId: "item" }), fakeEnv));
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE sync_state SET value='6' WHERE key='server_index'"));
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: false });
    await mirror(stub, cloud.commits[0]!.body);
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: true });
    const second = await fixture();
    const originalFetch = cloud.fetchSpy.getMockImplementation()!;
    cloud.fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      if (init?.method === "POST") throw new Error("Lost accepted response");
      return response;
    });
    const uncertain = await runInDurableObject(second, (_instance, state) => runLiveWriteTool(state.storage.sql, command("add_checklist_item", { taskId: "task", title: "New child" }), fakeEnv));
    expect(uncertain).toMatchObject({ outcomeUnknown: true, taskId: "task", checklistItemId: expect.any(String) });
    const blocked = await runInDurableObject(second, (_instance, state) => runLiveWriteTool(state.storage.sql, command("cancel_task", { taskId: "task" }), fakeEnv));
    expect(blocked).toMatchObject({ outcomeUnknown: true, checklistItemId: uncertain.checklistItemId, affectedEntities: uncertain.affectedEntities, error: { code: "write_uncertainty_unresolved" } });
    expect(cloud.commits).toHaveLength(2);
  });

  it("creates supported repeating rules while leaving future occurrence generation to Things", async () => {
    const stub = await fixture();
    const recurrence = { mode: "fixed", frequency: "weekly", interval: 2, startDate: "2027-01-01", weekdays: [1, 5] };
    expect(validateWriteToolArguments("create_repeating_task", { title: "Repeat", recurrence })).toMatchObject({ valid: true });
    const result = await draft(stub, "create_repeating_task", { title: "Repeat", recurrence, areaId: "area" });
    const entities = Object.values(body(result));
    expect(entities).toHaveLength(1);
    expect(entities[0]!.p).toMatchObject({ tp: 0, rr: buildRecurrenceRule(recurrence), st: 2, sr: null, icc: 0, acrd: null, icp: false, ar: ["area"] });
    expect(validateWriteToolArguments("create_repeating_task", { title: "Repeat", recurrence: { ...recurrence, unknown: true } })).toMatchObject({ valid: false });
    expect(await draft(stub, "create_repeating_task", { title: "Repeat", recurrence, areaId: "area", listId: "project" })).toMatchObject({ isError: true });
  });

  it("creates after-completion template and initial occurrence atomically and verifies both", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const recurrence = { mode: "after_completion", frequency: "daily", interval: 2, startDate: "2027-01-01" };
    const request = command("create_repeating_task", { title: "After completion", notes: "Both notes", areaId: "area", recurrence });
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(result).toMatchObject({ committed: true, templateId: expect.any(String), occurrenceId: expect.any(String) });
    const commit = cloud.commits[0]!.body as Record<string, { p: Record<string, unknown> }>;
    expect(Object.keys(commit)).toHaveLength(2);
    const rr = buildRecurrenceRule(recurrence);
    expect(commit[String(result.templateId)]!.p).toMatchObject({ rr, rt: [], tir: null, icsd: rr.ia + 86400, icc: 1, acrd: null });
    expect(commit[String(result.occurrenceId)]!.p).toMatchObject({ rr: null, rp: null, rt: [result.templateId], st: 2, sr: rr.ia, tir: rr.ia, lt: true });
    await mirror(stub, { [String(result.templateId)]: commit[String(result.templateId)] });
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: false });
    await mirror(stub, commit);
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: true });
    expect(await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv))).toMatchObject({ committed: true, idempotentReplay: true, templateId: result.templateId, occurrenceId: result.occurrenceId });
    expect(cloud.commits).toHaveLength(1);
  });

  it("updates/pauses an exact template and rejects unsupported rules or recurrence mode changes", async () => {
    const stub = await fixture();
    const recurrence = { mode: "fixed", frequency: "daily", interval: 2, startDate: "2027-01-01" };
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.rr',json(?),'$.icc',5,'$.icsd',1790812800,'$.icp',json('false')) WHERE id='task'", JSON.stringify(buildRecurrenceRule(recurrence))));
    const pause = await draft(stub, "pause_repeating_task", { templateId: "task", paused: true });
    expect(body(pause).task!.p).toEqual({ md: expect.any(Number), icp: true });
    const update = await draft(stub, "update_repeating_task", { templateId: "task", recurrence: { ...recurrence, interval: 3 } });
    expect(body(update).task!.p).toMatchObject({ rr: buildRecurrenceRule({ ...recurrence, interval: 3 }), icsd: expect.any(Number), tir: expect.any(Number) });
    expect(body(update).task!.p).not.toHaveProperty("icc");
    expect(await draft(stub, "update_repeating_task", { templateId: "task", recurrence: { ...recurrence, mode: "after_completion" } })).toMatchObject({ isError: true, error: { code: "unsupported_recurrence_mode_change" } });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.rr.rc',5) WHERE id='task'"));
    expect(await draft(stub, "pause_repeating_task", { templateId: "task", paused: false })).toMatchObject({ isError: true });
  });

  it("atomically completes an after-completion occurrence and verifies BOTH exact task/template changes", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const rr = buildRecurrenceRule({ mode: "after_completion", frequency: "daily", interval: 3, startDate: "2026-10-01" });
    await runInDurableObject(stub, (_instance, state) => {
      const p = { tp: 0, ss: 0, tr: false, rr, rp: null, rt: [], icp: false, acrd: null, tir: null };
      state.storage.sql.exec("INSERT INTO tasks (id,tp,ss,tr,st,payload_json) VALUES ('template',0,0,0,2,?)", JSON.stringify(p));
      state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.rt',json('[\"template\"]')) WHERE id='task'");
    });
    const request = command("complete_repeating_occurrence", { taskId: "task", templateId: "template" });
    const result = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(result).toMatchObject({ committed: true, taskId: "task", affectedEntities: [{ id: "task", entity: "Task6" }, { id: "template", entity: "Task6" }] });
    expect(cloud.commits).toHaveLength(1);
    const commit = cloud.commits[0]!.body;
    expect((commit.task as { p: object }).p).toMatchObject({ ss: 3, sp: expect.any(Number) });
    expect((commit.template as { p: object }).p).toMatchObject({ acrd: expect.any(Number), tir: expect.any(Number) });
    await mirror(stub, { task: commit.task });
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: false });
    await mirror(stub, commit);
    expect(await runInDurableObject(stub, (_instance, state) => verifyCommittedWrite(state.storage.sql, result))).toMatchObject({ verified: true });
    const replay = await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv));
    expect(replay).toMatchObject({ committed: true, idempotentReplay: true, affectedEntities: result.affectedEntities });
    expect(cloud.commits).toHaveLength(1);
  });

  it("rejects an unrelated occurrence/template pair before a cloud request", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const rr = buildRecurrenceRule({ mode: "fixed", frequency: "daily", interval: 1, startDate: "2027-01-01" });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("INSERT INTO tasks (id,tp,ss,tr,st,payload_json) VALUES ('template',0,0,0,2,?)", JSON.stringify({ rr, rp: null, rt: [], icp: false })));
    expect(await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, command("complete_repeating_occurrence", { taskId: "task", templateId: "template" }), fakeEnv))).toMatchObject({ isError: true });
    expect(cloud.requests).toHaveLength(0);
  });

  it("rejects ambiguous after-completion state before committing either record", async () => {
    const cloud = installFakeThingsCloud();
    const stub = await fixture();
    const rr = buildRecurrenceRule({ mode: "after_completion", frequency: "daily", interval: 1, startDate: "2026-10-01" });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO tasks (id,tp,ss,tr,st,payload_json) VALUES ('template',0,0,0,2,?)", JSON.stringify({ rr, rp: null, rt: [], icp: false, acrd: 1790812800 }));
      state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.rt',json('[\"template\"]')) WHERE id='task'");
    });
    const request = command("complete_repeating_occurrence", { taskId: "task", templateId: "template" });
    expect(await runInDurableObject(stub, (_instance, state) => runLiveWriteTool(state.storage.sql, request, fakeEnv))).toMatchObject({ isError: true, error: { code: "ambiguous_after_completion_state" } });
    expect(cloud.requests).toHaveLength(0);
  });

  it("updates an after-completion interval with one exact native-linked occurrence preserving generation state", async () => {
    const stub = await fixture();
    const recurrence = { mode: "after_completion", frequency: "daily", interval: 2, startDate: "2026-10-01" };
    const rr = buildRecurrenceRule(recurrence);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO tasks (id,tp,ss,tr,st,payload_json) VALUES ('template',0,0,0,2,?)", JSON.stringify({ rr, rp: null, rt: [], icc: 4, icsd: rr.ia, acrd: null, tir: rr.ia, icp: false }));
      state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.rt',json('[\"template\"]')) WHERE id='task'");
    });
    const update = await draft(stub, "update_repeating_task", { templateId: "template", recurrence: { ...recurrence, interval: 5 } });
    expect(body(update).template!.p).toEqual({ md: expect.any(Number), rr: { ...rr, fa: 5 } });
    for (const preserved of ["icc", "icsd", "acrd", "tir"]) expect(body(update).template!.p).not.toHaveProperty(preserved);
    expect(await draft(stub, "update_repeating_task", { templateId: "template", recurrence: { ...recurrence, startDate: "2026-10-02" } })).toMatchObject({ isError: true });
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.rt',json('[]')) WHERE id='task'"));
    expect(await draft(stub, "update_repeating_task", { templateId: "template", recurrence: { ...recurrence, interval: 5 } })).toMatchObject({ isError: true });
  });

  it("keeps repeating update row reads bounded with 3,000 unrelated active tasks", async () => {
    const stub = await fixture();
    const recurrence = { mode: "after_completion", frequency: "daily", interval: 2, startDate: "2026-10-01" };
    const rr = buildRecurrenceRule(recurrence);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<3000)
        INSERT INTO tasks (id,tp,ss,tr,st,payload_json)
        SELECT 'unrelated-'||n,0,0,0,1,'{"rr":null,"rp":null,"rt":[]}' FROM numbers`);
      state.storage.sql.exec("INSERT INTO tasks (id,tp,ss,tr,st,payload_json) VALUES ('template',0,0,0,2,?)", JSON.stringify({ rr, rp: null, rt: [], icc: 4, icsd: rr.ia, acrd: null, tir: rr.ia, icp: false }));
      state.storage.sql.exec("UPDATE tasks SET payload_json=json_set(payload_json,'$.rt',json('[\"template\"]')) WHERE id='task'");
    });
    const measured = await runInDurableObject(stub, (_instance, state) => {
      const cursors: { rowsRead: number }[] = [];
      const sql = new Proxy(state.storage.sql, { get(target, property) {
        if (property === "exec") return (query: string, ...values: SqlStorageValue[]) => {
          const cursor = target.exec(query, ...values);
          cursors.push(cursor);
          return cursor;
        };
        return Reflect.get(target, property);
      } });
      const result = runDryRunWriteTool(sql, command("update_repeating_task", { templateId: "template", recurrence: { ...recurrence, interval: 5 } }));
      return { result, rowsRead: cursors.reduce((total, cursor) => total + cursor.rowsRead, 0) };
    });
    expect(measured.result).toMatchObject({ status: "dry_run" });
    console.info(`Indexed recurrence update: ${measured.rowsRead} rows read with 3,000 unrelated tasks.`);
    expect(measured.rowsRead).toBeLessThan(40);
    // Verify a malformed second-slot relation is caught without an account scan.
    await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec("INSERT INTO tasks (id,tp,ss,tr,st,payload_json) VALUES ('ambiguous',0,0,0,1,'{\"rr\":null,\"rp\":null,\"rt\":[\"other\",\"template\"]}')"));
    expect(await draft(stub, "update_repeating_task", { templateId: "template", recurrence: { ...recurrence, interval: 5 } })).toMatchObject({ isError: true, error: { code: "ambiguous_repeating_instance_relationship" } });
  });
});
