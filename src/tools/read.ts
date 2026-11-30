import { crc32Utf8, decodeThingsNote } from "../things/notes";

export type ReadToolName =
  | "get_overview"
  | "get_today"
  | "get_inbox"
  | "get_upcoming"
  | "get_anytime"
  | "get_someday"
  | "get_logbook"
  | "search_tasks"
  | "get_projects"
  | "get_project"
  | "get_repeating"
  | "get_task"
  | "get_areas"
  | "get_tags"
  | "get_sync_status";

export interface ReadToolState {
  status: "cached" | "cached_stale" | "sync_in_progress" | "sync_unavailable";
  warning?: string;
  diagnostics?: unknown;
}

type JsonObject = Record<string, unknown>;
type SqlStorage = DurableObjectStorage["sql"];

interface TaskRow {
  [key: string]: string | number | null;
  id: string;
  title: string | null;
  st: number | null;
  sr_iso: string | null;
  tir_iso: string | null;
  ti: number | null;
  sb: number | null;
  ss: number | null;
  tp: number | null;
  tr: number | null;
  deadline: string | null;
  area_id: string | null;
  project_id: string | null;
  heading_id: string | null;
  ix: string | null;
  updated_at: string;
  is_recurring_template?: number;
  effective_area_id?: string | null;
  cursor_null?: number;
  cursor_number?: number;
  cursor_text?: string;
}

interface ProjectRow extends TaskRow {
  open_task_count: number;
}

interface TaskDetailRow extends TaskRow {
  notes_text: string | null;
  legacy_note: string | null;
  reminder_seconds: number | null;
}

interface AreaRow {
  [key: string]: string | null;
  id: string;
  title: string | null;
  updated_at: string;
}

interface TagRow extends AreaRow {
  shortcut: string | null;
  parent_tag_id: string | null;
}

interface Freshness {
  syncedAt: string | null;
  serverIndex: number;
  stalenessSeconds: number | null;
}

export function runReadTool(
  sql: SqlStorage,
  toolName: ReadToolName,
  args: JsonObject,
  timeZone: string,
  readState: ReadToolState,
): JsonObject {
  const freshness = getFreshness(sql);
  const base = withReadState(freshness, readState);

  if (readState.status === "sync_in_progress" || readState.status === "sync_unavailable") {
    return base;
  }

  switch (toolName) {
    case "get_overview":
      return {
        ...base,
        totals: {
          inbox: countInbox(sql),
          today: countToday(sql, timeZone),
          upcoming: countUpcoming(sql, timeZone),
          projects: countProjects(sql),
        },
      };
    case "get_today":
      return { ...base, tasks: getToday(sql, timeZone).map(taskFromRow) };
    case "get_inbox":
      return { ...base, tasks: getInbox(sql).map(taskFromRow) };
    case "get_upcoming": {
      const tasks = getUpcoming(sql, timeZone);
      return {
        ...base,
        tasks: tasks.map(taskFromRow),
        recurringPreviewCount: tasks.filter((task) => task.is_recurring_template === 1).length,
        recurrenceCoverage: "stored_next_occurrence_only",
      };
    }
    case "search_tasks":
      return pagedRead(base, () => searchTasksPage(sql, args, timeZone, freshness.serverIndex));
    case "get_anytime":
      return pagedRead(base, () => searchTasksPage(sql, { ...args, list: "anytime" }, timeZone, freshness.serverIndex, "get_anytime"));
    case "get_someday":
      return pagedRead(base, () => searchTasksPage(sql, { ...args, list: "someday" }, timeZone, freshness.serverIndex, "get_someday"));
    case "get_logbook":
      // The Logbook only holds finished tasks, so "all" means completed and
      // canceled here, not search's "all", which also includes active tasks.
      return pagedRead(base, () => searchTasksPage(
        sql,
        { ...args, completionStatus: args.completionStatus === "canceled" ? "canceled" : args.completionStatus === "all" ? "finished" : "completed" },
        timeZone, freshness.serverIndex, "get_logbook",
      ));
    case "get_projects":
      return { ...base, projects: getProjects(sql).map(projectFromRow) };
    case "get_project":
      return pagedRead(base, () => getProject(sql, args, timeZone, freshness.serverIndex));
    case "get_repeating":
      return pagedRead(base, () => getRepeating(sql, args, timeZone, freshness.serverIndex));
    case "get_task":
      return { ...base, task: getTask(sql, args.taskId, timeZone) };
    case "get_areas":
      return { ...base, areas: getAreas(sql) };
    case "get_tags":
      return { ...base, tags: getTags(sql) };
    case "get_sync_status":
      return { ...base, diagnostics: readState.diagnostics ?? null };
  }
}

function getTask(sql: SqlStorage, taskId: unknown, timeZone: string): JsonObject | null {
  if (typeof taskId !== "string" || taskId.length === 0) return null;
  const row = sql.exec<TaskDetailRow>(
    `${taskSelect("tasks", true)}
      WHERE tasks.id = ? AND tasks.deleted_at IS NULL
        AND COALESCE(tasks.tp, 0) = 0 AND ${nonTemplatePredicate("tasks")}`,
    taskId,
  ).toArray()[0];
  if (!row) return null;
  const notes = notesFromRow(row);
  const context = contextsForRows(sql, [row]).get(row.id)!;
  const checklist = sql.exec<{ id: string; title: string | null; status: number | null; position: number | null }>(
    `SELECT id,title,status,position FROM checklist_items
      WHERE task_id = ? AND deleted_at IS NULL ORDER BY position,id`, row.id,
  ).toArray().map((item) => ({ id: item.id, title: item.title,
    completed: Number(item.status ?? 0) === 3, completionStatus: Number(item.status ?? 0), index: item.position }));
  return {
    ...taskFromRow(row), notes, ...context, checklist,
    completionStatus: Number(row.ss ?? 0), trashed: Number(row.tr ?? 0) !== 0,
    reminderTime: reminderTime(row.reminder_seconds),
    reminderDate: reminderTime(row.reminder_seconds) === null ? null : (row.tir_iso ?? row.sr_iso)?.slice(0,10) ?? null,
    reminderTimeZone: timeZone,
    reminderSecondsSinceMidnight: row.reminder_seconds,
  };
}

function notesFromRow(row: TaskDetailRow): string {
  let notes = row.notes_text ?? "";
  // Projection is authoritative, including an explicitly empty string. Only
  // old string-form notes can fall back when projection is absent; decode
  // compressed legacy strings rather than exposing their wire encoding.
  if (row.notes_text === null && typeof row.legacy_note === "string") {
    const decoded = decodeThingsNote(row.legacy_note);
    if (decoded.ok) notes = decoded.text;
  }
  return notes;
}

function reminderTime(seconds: number | null): string | null {
  if (seconds === null || !Number.isInteger(seconds) || seconds < 0 || seconds >= 86400) return null;
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60]
    .map((value) => String(value).padStart(2, "0")).join(":");
}

interface TagContext {
  tagIds: string[];
  effectiveTagIds: string[];
  inheritedTagIds: string[];
  effectiveAreaId: string | null;
}

function contextsForRows(sql: SqlStorage, rows: TaskRow[]): Map<string,TagContext> {
  const result = new Map<string,TagContext>();
  if (!rows.length) return result;
  const sourceIds = [...new Set(rows.flatMap((row) => row.project_id ? [row.id,row.project_id] : [row.id]))];
  const assignments = sql.exec<{task_id:string;tag_id:string}>(
    "SELECT task_id,tag_id FROM task_tags WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY tag_id", JSON.stringify(sourceIds),
  ).toArray();
  const sourceTags = new Map<string,string[]>();
  for (const assignment of assignments) {
    const tags = sourceTags.get(assignment.task_id) ?? [];
    tags.push(assignment.tag_id); sourceTags.set(assignment.task_id,tags);
  }
  const areaIds = [...new Set(rows.map((row) => row.effective_area_id ?? row.area_id).filter((id):id is string => id!==null && id!==undefined))];
  const areaTags = new Map<string,string[]>();
  if (areaIds.length) {
    for (const row of sql.exec<{id:string;tag_id:string}>(
      `SELECT areas.id,linked.value AS tag_id FROM areas,json_each(areas.payload_json,'$.tg') linked
        WHERE areas.id IN (SELECT value FROM json_each(?)) AND areas.deleted_at IS NULL
          AND COALESCE(json_extract(areas.payload_json,'$.tr'),0)=0 AND linked.type='text'`, JSON.stringify(areaIds),
    ).toArray()) {
      const tags = areaTags.get(row.id) ?? []; tags.push(row.tag_id); areaTags.set(row.id,tags);
    }
  }
  const assignedIds = [...new Set([...assignments.map((row)=>row.tag_id),...Array.from(areaTags.values()).flat()])];
  const parents = new Map<string,string|null>();
  if (assignedIds.length) {
    for (const row of sql.exec<{id:string;parent_tag_id:string|null}>(
      `WITH RECURSIVE ancestry(id,parent_tag_id) AS (
        SELECT id,parent_tag_id FROM tags WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))
          AND COALESCE(json_extract(payload_json,'$.tr'),0)=0
        UNION SELECT parent.id,parent.parent_tag_id FROM tags parent JOIN ancestry child ON parent.id=child.parent_tag_id
          WHERE parent.deleted_at IS NULL AND COALESCE(json_extract(parent.payload_json,'$.tr'),0)=0)
        SELECT id,parent_tag_id FROM ancestry`, JSON.stringify(assignedIds),
    ).toArray()) parents.set(row.id,row.parent_tag_id);
  }
  for (const row of rows) {
    const tagIds = sourceTags.get(row.id) ?? [];
    const effectiveAreaId = row.effective_area_id ?? row.area_id;
    const assigned = [...tagIds,...(row.project_id ? sourceTags.get(row.project_id) ?? [] : []),
      ...(effectiveAreaId ? areaTags.get(effectiveAreaId) ?? [] : [])];
    const effective = new Set<string>();
    for (let id of assigned) {
      while (parents.has(id) && !effective.has(id)) {
        effective.add(id);
        const parent = parents.get(id);
        if (!parent) break;
        id=parent;
      }
    }
    const effectiveTagIds = [...effective].sort();
    result.set(row.id,{ tagIds, effectiveTagIds,
      inheritedTagIds: effectiveTagIds.filter((id)=>!tagIds.includes(id)), effectiveAreaId: effectiveAreaId ?? null });
  }
  return result;
}

function getAreas(sql: SqlStorage): JsonObject[] {
  return sql.exec<AreaRow>(
    `SELECT id, title, updated_at FROM areas
      WHERE deleted_at IS NULL AND COALESCE(json_extract(payload_json, '$.tr'), 0) = 0
      ORDER BY title, id`,
  ).toArray().map((row) => ({ id: row.id, title: row.title, updatedAt: row.updated_at }));
}

function getTags(sql: SqlStorage): JsonObject[] {
  return sql.exec<TagRow>(
    `SELECT id, title, shortcut, parent_tag_id, updated_at FROM tags
      WHERE deleted_at IS NULL AND COALESCE(json_extract(payload_json, '$.tr'), 0) = 0
      ORDER BY title, id`,
  ).toArray().map((row) => ({
    id: row.id, title: row.title, shortcut: row.shortcut,
    parentTagId: row.parent_tag_id, updatedAt: row.updated_at,
  }));
}

function withReadState(freshness: Freshness, readState: ReadToolState): JsonObject {
  const response: JsonObject = {
    status: readState.status,
    syncedAt: freshness.syncedAt,
    serverIndex: freshness.serverIndex,
    stalenessSeconds: freshness.stalenessSeconds,
  };

  if (readState.warning !== undefined) {
    response.warning = readState.warning;
  }
  if (readState.diagnostics !== undefined) {
    response.diagnostics = readState.diagnostics;
  }

  return response;
}

function getFreshness(sql: SqlStorage): Freshness {
  const serverIndex = numberFromString(
    sql
      .exec<{ value: string }>("SELECT value FROM sync_state WHERE key = 'server_index'")
      .toArray()[0]?.value,
    0,
  );
  const syncedAt =
    sql
      .exec<{ finished_at: string }>(
        `SELECT finished_at FROM sync_runs
          WHERE status IN ('success', 'partial') AND finished_at IS NOT NULL
          ORDER BY rowid DESC
          LIMIT 1`,
      )
      .toArray()[0]?.finished_at ?? null;
  const syncedAtMs = syncedAt === null ? null : parseSqlTimestamp(syncedAt);
  const stalenessSeconds =
    syncedAtMs === null || Number.isNaN(syncedAtMs)
      ? null
      : Math.max(0, Math.floor((Date.now() - syncedAtMs) / 1000));

  return { syncedAt, serverIndex, stalenessSeconds };
}

function countInbox(sql: SqlStorage): number {
  return count(
    sql,
    `SELECT COUNT(*) AS count FROM tasks
      WHERE deleted_at IS NULL
        AND st = 0
        AND CAST(COALESCE(ss, 0) AS INTEGER) = 0
        AND COALESCE(tr, 0) = 0
        AND COALESCE(tp, 0) = 0
        AND ${nonTemplatePredicate("tasks")}
        AND area_id IS NULL
        AND project_id IS NULL
        AND heading_id IS NULL`,
  );
}

function getInbox(sql: SqlStorage): TaskRow[] {
  return sql
    .exec<TaskRow>(
      `${taskSelect()}
        WHERE tasks.deleted_at IS NULL
          AND tasks.st = 0
          AND CAST(COALESCE(tasks.ss, 0) AS INTEGER) = 0
          AND COALESCE(tasks.tr, 0) = 0
          AND COALESCE(tasks.tp, 0) = 0
          AND ${nonTemplatePredicate("tasks")}
          AND tasks.area_id IS NULL
          AND tasks.project_id IS NULL
          AND tasks.heading_id IS NULL
        ORDER BY COALESCE(tasks.ti, 9223372036854775807), tasks.updated_at, tasks.id`,
    )
    .toArray();
}

function countToday(sql: SqlStorage, timeZone: string): number {
  const bounds = localDayBounds(timeZone, new Date());
  return count(
    sql,
    `SELECT COUNT(*) AS count FROM tasks
      WHERE deleted_at IS NULL
        AND CAST(COALESCE(ss, 0) AS INTEGER) = 0
        AND COALESCE(tr, 0) = 0
        AND COALESCE(tp, 0) = 0
        AND ${nonTemplatePredicate("tasks")}
        AND (
          (st IN (1, 2) AND tir_iso IS NOT NULL AND tir_iso < ?)
          OR (st IN (1, 2) AND tir_iso IS NULL AND sr_iso IS NOT NULL AND sr_iso < ?)
        )`,
    bounds.endIso,
    bounds.endIso,
  );
}

function getToday(sql: SqlStorage, timeZone: string): TaskRow[] {
  const bounds = localDayBounds(timeZone, new Date());
  return sql
    .exec<TaskRow>(
      `${taskSelect()}
        WHERE tasks.deleted_at IS NULL
          AND CAST(COALESCE(tasks.ss, 0) AS INTEGER) = 0
          AND COALESCE(tasks.tr, 0) = 0
          AND COALESCE(tasks.tp, 0) = 0
          AND ${nonTemplatePredicate("tasks")}
          AND (
            (tasks.st IN (1, 2) AND tasks.tir_iso IS NOT NULL AND tasks.tir_iso < ?)
            OR (tasks.st IN (1, 2) AND tasks.tir_iso IS NULL AND tasks.sr_iso IS NOT NULL AND tasks.sr_iso < ?)
          )
        ORDER BY COALESCE(tasks.ti, 9223372036854775807),
          COALESCE(tasks.tir_iso, tasks.sr_iso),
          tasks.updated_at,
          tasks.id`,
      bounds.endIso,
      bounds.endIso,
    )
    .toArray();
}

function countUpcoming(sql: SqlStorage, timeZone: string): number {
  const bounds = upcomingBounds(timeZone, new Date());
  return count(
    sql,
    `SELECT COUNT(*) AS count FROM tasks
      WHERE deleted_at IS NULL
        AND CAST(COALESCE(ss, 0) AS INTEGER) = 0
        AND COALESCE(tr, 0) = 0
        AND COALESCE(tp, 0) IN (0, 1)
        AND st IN (1, 2)
        AND (NOT (${recurringTemplatePredicate("tasks")})
          OR COALESCE(json_extract(tasks.payload_json, '$.icp'), 0) = 0)
        AND COALESCE(tir_iso, sr_iso) >= ?`,
    bounds.startIso,
  );
}

function getUpcoming(sql: SqlStorage, timeZone: string): TaskRow[] {
  const bounds = upcomingBounds(timeZone, new Date());
  return sql
    .exec<TaskRow>(
      `${taskSelect()}
        WHERE tasks.deleted_at IS NULL
          AND CAST(COALESCE(tasks.ss, 0) AS INTEGER) = 0
          AND COALESCE(tasks.tr, 0) = 0
          AND COALESCE(tasks.tp, 0) IN (0, 1)
          AND tasks.st IN (1, 2)
          AND (NOT (${recurringTemplatePredicate("tasks")})
            OR COALESCE(json_extract(tasks.payload_json, '$.icp'), 0) = 0)
          AND COALESCE(tasks.tir_iso, tasks.sr_iso) >= ?
        ORDER BY COALESCE(tasks.tir_iso, tasks.sr_iso),
          COALESCE(tasks.ti, 9223372036854775807),
          tasks.updated_at,
          tasks.id`,
      bounds.startIso,
    )
    .toArray();
}

class ReadCursorError extends Error {
  constructor(readonly code: "invalid_cursor" | "cursor_snapshot_changed", message: string) { super(message); }
}

function pagedRead(base: JsonObject, read: () => JsonObject): JsonObject {
  try { return { ...base, ...read() }; }
  catch (error) {
    if (!(error instanceof ReadCursorError)) throw error;
    return { ...base, isError: true, error: { code: error.code, message: error.message } };
  }
}

interface PageKey { missing: number; number: number; text: string; id: string }

function pageCursor(kind: string, serverIndex: number, filter: string, row: TaskRow): string {
  const payload=JSON.stringify([1, kind, serverIndex, crc32Utf8(filter), {
    missing: row.cursor_null, number: row.cursor_number, text: row.cursor_text, id: row.id,
  }]);
  return btoa(String.fromCharCode(...new TextEncoder().encode(payload)))
    .replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
}

function parsePageCursor(value: unknown, kind: string, serverIndex: number, filter: string): PageKey | null {
  if (value === undefined) return null;
  try {
    if (typeof value !== "string" || value.length === 0 || value.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(
      Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")),character=>character.charCodeAt(0))));
    if (!Array.isArray(decoded) || decoded.length !== 5 || decoded[0] !== 1 || decoded[1] !== kind ||
        decoded[3] !== crc32Utf8(filter)) throw new Error();
    if (decoded[2] !== serverIndex) throw new ReadCursorError("cursor_snapshot_changed", "The mirror changed between pages. Restart this query without a cursor.");
    const key: unknown = decoded[4];
    if (!key || typeof key !== "object" || Array.isArray(key)) throw new Error();
    const typed = key as Record<string, unknown>;
    if (![0,1].includes(typed.missing as number) || typeof typed.number !== "number" || !Number.isFinite(typed.number) ||
      typeof typed.text !== "string" || typeof typed.id !== "string" || !typed.id) throw new Error();
    return typed as unknown as PageKey;
  } catch (error) {
    if (error instanceof ReadCursorError) throw error;
    throw new ReadCursorError("invalid_cursor", "Use a cursor from the same tool and unchanged filters.");
  }
}

function cursorPredicate(key: PageKey | null, missing: string, number: string, text: string, bindings: unknown[]): string {
  if (!key) return "1=1";
  bindings.push(key.missing,key.missing,key.number,key.number,key.text,key.text,key.id);
  return `(${missing}>? OR (${missing}=? AND (${number}>? OR (${number}=? AND (${text}>? OR (${text}=? AND tasks.id>?))))))`;
}

function completionPredicate(value: unknown): string {
  const statuses = value === "all" ? "0,2,3" : value === "finished" ? "2,3" : value === "completed" ? "3" : value === "canceled" ? "2" : "0";
  return `CAST(COALESCE(tasks.ss,0) AS INTEGER) IN (${statuses})`;
}

function searchTasksPage(sql: SqlStorage, args: JsonObject, timeZone: string, serverIndex: number,
  kind = "search_tasks"): JsonObject {
  const query = typeof args.query === "string" ? args.query : "";
  const tagIds = Array.isArray(args.tagIds) ? [...new Set(args.tagIds.filter((id): id is string => typeof id === "string"))].sort() : [];
  const filter = JSON.stringify([query,args.areaId??null,args.projectId??null,tagIds,args.list??null,
    args.deadlineFrom??null,args.deadlineTo??null,args.completionStatus??"active",timeZone,
    args.list ? localDateKey(new Date(),timeZone) : null]);
  const key = parsePageCursor(args.cursor,kind,serverIndex,filter);
  const bindings: unknown[] = [];
  const ctes: string[] = [];
  const conditions = ["tasks.deleted_at IS NULL", "COALESCE(tasks.tr,0)=0", "COALESCE(tasks.tp,0)=0",
    nonTemplatePredicate("tasks"), completionPredicate(args.completionStatus)];
  if (typeof args.projectId === "string") {
    ctes.push(`project_candidates AS (
      SELECT id FROM tasks WHERE deleted_at IS NULL AND project_id IS NOT NULL AND project_id=?
      UNION SELECT child.id FROM tasks heading CROSS JOIN tasks child ON child.heading_id=heading.id
        WHERE heading.deleted_at IS NULL AND heading.project_id IS NOT NULL AND heading.project_id=? AND heading.tp=2
          AND child.deleted_at IS NULL AND child.heading_id IS NOT NULL AND child.project_id IS NULL)`);
    bindings.push(args.projectId,args.projectId);
    conditions.push("tasks.id IN (SELECT id FROM project_candidates)");
  }
  if (typeof args.areaId === "string") {
    ctes.push(`area_projects AS (SELECT id FROM tasks WHERE deleted_at IS NULL AND area_id IS NOT NULL AND area_id=? AND tp=1 AND COALESCE(tr,0)=0),
      area_candidates AS (
        SELECT id FROM tasks WHERE deleted_at IS NULL AND area_id IS NOT NULL AND area_id=?
        UNION SELECT child.id FROM area_projects source CROSS JOIN tasks child ON child.project_id=source.id
          WHERE child.deleted_at IS NULL AND child.project_id IS NOT NULL AND child.area_id IS NULL
        UNION SELECT child.id FROM area_projects source CROSS JOIN tasks heading ON heading.project_id=source.id
          CROSS JOIN tasks child ON child.heading_id=heading.id
          WHERE heading.deleted_at IS NULL AND heading.project_id IS NOT NULL AND heading.tp=2
            AND child.deleted_at IS NULL AND child.heading_id IS NOT NULL AND child.project_id IS NULL AND child.area_id IS NULL)`);
    bindings.push(args.areaId,args.areaId);
    conditions.push("tasks.id IN (SELECT id FROM area_candidates)");
  }
  if (tagIds.length) {
    ctes.push(`tag_descendants(requested,id) AS (
      SELECT requested.value,tag.id FROM json_each(?) requested JOIN tags tag ON tag.id=requested.value
        WHERE tag.deleted_at IS NULL AND COALESCE(json_extract(tag.payload_json,'$.tr'),0)=0
      UNION SELECT parent.requested,child.id FROM tag_descendants parent JOIN tags child ON child.parent_tag_id=parent.id
        WHERE child.deleted_at IS NULL AND COALESCE(json_extract(child.payload_json,'$.tr'),0)=0),
      tagged_sources AS (SELECT DISTINCT linked.task_id AS id FROM tag_descendants descendant CROSS JOIN task_tags linked ON linked.tag_id=descendant.id),
      tagged_areas AS (SELECT DISTINCT area.id FROM areas area,json_each(area.payload_json,'$.tg') linked JOIN tag_descendants descendant ON linked.value=descendant.id
        WHERE area.deleted_at IS NULL AND COALESCE(json_extract(area.payload_json,'$.tr'),0)=0),
      tagged_projects AS (
        SELECT project.id FROM tagged_sources source CROSS JOIN tasks project ON project.id=source.id
          WHERE project.deleted_at IS NULL AND project.tp=1 AND COALESCE(project.tr,0)=0
        UNION SELECT project.id FROM tagged_areas source CROSS JOIN tasks project ON project.area_id=source.id
          WHERE project.deleted_at IS NULL AND project.area_id IS NOT NULL AND project.tp=1 AND COALESCE(project.tr,0)=0),
      tag_candidates AS (
        SELECT id FROM tagged_sources
        UNION SELECT child.id FROM tagged_areas source CROSS JOIN tasks child ON child.area_id=source.id
          WHERE child.deleted_at IS NULL AND child.area_id IS NOT NULL
        UNION SELECT child.id FROM tagged_projects source CROSS JOIN tasks child ON child.project_id=source.id
          WHERE child.deleted_at IS NULL AND child.project_id IS NOT NULL
        UNION SELECT child.id FROM tagged_projects source CROSS JOIN tasks heading ON heading.project_id=source.id
          CROSS JOIN tasks child ON child.heading_id=heading.id
          WHERE heading.deleted_at IS NULL AND heading.project_id IS NOT NULL AND heading.tp=2
            AND child.deleted_at IS NULL AND child.heading_id IS NOT NULL AND child.project_id IS NULL)`);
    bindings.push(JSON.stringify(tagIds));
    conditions.push("tasks.id IN (SELECT id FROM tag_candidates)");
    conditions.push(`NOT EXISTS(SELECT 1 FROM json_each(?) requested WHERE NOT EXISTS(
      SELECT 1 FROM tag_descendants descendant WHERE descendant.requested=requested.value AND (
        EXISTS(SELECT 1 FROM task_tags linked WHERE linked.tag_id=descendant.id AND linked.task_id IN (tasks.id,project.id))
        OR EXISTS(SELECT 1 FROM json_each(area.payload_json,'$.tg') linked WHERE linked.value=descendant.id))))`);
  }
  // CTE placeholders precede WHERE placeholders; append tag all-match here.
  if (tagIds.length) bindings.push(JSON.stringify(tagIds));
  if (query) {
    const match = `%${escapeLike(query)}%`;
    conditions.push(`(tasks.title LIKE ? ESCAPE '\\' OR COALESCE(tasks.notes_text,
      CASE WHEN json_type(tasks.payload_json,'$.nt')='text' THEN json_extract(tasks.payload_json,'$.nt')
        WHEN json_extract(tasks.payload_json,'$.nt.t')=1 THEN json_extract(tasks.payload_json,'$.nt.v') ELSE '' END) LIKE ? ESCAPE '\\')`);
    bindings.push(match,match);
  }
  if (typeof args.deadlineFrom === "string") { conditions.push("tasks.deadline IS NOT NULL AND tasks.deadline>=?"); bindings.push(args.deadlineFrom); }
  // The mirror stores deadline ISO timestamps while callers use civil dates.
  // An exclusive next-day bound includes the complete requested final date.
  if (typeof args.deadlineTo === "string") { conditions.push("tasks.deadline IS NOT NULL AND tasks.deadline<?"); bindings.push(addDays(args.deadlineTo,1)); }
  switch (args.list) {
    case "inbox": conditions.push("tasks.st=0 AND tasks.area_id IS NULL AND tasks.project_id IS NULL AND tasks.heading_id IS NULL"); break;
    case "today": {
      const end = localDayBounds(timeZone,new Date()).endIso;
      conditions.push("tasks.st IN (1,2) AND COALESCE(tasks.tir_iso,tasks.sr_iso)<?"); bindings.push(end); break;
    }
    case "upcoming": conditions.push("tasks.st IN (1,2) AND COALESCE(tasks.tir_iso,tasks.sr_iso)>=?");
      bindings.push(upcomingBounds(timeZone,new Date()).startIso); break;
    case "anytime": conditions.push("tasks.st=1 AND tasks.sr_iso IS NULL AND tasks.tir_iso IS NULL"); break;
    case "someday": conditions.push("tasks.st=2 AND tasks.sr_iso IS NULL AND tasks.tir_iso IS NULL"); break;
  }
  const projectOrder = kind === "get_project";
  const missing = projectOrder ? "(tasks.ix IS NULL)" : "(tasks.ti IS NULL)";
  const number = projectOrder ? "CAST(COALESCE(tasks.ix,'0') AS REAL)" : "COALESCE(tasks.ti,0)";
  const text = projectOrder ? "COALESCE(tasks.ix,'')" : "tasks.updated_at";
  conditions.push(cursorPredicate(key,missing,number,text,bindings));
  const limit = limitFromArgs(args.limit);
  bindings.push(limit+1);
  const candidates=typeof args.projectId==="string" ? "project_candidates"
    : typeof args.areaId==="string" ? "area_candidates" : tagIds.length ? "tag_candidates" : null;
  if (candidates) conditions.push("tasks.id=candidate.id");
  const rows = sql.exec<TaskRow>(`${ctes.length ? `WITH RECURSIVE ${ctes.join(",")}` : ""}
    ${taskSelect("tasks",false,`${missing} AS cursor_null,${number} AS cursor_number,${text} AS cursor_text`,
      candidates ? `${candidates} candidate CROSS JOIN tasks` : undefined)}
    WHERE ${conditions.join(" AND ")}
    ORDER BY ${missing},${number},${text},tasks.id LIMIT ?`,...bindings).toArray();
  const page = rows.slice(0,limit);
  const contexts = contextsForRows(sql,page);
  return { query, tasks: page.map((row) => ({ ...taskFromRow(row), ...contexts.get(row.id) })),
    nextCursor: rows.length>limit ? pageCursor(kind,serverIndex,filter,page.at(-1)!) : null };
}

function getProject(sql: SqlStorage, args: JsonObject, timeZone: string, serverIndex: number): JsonObject {
  if (typeof args.projectId !== "string") return { project:null,nextCursor:null };
  const row=sql.exec<TaskDetailRow>(`${taskSelect("tasks",true)}
    WHERE tasks.id=? AND tasks.tp=1 AND tasks.deleted_at IS NULL AND COALESCE(tasks.tr,0)=0
      AND ${nonTemplatePredicate("tasks")}`,args.projectId).toArray()[0];
  if (!row) return { project:null,nextCursor:null };
  const headingRows=sql.exec<TaskRow>(`${taskSelect()}
    WHERE tasks.project_id=? AND tasks.project_id IS NOT NULL AND tasks.tp=2
      AND tasks.deleted_at IS NULL AND COALESCE(tasks.tr,0)=0
    ORDER BY (tasks.ix IS NULL),CAST(COALESCE(tasks.ix,'0') AS REAL),tasks.ix,tasks.id`,row.id).toArray();
  const context=contextsForRows(sql,[row,...headingRows]);
  const page=searchTasksPage(sql,{ ...args,projectId:row.id,query:"" },timeZone,serverIndex,"get_project");
  const tasks=page.tasks as JsonObject[];
  const headings=headingRows.map((heading)=>({ ...taskFromRow(heading),...context.get(heading.id),itemType:"heading" }));
  const groupMap=new Map<string|null,JsonObject[]>();
  for (const task of tasks) {
    // A conflicting stale heading link must not move a task into another
    // project's section; the direct project container has precedence.
    const headingId=typeof task.headingId==="string" && headingRows.some((heading)=>heading.id===task.headingId)
      ? task.headingId : null;
    const grouped=groupMap.get(headingId) ?? []; grouped.push(task); groupMap.set(headingId,grouped);
  }
  const groups=[{ headingId:null,headingTitle:null,tasks:groupMap.get(null) ?? [] },
    ...headingRows.map((heading)=>({ headingId:heading.id,headingTitle:heading.title,tasks:groupMap.get(heading.id) ?? [] }))];
  return { project:{ ...taskFromRow(row),...context.get(row.id),notes:notesFromRow(row),headings,tasks,groups },
    nextCursor:page.nextCursor };
}

interface RepeatingRow extends TaskRow {
  raw_rule:string;
  paused:number|null;
}

function getRepeating(sql: SqlStorage, args: JsonObject, timeZone: string, serverIndex: number): JsonObject {
  const filter=JSON.stringify([args.areaId??null,args.projectId??null,timeZone]);
  const key=parsePageCursor(args.cursor,"get_repeating",serverIndex,filter);
  const conditions=["tasks.deleted_at IS NULL","COALESCE(tasks.tr,0)=0",
    "CAST(COALESCE(tasks.ss,0) AS INTEGER)=0","COALESCE(tasks.tp,0) IN (0,1)",recurringTemplatePredicate("tasks")];
  const bindings:unknown[]=[];
  if (typeof args.areaId==="string") { conditions.push("COALESCE(tasks.area_id,project.area_id)=?"); bindings.push(args.areaId); }
  if (typeof args.projectId==="string") { conditions.push("COALESCE(tasks.project_id,heading.project_id)=?"); bindings.push(args.projectId); }
  conditions.push(cursorPredicate(key,"0","0","tasks.id",bindings));
  const limit=limitFromArgs(args.limit); bindings.push(limit+1);
  const rows=sql.exec<RepeatingRow>(`${taskSelect("tasks",false,
    "json_extract(tasks.payload_json,'$.rr') AS raw_rule,json_extract(tasks.payload_json,'$.icp') AS paused,0 AS cursor_null,0 AS cursor_number,tasks.id AS cursor_text")}
    WHERE ${conditions.join(" AND ")} ORDER BY tasks.id LIMIT ?`,...bindings).toArray();
  const page=rows.slice(0,limit);
  const contexts=contextsForRows(sql,page);
  return { repeating:page.map((row)=>({ ...taskFromRow(row),...contexts.get(row.id),
    rule:typeof row.raw_rule==="string" ? JSON.parse(row.raw_rule) : row.raw_rule,
    paused:Number(row.paused??0)!==0,storedNextAt:row.tir_iso??row.sr_iso })),
    nextCursor:rows.length>limit ? pageCursor("get_repeating",serverIndex,filter,page.at(-1)!) : null,
    recurrenceCoverage:"stored_next_occurrence_only" };
}

function countProjects(sql: SqlStorage): number {
  return count(
    sql,
    `SELECT COUNT(*) AS count FROM tasks
      WHERE tp = 1
        AND CAST(COALESCE(ss, 0) AS INTEGER) = 0
        AND COALESCE(tr, 0) = 0
        AND deleted_at IS NULL
        AND ${nonTemplatePredicate("tasks")}`,
  );
}

function getProjects(sql: SqlStorage): ProjectRow[] {
  return sql
    .exec<ProjectRow>(
      `WITH open_children AS (
        SELECT child.id, child.project_id, child.heading_id
          FROM tasks child
          WHERE CAST(COALESCE(child.ss, 0) AS INTEGER) = 0
            AND COALESCE(child.tr, 0) = 0
            AND child.deleted_at IS NULL
            AND COALESCE(child.tp, 0) = 0
            AND ${nonTemplatePredicate("child")}
      ), project_children AS (
        SELECT child.id, COALESCE(child.project_id, heading.project_id) AS project_id
          FROM open_children child
          LEFT JOIN tasks heading ON heading.id = child.heading_id AND heading.tp = 2
          WHERE COALESCE(child.project_id, heading.project_id) IS NOT NULL
      ), project_counts AS (
        SELECT project_id, COUNT(*) AS open_task_count
          FROM project_children
          GROUP BY project_id
      )
      SELECT
        p.id,
        p.title,
        p.st,
        p.sr_iso,
        p.tir_iso,
        p.ti,
        p.sb,
        p.ss,
        p.tp,
        p.tr,
        p.deadline,
        p.area_id,
        p.project_id,
        p.heading_id,
        p.ix,
        p.updated_at,
        COALESCE(project_counts.open_task_count, 0) AS open_task_count
        FROM tasks p
        LEFT JOIN project_counts ON project_counts.project_id = p.id
        WHERE p.tp = 1
          AND CAST(COALESCE(p.ss, 0) AS INTEGER) = 0
          AND COALESCE(p.tr, 0) = 0
          AND p.deleted_at IS NULL
          AND ${nonTemplatePredicate("p")}
        ORDER BY CAST(p.ix AS REAL), p.ix, p.title, p.id`,
    )
    .toArray();
}

function taskSelect(alias = "tasks", details = false, extra = "", from?: string): string {
  return `SELECT
    ${alias}.id,
    ${alias}.title,
    ${alias}.st,
    ${alias}.sr_iso,
    ${alias}.tir_iso,
    ${alias}.ti,
    ${alias}.sb,
    ${alias}.ss,
    ${alias}.tp,
    ${alias}.tr,
    ${alias}.deadline,
    ${alias}.area_id,
    COALESCE(${alias}.area_id,project.area_id) AS effective_area_id,
    COALESCE(${alias}.project_id, heading.project_id) AS project_id,
    ${alias}.heading_id,
    ${alias}.ix,
    ${alias}.updated_at,
    ${extra ? `${extra},` : ""}
    ${details ? `${alias}.notes_text,
    json_extract(${alias}.payload_json, '$.ato') AS reminder_seconds,
    CASE WHEN json_type(${alias}.payload_json, '$.nt') = 'text'
      THEN json_extract(${alias}.payload_json, '$.nt') ELSE NULL END AS legacy_note,` : ""}
    CASE WHEN ${recurringTemplatePredicate(alias)} THEN 1 ELSE 0 END
      AS is_recurring_template
    FROM ${from ?? `tasks ${alias === "tasks" ? "" : alias}`}
    LEFT JOIN tasks heading
      ON heading.id = ${alias}.heading_id
      AND heading.tp = 2 AND heading.deleted_at IS NULL AND COALESCE(heading.tr,0)=0
    LEFT JOIN tasks project ON project.id=COALESCE(${alias}.project_id,heading.project_id)
      AND project.tp=1 AND project.deleted_at IS NULL AND COALESCE(project.tr,0)=0
    LEFT JOIN areas area ON area.id=COALESCE(${alias}.area_id,project.area_id)
      AND area.deleted_at IS NULL AND COALESCE(json_extract(area.payload_json,'$.tr'),0)=0`;
}

function taskFromRow(row: TaskRow): JsonObject {
  return {
    id: row.id,
    title: row.title,
    status: row.st,
    scheduledAt: row.sr_iso,
    todayAt: row.tir_iso,
    todayIndex: row.ti,
    tonight: row.sb === 1,
    projectId: row.project_id,
    areaId: row.area_id,
    headingId: row.heading_id,
    deadline: row.deadline,
    index: row.ix,
    updatedAt: row.updated_at,
    thingsUrl: `things:///show?id=${encodeURIComponent(row.id)}`,
    completionStatus: Number(row.ss ?? 0),
    ...(row.is_recurring_template === 1
      ? { recurrencePreview: true, templateId: row.id }
      : {}),
    ...(row.tp === 1 ? { itemType: "project" } : {}),
  };
}

function projectFromRow(row: ProjectRow): JsonObject {
  return {
    ...taskFromRow(row),
    openTaskCount: row.open_task_count,
  };
}

function limitFromArgs(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return 50;
  }
  return Math.max(1, Math.min(50, value));
}

function count(sql: SqlStorage, query: string, ...bindings: unknown[]): number {
  return sql.exec<{ count: number }>(query, ...bindings).toArray()[0]?.count ?? 0;
}

function recurringTemplatePredicate(alias: string): string {
  return `COALESCE(json_type(${alias}.payload_json, '$.rr'), 'null') <> 'null'`;
}

function nonTemplatePredicate(alias: string): string {
  return `NOT (${recurringTemplatePredicate(alias)})`;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function upcomingBounds(
  timeZone: string,
  now: Date,
): { startIso: string; startDateKey: string } {
  const today = localDateKey(now, timeZone);
  const startDateKey = addDays(today, 1);
  return {
    startIso: localDateStartIso(startDateKey, timeZone),
    startDateKey,
  };
}

function localDayBounds(
  timeZone: string,
  now: Date,
): { startIso: string; endIso: string; dateKey: string } {
  const dateKey = localDateKey(now, timeZone);
  return {
    startIso: localDateStartIso(dateKey, timeZone),
    endIso: localDateStartIso(addDays(dateKey, 1), timeZone),
    dateKey,
  };
}

function localDateStartIso(dateKey: string, timeZone: string): string {
  const targetUtc = Date.parse(`${dateKey}T00:00:00.000Z`);
  let low = targetUtc - 36 * 60 * 60 * 1000;
  let high = targetUtc + 36 * 60 * 60 * 1000;

  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (localDateKey(new Date(mid), timeZone) < dateKey) {
      low = mid;
    } else {
      high = mid;
    }
  }

  return new Date(high).toISOString();
}

function localDateKey(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function addDays(dateKey: string, days: number): string {
  const [year = 0, month = 1, day = 1] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function numberFromString(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseSqlTimestamp(value: string): number {
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  return Date.parse(normalized);
}
