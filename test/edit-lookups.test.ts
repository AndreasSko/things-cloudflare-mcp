import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runReadTool, type ReadToolName, type ReadToolState } from "../src/tools/read";

type SqlStorage = DurableObjectStorage["sql"];

async function fixture(seed: (sql: SqlStorage) => void) {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`edit-lookups-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO sync_state (key,value) VALUES ('server_index','123') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    seed(state.storage.sql);
  });
  return (name: ReadToolName, args: Record<string, unknown> = {}, readState: ReadToolState = { status: "cached" }) =>
    runInDurableObject(stub, (_instance, state) => runReadTool(state.storage.sql, name, args, "Europe/Berlin", readState));
}

describe("editing lookup tools", () => {
  it("discovers completed tasks explicitly while preserving active search defaults and trash filters", async () => {
    const read = await fixture((sql) => sql.exec(`INSERT INTO tasks (id,title,tp,ss,tr,deleted_at,payload_json)
      VALUES ('active','Needle active',0,0,0,NULL,'{}'),('completed','Needle completed',0,3,0,NULL,'{}'),
        ('canceled','Needle canceled',0,2,0,NULL,'{}'),('trashed','Needle trashed',0,3,1,NULL,'{}'),
        ('deleted','Needle deleted',0,3,0,'2026-10-02','{}'),('template','Needle template',0,3,0,NULL,'{"rr":{"fu":16}}')`));
    const ids = (result: Record<string, unknown>) => (result.tasks as Array<{ id: string }>).map((task) => task.id);
    expect(ids(await read("search_tasks", { query: "Needle" }))).toEqual(["active"]);
    expect(ids(await read("search_tasks", { query: "Needle", completionStatus: "active" }))).toEqual(["active"]);
    expect(ids(await read("search_tasks", { query: "Needle", completionStatus: "completed" }))).toEqual(["completed"]);
    expect(ids(await read("search_tasks", { query: "Needle", completionStatus: "all" }))).toEqual(["active", "canceled", "completed"]);
    expect(ids(await read("search_tasks", { query: "Needle", completionStatus: "all", limit: 1 }))).toEqual(["active"]);
    expect(await read("get_task", { taskId: "completed" })).toMatchObject({ task: { completionStatus: 3 } });
  });

  it("returns decoded Unicode notes, scheduling fields, and only direct tag IDs", async () => {
    const notes = "Keep this paragraph.\nÜberprüfung 🙂\nA second paragraph.";
    const read = await fixture((sql) => {
      sql.exec(`INSERT INTO tasks (id,title,tp,ss,tr,st,sb,sr_iso,tir_iso,deadline,area_id,project_id,heading_id,notes_text,payload_json)
        VALUES ('ordinary','An ordinary task',0,0,0,1,1,'2026-10-05T00:00:00.000Z','2026-10-05T00:00:00.000Z','2026-10-10','area',NULL,'heading',?,?)`,
      notes, JSON.stringify({ nt: { _t: "tx", t: 2, ps: [{ r: "wire only" }] } }));
      sql.exec("INSERT INTO tasks (id,tp,project_id,payload_json) VALUES ('project',1,NULL,'{}'),('heading',2,'project','{}')");
      sql.exec("INSERT INTO task_tags (task_id,tag_id) VALUES ('ordinary','tag-z'),('ordinary','tag-a'),('project','inherited-project-tag')");
    });
    const result = await read("get_task", { taskId: "ordinary" });
    expect(result).toMatchObject({
      status: "cached", serverIndex: 123,
      task: { id: "ordinary", title: "An ordinary task", notes, tagIds: ["tag-a", "tag-z"],
        completionStatus: 0, trashed: false, status: 1, tonight: true, areaId: "area",
        projectId: "project", headingId: "heading", deadline: "2026-10-10",
        scheduledAt: "2026-10-05T00:00:00.000Z", todayAt: "2026-10-05T00:00:00.000Z" },
    });
    expect(result.task).not.toHaveProperty("payload_json");
    expect(result.task).not.toHaveProperty("legacy_note");
    expect(JSON.stringify(result)).not.toContain("wire only");
  });

  it("makes completed, canceled, and trashed ordinary tasks available by exact ID", async () => {
    const read = await fixture((sql) => sql.exec(`INSERT INTO tasks (id,title,tp,ss,tr,payload_json)
      VALUES ('completed','Completed',0,3,0,'{}'),('canceled','Canceled',0,2,0,'{}'),('trashed','Trashed',0,0,1,'{}')`));
    for (const [id, completionStatus, trashed] of [["completed", 3, false], ["canceled", 2, false], ["trashed", 0, true]] as const) {
      expect(await read("get_task", { taskId: id })).toMatchObject({ task: {
        id, completionStatus, trashed, notes: "", tagIds: [],
      } });
    }
  });

  it("excludes tombstones, projects, headings, and recurring templates without fuzzy ID matching", async () => {
    const read = await fixture((sql) => sql.exec(`INSERT INTO tasks (id,tp,deleted_at,payload_json)
      VALUES ('deleted',0,'2026-10-02','{}'),('project',1,NULL,'{}'),('heading',2,NULL,'{}'),
        ('template',0,NULL,'{"rr":{"fu":16}}'),('ordinary-suffix',0,NULL,'{}')`));
    for (const taskId of ["deleted", "project", "heading", "template", "ordinary", "ordinary%", "ordinary_", "missing", ""]) {
      expect(await read("get_task", { taskId })).toMatchObject({ task: null });
    }
    expect(await read("get_task", { taskId: "ordinary-suffix" })).toMatchObject({ task: { id: "ordinary-suffix" } });
  });

  it("prefers an explicitly empty projection and safely decodes only legacy string fallbacks", async () => {
    const read = await fixture((sql) => {
      for (const [id, projected, wire] of [
        ["empty-projection", "", "Old text must stay cleared"],
        ["legacy-xml", null, '<note xml:space="preserve">Keep &amp; grüßen 🙂</note>'],
        ["unsupported-xml", null, "<?xml version='1.0'?><not-a-note>hidden</not-a-note>"],
        ["structured-wire", null, { _t: "tx", t: 1, v: "Raw wire must not replace the projection" }],
      ] as const) {
        sql.exec("INSERT INTO tasks (id,tp,notes_text,payload_json) VALUES (?,0,?,?)", id, projected, JSON.stringify({ nt: wire }));
      }
    });
    expect(await read("get_task", { taskId: "empty-projection" })).toMatchObject({ task: { notes: "" } });
    expect(await read("get_task", { taskId: "legacy-xml" })).toMatchObject({ task: { notes: "Keep & grüßen 🙂" } });
    expect(await read("get_task", { taskId: "unsupported-xml" })).toMatchObject({ task: { notes: "" } });
    expect(await read("get_task", { taskId: "structured-wire" })).toMatchObject({ task: { notes: "" } });
  });

  it("lists active Areas while excluding deleted and trashed payloads", async () => {
    const read = await fixture((sql) => sql.exec(`INSERT INTO areas (id,title,deleted_at,payload_json)
      VALUES ('area-z','Zebra',NULL,'{}'),('area-a','Alpha',NULL,'{"tr":0}'),
        ('deleted','Deleted','2026-10-02','{}'),('trashed','Trashed',NULL,'{"tr":1}'),
        ('trashed-bool','Trashed bool',NULL,'{"tr":true}')`));
    const result = await read("get_areas");
    expect(result.areas).toEqual([
      { id: "area-a", title: "Alpha", updatedAt: expect.any(String) },
      { id: "area-z", title: "Zebra", updatedAt: expect.any(String) },
    ]);
    expect(JSON.stringify(result)).not.toContain("payload_json");
  });

  it("lists direct tag identities and hierarchy metadata without deleted or trashed tags", async () => {
    const read = await fixture((sql) => sql.exec(`INSERT INTO tags (id,title,shortcut,parent_tag_id,deleted_at,payload_json)
      VALUES ('tag-a','Alpha','a',NULL,NULL,'{}'),('tag-z','Zebra',NULL,'tag-a',NULL,'{"tr":null}'),
        ('deleted','Deleted',NULL,NULL,'2026-10-02','{}'),('trashed','Trashed',NULL,NULL,NULL,'{"tr":1}')`));
    expect((await read("get_tags")).tags).toEqual([
      { id: "tag-a", title: "Alpha", shortcut: "a", parentTagId: null, updatedAt: expect.any(String) },
      { id: "tag-z", title: "Zebra", shortcut: null, parentTagId: "tag-a", updatedAt: expect.any(String) },
    ]);
  });

  it("retains freshness warnings and suppresses editing lookups while sync is unavailable", async () => {
    const read = await fixture((sql) => sql.exec("INSERT INTO tasks (id,tp,payload_json) VALUES ('ordinary',0,'{}')"));
    expect(await read("get_task", { taskId: "ordinary" }, { status: "cached_stale", warning: "Mirror is stale" }))
      .toMatchObject({ status: "cached_stale", warning: "Mirror is stale", serverIndex: 123, task: { id: "ordinary" } });
    for (const name of ["get_task", "get_areas", "get_tags"] as const) {
      const result = await read(name, { taskId: "ordinary" }, { status: "sync_unavailable", warning: "Not synchronized" });
      expect(result).toMatchObject({ status: "sync_unavailable", warning: "Not synchronized", serverIndex: 123 });
      expect(result).not.toHaveProperty("task");
      expect(result).not.toHaveProperty("areas");
      expect(result).not.toHaveProperty("tags");
    }
  });
});
