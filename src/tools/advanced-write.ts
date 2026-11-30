import {
  buildRecurrenceRule, validateRecurrenceRule, buildRepeatingCreateFields, buildRepeatingRuleUpdate,
  buildRepeatingPauseFields, buildAfterCompletionFields, buildRepeatingFirstOccurrenceFields, RecurrenceContractError,
  type RecurrenceUpdateContext,
} from "../things/recurrence";

type JsonObject = Record<string, unknown>;
type SqlStorage = DurableObjectStorage["sql"];

export const ADVANCED_WRITE_TOOL_NAMES = [
  "add_task_tags", "remove_task_tags",
  "add_checklist_item", "rename_checklist_item", "set_checklist_item_completed", "remove_checklist_item",
  "set_task_reminder", "restore_task", "cancel_task",
  "create_project", "update_project", "complete_project", "create_heading", "rename_heading",
  "create_repeating_task", "update_repeating_task", "pause_repeating_task", "complete_repeating_occurrence",
] as const;
export type AdvancedWriteToolName = typeof ADVANCED_WRITE_TOOL_NAMES[number];

const id = { type: "string", minLength: 1 };
const text = { type: "string" };
const date = { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear." };
const when = { type: "string", description: "YYYY-MM-DD, today, tonight, anytime, or someday. Anytime clears the When date/Today placement, preserving deadline." };
const tags = { type: "array", items: id, uniqueItems: true };
const recurrence = {
  type: "object", additionalProperties: false,
  properties: {
    mode: { type: "string", enum: ["fixed", "after_completion"] },
    frequency: { type: "string", enum: ["daily", "weekly", "monthly", "yearly"] },
    interval: { type: "integer", minimum: 1, maximum: 1000 }, startDate: id,
    weekdays: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, minItems: 1, maxItems: 7, uniqueItems: true, description: "Sunday 0 through Saturday 6; fixed schedules only." },
    monthDay: { anyOf: [{ type: "integer", minimum: 1, maximum: 28 }, { const: "last" }] },
    month: { type: "integer", minimum: 1, maximum: 12 },
    monthOrdinal: { anyOf: [{ type: "integer", minimum: 1, maximum: 4 }, { const: "last" }], description: "Use with one weekday, instead of monthDay." },
    endDate: id,
  },
  required: ["mode", "frequency", "interval", "startDate"],
};
const fields: Record<AdvancedWriteToolName, JsonObject> = {
  add_task_tags: { taskId: id, tagIds: tags },
  remove_task_tags: { taskId: id, tagIds: tags },
  add_checklist_item: { taskId: id, title: id },
  rename_checklist_item: { taskId: id, checklistItemId: id, title: id },
  set_checklist_item_completed: { taskId: id, checklistItemId: id, completed: { type: "boolean" } },
  remove_checklist_item: { taskId: id, checklistItemId: id },
  set_task_reminder: { taskId: id, time: { type: ["string", "null"], description: "HH:MM in Things' local calendar time, or null to clear only the reminder." }, when: { type: "string", description: "Optional YYYY-MM-DD, today, or tonight. If omitted, the task must already have a When date. Setting this changes When; clearing the reminder preserves When." } },
  restore_task: { taskId: id }, cancel_task: { taskId: id },
  create_project: { title: id, notes: text, areaId: id, when, deadline: date },
  update_project: { projectId: id, title: id, notes: text, when, deadline: date },
  complete_project: { projectId: id },
  create_heading: { projectId: id, title: id },
  rename_heading: { projectId: id, headingId: id, title: id },
  create_repeating_task: { title: id, notes: text, areaId: id, listId: id, recurrence },
  update_repeating_task: { templateId: id, recurrence },
  pause_repeating_task: { templateId: id, paused: { type: "boolean" } },
  complete_repeating_occurrence: { taskId: id, templateId: id },
};
export const ADVANCED_REQUIRED_ARGUMENTS: Record<AdvancedWriteToolName, string[]> = {
  add_task_tags: ["taskId", "tagIds"], remove_task_tags: ["taskId", "tagIds"],
  add_checklist_item: ["taskId", "title"], rename_checklist_item: ["taskId", "checklistItemId", "title"],
  set_checklist_item_completed: ["taskId", "checklistItemId", "completed"], remove_checklist_item: ["taskId", "checklistItemId"],
  set_task_reminder: ["taskId", "time"], restore_task: ["taskId"], cancel_task: ["taskId"],
  create_project: ["title"], update_project: ["projectId"], complete_project: ["projectId"],
  create_heading: ["projectId", "title"], rename_heading: ["projectId", "headingId", "title"],
  create_repeating_task: ["title", "recurrence"], update_repeating_task: ["templateId", "recurrence"],
  pause_repeating_task: ["templateId", "paused"], complete_repeating_occurrence: ["taskId", "templateId"],
};
export const ADVANCED_OPTIONAL_ARGUMENTS = Object.fromEntries(ADVANCED_WRITE_TOOL_NAMES.map(name => [name,
  Object.keys(fields[name]).filter(key => !ADVANCED_REQUIRED_ARGUMENTS[name].includes(key)),
])) as Record<AdvancedWriteToolName, string[]>;
export const ADVANCED_WRITE_TOOL_SCHEMAS = Object.fromEntries(ADVANCED_WRITE_TOOL_NAMES.map(name => [name, {
  type: "object", properties: { ...fields[name] },
  required: [...ADVANCED_REQUIRED_ARGUMENTS[name]], additionalProperties: false,
}])) as unknown as Record<AdvancedWriteToolName, JsonObject>;

export function isAdvancedWriteToolName(name: string): name is AdvancedWriteToolName {
  return (ADVANCED_WRITE_TOOL_NAMES as readonly string[]).includes(name);
}

export function specialAdvancedArgument(name: string, key: string, value: unknown): boolean | undefined {
  if (key === "title" && name === "update_project") return typeof value === "string" && value.length > 0;
  if (key === "recurrence" && (name === "create_repeating_task" || name === "update_repeating_task")) {
    try { buildRecurrenceRule(value); return true; } catch { return false; }
  }
  if (key === "paused" && name === "pause_repeating_task") return typeof value === "boolean";
  if (key === "deadline" && (name === "create_project" || name === "update_project")) return value === null || typeof value === "string";
  if (key === "time" && name === "set_task_reminder") return value === null || (typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value));
  if (key === "completed" && name === "set_checklist_item_completed") return typeof value === "boolean";
  if (key === "tagIds" && (name === "add_task_tags" || name === "remove_task_tags")) {
    return Array.isArray(value) && value.every(tag => typeof tag === "string" && tag.length > 0) && new Set(value).size === value.length;
  }
  return undefined;
}

export function validateAdvancedArgumentCombinations(name: string, args: JsonObject): string | null {
  if ((name === "create_project" || name === "update_project") && args.when === "inbox") return "Projects cannot be scheduled in Inbox.";
  if (name === "update_project" && !["title", "notes", "when", "deadline"].some(key => args[key] !== undefined)) return "update_project requires at least one changed field.";
  if (name === "set_task_reminder" && args.when !== undefined && (args.time === null || args.when === "anytime" || args.when === "someday" || args.when === "inbox")) return "Reminders require a When date; clearing a reminder must not change When.";
  if (name === "create_repeating_task" && args.areaId !== undefined && args.listId !== undefined) return "Repeating tasks require one Area or Project, not both.";
  return null;
}

type TargetRow = { id: string; tp: number | null; ss: string | null; tr: number; area_id: string | null; project_id: string | null; heading_id: string | null; payload_json: string; notes_text: string | null };
function readTask(sql: SqlStorage, id: string): TargetRow | undefined {
  return sql.exec<TargetRow>("SELECT id,tp,ss,tr,area_id,project_id,heading_id,payload_json,notes_text FROM tasks WHERE id=? AND deleted_at IS NULL LIMIT 1", id).toArray()[0];
}
function ordinary(row: TargetRow | undefined, type: number, statuses = [0], trashed = false): row is TargetRow {
  if (!row || row.tp === null || Number(row.tp) !== type || row.ss === null || !statuses.includes(Number(row.ss)) || row.tr !== Number(trashed)) return false;
  try {
    const p = JSON.parse(row.payload_json) as JsonObject;
    return p !== null && !Array.isArray(p) && typeof p === "object" && p.rr == null && p.rp == null && (p.rt == null || (Array.isArray(p.rt) && p.rt.length === 0));
  } catch { return false; }
}
function activeArea(sql: SqlStorage, id: string): boolean {
  return activeMetadata(sql, "areas", id);
}
function activeMetadata(sql: SqlStorage, table: "areas" | "tags", id: string): boolean {
  const row = sql.exec<{ payload_json: string }>(`SELECT payload_json FROM ${table} WHERE id=? AND deleted_at IS NULL LIMIT 1`, id).toArray()[0];
  if (!row) return false;
  try { const p: unknown = JSON.parse(row.payload_json); return p !== null && typeof p === "object" && !Array.isArray(p) && (p as JsonObject).tr !== true && (p as JsonObject).tr !== 1; }
  catch { return false; }
}
function activeProject(sql: SqlStorage, id: string): boolean {
  const project = readTask(sql, id);
  return ordinary(project, 1) && (project.area_id === null || activeArea(sql, project.area_id));
}

export function validateAdvancedTarget(sql: SqlStorage, name: AdvancedWriteToolName, args: JsonObject, timeZone?: string): { valid: true } | { valid: false; code: string; message: string } {
  const reject = (message: string, code = "write_scope_violation") => ({ valid: false as const, code, message });
  if (["create_repeating_task", "update_repeating_task", "pause_repeating_task", "complete_repeating_occurrence"].includes(name)) {
    try {
      const today = accountCivilDate(timeZone);
      if (name === "create_repeating_task") {
        if ((args.areaId !== undefined && !activeArea(sql, String(args.areaId))) || (args.listId !== undefined && !activeProject(sql, String(args.listId)))) return reject("Repeating task destination must be active.");
        buildRepeatingCreateFields(args.recurrence, today);
        return { valid: true };
      }
      const template = readTask(sql, String(args.templateId));
      if (!template || template.tp !== 0 || template.ss === null || Number(template.ss) !== 0 || template.tr !== 0) return reject("Template must be active.");
      const p = JSON.parse(template.payload_json) as JsonObject;
      const validation = validateRecurrenceRule(p.rr);
      if (!validation.valid || p.rp != null || (p.rt != null && (!Array.isArray(p.rt) || p.rt.length !== 0))) return reject("Repeating rule is unsupported.", "unsupported_recurrence_rule");
      if ((template.area_id !== null && !activeArea(sql, template.area_id)) || (template.project_id !== null && !activeProject(sql, template.project_id))) return reject("Template containers must be active.");
      if (name === "update_repeating_task") {
        const next = buildRecurrenceRule(args.recurrence);
        if (next.tp !== validation.rule.tp) return reject("Changing recurrence mode requires instance reconciliation.", "unsupported_recurrence_mode_change");
        buildRepeatingRuleUpdate(args.recurrence, today, recurrenceUpdateContext(sql, template));
      }
      if (name === "complete_repeating_occurrence") {
        const instance = readTask(sql, String(args.taskId));
        if (!instance || instance.tp !== 0 || instance.ss === null || Number(instance.ss) !== 0 || instance.tr !== 0) return reject("Occurrence must be active.");
        const child = JSON.parse(instance.payload_json) as JsonObject;
        if (child.rr != null || child.rp != null || !Array.isArray(child.rt) || child.rt.length !== 1 || child.rt[0] !== args.templateId) return reject("Occurrence must reference the exact template in its recurrence relationship.");
        if ((instance.area_id !== null && !activeArea(sql, instance.area_id)) || (instance.project_id !== null && !activeProject(sql, instance.project_id))) return reject("Occurrence containers must be active.");
        if (validation.rule.tp === 1) {
          const context = recurrenceUpdateContext(sql, template);
          if (context.activeOccurrenceCount !== 1 || p.acrd != null) return reject("After-completion completion requires one exact active occurrence and a cleared previous completion date.", "ambiguous_after_completion_state");
          buildAfterCompletionFields(p, today);
        }
      }
      return { valid: true };
    } catch (error) {
      return reject(error instanceof RecurrenceContractError ? error.code : "Repeating write requires a valid account time zone and mirror payload.", error instanceof RecurrenceContractError ? error.code : "write_recurrence_invalid");
    }
  }
  if (name === "create_project") {
    return args.areaId === undefined || activeArea(sql, String(args.areaId)) ? { valid: true } : reject("Project destination requires an active Area.");
  }
  if (["update_project", "complete_project", "create_heading", "rename_heading"].includes(name)) {
    if (!activeProject(sql, String(args.projectId))) return reject("Project must be an active ordinary Project.");
    // A task filed under a heading can have no direct project link, so count
    // those too; reads use the same membership rule.
    if (name === "complete_project" && sql.exec(
      `SELECT id FROM tasks WHERE project_id=? AND tp=0 AND (ss IS NULL OR CAST(ss AS INTEGER) NOT IN (2,3)) AND tr=0 AND deleted_at IS NULL
        UNION ALL
        SELECT child.id FROM tasks heading JOIN tasks child ON child.heading_id=heading.id
          WHERE heading.project_id=? AND heading.tp=2 AND heading.tr=0 AND heading.deleted_at IS NULL
            AND child.tp=0 AND (child.ss IS NULL OR CAST(child.ss AS INTEGER) NOT IN (2,3)) AND child.tr=0 AND child.deleted_at IS NULL
        LIMIT 1`, String(args.projectId), String(args.projectId),
    ).toArray().length > 0) return reject("Complete the Project's active tasks first; project completion does not cascade through children.");
    if (name === "rename_heading") {
      const heading = readTask(sql, String(args.headingId));
      if (!ordinary(heading, 2) || heading.project_id !== args.projectId) return reject("Heading must belong to the exact active Project.");
    }
    return { valid: true };
  }
  const task = readTask(sql, String(args.taskId));
  const statuses = name === "restore_task" ? [0, 3] : [0];
  if (!ordinary(task, 0, statuses, name === "restore_task")) return reject("Task must be ordinary and in the status required by this tool.");
  if ((task.area_id !== null && !activeArea(sql, task.area_id)) || (task.project_id !== null && !activeProject(sql, task.project_id))) return reject("Task containers must be active.");
  if (task.heading_id !== null) {
    const heading = readTask(sql, task.heading_id);
    if (!ordinary(heading, 2) || task.project_id === null || heading.project_id !== task.project_id) return reject("The task heading must belong to its exact active Project.");
  }
  if (["add_task_tags", "remove_task_tags"].includes(name)) {
    for (const tag of args.tagIds as string[]) if (!activeMetadata(sql, "tags", tag)) return reject("Tags must be exact active IDs.");
    try {
      const existing = (JSON.parse(task.payload_json) as JsonObject).tg;
      if (existing !== undefined && (!Array.isArray(existing) || existing.some(tag => typeof tag !== "string"))) return reject("Existing tag payload is invalid.");
    } catch { return reject("Existing tag payload is invalid."); }
  }
  if (name === "add_checklist_item") {
    const position = sql.exec<{ position: number | null }>("SELECT MAX(position) AS position FROM checklist_items WHERE task_id=? AND deleted_at IS NULL", String(args.taskId)).toArray()[0]?.position;
    if (position != null && (!Number.isFinite(position) || position + 1 <= position)) return reject("Existing checklist ordering is invalid.");
  }
  if (name === "set_task_reminder" && args.time !== null && args.when === undefined) {
    const p = JSON.parse(task.payload_json) as JsonObject;
    if (![p.sr, p.tir].some(value => typeof value === "number" && Number.isFinite(value) && value > 0)) return reject("A reminder needs an existing When date or an explicit when argument.", "write_reminder_date_missing");
  }
  if (name !== "add_checklist_item" && name.includes("checklist_item")) {
    const item = sql.exec<{ task_id: string; status: number | null; payload_json: string }>("SELECT task_id,status,payload_json FROM checklist_items WHERE id=? AND deleted_at IS NULL LIMIT 1", String(args.checklistItemId)).toArray()[0];
    if (!item || item.task_id !== args.taskId || item.status === null || ![0, 3].includes(Number(item.status))) return reject("Checklist item must belong to the exact task.");
    try {
      const p = JSON.parse(item.payload_json) as JsonObject;
      if (!Array.isArray(p.ts) || p.ts.length !== 1 || p.ts[0] !== args.taskId) return reject("Checklist parent relationship is invalid.");
    } catch { return reject("Checklist payload is invalid."); }
  }
  return { valid: true };
}

function accountCivilDate(timeZone: string | undefined): string {
  if (timeZone === undefined) throw new Error("Time zone missing");
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const values = new Map(parts.map(part => [part.type, part.value]));
  return `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
}

function recurrenceUpdateContext(sql: SqlStorage, template: TargetRow): RecurrenceUpdateContext {
  const children = sql.exec<{ payload_json: string }>(
    `SELECT payload_json FROM tasks INDEXED BY idx_tasks_active_recurrence_parent WHERE tp=0 AND CAST(ss AS INTEGER)=0 AND tr=0 AND deleted_at IS NULL
      AND json_extract(payload_json,'$.rt[0]')=?
      UNION ALL
      SELECT payload_json FROM tasks INDEXED BY idx_tasks_active_recurrence_unusual WHERE tp=0 AND CAST(ss AS INTEGER)=0 AND tr=0 AND deleted_at IS NULL
        AND (json_array_length(payload_json,'$.rt')>1 OR COALESCE(json_type(payload_json,'$.rt'),'null') NOT IN ('array','null'))
        AND EXISTS (SELECT 1 FROM json_each(tasks.payload_json,'$.rt') WHERE value=?)`, template.id, template.id,
  ).toArray();
  for (const child of children) {
    const p = JSON.parse(child.payload_json) as JsonObject;
    if (p.rr != null || p.rp != null || !Array.isArray(p.rt) || p.rt.length !== 1 || p.rt[0] !== template.id) {
      throw new RecurrenceContractError("ambiguous_repeating_instance_relationship");
    }
  }
  return { template: JSON.parse(template.payload_json) as JsonObject, activeOccurrenceCount: children.length };
}

export type AdvancedCommitBody = Record<string, { t: 0 | 1 | 2; e: "Task6" | "ChecklistItem3"; p: JsonObject }>;
export interface AdvancedBuilderHelpers {
  newId(): string;
  note(text: string): JsonObject;
  createTask(args: JsonObject, timeZone?: string): JsonObject;
  schedule(when: string, timeZone?: string): JsonObject;
  timeZone?: string;
}

export function buildAdvancedCommit(sql: SqlStorage, name: AdvancedWriteToolName, args: JsonObject, helpers: AdvancedBuilderHelpers): AdvancedCommitBody {
  const now = Math.floor(Date.now() / 1000);
  const update = (id: string, fields: JsonObject): AdvancedCommitBody => ({ [id]: { t: 1, e: "Task6", p: { md: now, ...fields } } });
  if (name === "create_repeating_task") {
    const id = helpers.newId();
    const p = helpers.createTask({ ...args, when: "someday" }, helpers.timeZone);
    Object.assign(p, buildRepeatingCreateFields(args.recurrence, accountCivilDate(helpers.timeZone)));
    const body: AdvancedCommitBody = { [id]: { t: 0, e: "Task6", p } };
    const rr = p.rr as Record<string, unknown>;
    if (rr.tp === 1) {
      // Native after-completion creation reserves its first occurrence in the
      // same commit. Things generates later occurrences after completion.
      const initialId = helpers.newId();
      const date = new Date(Number(rr.ia) * 1000).toISOString().slice(0, 10);
      const first = helpers.createTask({ ...args, when: date }, helpers.timeZone);
      Object.assign(first, buildRepeatingFirstOccurrenceFields(args.recurrence, id));
      body[initialId] = { t: 0, e: "Task6", p: first };
    }
    return body;
  }
  if (name === "update_repeating_task") return update(String(args.templateId), buildRepeatingRuleUpdate(args.recurrence, accountCivilDate(helpers.timeZone), recurrenceUpdateContext(sql, readTask(sql, String(args.templateId))!)));
  if (name === "pause_repeating_task") return update(String(args.templateId), buildRepeatingPauseFields(args.paused));
  if (name === "complete_repeating_occurrence") {
    const template = JSON.parse(readTask(sql, String(args.templateId))!.payload_json) as JsonObject;
    const body = update(String(args.taskId), { ss: 3, sp: now });
    if ((template.rr as JsonObject).tp === 1) Object.assign(body, update(String(args.templateId), buildAfterCompletionFields(template, accountCivilDate(helpers.timeZone))));
    return body;
  }
  if (name === "create_project" || name === "create_heading") {
    const generated = helpers.newId();
    const p = helpers.createTask(name === "create_project" ? { ...args, when: args.when ?? "anytime" } : { title: args.title, listId: args.projectId, when: "anytime" }, helpers.timeZone);
    p.tp = name === "create_project" ? 1 : 2;
    return { [generated]: { t: 0, e: "Task6", p } };
  }
  if (name === "update_project") {
    const fields: JsonObject = {};
    if (args.title !== undefined) fields.tt = args.title;
    if (args.notes !== undefined) fields.nt = helpers.note(String(args.notes));
    if (args.when !== undefined) Object.assign(fields, helpers.schedule(String(args.when), helpers.timeZone));
    if (args.deadline !== undefined) fields.dd = args.deadline === null ? null : Date.parse(String(args.deadline) + "T00:00:00Z") / 1000;
    return update(String(args.projectId), fields);
  }
  if (name === "complete_project") return update(String(args.projectId), { ss: 3, sp: now });
  if (name === "rename_heading") return update(String(args.headingId), { tt: args.title });
  const taskId = String(args.taskId);
  const task = readTask(sql, taskId)!;
  const p = JSON.parse(task.payload_json) as JsonObject;
  switch (name) {
    case "add_task_tags": return update(taskId, { tg: [...new Set([...(p.tg as string[] | undefined ?? []), ...(args.tagIds as string[])])] });
    case "remove_task_tags": return update(taskId, { tg: (p.tg as string[] | undefined ?? []).filter(tag => !(args.tagIds as string[]).includes(tag)) });
    case "restore_task": return update(taskId, { tr: false });
    case "cancel_task": return update(taskId, { ss: 2, sp: now });
    case "set_task_reminder": {
      if (args.time === null) return update(taskId, { ato: null });
      const [hour, minute] = String(args.time).split(":").map(Number);
      return update(taskId, { ...(args.when === undefined ? {} : helpers.schedule(String(args.when), helpers.timeZone)), ato: hour! * 3600 + minute! * 60 });
    }
    case "add_checklist_item": {
      const itemId = helpers.newId();
      const position = sql.exec<{ position: number | null }>("SELECT MAX(position) AS position FROM checklist_items WHERE task_id=? AND deleted_at IS NULL", taskId).toArray()[0]?.position ?? 0;
      return { [itemId]: { t: 0, e: "ChecklistItem3", p: { cd: now, ix: position + 1, lt: false, md: null, sp: null, ss: 0, ts: [taskId], tt: args.title, xx: { sn: {}, _t: "oo" } } } };
    }
    case "rename_checklist_item":
      return { [String(args.checklistItemId)]: { t: 1, e: "ChecklistItem3", p: { md: now, tt: args.title } } };
    case "set_checklist_item_completed":
      return { [String(args.checklistItemId)]: { t: 1, e: "ChecklistItem3", p: { md: now, ss: args.completed ? 3 : 0, sp: args.completed ? now : null } } };
    case "remove_checklist_item":
      return { [String(args.checklistItemId)]: { t: 2, e: "ChecklistItem3", p: {} } };
    default: throw new Error("Unknown advanced write tool");
  }
}
