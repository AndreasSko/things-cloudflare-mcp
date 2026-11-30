import { env,runInDurableObject } from "cloudflare:test";
import { afterEach,describe,expect,it,vi } from "vitest";
import { runReadTool,type ReadToolName } from "../src/tools/read";

type SqlStorage=DurableObjectStorage["sql"];
type JsonObject=Record<string,unknown>;

async function fixture(seed:(sql:SqlStorage)=>void) {
  const stub=env.ACCOUNT.get(env.ACCOUNT.idFromName(`advanced-reads-${crypto.randomUUID()}`));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub,(_instance,state)=>{
    state.storage.sql.exec("INSERT INTO sync_state(key,value) VALUES ('server_index','42') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
    seed(state.storage.sql);
  });
  return {
    read:(name:ReadToolName,args:JsonObject={},timeZone="Europe/Berlin")=>runInDurableObject(stub,(_instance,state)=>
      runReadTool(state.storage.sql,name,args,timeZone,{status:"cached"})),
    exec:(change:(sql:SqlStorage)=>void)=>runInDurableObject(stub,(_instance,state)=>change(state.storage.sql)),
    measure:(name:ReadToolName,args:JsonObject={})=>runInDurableObject(stub,(_instance,state)=>{
      const cursors:Array<{rowsRead:number}>=[];
      const sql={exec:(query:string,...bindings:unknown[])=>{
        const cursor=state.storage.sql.exec(query,...bindings); cursors.push(cursor); return cursor;
      }} as SqlStorage;
      const result=runReadTool(sql,name,args,"Europe/Berlin",{status:"cached"});
      return {result,rowsRead:cursors.reduce((sum,cursor)=>sum+cursor.rowsRead,0)};
    }),
  };
}

function ids(result:JsonObject):string[] { return (result.tasks as JsonObject[]).map(task=>task.id as string); }

function seedContainers(sql:SqlStorage) {
  sql.exec(`INSERT INTO areas(id,title,payload_json) VALUES ('area','Main Area','{"tg":["area-tag"]}'),('other-area','Other Area','{}')`);
  sql.exec(`INSERT INTO tags(id,title,parent_tag_id,payload_json) VALUES
    ('root-tag','Root',NULL,'{}'),('child-tag','Child','root-tag','{}'),('leaf-tag','Leaf','child-tag','{}'),
    ('area-tag','Area tag',NULL,'{}'),('project-tag','Project tag',NULL,'{}'),
    ('deleted-tag','Deleted',NULL,'{}'),('cycle-a','Cycle A','cycle-b','{}'),('cycle-b','Cycle B','cycle-a','{}')`);
  sql.exec("UPDATE tags SET deleted_at='2026-10-01' WHERE id='deleted-tag'");
  sql.exec(`INSERT INTO tasks(id,title,tp,ss,tr,st,area_id,project_id,heading_id,ix,notes_text,payload_json) VALUES
    ('project','Project',1,0,0,1,'area',NULL,NULL,'1','Project notes 🙂','{}'),
    ('heading','Heading',2,0,0,1,NULL,'project',NULL,'2',NULL,'{}'),
    ('other-project','Other project',1,0,0,1,'other-area',NULL,NULL,'3',NULL,'{}'),
    ('direct-child','Direct child',0,0,0,1,NULL,'project',NULL,'1',NULL,'{}'),
    ('heading-child','Heading child',0,0,0,1,NULL,NULL,'heading','3',NULL,'{}'),
    ('completed-child','Completed child',0,3,0,1,NULL,'project',NULL,'4',NULL,'{}'),
    ('override-area','Area override',0,0,0,1,'other-area','project',NULL,'5',NULL,'{}'),
    ('cross-project','Direct project wins',0,0,0,1,NULL,'other-project','heading','6',NULL,'{}'),
    ('area-child','Area child',0,0,0,1,'area',NULL,NULL,'7',NULL,'{}'),
    ('inbox','Inbox child',0,0,0,0,NULL,NULL,NULL,'8',NULL,'{}')`);
  sql.exec(`INSERT INTO task_tags(task_id,tag_id) VALUES ('project','project-tag'),
    ('heading-child','leaf-tag'),('heading-child','deleted-tag'),('direct-child','root-tag'),('inbox','cycle-a')`);
}

afterEach(()=>vi.useRealTimers());

describe("structured task search",()=>{
  it("filters effective project and Area membership with direct-container precedence",async()=>{
    const f=await fixture(seedContainers);
    expect(ids(await f.read("search_tasks",{projectId:"project"})).sort()).toEqual(["direct-child","heading-child","override-area"]);
    expect(ids(await f.read("search_tasks",{areaId:"area"})).sort()).toEqual(["area-child","direct-child","heading-child"]);
    expect(ids(await f.read("search_tasks",{areaId:"area",projectId:"project"})).sort()).toEqual(["direct-child","heading-child"]);
    expect(ids(await f.read("search_tasks",{projectId:"other-project"}))).toEqual(["cross-project"]);
  });

  it("matches all requested tags, including Area/project inheritance and nested parent tags",async()=>{
    const f=await fixture(seedContainers);
    expect(ids(await f.read("search_tasks",{tagIds:["root-tag","area-tag","project-tag"]})).sort()).toEqual(["direct-child","heading-child"]);
    expect(ids(await f.read("search_tasks",{tagIds:["child-tag"]}))).toEqual(["heading-child"]);
    expect(ids(await f.read("search_tasks",{tagIds:["root-tag","root-tag"]})).sort()).toEqual(["direct-child","heading-child"]);
    expect(ids(await f.read("search_tasks",{tagIds:["deleted-tag"]}))).toEqual([]);
    expect(ids(await f.read("search_tasks",{tagIds:["does-not-exist"]}))).toEqual([]);
    expect(ids(await f.read("search_tasks",{tagIds:["cycle-b"]}))).toEqual(["inbox"]);
    const task=(await f.read("get_task",{taskId:"heading-child"})).task as JsonObject;
    expect(task.tagIds).toEqual(["deleted-tag","leaf-tag"]);
    expect(task.effectiveTagIds).toEqual(["area-tag","child-tag","leaf-tag","project-tag","root-tag"]);
    expect(task.inheritedTagIds).toEqual(["area-tag","child-tag","project-tag","root-tag"]);
    expect(task.effectiveAreaId).toBe("area");
  });

  it("supports canceled and all completion states without including trash or tombstones",async()=>{
    const f=await fixture(sql=>sql.exec(`INSERT INTO tasks(id,title,tp,ss,tr,deleted_at,payload_json) VALUES
      ('active','Needle',0,0,0,NULL,'{}'),('canceled','Needle',0,2,0,NULL,'{}'),('completed','Needle',0,3,0,NULL,'{}'),
      ('trashed','Needle',0,3,1,NULL,'{}'),('deleted','Needle',0,0,0,'2026-10-01','{}')`));
    expect(ids(await f.read("search_tasks",{query:"Needle"}))).toEqual(["active"]);
    expect(ids(await f.read("search_tasks",{query:"Needle",completionStatus:"canceled"}))).toEqual(["canceled"]);
    const all=await f.read("search_tasks",{query:"Needle",completionStatus:"all"});
    expect(ids(all)).toEqual(["active","canceled","completed"]);
    expect((all.tasks as JsonObject[]).map(task=>task.completionStatus)).toEqual([0,2,3]);
  });

  it("combines list and inclusive deadline filters using the configured calendar",async()=>{
    const f=await fixture(sql=>sql.exec(`INSERT INTO tasks(id,tp,ss,tr,st,sr_iso,tir_iso,deadline,area_id,payload_json) VALUES
      ('inbox',0,0,0,0,NULL,NULL,'2026-10-03',NULL,'{}'),
      ('anytime',0,0,0,1,NULL,NULL,'2026-10-04','area','{}'),
      ('someday',0,0,0,2,NULL,NULL,NULL,'area','{}'),
      ('today',0,0,0,1,'2026-10-04T00:00:00.000Z',NULL,'2026-10-04T00:00:00.000Z',NULL,'{}'),
      ('overdue-when',0,0,0,2,NULL,'2026-10-01T00:00:00.000Z','2026-10-01',NULL,'{}'),
      ('upcoming',0,0,0,2,'2026-10-05T00:00:00.000Z',NULL,'2026-10-05T00:00:00.000Z',NULL,'{}')`));
    vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-04T12:00:00.000Z"));
    expect(ids(await f.read("search_tasks",{list:"inbox"}))).toEqual(["inbox"]);
    expect(ids(await f.read("search_tasks",{list:"anytime"}))).toEqual(["anytime"]);
    expect(ids(await f.read("search_tasks",{list:"someday"}))).toEqual(["someday"]);
    expect(ids(await f.read("search_tasks",{list:"today"}))).toEqual(["overdue-when","today"]);
    expect(ids(await f.read("search_tasks",{list:"upcoming"}))).toEqual(["upcoming"]);
    expect(ids(await f.read("search_tasks",{deadlineFrom:"2026-10-04",deadlineTo:"2026-10-04"}))).toEqual(["anytime","today"]);
    expect(ids(await f.read("search_tasks",{deadlineTo:"2026-10-03"}))).toEqual(["inbox","overdue-when"]);
    expect(ids(await f.read("search_tasks",{list:"today",deadlineFrom:"2026-10-04"}))).toEqual(["today"]);
  });

  it("exposes Anytime, Someday and Logbook as dedicated views",async()=>{
    const f=await fixture(sql=>sql.exec(`INSERT INTO tasks(id,tp,ss,tr,st,sr_iso,tir_iso,deadline,area_id,updated_at,payload_json) VALUES
      ('anytime',0,0,0,1,NULL,NULL,NULL,'area','2026-10-04','{}'),
      ('someday',0,0,0,2,NULL,NULL,NULL,'area','2026-10-04','{}'),
      ('scheduled',0,0,0,2,'2026-10-05T00:00:00.000Z',NULL,NULL,NULL,'2026-10-04','{}'),
      ('done',0,3,0,1,NULL,NULL,NULL,NULL,'2026-10-04','{}'),
      ('dropped',0,2,0,1,NULL,NULL,NULL,NULL,'2026-10-04','{}'),
      ('trashed-done',0,3,1,1,NULL,NULL,NULL,NULL,'2026-10-04','{}')`));
    expect(ids(await f.read("get_anytime"))).toEqual(["anytime"]);
    expect(ids(await f.read("get_someday"))).toEqual(["someday"]);
    expect(ids(await f.read("get_logbook"))).toEqual(["done"]);
    expect(ids(await f.read("get_logbook",{completionStatus:"canceled"}))).toEqual(["dropped"]);
    expect(ids(await f.read("get_logbook",{completionStatus:"all"})).sort()).toEqual(["done","dropped"]);
  });

  it("paginates deterministically through null and duplicate sort positions with a hard page bound",async()=>{
    const f=await fixture(sql=>{
      for(let index=0;index<61;index++) sql.exec("INSERT INTO tasks(id,title,tp,ss,tr,ti,updated_at,payload_json) VALUES (?, 'Needle',0,0,0,?,'2026-10-04','{}')",
        `task-${String(index).padStart(2,"0")}`,index<40 ? Math.floor(index/2) : null);
    });
    const collected:string[]=[];let cursor:unknown=undefined;
    do {
      const page=await f.read("search_tasks",{query:"Needle",limit:17,...(cursor?{cursor}:{})});
      expect((page.tasks as JsonObject[]).length).toBeLessThanOrEqual(17);
      collected.push(...ids(page));cursor=page.nextCursor;
    } while(cursor);
    expect(collected).toEqual(Array.from({length:61},(_,index)=>`task-${String(index).padStart(2,"0")}`));
    expect(new Set(collected).size).toBe(61);
    expect((await f.read("search_tasks",{limit:999})).tasks).toHaveLength(50);
  });

  it("rejects forged, changed-filter, different-tool, and changed-snapshot cursors",async()=>{
    const f=await fixture(sql=>sql.exec(`INSERT INTO tasks(id,title,tp,ss,tr,payload_json) VALUES ('a','Needle',0,0,0,'{}'),('b','Needle',0,0,0,'{}')`));
    const first=await f.read("search_tasks",{query:"Needle",limit:1});
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(await f.read("search_tasks",{cursor:"forged!"})).toMatchObject({isError:true,error:{code:"invalid_cursor"}});
    expect(await f.read("search_tasks",{query:"Other",cursor:first.nextCursor})).toMatchObject({error:{code:"invalid_cursor"}});
    expect(await f.read("get_repeating",{cursor:first.nextCursor})).toMatchObject({error:{code:"invalid_cursor"}});
    await f.exec(sql=>sql.exec("UPDATE sync_state SET value='43' WHERE key='server_index'"));
    expect(await f.read("search_tasks",{query:"Needle",cursor:first.nextCursor})).toMatchObject({error:{code:"cursor_snapshot_changed"}});
  });

  it("retains literal text matching with escaped wildcard characters",async()=>{
    const f=await fixture(sql=>sql.exec(`INSERT INTO tasks(id,title,tp,ss,tr,payload_json,notes_text) VALUES
      ('literal','A 100%_done task',0,0,0,'{}','Literal notes'),('other','A 100other task',0,0,0,'{}','Unicode Prüfung 🙂')`));
    expect(ids(await f.read("search_tasks",{query:"100%_done"}))).toEqual(["literal"]);
    expect(ids(await f.read("search_tasks",{query:"Prüfung 🙂"}))).toEqual(["other"]);
  });
});

describe("project, checklist, reminder and recurrence readback",()=>{
  it("returns project notes and ordered headings with paginated task groups and inherited context",async()=>{
    const f=await fixture(seedContainers);
    const first=await f.read("get_project",{projectId:"project",limit:2});
    const project=first.project as JsonObject;
    expect(project).toMatchObject({id:"project",notes:"Project notes 🙂",thingsUrl:"things:///show?id=project",
      tagIds:["project-tag"],effectiveTagIds:["area-tag","project-tag"]});
    expect((project.headings as JsonObject[]).map(heading=>heading.id)).toEqual(["heading"]);
    expect((project.tasks as JsonObject[]).map(task=>task.id)).toEqual(["direct-child","heading-child"]);
    expect(project.groups).toMatchObject([{headingId:null,tasks:[{id:"direct-child"}]},{headingId:"heading",tasks:[{id:"heading-child"}]}]);
    const second=await f.read("get_project",{projectId:"project",limit:2,cursor:first.nextCursor});
    expect(((second.project as JsonObject).tasks as JsonObject[]).map(task=>task.id)).toEqual(["override-area"]);
    expect(second.nextCursor).toBeNull();
    const all=await f.read("get_project",{projectId:"project",completionStatus:"all"});
    expect(((all.project as JsonObject).tasks as JsonObject[]).map(task=>task.id)).toEqual(["direct-child","heading-child","completed-child","override-area"]);
    expect(await f.read("get_project",{projectId:"missing"})).toMatchObject({project:null,nextCursor:null});
    expect(await f.read("get_project",{projectId:"heading"})).toMatchObject({project:null});
  });

  it("returns exact checklist identities and civil reminders without inferring an absolute instant",async()=>{
    const f=await fixture(sql=>{
      sql.exec("INSERT INTO tasks(id,title,tp,ss,tr,sr_iso,payload_json) VALUES ('task','Reminder',0,0,0,'2026-10-04T00:00:00.000Z',?)",JSON.stringify({ato:67500,rmd:null}));
      sql.exec(`INSERT INTO checklist_items(id,task_id,title,status,position,payload_json,deleted_at) VALUES
        ('second','task','Second',3,2,'{}',NULL),('first','task','First',0,1,'{}',NULL),('deleted','task','Deleted',0,0,'{}','2026-10-01')`);
    });
    const task=(await f.read("get_task",{taskId:"task"},"America/Los_Angeles")).task as JsonObject;
    expect(task).toMatchObject({reminderTime:"18:45",reminderDate:"2026-10-04",reminderTimeZone:"America/Los_Angeles",
      reminderSecondsSinceMidnight:67500,thingsUrl:"things:///show?id=task",
      checklist:[{id:"first",title:"First",completed:false,completionStatus:0,index:1},
        {id:"second",title:"Second",completed:true,completionStatus:3,index:2}]});
    expect(task).not.toHaveProperty("reminderAt");
    await f.exec(sql=>sql.exec("UPDATE tasks SET sr_iso=NULL,payload_json='{\"ato\":67500}' WHERE id='task'"));
    expect((await f.read("get_task",{taskId:"task"})).task).toMatchObject({reminderTime:"18:45",reminderDate:null});
  });

  it("lists exact stored repeating rules, paused templates and stored next occurrences without forecasting",async()=>{
    const rule={rrv:4,tp:0,fu:8,fa:1,of:[{dy:-1}],rc:0};
    const f=await fixture(sql=>{
      for(const [id,tp,ss,tr,paused] of [["active",0,0,0,false],["paused",0,0,0,true],["project",1,0,0,false],
        ["completed",0,3,0,false],["trashed",0,0,1,false]] as const) {
        sql.exec("INSERT INTO tasks(id,title,tp,ss,tr,sr_iso,tir_iso,payload_json) VALUES (?,?,?,?,?,'2026-10-31T00:00:00.000Z','2026-11-01T00:00:00.000Z',?)",
          id,id,tp,ss,tr,JSON.stringify({rr:rule,icp:paused}));
      }
      sql.exec("INSERT INTO tasks(id,tp,ss,tr,payload_json) VALUES ('ordinary',0,0,0,'{}'),('instance',0,0,0,'{\"rt\":[\"active\"]}')");
    });
    const first=await f.read("get_repeating",{limit:2});
    expect(first).toMatchObject({recurrenceCoverage:"stored_next_occurrence_only",repeating:[
      {id:"active",rule,paused:false,storedNextAt:"2026-11-01T00:00:00.000Z"},
      {id:"paused",rule,paused:true,storedNextAt:"2026-11-01T00:00:00.000Z"}]});
    const second=await f.read("get_repeating",{limit:2,cursor:first.nextCursor});
    expect((second.repeating as JsonObject[]).map(task=>task.id)).toEqual(["project"]);
    expect(second.nextCursor).toBeNull();
    expect((second.repeating as JsonObject[])[0]).toMatchObject({itemType:"project",thingsUrl:"things:///show?id=project"});
    expect(JSON.stringify(first)).not.toContain("forecast");
  });
});

describe("bounded mirror query costs",()=>{
  it("prunes completed history and scopes project/tag lookups rather than scanning unrelated tasks",async()=>{
    const f=await fixture(sql=>{
      seedContainers(sql);
      sql.exec(`WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<1999)
        INSERT INTO tasks(id,title,tp,ss,tr,ti,payload_json)
        SELECT 'old-'||value,'Completed history',0,3,0,value,'{}' FROM n`);
      sql.exec(`WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<999)
        INSERT INTO tasks(id,title,tp,ss,tr,project_id,payload_json)
        SELECT 'unrelated-'||value,'Unrelated active',0,0,0,'other-project','{}' FROM n`);
    });
    const narrow=await f.measure("search_tasks",{query:"Heading child"});
    const project=await f.measure("get_project",{projectId:"project"});
    const tagged=await f.measure("search_tasks",{tagIds:["child-tag"]});
    const area=await f.measure("search_tasks",{areaId:"area"});
    expect(ids(narrow.result)).toEqual(["heading-child"]);
    expect(project.rowsRead).toBeLessThan(150);
    expect(tagged.rowsRead).toBeLessThan(150);
    expect(area.rowsRead).toBeLessThan(150);
    // A title substring inherently visits active candidates, but the status
    // index must prune 2,000 completed rows from the default active search.
    expect(narrow.rowsRead).toBeLessThan(1500);
  });
});
