import { latchWriteCompatibilityBlock, readWriteCompatibilityBlock, WRITE_COMPATIBILITY_ERROR, WRITE_COMPATIBILITY_MESSAGE } from "../sync/compatibility";
import { createThingsClient, ThingsClientError } from "../things/client";
import { decodeThingsNote } from "../things/notes";
import { encodeBase58 } from "../things/identifiers";
import {
  ADVANCED_WRITE_TOOL_NAMES, ADVANCED_WRITE_TOOL_SCHEMAS, ADVANCED_REQUIRED_ARGUMENTS, ADVANCED_OPTIONAL_ARGUMENTS,
  isAdvancedWriteToolName, specialAdvancedArgument, validateAdvancedArgumentCombinations,
  validateAdvancedTarget, buildAdvancedCommit, type AdvancedWriteToolName,
} from "./advanced-write";

export type WriteToolName =
  | "create_task"
  | "update_task_notes"
  | "schedule_task"
  | "move_to_today"
  | "complete_task"
  | "rename_task"
  | "set_task_deadline"
  | "set_task_tags"
  | "move_task"
  | "reopen_task"
  | "trash_task"
  | BatchToolName
  | AdvancedWriteToolName;

export const BATCH_TOOL_NAMES = ["batch_move", "batch_complete", "batch_schedule", "batch_trash"] as const;
export type BatchToolName = typeof BATCH_TOOL_NAMES[number];
export const BATCH_MAX_ITEMS = 50;

export function isBatchToolName(name: string): name is BatchToolName {
  return (BATCH_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * The single-task write each batch item corresponds to. A batch is validated
 * item by item with these, then sent to Things as one commit under the
 * batch's own commandId, so the items carry no command IDs of their own.
 */
export function batchItems(request: WriteToolRequest): WriteToolRequest[] {
  const underlying: Record<BatchToolName, WriteToolName> = {
    batch_move: "move_task", batch_complete: "complete_task",
    batch_schedule: "schedule_task", batch_trash: "trash_task",
  };
  return (request.arguments.taskIds as string[]).map((taskId) => {
    const args: JsonObject = { taskId };
    if (request.name === "batch_move") {
      args.destination = request.arguments.destination;
      if (request.arguments.areaId !== undefined) args.areaId = request.arguments.areaId;
      if (request.arguments.listId !== undefined) args.listId = request.arguments.listId;
      if (request.arguments.headingId !== undefined) args.headingId = request.arguments.headingId;
    } else if (request.name === "batch_schedule") {
      args.when = request.arguments.when;
    }
    return { name: underlying[request.name as BatchToolName], arguments: args, safety: request.safety };
  });
}

export interface WriteGuardConfig {
  enabled: boolean;
  dryRun: boolean;
  timeZone?: string;
}

export interface WriteToolRequest {
  name: WriteToolName;
  arguments: JsonObject;
  safety: WriteSafetyScope;
}

export interface WriteSafetyScope {
  timeZone?: string;
}

export interface WriteAncestorIndex {
  historyKeyId: string | null;
  serverIndex: number;
  serverHead: number | null;
}

export interface ConflictRetryPolicy {
  maxAttempts: number;
  retryOn: "never";
  resyncBeforeRetry: boolean;
}

export interface PostWriteResyncContract {
  required: boolean;
  trigger: "write_success";
  minServerIndex: number | null;
}

export interface CommitPayloadDraft {
  format: "things-history-commit";
  toolName: WriteToolName;
  ancestor: WriteAncestorIndex;
  operations: DraftOperation[];
  body: ThingsCommitBody;
}

export interface WriteCommandDraft {
  dryRun: boolean;
  payload: CommitPayloadDraft;
  conflictRetry: ConflictRetryPolicy;
  postWriteResync: PostWriteResyncContract;
  audit: {
    redactedArgumentKeys: string[];
    operationCount: number;
  };
}

type JsonObject = Record<string, unknown>;
type SqlStorage = DurableObjectStorage["sql"];
type ThingsCommitBody = Record<string, ThingsCommitEnvelope>;

interface ThingsCommitEnvelope {
  t: 0 | 1 | 2;
  e: "Task6" | "ChecklistItem3";
  p: JsonObject;
}

interface LiveWriteEnv {
  THINGS_BASE_URL?: string;
  THINGS_EMAIL?: string;
  THINGS_PASSWORD?: string;
}

interface DraftOperation {
  type: WriteToolName;
  targetId?: string;
  fields: string[];
}

export const WRITE_TOOL_SCHEMAS: Record<WriteToolName, JsonObject> = {
  ...ADVANCED_WRITE_TOOL_SCHEMAS,
  create_task: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1 },
      notes: { type: "string" },
      listId: { type: "string" },
      areaId: { type: "string" },
      when: { type: "string", description: "YYYY-MM-DD, today, tonight, anytime, someday, or inbox. Anytime clears the When date/Today placement and preserves the deadline." },
      deadline: { type: "string" },
    },
    required: ["title"],
    additionalProperties: false,
  },
  update_task_notes: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 },
      notes: { type: "string" },
      mode: { type: "string", enum: ["replace", "append", "prepend"], description: "replace (default) overwrites the note; append/prepend add to the note as last synced from Things. Include a leading/trailing newline in notes if you want a separating line." },
    },
    required: ["taskId", "notes"],
    additionalProperties: false,
  },
  schedule_task: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 },
      when: { type: "string", minLength: 1, description: "YYYY-MM-DD, today, tonight, anytime, someday, or inbox. Anytime clears the When date/Today placement and preserves the deadline. inbox also clears Area, Project and heading membership." },
    },
    required: ["taskId", "when"],
    additionalProperties: false,
  },
  move_to_today: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 },
    },
    required: ["taskId"],
    additionalProperties: false,
  },
  complete_task: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 },
    },
    required: ["taskId"],
    additionalProperties: false,
  },
  rename_task: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 }, title: { type: "string", minLength: 1 },
    },
    required: ["taskId", "title"], additionalProperties: false,
  },
  set_task_deadline: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 }, deadline: { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear the deadline." },
    },
    required: ["taskId", "deadline"], additionalProperties: false,
  },
  set_task_tags: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 }, tagIds: { type: "array", items: { type: "string", minLength: 1 }, uniqueItems: true, description: "Exact active tag IDs. Replaces direct tags; an empty array clears them." },
    },
    required: ["taskId", "tagIds"], additionalProperties: false,
  },
  move_task: {
    type: "object",
    properties: {
      taskId: { type: "string", minLength: 1 }, destination: { type: "string", enum: ["inbox", "area", "project"] },
      areaId: { type: "string", minLength: 1 }, listId: { type: "string", minLength: 1 }, headingId: { type: "string", minLength: 1 },
    },
    required: ["taskId", "destination"], additionalProperties: false,
  },
  reopen_task: {
    type: "object", properties: { taskId: { type: "string", minLength: 1 } },
    required: ["taskId"], additionalProperties: false,
  },
  trash_task: {
    type: "object", properties: { taskId: { type: "string", minLength: 1 } },
    required: ["taskId"], additionalProperties: false,
  },
  batch_move: {
    type: "object",
    properties: {
      taskIds: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 50, uniqueItems: true, description: "1–50 exact task IDs to move together." },
      destination: { type: "string", enum: ["inbox", "area", "project"] },
      areaId: { type: "string", minLength: 1 }, listId: { type: "string", minLength: 1 }, headingId: { type: "string", minLength: 1 },
    },
    required: ["taskIds", "destination"], additionalProperties: false,
  },
  batch_complete: {
    type: "object",
    properties: { taskIds: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 50, uniqueItems: true, description: "1–50 exact task IDs to complete together." } },
    required: ["taskIds"], additionalProperties: false,
  },
  batch_schedule: {
    type: "object",
    properties: {
      taskIds: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 50, uniqueItems: true, description: "1–50 exact task IDs to schedule together." },
      when: { type: "string", description: "YYYY-MM-DD, today, tonight, anytime, someday, or inbox; applied to every listed task." },
    },
    required: ["taskIds", "when"], additionalProperties: false,
  },
  batch_trash: {
    type: "object",
    properties: {
      taskIds: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 50, uniqueItems: true, description: "1–50 exact task IDs to trash together." },
      confirm: { type: "boolean", description: "Must be true. Bulk trash is the one batch that needs confirmation, though Things Trash is recoverable." },
    },
    required: ["taskIds", "confirm"], additionalProperties: false,
  },
};

const REQUIRED_ARGUMENTS: Record<WriteToolName, string[]> = {
  ...Object.fromEntries(ADVANCED_WRITE_TOOL_NAMES.map(name => [name, [...ADVANCED_REQUIRED_ARGUMENTS[name]]])) as Record<AdvancedWriteToolName, string[]>,
  create_task: ["title"],
  update_task_notes: ["taskId", "notes"],
  schedule_task: ["taskId", "when"],
  move_to_today: ["taskId"],
  complete_task: ["taskId"],
  rename_task: ["taskId", "title"],
  set_task_deadline: ["taskId", "deadline"],
  set_task_tags: ["taskId", "tagIds"],
  move_task: ["taskId", "destination"],
  reopen_task: ["taskId"],
  trash_task: ["taskId"],
  batch_move: ["taskIds", "destination"],
  batch_complete: ["taskIds"],
  batch_schedule: ["taskIds", "when"],
  batch_trash: ["taskIds", "confirm"],
};

const OPTIONAL_ARGUMENTS: Record<WriteToolName, string[]> = {
  ...Object.fromEntries(ADVANCED_WRITE_TOOL_NAMES.map(name => [name, [...ADVANCED_OPTIONAL_ARGUMENTS[name]]])) as Record<AdvancedWriteToolName, string[]>,
  create_task: ["notes", "listId", "areaId", "when", "deadline"],
  update_task_notes: ["mode"],
  schedule_task: [],
  move_to_today: [],
  complete_task: [],
  rename_task: [],
  set_task_deadline: [],
  set_task_tags: [],
  move_task: ["areaId", "listId", "headingId"],
  reopen_task: [],
  trash_task: [],
  batch_move: ["areaId", "listId", "headingId"],
  batch_complete: [],
  batch_schedule: [],
  batch_trash: [],
};

// Every live write accepts an optional commandId for idempotent replay.
for (const name of Object.keys(WRITE_TOOL_SCHEMAS) as WriteToolName[]) {
  (WRITE_TOOL_SCHEMAS[name].properties as JsonObject).commandId = {
    type: "string", minLength: 1, maxLength: 128,
    description: "Unique identifier for a live write. Reuse it unchanged when retrying the same command.",
  };
  OPTIONAL_ARGUMENTS[name].push("commandId");
}

export function writeGuardConfig(env: {
  ENABLE_WRITE_TOOLS?: string;
  THINGS_TIMEZONE?: string;
  WRITE_DRY_RUN?: string;
}): WriteGuardConfig {
  const config: WriteGuardConfig = {
    enabled: env.ENABLE_WRITE_TOOLS === "true",
    dryRun: env.WRITE_DRY_RUN !== "false",
  };
  if (env.THINGS_TIMEZONE !== undefined) {
    config.timeZone = env.THINGS_TIMEZONE;
  }
  return config;
}

function validateBatchArguments(
  toolName: BatchToolName,
  args: JsonObject,
): { valid: true; arguments: JsonObject } | { valid: false; message: string } {
  const allowed = new Set([...REQUIRED_ARGUMENTS[toolName], ...OPTIONAL_ARGUMENTS[toolName]]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return { valid: false, message: `${toolName} received an unknown argument.` };
  }
  const taskIds = args.taskIds;
  if (!Array.isArray(taskIds) || taskIds.length < 1 || taskIds.length > BATCH_MAX_ITEMS ||
    taskIds.some((id) => typeof id !== "string" || id.length === 0) || new Set(taskIds).size !== taskIds.length) {
    return { valid: false, message: `${toolName} requires 1–${BATCH_MAX_ITEMS} unique task IDs.` };
  }
  if (args.commandId !== undefined && !isCommandId(args.commandId)) {
    return { valid: false, message: "commandId must be 1–128 ASCII letters, digits, dots, underscores, or hyphens." };
  }
  if (toolName === "batch_move" && !isValidMoveDestination(args)) {
    return { valid: false, message: "batch_move requires destination inbox with no IDs, area with only areaId, or project with only listId and optional headingId." };
  }
  if (toolName === "batch_schedule" && !(typeof args.when === "string" && isSupportedWhen(args.when))) {
    return { valid: false, message: "batch_schedule requires a valid when value." };
  }
  if (toolName === "batch_trash" && args.confirm !== true) {
    return { valid: false, message: "batch_trash requires confirm: true." };
  }
  return { valid: true, arguments: args };
}

export function validateWriteToolArguments(
  toolName: WriteToolName,
  args: unknown,
): { valid: true; arguments: JsonObject } | { valid: false; message: string } {
  const toolArguments = args === undefined ? {} : args;
  if (!isObject(toolArguments)) {
    return { valid: false, message: "Tool arguments must be an object." };
  }

  if (isBatchToolName(toolName)) return validateBatchArguments(toolName, toolArguments);

  const allowed = new Set([
    ...REQUIRED_ARGUMENTS[toolName],
    ...OPTIONAL_ARGUMENTS[toolName],
  ]);
  for (const key of Object.keys(toolArguments)) {
    if (!allowed.has(key)) {
      return { valid: false, message: `${toolName} received an unknown argument.` };
    }
  }

  for (const key of REQUIRED_ARGUMENTS[toolName]) {
    const special = specialAdvancedArgument(toolName, key, toolArguments[key]);
    if (special !== undefined) {
      if (!special) return { valid: false, message: `${toolName} requires a valid ${key}.` };
      continue;
    }
    if (toolName === "set_task_deadline" && key === "deadline" && toolArguments[key] === null) continue;
    if (toolName === "set_task_tags" && key === "tagIds") {
      const tags = toolArguments[key];
      if (!Array.isArray(tags) || tags.some(tag => typeof tag !== "string" || tag.length === 0) || new Set(tags).size !== tags.length) {
        return { valid: false, message: "set_task_tags requires an array of unique nonempty exact tag IDs." };
      }
      continue;
    }
    if (
      typeof toolArguments[key] !== "string" ||
      (key !== "notes" && toolArguments[key].length === 0)
    ) {
      return { valid: false, message: `${toolName} requires ${key}.` };
    }
  }

  for (const key of OPTIONAL_ARGUMENTS[toolName]) {
    if (toolArguments[key] === undefined) continue;
    const special = specialAdvancedArgument(toolName, key, toolArguments[key]);
    if (special !== undefined) {
      if (!special) return { valid: false, message: `${toolName} requires a valid ${key}.` };
      continue;
    }
    if (toolArguments[key] !== undefined && typeof toolArguments[key] !== "string") {
      return { valid: false, message: `${toolName} requires ${key} to be a string.` };
    }
  }
  if (toolArguments.commandId !== undefined && !isCommandId(toolArguments.commandId)) {
    return { valid: false, message: "commandId must be 1–128 ASCII letters, digits, dots, underscores, or hyphens." };
  }

  if (toolName === "update_task_notes" && toolArguments.mode !== undefined &&
    !["replace", "append", "prepend"].includes(toolArguments.mode as string)) {
    return { valid: false, message: "update_task_notes mode must be replace, append, or prepend." };
  }

  if (typeof toolArguments.when === "string" && !isSupportedWhen(toolArguments.when)) {
    return { valid: false, message: `${toolName} requires a valid when value.` };
  }
  if (typeof toolArguments.deadline === "string" && !isDateKey(toolArguments.deadline)) {
    return { valid: false, message: `${toolName} requires a valid deadline date.` };
  }
  if (toolName === "move_task" && !isValidMoveDestination(toolArguments)) {
    return { valid: false, message: "move_task requires destination inbox with no IDs, area with only areaId, or project with only listId." };
  }
  const advancedCombination = validateAdvancedArgumentCombinations(toolName, toolArguments);
  if (advancedCombination !== null) return { valid: false, message: advancedCombination };

  return { valid: true, arguments: toolArguments };
}

export function validateWriteSafety(
  toolName: WriteToolName,
  args: JsonObject,
  guard: WriteGuardConfig,
):
  | { valid: true; safety: WriteSafetyScope; arguments: JsonObject }
  | { valid: false; code: string; message: string } {
  if (!guard.dryRun && !isCommandId(args.commandId)) {
    return { valid: false, code: "write_command_id_missing", message: "Live writes require a unique commandId; reuse it unchanged on retries." };
  }

  if (
    toolName === "move_to_today" ||
    ((toolName === "create_task" || toolName === "schedule_task" || toolName === "batch_schedule" || toolName === "create_project" || toolName === "update_project" || toolName === "set_task_reminder") &&
      (args.when === "today" || args.when === "tonight")) ||
    ["create_repeating_task", "update_repeating_task", "pause_repeating_task", "complete_repeating_occurrence"].includes(toolName)
  ) {
    if (!guard.timeZone || !isValidTimeZone(guard.timeZone)) {
      return {
        valid: false,
        code: "write_time_zone_missing",
        message: "Relative scheduling requires a valid THINGS_TIMEZONE.",
      };
    }
  }

  const safety: WriteSafetyScope = {};
  if (guard.timeZone !== undefined) {
    safety.timeZone = guard.timeZone;
  }

  return { valid: true, arguments: args, safety };
}

export function runDryRunWriteTool(
  sql: SqlStorage,
  request: WriteToolRequest,
): JsonObject {
  const targetValidation = validateTargetScope(sql, request);
  if (!targetValidation.valid) {
    return {
      isError: true,
      error: {
        code: targetValidation.code,
        message: targetValidation.message,
      },
      ...(targetValidation.rejected === undefined ? {} : { rejected: targetValidation.rejected }),
    };
  }

  const command = buildWriteCommand(
    request.name, request.arguments, readAncestor(sql), true, request.safety.timeZone, sql,
  );
  recordWriteAudit(sql, request.name, command, "dry_run", "prepared");

  return {
    status: "dry_run",
    committed: false,
    command,
  };
}

/** Return cached command state or an uncertainty guard without any cloud calls. */
export async function replayKnownLiveCommand(
  sql: SqlStorage,
  request: WriteToolRequest,
): Promise<JsonObject | null> {
  if (!isCommandId(request.arguments.commandId)) return null;
  const existing = findLiveCommand(sql, request.arguments.commandId);
  if (existing !== undefined) {
    return replayLiveCommand(existing, await requestFingerprint(request), readWriteRetryAt(sql));
  }
  const unresolved = sql.exec<{ id: string; target_task_id: string | null; tool_name: string; expected_fields_json: string | null }>(
    "SELECT id, target_task_id, tool_name, expected_fields_json FROM operation_log WHERE mode = 'live' AND status IN ('pending', 'outcome_unknown') LIMIT 1",
  ).toArray()[0];
  if (unresolved !== undefined) {
    const retryAt = readWriteRetryAt(sql);
    return {
      ...writeError("write_uncertainty_unresolved", "An earlier write is pending or uncertain. Inspect its exact task ID and reconcile its audit before preparing a new commandId."),
      outcomeUnknown: true, taskId: unresolved.target_task_id ?? unresolved.id,
      ...auditEntityMetadata(unresolved),
      ...(retryAt === undefined ? {} : { retryAt }),
    };
  }
  return null;
}

export async function runLiveWriteTool(
  sql: SqlStorage,
  request: WriteToolRequest,
  env: LiveWriteEnv,
): Promise<JsonObject> {
  const commandId = request.arguments.commandId;
  if (!isCommandId(commandId)) {
    return writeError("write_command_id_missing", "Live writes require a unique commandId; reuse it unchanged on retries.");
  }
  // Replays must work after completion changes the target's active state, and
  // after a write fills the lifetime budget. They never issue another POST.
  const replay = await replayKnownLiveCommand(sql, request);
  if (replay !== null) return replay;
  if (readWriteCompatibilityBlock(sql) !== null) {
    return writeError(WRITE_COMPATIBILITY_ERROR, WRITE_COMPATIBILITY_MESSAGE);
  }
  const fingerprint = await requestFingerprint(request);
  if (!env.THINGS_EMAIL || !env.THINGS_PASSWORD) {
    return writeError("things_credentials_missing", "Things Cloud credentials are required for live writes.");
  }
  const targetValidation = validateTargetScope(sql, request);
  if (!targetValidation.valid) {
    return {
      ...writeError(targetValidation.code, targetValidation.message),
      ...(targetValidation.rejected === undefined ? {} : { rejected: targetValidation.rejected }),
    };
  }
  const ancestor = readAncestor(sql);
  if (ancestor.historyKeyId === null) {
    return writeError("write_history_missing", "Live writes require a selected Things history in the local mirror.");
  }
  if (ancestor.serverHead === null || ancestor.serverIndex !== ancestor.serverHead) {
    return writeError("write_mirror_incomplete", "Live writes require a mirror synced through the current head.");
  }
  const client = createThingsClient(env.THINGS_EMAIL, env.THINGS_PASSWORD, {
    ...(env.THINGS_BASE_URL ? { baseUrl: env.THINGS_BASE_URL } : {}),
  });
  let remoteHead;
  try {
    remoteHead = await client.getHistoryMeta(ancestor.historyKeyId);
  } catch (error) {
    if (error instanceof ThingsClientError && error.code === "unsupported_history_schema") {
      latchWriteCompatibilityBlock(sql, "unsupported_history_schema");
      return writeError(WRITE_COMPATIBILITY_ERROR, WRITE_COMPATIBILITY_MESSAGE);
    }
    throw error;
  }
  if (remoteHead.latestServerIndex !== ancestor.serverIndex) {
    return writeError("write_head_changed", "Things changed since the local mirror synced; retry after syncing.");
  }
  const command = buildWriteCommand(request.name, request.arguments, ancestor, false, request.safety.timeZone, sql);
  const taskId = isAdvancedWriteToolName(request.name) && typeof request.arguments.taskId === "string"
    ? request.arguments.taskId : Object.keys(command.payload.body)[0];
  if (taskId === undefined) throw new Error("Write command did not contain a task ID");
  for (const [id, entity] of Object.entries(command.payload.body)) {
    if (entity.t !== 0) continue;
    if (sql.exec("SELECT id FROM tasks WHERE id=? UNION ALL SELECT id FROM checklist_items WHERE id=? LIMIT 1", id, id).toArray().length > 0) {
      return writeError("write_id_collision", "Generated entity ID already exists.");
    }
  }
  const auditId = request.name === "create_task" ? taskId : crypto.randomUUID();
  const expectedFields = await expectedWriteFieldHashes(command);
  // Re-check after async preflight and hashing, before reserving/dispatching
  // the single upstream POST. The account DO serializes sync and writes.
  if (readWriteCompatibilityBlock(sql) !== null) {
    return writeError(WRITE_COMPATIBILITY_ERROR, WRITE_COMPATIBILITY_MESSAGE);
  }
  try {
    recordWriteAudit(sql, request.name, command, "live", "pending", auditId, {
      commandId, fingerprint, taskId, expectedFields,
    });
  } catch {
    const reserved = findLiveCommand(sql, commandId);
    if (reserved !== undefined) return replayLiveCommand(reserved, fingerprint, readWriteRetryAt(sql));
    return writeError("write_audit_unavailable", "The command could not be durably reserved; nothing was sent to Things.");
  }
  let commit: { serverHeadIndex: number };
  try {
    commit = await client.commitHistory(ancestor.historyKeyId, ancestor.serverIndex, command.payload.body);
  } catch (error) {
    if (error instanceof ThingsClientError && error.code === "unsupported_history_schema") {
      latchWriteCompatibilityBlock(sql, "unsupported_history_schema");
    }
    // A pending reservation is also an uncertainty marker if this update fails.
    // Never retry an uncertain POST, even if the error looked like a timeout.
    let auditWarning: string | undefined;
    try { updateWriteAudit(sql, auditId, "outcome_unknown"); }
    catch { auditWarning = "The pending reservation was preserved; audit status could not be updated."; }
    return {
      ...writeError("write_outcome_unknown", `Commit outcome is unknown for task ${taskId}; sync and inspect it before continuing.`),
      status: "outcome_unknown", committed: false, outcomeUnknown: true, commandId, taskId,
      ...commandEntityMetadata(command),
      ...(error instanceof ThingsClientError && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
      ...(auditWarning === undefined ? {} : { auditWarning }),
    };
  }
  let auditWarning: string | undefined;
  try {
    updateWriteAudit(sql, auditId, "committed", commit.serverHeadIndex);
    savePostCommitHead(sql, ancestor.historyKeyId, commit.serverHeadIndex);
  } catch {
    auditWarning = "Things accepted the write, but local audit or head bookkeeping failed; sync and inspect the exact task ID.";
  }
  return {
    status: "committed", committed: true, commandId, taskId, command,
    ...commandEntityMetadata(command),
    postWriteResync: { ...command.postWriteResync, minServerIndex: commit.serverHeadIndex },
    serverHeadIndex: commit.serverHeadIndex,
    ...(auditWarning === undefined ? {} : { auditWarning }),
  };
}

type LiveCommandRow = {
  id: string;
  tool_name: string;
  status: string;
  command_id: string;
  request_fingerprint: string;
  target_task_id: string;
  ancestor_history_key_id: string | null;
  commit_server_head: number | null;
  expected_fields_json: string | null;
};

function findLiveCommand(sql: SqlStorage, commandId: string): LiveCommandRow | undefined {
  return sql.exec<LiveCommandRow>(
    `SELECT id, tool_name, status, command_id, request_fingerprint, target_task_id,
      ancestor_history_key_id, commit_server_head, expected_fields_json
      FROM operation_log WHERE mode = 'live' AND command_id = ? LIMIT 1`, commandId,
  ).toArray()[0];
}

function replayLiveCommand(row: LiveCommandRow, fingerprint: string, retryAt?: number): JsonObject {
  if (row.request_fingerprint !== fingerprint) {
    return writeError("write_command_id_conflict", "This commandId was already used with different arguments or scope.");
  }
  if ((row.status === "committed" || row.status === "verified") && row.commit_server_head !== null) {
    return {
      status: "committed", committed: true, commandId: row.command_id, taskId: row.target_task_id,
      ...auditEntityMetadata(row),
      idempotentReplay: true, serverHeadIndex: row.commit_server_head,
      postWriteResync: { required: true, trigger: "write_success", minServerIndex: row.commit_server_head },
    };
  }
  return {
    ...writeError("write_outcome_unknown", "The original command is pending or uncertain; no additional write was sent."),
    status: "outcome_unknown", committed: false, outcomeUnknown: true,
    commandId: row.command_id, taskId: row.target_task_id, idempotentReplay: true,
    ...auditEntityMetadata(row),
    ...(retryAt === undefined ? {} : { retryAt }),
  };
}

function readWriteRetryAt(sql: SqlStorage): number | undefined {
  const row = sql.exec<{ value: string }>("SELECT value FROM sync_state WHERE key = 'sync_retry_at' LIMIT 1").toArray()[0];
  const retryAt = Number(row?.value);
  return Number.isFinite(retryAt) && retryAt > Date.now() ? retryAt : undefined;
}

/** Verify the user's requested changes only after the mirror reaches the commit. */
export async function verifyCommittedWrite(
  sql: SqlStorage,
  result: JsonObject,
): Promise<{ verified: boolean; reason: string }> {
  if (!isCommandId(result.commandId) || typeof result.taskId !== "string") {
    return { verified: false, reason: "write_identity_missing" };
  }
  const row = findLiveCommand(sql, result.commandId);
  if (row === undefined || row.target_task_id !== result.taskId || row.commit_server_head === null ||
    (row.status !== "committed" && row.status !== "verified") || row.expected_fields_json === null) {
    return { verified: false, reason: "write_audit_incomplete" };
  }
  const ancestor = readAncestor(sql);
  if (ancestor.historyKeyId !== row.ancestor_history_key_id || ancestor.serverIndex < row.commit_server_head) {
    return { verified: false, reason: "write_commit_not_mirrored" };
  }
  let parsedExpected: unknown;
  try { parsedExpected = JSON.parse(row.expected_fields_json); }
  catch { return { verified: false, reason: "write_projection_invalid" }; }
  if (isVersionedExpected(parsedExpected)) return verifyEntityFields(sql, parsedExpected);
  const task = sql.exec<{ payload_json: string; notes_text: string | null; deleted_at: string | null }>(
    "SELECT payload_json, notes_text, deleted_at FROM tasks WHERE id = ? LIMIT 1", row.target_task_id,
  ).toArray()[0];
  if (task === undefined || task.deleted_at !== null) return { verified: false, reason: "write_task_not_mirrored" };
  let payload: JsonObject;
  let expected: Record<string, string>;
  try { payload = JSON.parse(task.payload_json) as JsonObject; expected = JSON.parse(row.expected_fields_json) as Record<string, string>; }
  catch { return { verified: false, reason: "write_projection_invalid" }; }
  for (const [field, checksum] of Object.entries(expected)) {
    let value = payload[field];
    if (field === "nt") {
      if (task.notes_text !== null) value = task.notes_text;
      else {
        const decoded = decodeThingsNote(payload.nt);
        if (!decoded.ok) return { verified: false, reason: "write_notes_not_decoded" };
        value = decoded.text;
      }
    }
    if (await hashValue(value) !== checksum) return { verified: false, reason: `write_field_mismatch:${field}` };
  }
  return { verified: true, reason: "requested_fields_mirrored" };
}

type ExpectedEntityFields = { id: string; entity: "Task6" | "ChecklistItem3"; deleted: boolean; fields: Record<string, string> };
type VersionedExpected = { version: 2; entities: ExpectedEntityFields[] };
type ExpectedFields = Record<string, string> | VersionedExpected;

function isVersionedExpected(value: unknown): value is VersionedExpected {
  return isObject(value) && value.version === 2 && Array.isArray(value.entities) && value.entities.length > 0 && value.entities.every(entity =>
    isObject(entity) && typeof entity.id === "string" && (entity.entity === "Task6" || entity.entity === "ChecklistItem3") &&
    typeof entity.deleted === "boolean" && isObject(entity.fields) && Object.values(entity.fields).every(hash => typeof hash === "string"));
}

async function verifyEntityFields(sql: SqlStorage, expected: VersionedExpected): Promise<{ verified: boolean; reason: string }> {
  for (const entity of expected.entities) {
    const row = entity.entity === "Task6"
      ? sql.exec<{ payload_json: string; notes_text: string | null; deleted_at: string | null }>("SELECT payload_json,notes_text,deleted_at FROM tasks WHERE id=? LIMIT 1", entity.id).toArray()[0]
      : sql.exec<{ payload_json: string; notes_text: string | null; deleted_at: string | null }>("SELECT payload_json,NULL AS notes_text,deleted_at FROM checklist_items WHERE id=? LIMIT 1", entity.id).toArray()[0];
    if (row === undefined || (entity.deleted ? row.deleted_at === null : row.deleted_at !== null)) return { verified: false, reason: `write_entity_not_mirrored:${entity.id}` };
    if (entity.deleted) continue;
    let p: JsonObject;
    try { p = JSON.parse(row.payload_json) as JsonObject; if (!isObject(p)) throw new Error(); }
    catch { return { verified: false, reason: "write_projection_invalid" }; }
    for (const [field, checksum] of Object.entries(entity.fields)) {
      let value = p[field];
      if (field === "nt") {
        const decoded = row.notes_text === null ? decodeThingsNote(value) : { ok: true as const, text: row.notes_text };
        if (!decoded.ok) return { verified: false, reason: "write_notes_not_decoded" };
        value = decoded.text;
      }
      if (await hashValue(value) !== checksum) return { verified: false, reason: `write_field_mismatch:${entity.id}:${field}` };
    }
  }
  return { verified: true, reason: "requested_fields_mirrored" };
}

function entityMetadata(name: string, entities: Pick<ExpectedEntityFields, "id" | "entity">[]): JsonObject {
  const result: JsonObject = { affectedEntities: entities.map(entity => ({ id: entity.id, entity: entity.entity })) };
  const item = entities.find(entity => entity.entity === "ChecklistItem3");
  if (item !== undefined) result.checklistItemId = item.id;
  if (name === "create_project") result.projectId = entities[0]?.id;
  if (name === "create_heading") result.headingId = entities[0]?.id;
  if (["create_repeating_task", "update_repeating_task", "pause_repeating_task"].includes(name)) result.templateId = entities[0]?.id;
  if (name === "create_repeating_task" && entities.length > 1) result.occurrenceId = entities[1]?.id;
  return result;
}

function commandEntityMetadata(command: WriteCommandDraft): JsonObject {
  return isBatchToolName(command.payload.toolName) || isAdvancedWriteToolName(command.payload.toolName) || Object.keys(command.payload.body).length > 1
    ? entityMetadata(command.payload.toolName, Object.entries(command.payload.body).map(([id, envelope]) => ({ id, entity: envelope.e }))) : {};
}
function auditEntityMetadata(row: Pick<LiveCommandRow, "expected_fields_json" | "tool_name">): JsonObject {
  if (row.expected_fields_json === null) return {};
  try { const expected: unknown = JSON.parse(row.expected_fields_json); return isVersionedExpected(expected) ? entityMetadata(row.tool_name, expected.entities) : {}; }
  catch { return {}; }
}

async function expectedWriteFieldHashes(command: WriteCommandDraft): Promise<ExpectedFields> {
  const batch = isBatchToolName(command.payload.toolName);
  if (batch || isAdvancedWriteToolName(command.payload.toolName) || Object.keys(command.payload.body).length > 1) {
    const entities: ExpectedEntityFields[] = [];
    for (const [id, envelope] of Object.entries(command.payload.body)) {
      const fields: Record<string, string> = {};
      const keys = envelope.t === 2 ? [] : envelope.t === 0 && envelope.e === "Task6"
        ? ["tt", "nt", "ar", "pr", "agr", "tp", "ss", "tr", "rr", "rp", "st", "sr", "tir", "sb", "dd", ...(command.payload.toolName === "create_repeating_task" ? ["rt", "lt", "icsd", "icc", "acrd", "icp"] : [])]
        // Batch items check the same fields as their single-task tools, which
        // leave the completion timestamp out of readback.
        : Object.keys(envelope.p).filter(key => key !== "md" && !(batch && key === "sp"));
      for (const key of keys) {
        let value = envelope.p[key];
        if (key === "nt") {
          const decoded = decodeThingsNote(value);
          if (!decoded.ok) throw new Error("A generated note could not be decoded");
          value = decoded.text;
        }
        fields[key] = await hashValue(value);
      }
      entities.push({ id, entity: envelope.e, deleted: envelope.t === 2, fields });
    }
    return { version: 2, entities };
  }
  const payload = Object.values(command.payload.body)[0]!.p;
  const fields = command.payload.toolName === "create_task"
    ? ["tt", "nt", "ar", "pr", "agr", "tp", "ss", "tr", "rr", "rp", "st", "sr", "tir", "sb", "dd"]
    : Object.keys(payload).filter(field => field !== "md" && (field !== "sp" || command.payload.toolName === "reopen_task"));
  const expected: Record<string, string> = {};
  for (const field of fields) {
    let value = payload[field];
    if (field === "nt") {
      const decoded = decodeThingsNote(value);
      if (!decoded.ok) throw new Error("A generated note could not be decoded");
      value = decoded.text;
    }
    expected[field] = await hashValue(value);
  }
  return expected;
}

async function requestFingerprint(request: WriteToolRequest): Promise<string> {
  const args = { ...request.arguments };
  delete args.commandId;
  return hashValue({ name: request.name, arguments: args, timeZone: request.safety.timeZone ?? null });
}

async function hashValue(value: unknown): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(value)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function isCommandId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
}

function writeError(code: string, message: string): JsonObject {
  return { isError: true, error: { code, message } };
}

function validateTargetScope(
  sql: SqlStorage,
  request: WriteToolRequest,
): { valid: true } | { valid: false; code: string; message: string; rejected?: JsonObject[] } {
  const shape = validateWriteToolArguments(request.name, request.arguments);
  if (!shape.valid) return { valid: false, code: "invalid_arguments", message: shape.message };
  if (isBatchToolName(request.name)) {
    // A batch is one commit, so every target must be eligible before any is sent.
    const rejected: JsonObject[] = [];
    for (const item of batchItems(request)) {
      const result = validateGeneralTarget(sql, item);
      if (!result.valid) rejected.push({ taskId: item.arguments.taskId, code: result.code, message: result.message });
    }
    return rejected.length === 0 ? { valid: true } : {
      valid: false, code: "batch_targets_rejected", rejected,
      message: `Nothing was changed: ${rejected.length} of ${(request.arguments.taskIds as string[]).length} tasks are not eligible. Remove the rejected IDs and send the batch again.`,
    };
  }
  return validateGeneralTarget(sql, request);
}

type GeneralTaskRow = {
  tp: number | null;
  ss: string | null;
  tr: number;
  area_id: string | null;
  project_id: string | null;
  heading_id: string | null;
  payload_json: string;
};

function readGeneralTask(sql: SqlStorage, taskId: string): GeneralTaskRow | undefined {
  return sql.exec<GeneralTaskRow>(
    `SELECT tp, ss, tr, area_id, project_id, heading_id, payload_json
      FROM tasks WHERE id = ? AND deleted_at IS NULL LIMIT 1`, taskId,
  ).toArray()[0];
}

// Repeating templates and generated instances carry relationships that these
// ordinary Task6 mutations do not manage. Fail closed until they are verified.
function isOrdinaryActiveTask(row: GeneralTaskRow | undefined, type: number, allowedStatuses: readonly number[] = [0]): row is GeneralTaskRow {
  if (row === undefined || row.tp === null || Number(row.tp) !== type ||
    row.ss === null || !allowedStatuses.includes(Number(row.ss)) || row.tr !== 0) return false;
  try {
    const payload = JSON.parse(row.payload_json) as JsonObject;
    return isObject(payload) && payload.rr == null && payload.rp == null &&
      (payload.rt == null || (Array.isArray(payload.rt) && payload.rt.length === 0));
  } catch { return false; }
}

function isActiveArea(sql: SqlStorage, areaId: string): boolean {
  const row = sql.exec<{ payload_json: string }>(
    "SELECT payload_json FROM areas WHERE id = ? AND deleted_at IS NULL LIMIT 1", areaId,
  ).toArray()[0];
  if (row === undefined) return false;
  try {
    const payload = JSON.parse(row.payload_json) as JsonObject;
    return isObject(payload) && payload.tr !== true && payload.tr !== 1;
  } catch { return false; }
}

function hasActiveArea(sql: SqlStorage, row: GeneralTaskRow): boolean {
  return row.area_id === null || isActiveArea(sql, row.area_id);
}

function validateGeneralTarget(
  sql: SqlStorage, request: WriteToolRequest,
): { valid: true } | { valid: false; code: string; message: string } {
  const reject = (message: string) => ({ valid: false as const, code: "write_scope_violation", message });
  if (isAdvancedWriteToolName(request.name)) return validateAdvancedTarget(sql, request.name, request.arguments, request.safety.timeZone);
  if (request.name === "create_task") {
    const { areaId, listId } = request.arguments;
    if (areaId !== undefined && listId !== undefined) return reject("Create must target one Area or Project, not both.");
    if (areaId !== undefined && (typeof areaId !== "string" || !isActiveArea(sql, areaId))) {
      return reject("Create requires an active Area present in the mirror.");
    }
    if (listId !== undefined) {
      const project = typeof listId === "string" ? readGeneralTask(sql, listId) : undefined;
      if (!isOrdinaryActiveTask(project, 1) || !hasActiveArea(sql, project)) {
        return reject("Create requires an active ordinary Project present in the mirror.");
      }
    }
    return { valid: true };
  }
  const task = typeof request.arguments.taskId === "string" ? readGeneralTask(sql, request.arguments.taskId) : undefined;
  const statuses = request.name === "reopen_task" ? [2, 3] : request.name === "trash_task" ? [0, 3] : [0];
  if (!isOrdinaryActiveTask(task, 0, statuses) || !hasActiveArea(sql, task)) {
    return reject("Writes require an active ordinary task present in the mirror; recurring tasks are not supported.");
  }
  if (task.project_id !== null) {
    const project = readGeneralTask(sql, task.project_id);
    if (!isOrdinaryActiveTask(project, 1) || !hasActiveArea(sql, project)) {
      return reject("The task's parent Project must be active and ordinary.");
    }
  }
  if (task.heading_id !== null) {
    const heading = readGeneralTask(sql, task.heading_id);
    if (!isOrdinaryActiveTask(heading, 2) || task.project_id === null || heading.project_id !== task.project_id) {
      return reject("The task's heading must belong to its active parent Project.");
    }
  }
  if (request.name === "update_task_notes" && (request.arguments.mode === "append" || request.arguments.mode === "prepend") &&
    readTaskNotes(sql, String(request.arguments.taskId)) === null) {
    return { valid: false, code: "write_notes_unavailable", message: "Existing task notes could not be decoded; nothing was changed. Use mode replace instead." };
  }
  if (request.name === "set_task_tags") {
    for (const tagId of request.arguments.tagIds as string[]) {
      const tag = sql.exec<{ payload_json: string }>(
        "SELECT payload_json FROM tags WHERE id = ? AND deleted_at IS NULL LIMIT 1", tagId,
      ).toArray()[0];
      if (tag === undefined) return reject("Tags must be exact active IDs present in the mirror.");
      try {
        const payload = JSON.parse(tag.payload_json) as JsonObject;
        if (!isObject(payload) || payload.tr === true || payload.tr === 1) return reject("Tags must be active.");
      } catch { return reject("The target tag has an invalid mirror payload."); }
    }
  }
  if (request.name === "move_task") {
    if (request.arguments.destination === "area" && !isActiveArea(sql, String(request.arguments.areaId))) {
      return reject("Move destination must be an active Area present in the mirror.");
    }
    if (request.arguments.destination === "project") {
      const project = readGeneralTask(sql, String(request.arguments.listId));
      if (!isOrdinaryActiveTask(project, 1) || !hasActiveArea(sql, project)) {
        return reject("Move destination must be an active ordinary Project present in the mirror.");
      }
      if (request.arguments.headingId !== undefined) {
        const heading = readGeneralTask(sql, String(request.arguments.headingId));
        if (!isOrdinaryActiveTask(heading, 2) || heading.project_id !== request.arguments.listId) {
          return reject("Move heading must belong to the exact active destination Project.");
        }
      }
    }
  }
  return { valid: true };
}

function isValidMoveDestination(args: JsonObject): boolean {
  switch (args.destination) {
    case "inbox": return args.areaId === undefined && args.listId === undefined && args.headingId === undefined;
    case "area": return typeof args.areaId === "string" && args.areaId.length > 0 && args.listId === undefined && args.headingId === undefined;
    case "project": return typeof args.listId === "string" && args.listId.length > 0 && args.areaId === undefined && (args.headingId === undefined || (typeof args.headingId === "string" && args.headingId.length > 0));
    default: return false;
  }
}

function buildWriteCommand(
  toolName: WriteToolName,
  args: JsonObject,
  ancestor: WriteAncestorIndex,
  dryRun: boolean,
  timeZone?: string,
  sql?: SqlStorage,
): WriteCommandDraft {
  if (isBatchToolName(toolName)) {
    // One commit carrying every task's update: the same per-task payload the
    // single-task tool sends, merged into one body under one commandId.
    const drafts = batchItems({ name: toolName, arguments: args, safety: {} })
      .map((item) => buildWriteCommand(item.name, item.arguments, ancestor, dryRun, timeZone, sql));
    const body: ThingsCommitBody = Object.assign({}, ...drafts.map((draft) => draft.payload.body));
    return {
      ...drafts[0]!,
      payload: {
        format: "things-history-commit", toolName, ancestor, body,
        operations: drafts.flatMap((draft) => draft.payload.operations),
      },
      audit: { redactedArgumentKeys: Object.keys(args).sort(), operationCount: Object.keys(body).length },
    };
  }
  const fieldKeys = Object.keys(args).sort();
  const sourceSchedule = toolName === "move_task" && sql !== undefined
    ? sql.exec<{ st: number | null }>("SELECT st FROM tasks WHERE id = ? LIMIT 1", String(args.taskId)).toArray()[0]?.st
    : undefined;
  const resolvedNotes = toolName === "update_task_notes" && sql !== undefined && (args.mode === "append" || args.mode === "prepend")
    ? (args.mode === "append"
        ? (readTaskNotes(sql, String(args.taskId)) ?? "") + String(args.notes)
        : String(args.notes) + (readTaskNotes(sql, String(args.taskId)) ?? ""))
    : undefined;
  const body = isAdvancedWriteToolName(toolName) && sql !== undefined
    ? buildAdvancedCommit(sql, toolName, args, { newId: generateThingsUuid, note: textNote, createTask: buildCreateTaskPayload, schedule: scheduleFields, ...(timeZone === undefined ? {} : { timeZone }) })
    : buildCommitBody(toolName, args, timeZone, sourceSchedule, resolvedNotes);
  const operation: DraftOperation = {
    type: toolName,
    fields: fieldKeys,
  };
  if (typeof args.taskId === "string") {
    operation.targetId = args.taskId;
  }

  return {
    dryRun,
    payload: {
      format: "things-history-commit",
      toolName,
      ancestor,
      body,
      operations: [operation],
    },
    conflictRetry: {
      maxAttempts: 1,
      retryOn: "never",
      resyncBeforeRetry: false,
    },
    postWriteResync: {
      required: true,
      trigger: "write_success",
      minServerIndex: ancestor.serverHead,
    },
    audit: {
      redactedArgumentKeys: fieldKeys,
      operationCount: Object.keys(body).length,
    },
  };
}

function readAncestor(sql: SqlStorage): WriteAncestorIndex {
  const stateRows = sql
    .exec<{ key: string; value: string }>(
      "SELECT key, value FROM sync_state WHERE key IN ('history_key_id', 'server_index')",
    )
    .toArray();
  const state = new Map(stateRows.map((row) => [row.key, row.value]));
  const historyKeyId = state.get("history_key_id") ?? null;
  const serverHead =
    historyKeyId === null
      ? null
      : sql
          .exec<{ latest_index: number }>(
            "SELECT latest_index FROM history_keys WHERE id = ? LIMIT 1",
            historyKeyId,
          )
          .toArray()[0]?.latest_index ?? null;

  return {
    historyKeyId,
    serverIndex: numberFromString(state.get("server_index"), 0),
    serverHead,
  };
}

function recordWriteAudit(
  sql: SqlStorage,
  toolName: WriteToolName,
  command: WriteCommandDraft,
  mode: "dry_run" | "live",
  status: "prepared" | "pending",
  id = crypto.randomUUID(),
  live?: { commandId: string; fingerprint: string; taskId: string; expectedFields: ExpectedFields },
): void {
  sql.exec(
    `INSERT INTO operation_log
      (id, tool_name, mode, status, ancestor_history_key_id, ancestor_server_index,
        ancestor_server_head, operation_count, redacted_argument_keys_json,
        conflict_retry_json, post_write_resync_json, command_id,
        request_fingerprint, target_task_id, expected_fields_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    toolName,
    mode,
    status,
    command.payload.ancestor.historyKeyId,
    command.payload.ancestor.serverIndex,
    command.payload.ancestor.serverHead,
    command.audit.operationCount,
    JSON.stringify(command.audit.redactedArgumentKeys),
    JSON.stringify(command.conflictRetry),
    JSON.stringify(command.postWriteResync),
    live?.commandId ?? null,
    live?.fingerprint ?? null,
    live?.taskId ?? null,
    live === undefined ? null : JSON.stringify(live.expectedFields),
  );
}

function updateWriteAudit(
  sql: SqlStorage,
  id: string,
  status: "committed" | "outcome_unknown" | "verified",
  commitServerHead?: number,
): void {
  if (commitServerHead === undefined) {
    sql.exec("UPDATE operation_log SET status = ? WHERE id = ?", status, id);
  } else {
    sql.exec("UPDATE operation_log SET status = ?, commit_server_head = ? WHERE id = ?", status, commitServerHead, id);
  }
}

function savePostCommitHead(
  sql: SqlStorage,
  historyKeyId: string,
  serverHeadIndex: number,
): void {
  sql.exec(
    `INSERT INTO history_keys (id, latest_index, selected, updated_at)
      VALUES (?, ?, 1, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        latest_index = excluded.latest_index,
        selected = 1,
        updated_at = CURRENT_TIMESTAMP`,
    historyKeyId,
    serverHeadIndex,
  );
}

function readTaskNotes(sql: SqlStorage, taskId: string): string | null {
  const row = sql.exec<{ notes_text: string | null; payload_json: string }>(
    "SELECT notes_text, payload_json FROM tasks WHERE id = ? AND deleted_at IS NULL LIMIT 1", taskId,
  ).toArray()[0];
  if (row === undefined) return null;
  if (row.notes_text !== null) return row.notes_text;
  try {
    const decoded = decodeThingsNote((JSON.parse(row.payload_json) as JsonObject).nt);
    return decoded.ok ? decoded.text : null;
  } catch {
    return null;
  }
}

function buildCommitBody(
  toolName: WriteToolName, args: JsonObject, timeZone?: string, sourceSchedule?: number | null, resolvedNotes?: string,
): ThingsCommitBody {
  switch (toolName) {
    case "create_task": {
      const taskId = generateThingsUuid();
      return {
        [taskId]: {
          t: 0,
          e: "Task6",
          p: buildCreateTaskPayload(args, timeZone),
        },
      };
    }
    case "update_task_notes":
      return taskUpdateBody(args, { nt: textNote(resolvedNotes ?? String(args.notes ?? "")) });
    case "rename_task":
      return taskUpdateBody(args, { tt: String(args.title) });
    case "set_task_deadline":
      return taskUpdateBody(args, { dd: args.deadline === null ? null : parseDateAsUtcSeconds(String(args.deadline)) });
    case "set_task_tags":
      return taskUpdateBody(args, { tg: args.tagIds });
    case "reopen_task":
      return taskUpdateBody(args, { ss: 0, sp: null });
    case "trash_task":
      return taskUpdateBody(args, { tr: true });
    case "move_task": {
      const fields: JsonObject = { ar: [], pr: [], agr: [] };
      if (args.destination === "inbox") Object.assign(fields, { st: 0, sr: null, tir: null, sb: 0 });
      else {
        if (args.destination === "area") fields.ar = [args.areaId];
        else {
          fields.pr = [args.listId];
          if (args.headingId !== undefined) fields.agr = [args.headingId];
        }
        if (sourceSchedule === 0) fields.st = 1;
      }
      return taskUpdateBody(args, fields);
    }
    case "complete_task":
      return taskUpdateBody(args, { sp: nowTs(), ss: 3 });
    case "move_to_today": {
      const today = todayMidnightUtc(timeZone);
      return taskUpdateBody(args, { sb: 0, sr: today, st: 1, tir: today });
    }
    case "schedule_task": {
      const fields = scheduleFields(String(args.when), timeZone);
      if (args.when === "inbox") Object.assign(fields, { ar: [], pr: [], agr: [] });
      return taskUpdateBody(args, fields);
    }
    default: throw new Error("Advanced tools require a mirror-backed builder");
  }
}

function taskUpdateBody(args: JsonObject, fields: JsonObject): ThingsCommitBody {
  const taskId = String(args.taskId);
  return {
    [taskId]: {
      t: 1,
      e: "Task6",
      p: {
        md: nowTs(),
        ...fields,
      },
    },
  };
}

function buildCreateTaskPayload(args: JsonObject, timeZone?: string): JsonObject {
  const schedule = scheduleFields(
    typeof args.when === "string" ? args.when : "inbox", timeZone,
  );
  const deadline = typeof args.deadline === "string" ? parseDateAsUtcSeconds(args.deadline) : null;
  const listId = typeof args.listId === "string" ? args.listId : undefined;
  const areaId = typeof args.areaId === "string" ? args.areaId : undefined;
  const payload: JsonObject = {
    tp: 0,
    sr: schedule.sr ?? null,
    dds: null,
    rt: [],
    rmd: null,
    ss: 0,
    tr: false,
    dl: [],
    icp: false,
    st: schedule.st,
    ar: [],
    tt: String(args.title),
    do: 0,
    lai: null,
    tir: schedule.tir ?? null,
    tg: [],
    agr: [],
    ix: 1,
    cd: nowTs(),
    lt: false,
    icc: 0,
    md: null,
    ti: 0,
    dd: deadline,
    ato: null,
    nt: textNote(typeof args.notes === "string" ? args.notes : ""),
    icsd: null,
    pr: [],
    rp: null,
    acrd: null,
    sp: null,
    sb: schedule.sb ?? 0,
    rr: null,
    xx: defaultExtension(),
  };

  if (listId !== undefined) {
    payload.pr = [listId];
    if (args.when === undefined) {
      payload.st = 1;
    }
  }
  if (areaId !== undefined) {
    payload.ar = [areaId];
    if (args.when === undefined) {
      payload.st = 1;
    }
  }

  return payload;
}

function scheduleFields(when: string, timeZone?: string): JsonObject {
  if (isDateKey(when)) {
    const seconds = parseDateAsUtcSeconds(when);
    return { sb: 0, sr: seconds, st: 2, tir: seconds };
  }

  switch (when) {
    case "today": {
      const today = todayMidnightUtc(timeZone);
      return { sb: 0, sr: today, st: 1, tir: today };
    }
    case "tonight": {
      const today = todayMidnightUtc(timeZone);
      return { sb: 1, sr: today, st: 1, tir: today };
    }
    case "anytime":
      return { sb: 0, sr: null, st: 1, tir: null };
    case "someday":
      return { sb: 0, sr: null, st: 2, tir: null };
    case "inbox":
      return { sb: 0, sr: null, st: 0, tir: null };
    default:
      return { sb: 0, sr: null, st: 0, tir: null };
  }
}

function textNote(value: string): JsonObject {
  return {
    _t: "tx",
    ch: crc32(value),
    v: value,
    t: 1,
  };
}

function defaultExtension(): JsonObject {
  return { sn: {}, _t: "oo" };
}

function generateThingsUuid(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase58(bytes);
}

function crc32(value: string): number {
  const bytes = new TextEncoder().encode(value);
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const CRC32_TABLE = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
});

function nowTs(): number {
  return Date.now() / 1000;
}

export function todayMidnightUtc(timeZone?: string, instant = new Date()): number {
  if (!timeZone) throw new Error("Relative scheduling requires THINGS_TIMEZONE");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(instant);
  const datePart = (type: string): number =>
    Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(datePart("year"), datePart("month") - 1, datePart("day")) / 1000;
}

function parseDateAsUtcSeconds(value: string): number | null {
  if (!isDateKey(value)) {
    return null;
  }
  const [year = 0, month = 1, day = 1] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day) / 1000;
}

function isDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isSupportedWhen(value: string): boolean {
  return ["today", "tonight", "anytime", "someday", "inbox"].includes(value) ||
    isDateKey(value);
}

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function numberFromString(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
