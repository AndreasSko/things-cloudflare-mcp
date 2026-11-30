import { env,runInDurableObject } from "cloudflare:test";
import { describe,expect,it } from "vitest";

// Names identify the migration's indexes; their DDL is read from the actual
// initialized schema rather than copying the implementation into this test.
const migrationIndexes=[
  "idx_tasks_project_container","idx_tasks_heading_container","idx_tasks_area_container",
  "idx_tasks_deadlines","idx_tags_parent","idx_task_tags_tag_task","idx_tasks_repeating",
  "idx_tasks_search_order","idx_tasks_active_recurrence_parent","idx_tasks_active_recurrence_unusual",
];
const taskCount=12269;

async function measureMigration(dense:boolean) {
  const stub=env.ACCOUNT.get(env.ACCOUNT.idFromName(`index-budget-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  return runInDurableObject(stub,(_instance,state)=>{
    const sql=state.storage.sql;
    const ddl=sql.exec<{name:string;sql:string}>(
      "SELECT name,sql FROM sqlite_master WHERE type='index' AND name IN (SELECT value FROM json_each(?)) ORDER BY name",
      JSON.stringify(migrationIndexes),
    ).toArray();
    if(ddl.length!==migrationIndexes.length || ddl.some(index=>typeof index.sql!=="string")) {
      throw new Error("Schema 9 index DDL is unavailable or incomplete");
    }
    // Synthetic overlapping memberships reproduce measured local snapshot
    // cardinalities while retaining no real account identifiers or text.
    sql.exec(`WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<${taskCount-1})
      INSERT INTO tasks(id,title,tp,ss,tr,area_id,project_id,heading_id,deadline,ti,ix,payload_json)
      SELECT 'task-'||value,'Synthetic task',0,
        CASE WHEN ?=1 OR value>=${taskCount-1301} THEN 0 ELSE 3 END,
        CASE WHEN ?=0 AND value<3122 THEN 1 ELSE 0 END,
        CASE WHEN ?=1 OR value<6874 THEN 'area-'||(value%25) ELSE NULL END,
        CASE WHEN ?=1 OR value<787 THEN 'project-'||(value%25) ELSE NULL END,
        CASE WHEN ?=1 OR value<1316 THEN 'heading-'||(value%25) ELSE NULL END,
        CASE WHEN ?=1 OR value<301 THEN '2026-10-04T00:00:00.000Z' ELSE NULL END,
        value,CAST(value AS TEXT),
        CASE WHEN ?=1 THEN '{"rr":null,"rt":["first-template","second-template"]}'
          WHEN value>=${taskCount-14} THEN '{"rr":{"rrv":4,"tp":0,"fu":16,"fa":1},"rt":[]}'
          ELSE '{"rr":null,"rt":[]}' END FROM n`,
      dense?1:0,dense?1:0,dense?1:0,dense?1:0,dense?1:0,dense?1:0,dense?1:0);
    sql.exec(`WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<24)
      INSERT INTO areas(id,title,payload_json) SELECT 'area-'||value,'Synthetic Area','{}' FROM n`);
    sql.exec(`WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<45)
      INSERT INTO tags(id,title,parent_tag_id,deleted_at,payload_json)
      SELECT 'tag-'||value,'Synthetic tag',CASE WHEN value>0 THEN 'tag-'||(value-1) ELSE NULL END,
        CASE WHEN ?=0 AND value>=23 THEN '2026-10-01' ELSE NULL END,'{}' FROM n`,dense?1:0);
    sql.exec(`WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<955)
      INSERT INTO task_tags(task_id,tag_id) SELECT 'task-'||value,'tag-'||(value%46) FROM n`);

    // Dropping fixture indexes is a local testing operation, not part of the
    // production migration budget. Only exact CREATE statements are metered.
    for(const index of ddl) sql.exec(`DROP INDEX "${index.name}"`).toArray();
    const costs=ddl.map(index=>{
      const cursor=sql.exec(index.sql);
      cursor.toArray();
      return {index:index.name,rowsRead:cursor.rowsRead,rowsWritten:cursor.rowsWritten};
    });
    const counts=sql.exec<{tasks:number;areas:number;tags:number;taskTagLinks:number}>(
      `SELECT (SELECT COUNT(*) FROM tasks) AS tasks,(SELECT COUNT(*) FROM areas) AS areas,
        (SELECT COUNT(*) FROM tags) AS tags,(SELECT COUNT(*) FROM task_tags) AS taskTagLinks`,
    ).toArray()[0]!;
    return {shape:dense?"dense_upper_bound":"snapshot_cardinalities",counts,indexCount:costs.length,
      rowsRead:costs.reduce((total,index)=>total+index.rowsRead,0),
      rowsWritten:costs.reduce((total,index)=>total+index.rowsWritten,0),costs};
  });
}

describe("schema 9 migration quota budget",()=>{
  it("measures exact index DDL at account scale and a conservative dense upper bound",async()=>{
    const representative=await measureMigration(false);
    const dense=await measureMigration(true);
    console.log(JSON.stringify({event:"synthetic_schema9_index_budget",representative,dense}));
    expect(representative.counts).toEqual({tasks:12269,areas:25,tags:46,taskTagLinks:956});
    expect(representative.indexCount).toBe(10);
    expect(dense.indexCount).toBe(10);
    // Remaining live headroom when this gate was requested was 228,691 reads
    // and 82,126 writes. Baseline scheduled use still needs its own margin.
    expect(representative.rowsRead).toBeLessThan(228691);
    expect(representative.rowsWritten).toBeLessThan(82126);
    expect(representative.rowsRead).toBeLessThanOrEqual(dense.rowsRead);
    expect(representative.rowsWritten).toBeLessThanOrEqual(dense.rowsWritten);
    expect(dense.rowsRead).toBeLessThan(228691);
    expect(dense.rowsWritten).toBeLessThan(100000);
  });
});
