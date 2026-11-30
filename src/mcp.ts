import type { WorkerEnv } from "./env";
import {
  badRequest,
  forbidden,
  isAuthorized,
  jsonResponse,
  unauthorized,
} from "./http";
import {
  validateWriteSafety,
  validateWriteToolArguments,
  writeGuardConfig,
  WRITE_TOOL_SCHEMAS,
  type WriteToolName,
} from "./tools/write";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const TARGET_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  DEFAULT_PROTOCOL_VERSION,
  "2025-06-18",
  TARGET_PROTOCOL_VERSION,
]);

const SESSION_HEADER = "mcp-session-id";
const ACCESS_CONTROL_ALLOW_HEADERS =
  "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version";
const ACCESS_CONTROL_EXPOSE_HEADERS = "Mcp-Session-Id, Mcp-Protocol-Version";

const READ_TOOL_NAMES = [
  "get_overview",
  "get_today",
  "get_inbox",
  "get_upcoming",
  "get_anytime",
  "get_someday",
  "get_logbook",
  "search_tasks",
  "get_projects",
  "get_project",
  "get_repeating",
  "get_task",
  "get_areas",
  "get_tags",
  "get_sync_status",
] as const;
const WRITE_TOOL_NAMES = Object.keys(WRITE_TOOL_SCHEMAS) as WriteToolName[];

type JsonRpcId = string | number | null;
type JsonObject = Record<string, unknown>;
type ToolName = (typeof READ_TOOL_NAMES)[number] | (typeof WRITE_TOOL_NAMES)[number];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

interface ToolDefinition {
  name: ToolName;
  description: string;
  inputSchema: JsonObject;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
  securitySchemes?: { type: "oauth2"; scopes: string[] }[];
}

const TOOLS: ToolDefinition[] = [
  readTool("get_overview", "Summarize the locally mirrored Things account."),
  readTool("get_today", "List tasks scheduled for Today from the local mirror."),
  readTool("get_inbox", "List Inbox tasks from the local mirror."),
  readTool("get_upcoming", "List upcoming scheduled tasks from the local mirror."),
  readTool("get_anytime", "List Anytime tasks (scheduled to Anytime with no date) from the local mirror. Paginated: reuse nextCursor with unchanged filters; restart if the mirror changes.", {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 50 },
      cursor: { type: "string", minLength: 1, maxLength: 4096 },
    },
    additionalProperties: false,
  }),
  readTool("get_someday", "List Someday tasks from the local mirror. Paginated: reuse nextCursor with unchanged filters; restart if the mirror changes.", {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 50 },
      cursor: { type: "string", minLength: 1, maxLength: 4096 },
    },
    additionalProperties: false,
  }),
  readTool("get_logbook", "List finished tasks from the local mirror (completed by default; pass completionStatus for canceled or all). Excludes Trash and recurring templates. Paginated: reuse nextCursor with unchanged filters; restart if the mirror changes.", {
    type: "object",
    properties: {
      completionStatus: { type: "string", enum: ["completed", "canceled", "all"] },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      cursor: { type: "string", minLength: 1, maxLength: 4096 },
    },
    additionalProperties: false,
  }),
  readTool("search_tasks", "Find tasks using text, Area, Project, all-matching tags (including inherited and descendant tags), When list, deadline dates, or completion state. Omit query for a filtered list. Defaults to active tasks; canceled/completed/all are opt-in. Excludes Trash and recurring templates. Results are paginated: reuse nextCursor with unchanged filters; restart if the mirror changes.", {
    type: "object",
    properties: {
      query: { type: "string", maxLength: 4000 },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      cursor: { type: "string", minLength: 1, maxLength: 4096 },
      areaId: { type: "string", minLength: 1 },
      projectId: { type: "string", minLength: 1 },
      tagIds: { type: "array", items: { type: "string", minLength: 1 }, uniqueItems: true, maxItems: 50 },
      list: { type: "string", enum: ["inbox", "today", "upcoming", "anytime", "someday"] },
      deadlineFrom: { type: "string", format: "date" },
      deadlineTo: { type: "string", format: "date" },
      completionStatus: { type: "string", enum: ["active", "completed", "canceled", "all"] },
    },
    additionalProperties: false,
  }),
  readTool("get_projects", "List projects from the local mirror."),
  readTool("get_project", "Read one Project's notes, headings and a bounded page of child tasks, grouped by heading. Includes direct and inherited tags and Things links. Supply the exact projectId; tasks default to active. Follow nextCursor with unchanged filters, restarting if the mirror changes.", {
    type: "object", properties: {
      projectId: { type: "string", minLength: 1 },
      completionStatus: { type: "string", enum: ["active", "completed", "canceled", "all"] },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      cursor: { type: "string", minLength: 1, maxLength: 4096 },
    }, required: ["projectId"], additionalProperties: false,
  }),
  readTool("get_repeating", "List repeating templates with stored rules, pause state and the next stored date. This is not a forecast or a list of writable occurrence IDs. Results are paginated; reuse nextCursor with unchanged filters.", {
    type: "object", properties: {
      areaId: { type: "string", minLength: 1 },
      projectId: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      cursor: { type: "string", minLength: 1, maxLength: 4096 },
    }, additionalProperties: false,
  }),
  readTool("get_task", "Read one task by its exact taskId, including full notes, checklist item IDs/states, direct and inherited tags, local reminder time/date, completion and Trash state, and Things link. Use this before replacing notes or tags. Includes completed and trashed tasks.", {
    type: "object",
    properties: { taskId: { type: "string", minLength: 1 } },
    required: ["taskId"],
    additionalProperties: false,
  }),
  readTool("get_areas", "List existing Areas and their exact IDs for creating or moving tasks."),
  readTool("get_tags", "List existing tags and their exact IDs for set_task_tags."),
  readTool(
    "get_sync_status",
    "Report redacted sync diagnostics for the local Things mirror.",
  ),
  writeTool("create_task", "Create an ordinary Things task in Inbox, or in an explicitly chosen Area or project. Specify areaId or listId, never both."),
  writeTool("update_task_notes", "Set an active ordinary task's notes. mode replace (default) overwrites the note; append or prepend add to the note as last synced from Things (include a leading/trailing newline in notes for a separating line). Recurring tasks and templates are unsupported."),
  writeTool("schedule_task", "Change an active ordinary task's When using YYYY-MM-DD, today, tonight, anytime, someday, or inbox. Use anytime to remove a scheduled date or Today assignment; this preserves its deadline. Use set_task_deadline to clear a deadline. inbox clears its When and files it in Inbox, removing Area/project/heading membership. Recurring tasks and templates are unsupported."),
  writeTool("move_to_today", "Move an active ordinary Things task to Today. Recurring tasks and templates are unsupported."),
  writeTool("complete_task", "Complete an active ordinary Things task. Recurring tasks and templates are unsupported."),
  writeTool("rename_task", "Rename an active ordinary Things task; only its title changes. Recurring tasks and templates are unsupported."),
  writeTool("set_task_deadline", "Set an active ordinary task's deadline to YYYY-MM-DD, or pass deadline: null to remove it. Its When/Today assignment is preserved; use schedule_task with anytime to remove that assignment. Recurring tasks and templates are unsupported."),
  writeTool("set_task_tags", "Replace an active ordinary task's direct tags with exact existing tagIds from get_tags. Pass [] to clear all direct tags. Read get_task first to preserve existing direct tags; inherited tags are unchanged. Recurring tasks and templates are unsupported."),
  writeTool("move_task", "Move an active ordinary task to destination inbox, area (areaId), or project (listId and optional headingId). Use exact existing IDs from get_project/get_areas. Area/project moves preserve When and deadline; filing an Inbox task outside Inbox makes it Anytime. Inbox clears When and all parent membership, preserving deadline. Recurring tasks and templates are unsupported."),
  writeTool("reopen_task", "Reopen a completed or canceled ordinary task and clear its completion timestamp, preserving notes, When, deadline, tags and location. Trashed, recurring tasks and templates are unsupported."),
  writeTool("trash_task", "Move an active or completed ordinary task to Things Trash for recoverable deletion, preserving its notes, dates, tags, location, and completion state. This does not complete or permanently delete the task. Already trashed, canceled, recurring tasks and templates are unsupported."),
  writeTool("add_task_tags", "Add exact existing tagIds to an active ordinary task's direct tags, preserving all other tags. Inherited tags are unchanged."),
  writeTool("remove_task_tags", "Remove the specified exact tagIds from an active ordinary task's direct tags, preserving other tags. This does not delete tag definitions or remove inherited tags."),
  writeTool("add_checklist_item", "Add one checklist item to an active ordinary task. Returns its exact checklistItemId for later edits; existing items are preserved."),
  writeTool("rename_checklist_item", "Rename only the specified checklist item belonging to taskId. Use the exact checklistItemId from get_task."),
  writeTool("set_checklist_item_completed", "Set one checklist item's completed state true or false without completing its parent task. Use the exact item ID from get_task."),
  writeTool("remove_checklist_item", "Permanently remove only the specified checklist item from an active ordinary task. Its parent task and other checklist items are preserved. Use the exact item ID from get_task."),
  writeTool("set_task_reminder", "Set an ordinary task's reminder time using HH:MM in Things' local calendar time, interpreted with the configured time zone. Optionally set when to YYYY-MM-DD, today or tonight. Without when the task must already have a When date. Pass time:null to clear only its reminder, preserving When and deadline."),
  writeTool("restore_task", "Restore a trashed ordinary task by clearing its Trash state, preserving its completion state, notes, dates, tags and location. This is separate from reopening a completed task."),
  writeTool("cancel_task", "Mark an active ordinary task as canceled, preserving its content and location. Canceled is distinct from completed and Trash; reopen_task can undo cancellation."),
  writeTool("create_project", "Create an ordinary Project, optionally in an exact existing Area, with notes, When and deadline. No existing tasks are moved or changed."),
  writeTool("update_project", "Edit an active ordinary Project's title, full notes, When and/or deadline. Only supplied fields change; notes replace the entire project note. Read get_project first to preserve text. deadline:null clears only the deadline. Children are preserved."),
  writeTool("complete_project", "Complete an active ordinary Project only when it has no active child tasks. This tool does not complete children for you; review get_project first."),
  writeTool("create_heading", "Create a heading inside an exact active ordinary Project, preserving existing tasks and headings."),
  writeTool("rename_heading", "Rename only the specified heading inside projectId. Child task membership is preserved."),
  writeTool("create_repeating_task", "Create a repeating task template using a supported structured recurrence, optionally in an exact Area or Project. Things generates occurrences when its app syncs. Read get_repeating for stored templates; previews cover stored occurrences only."),
  writeTool("update_repeating_task", "Replace the supported recurrence of an exact active template. Unsupported existing rules or changes requiring occurrence reconciliation are rejected. Use get_repeating first; ordinary task tools cannot edit templates."),
  writeTool("pause_repeating_task", "Pause or resume generation from an exact active repeating template using paused:true or false. Existing occurrences are preserved."),
  writeTool("complete_repeating_occurrence", "Complete one active repeating occurrence using its exact taskId and templateId. After-completion rules also advance the template's next date atomically. Ordinary complete_task rejects recurring occurrences."),
  writeTool("batch_move", "Move up to 50 active ordinary tasks to one destination in a single call: inbox, area (areaId), or project (listId and optional headingId). Ideal for inbox triage. The whole batch is sent as one commit under one commandId and every task is verified afterwards. If any task is not eligible (for example recurring, completed or trashed), nothing is changed and the response lists the rejected IDs; remove them and send again."),
  writeTool("batch_complete", "Complete up to 50 active ordinary tasks in a single call. The whole batch is sent as one commit under one commandId and every task is verified afterwards. If any task is not eligible, nothing is changed and the response lists the rejected IDs."),
  writeTool("batch_schedule", "Set the When of up to 50 active ordinary tasks to the same value (YYYY-MM-DD, today, tonight, anytime, someday, or inbox) in a single call. The whole batch is sent as one commit under one commandId and every task is verified afterwards. If any task is not eligible, nothing is changed and the response lists the rejected IDs."),
  writeTool("batch_trash", "Move up to 50 active or completed ordinary tasks to Things Trash (recoverable) in a single call. Requires confirm: true. The whole batch is sent as one commit under one commandId and every task is verified afterwards. If any task is not eligible, nothing is changed and the response lists the rejected IDs."),
];

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

export async function handleMcp(
  request: Request,
  env: WorkerEnv,
  authMode: "bearer" | "oauth" = "bearer",
  verifiedOAuthScopes: readonly string[] = [],
): Promise<Response> {
  const originValidation = validateMcpOrigin(request, env);
  if (!originValidation.allowed) {
    return forbidden();
  }

  if (request.method === "OPTIONS") {
    return withMcpHeaders(new Response(null, { status: 204 }), request);
  }

  if (authMode === "bearer" && !isAuthorized(request, env.MCP_BEARER_TOKEN)) {
    return withMcpHeaders(unauthorized(), request);
  }

  const protocolValidation = validateMcpProtocolVersion(request);
  if (!protocolValidation.valid) {
    return withMcpHeaders(badRequest("unsupported_mcp_protocol_version"), request);
  }

  if (request.method === "GET" || request.method === "DELETE") {
    return withMcpHeaders(
      jsonResponse(
        { error: "method_not_allowed" },
        { status: 405, headers: { allow: "POST, OPTIONS" } },
      ),
      request,
    );
  }

  if (request.method !== "POST") {
    return withMcpHeaders(
      jsonResponse(
        { error: "method_not_allowed" },
        { status: 405, headers: { allow: "POST, OPTIONS" } },
      ),
      request,
    );
  }

  if (!hasJsonContentType(request)) {
    return withMcpHeaders(badRequest("invalid_content_type"), request);
  }

  const rpcRequest = await parseJsonRpcRequest(request);
  if (!rpcRequest.ok) {
    return withMcpHeaders(jsonRpcResponse(null, rpcRequest.error), request);
  }

  if (rpcRequest.value.method !== "initialize") {
    const sessionId = request.headers.get(SESSION_HEADER);
    if (!sessionId || !(await isValidSessionId(sessionId, env))) {
      return withMcpHeaders(badRequest("invalid_mcp_session"), request);
    }
  }

  if (!("id" in rpcRequest.value)) {
    return withMcpHeaders(new Response(null, { status: 202 }), request);
  }

  const response = await dispatchJsonRpc(rpcRequest.value, env, authMode, verifiedOAuthScopes);
  return withMcpHeaders(response, request);
}

async function dispatchJsonRpc(
  request: JsonRpcRequest,
  env: WorkerEnv,
  authMode: "bearer" | "oauth",
  verifiedOAuthScopes: readonly string[],
): Promise<Response> {
  switch (request.method) {
    case "initialize": {
      const sessionId = await createSessionId(env);
      const requestedVersion = isObject(request.params)
        ? request.params.protocolVersion
        : undefined;
      const protocolVersion = typeof requestedVersion === "string" &&
        SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : TARGET_PROTOCOL_VERSION;
      return jsonRpcResponse(
        request.id ?? null,
        null,
        {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "things-cloudflare-mcp",
            version: "0.1.0",
          },
          instructions: oauthWritesEnabled(env)
            ? "Read tools use the local Things mirror. Tools support task notes, tags, checklist items, reminders, When, deadlines, location, completion, cancellation, reopening and recoverable Trash/restoration. Use schedule_task with anytime to remove a Today/scheduled assignment; set_task_deadline with null only clears the deadline. Read get_task before replacing notes/tags and use exact IDs from read tools. update_task_notes append and prepend add to the note as last synced. Removing a checklist item permanently removes that item. Only change tasks as requested by the user. Live writes require a unique commandId, reused unchanged only for the same command; never repeat an unknown-outcome command under a new ID. Project and heading tools preserve child tasks; completing a Project requires no active children. Use explicit recurring tools for templates and recurring occurrences; ordinary editing tools reject them."
            : "Read tools use the local Things mirror. Write tools are currently disabled on this server.",
        },
        { [SESSION_HEADER]: sessionId, "mcp-protocol-version": protocolVersion },
      );
    }

    case "ping":
      return jsonRpcResponse(request.id ?? null, null, {});

    case "tools/list":
      return jsonRpcResponse(request.id ?? null, null, {
        tools: authMode === "oauth"
          ? (oauthWritesEnabled(env) ? availableTools(env).map((tool) => oauthTool(tool, !writeGuardConfig(env).dryRun)) : availableTools(env).filter((tool) => !WRITE_TOOL_NAMES.includes(
            tool.name as (typeof WRITE_TOOL_NAMES)[number],
          )))
          : availableTools(env),
      });

    case "tools/call":
      return jsonRpcResponse(
        request.id ?? null,
        null,
        await callTool(request.params, env, authMode, verifiedOAuthScopes),
      );

    default:
      return jsonRpcResponse(request.id ?? null, {
        code: -32601,
        message: `Method not found: ${request.method}`,
      });
  }
}

async function callTool(
  params: unknown,
  env: WorkerEnv,
  authMode: "bearer" | "oauth",
  verifiedOAuthScopes: readonly string[],
): Promise<JsonObject> {
  if (!isObject(params) || typeof params.name !== "string") {
    return toolError("invalid_tool_call", "Tool name is required.");
  }

  const tool = TOOL_BY_NAME.get(params.name as ToolName);
  if (!tool) {
    return toolError("unknown_tool", `Unknown tool: ${params.name}`);
  }

  if (WRITE_TOOL_NAMES.includes(tool.name as (typeof WRITE_TOOL_NAMES)[number])) {
    if (authMode === "oauth") {
      if (!oauthWritesEnabled(env)) {
        return toolError("write_not_enabled", "OAuth editing is not enabled for this server.");
      }
      if (!verifiedOAuthScopes.includes("mcp:write")) {
        return {
          ...toolError("insufficient_scope", "Authorize editing access to use this tool."),
          _meta: { "mcp/www_authenticate": [
            `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", env.MCP_PUBLIC_URL!).href}", error="insufficient_scope", scope="mcp:read mcp:write"`,
          ] },
        };
      }
    }
    return callWriteTool(params.arguments, env, tool.name as WriteToolName, authMode);
  }

  const argumentsValidation = validateToolArguments(tool.name, params.arguments);
  if (!argumentsValidation.valid) {
    return toolError("invalid_tool_arguments", argumentsValidation.message);
  }

  const result = await callReadTool(env, tool.name, argumentsValidation.arguments);
  return {
    ...(result.isError === true ? { isError: true } : {}),
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

async function callWriteTool(
  args: unknown,
  env: WorkerEnv,
  toolName: WriteToolName,
  authMode: "bearer" | "oauth",
): Promise<JsonObject> {
  const guard = writeGuardConfig(env);
  if (!guard.enabled) {
    return toolError(
      "write_not_enabled",
      "Write tools are registered but disabled until read sync is trustworthy.",
    );
  }

  const argumentsValidation = validateWriteToolArguments(toolName, args);
  if (!argumentsValidation.valid) {
    return toolError("invalid_tool_arguments", argumentsValidation.message);
  }

  const safetyValidation = validateWriteSafety(
    toolName,
    argumentsValidation.arguments,
    guard,
  );
  if (!safetyValidation.valid) {
    return toolError(safetyValidation.code, safetyValidation.message);
  }

  const id = env.ACCOUNT.idFromName("default");
  const response = await env.ACCOUNT.get(id).fetch("https://account.local/internal/write-tool", {
    method: "POST",
    body: JSON.stringify({
      name: toolName,
      arguments: safetyValidation.arguments,
      dryRun: guard.dryRun,
      env: {
        THINGS_BASE_URL: env.THINGS_BASE_URL,
        THINGS_EMAIL: env.THINGS_EMAIL,
        THINGS_PASSWORD: env.THINGS_PASSWORD,
      },
      safety: safetyValidation.safety,
    }),
  });

  if (!response.ok) {
    return toolError(
      "write_tool_unavailable",
      "The guarded write path could not complete the command.",
    );
  }

  const result = (await response.json()) as JsonObject;
  if (isObject(result) && result.isError === true) {
    return toolErrorFromResult(result);
  }

  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function toolErrorFromResult(result: JsonObject): JsonObject {
  const error = isObject(result.error) ? result.error : {};
  const code = typeof error.code === "string" ? error.code : "write_tool_error";
  const message =
    typeof error.message === "string"
      ? error.message
      : "The guarded write path refused the command.";
  return { ...toolError(code, message),
    content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
}

async function callReadTool(
  env: WorkerEnv,
  toolName: ToolName,
  args: JsonObject,
): Promise<JsonObject> {
  const id = env.ACCOUNT.idFromName("default");
  const response = await env.ACCOUNT.get(id).fetch("https://account.local/internal/read-tool", {
    method: "POST",
    body: JSON.stringify({ name: toolName, arguments: args }),
  });

  if (!response.ok) {
    return {
      error: {
        code: "read_tool_unavailable",
        message: "The local Things mirror could not serve the read request.",
      },
    };
  }

  return (await response.json()) as JsonObject;
}

function validateToolArguments(
  toolName: ToolName,
  args: unknown,
): { valid: true; arguments: JsonObject } | { valid: false; message: string } {
  const toolArguments = args === undefined ? {} : args;
  if (!isObject(toolArguments)) {
    return { valid: false, message: "Tool arguments must be an object." };
  }

  const schema = TOOL_BY_NAME.get(toolName)?.inputSchema;
  const properties = schema && isObject(schema.properties) ? schema.properties : {};
  const required = schema && Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (typeof key === "string" && !(key in toolArguments)) {
      return { valid: false, message: `${toolName} requires ${key}.` };
    }
  }
  for (const [key, value] of Object.entries(toolArguments)) {
    if (!(key in properties) || !isObject(properties[key]) || !validReadValue(value, properties[key])) {
      return { valid: false, message: `${toolName} received an invalid ${key}.` };
    }
  }
  if (typeof toolArguments.deadlineFrom === "string" && typeof toolArguments.deadlineTo === "string" &&
    toolArguments.deadlineFrom > toolArguments.deadlineTo) {
    return { valid: false, message: "deadlineFrom must not be later than deadlineTo." };
  }

  return { valid: true, arguments: toolArguments };
}


function validReadValue(value: unknown, schema: JsonObject): boolean {
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (schema.type === "string") {
    if (typeof value !== "string") return false;
    if (typeof schema.minLength === "number" && (value.length < schema.minLength || value.trim().length === 0)) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
    if (schema.format === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const date = new Date(value + "T00:00:00.000Z");
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return false;
    }
    return true;
  }
  if (schema.type === "integer") {
    return typeof value === "number" && Number.isSafeInteger(value) &&
      (typeof schema.minimum !== "number" || value >= schema.minimum) &&
      (typeof schema.maximum !== "number" || value <= schema.maximum);
  }
  if (schema.type === "array") {
    return Array.isArray(value) && (typeof schema.maxItems !== "number" || value.length <= schema.maxItems) &&
      (!schema.uniqueItems || new Set(value).size === value.length) &&
      isObject(schema.items) && value.every(item => validReadValue(item, schema.items as JsonObject));
  }
  return false;
}

function toolError(code: string, message: string): JsonObject {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    structuredContent: { error: { code, message } },
  };
}

async function parseJsonRpcRequest(
  request: Request,
): Promise<{ ok: true; value: JsonRpcRequest } | { ok: false; error: JsonObject }> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return {
      ok: false,
      error: { code: -32700, message: "Parse error" },
    };
  }

  if (
    !isObject(body) ||
    body.jsonrpc !== "2.0" ||
    typeof body.method !== "string" ||
    ("id" in body && !isJsonRpcId(body.id))
  ) {
    return {
      ok: false,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  return { ok: true, value: body as unknown as JsonRpcRequest };
}

function jsonRpcResponse(
  id: JsonRpcId,
  error: JsonObject | null,
  result?: JsonObject,
  headers?: HeadersInit,
): Response {
  const body =
    error === null
      ? { jsonrpc: "2.0", id, result }
      : { jsonrpc: "2.0", id, error };
  return headers === undefined ? jsonResponse(body) : jsonResponse(body, { headers });
}

function withMcpHeaders(response: Response, request: Request): Response {
  const headers = new Headers(response.headers);
  const requestedVersion = request.headers.get("mcp-protocol-version");
  headers.set("mcp-protocol-version", headers.get("mcp-protocol-version") ??
    (requestedVersion !== null && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : DEFAULT_PROTOCOL_VERSION));

  const origin = request.headers.get("origin");
  if (origin !== null) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", appendVary(headers.get("vary"), "Origin"));
    headers.set("access-control-allow-methods", "POST, OPTIONS");
    headers.set("access-control-allow-headers", ACCESS_CONTROL_ALLOW_HEADERS);
    headers.set("access-control-expose-headers", ACCESS_CONTROL_EXPOSE_HEADERS);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("content-type");
  return contentType !== null && /^application\/json\s*(;|$)/i.test(contentType);
}

function appendVary(existing: string | null, value: string): string {
  if (!existing) {
    return value;
  }

  const values = new Set(existing.split(",").map((item) => item.trim()));
  values.add(value);
  return [...values].join(", ");
}

async function createSessionId(env: WorkerEnv): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const encodedNonce = base64UrlEncode(nonce);
  const signature = await signSessionNonce(encodedNonce, env);
  return `${encodedNonce}.${signature}`;
}

async function isValidSessionId(sessionId: string, env: WorkerEnv): Promise<boolean> {
  const [nonce, signature, extra] = sessionId.split(".");
  if (!nonce || !signature || extra !== undefined) {
    return false;
  }

  if (!/^[A-Za-z0-9_-]{22}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) {
    return false;
  }

  return signature === (await signSessionNonce(nonce, env));
}

async function signSessionNonce(nonce: string, env: WorkerEnv): Promise<string> {
  const secret = env.MCP_BEARER_TOKEN;
  if (!secret) {
    throw new Error("MCP bearer token is required for session signing");
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(nonce),
  );
  return base64UrlEncode(new Uint8Array(signature)).slice(0, 43);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function validateMcpOrigin(
  request: Request,
  env: WorkerEnv,
): { allowed: boolean } {
  const origin = request.headers.get("origin");
  if (origin === null) {
    return { allowed: true };
  }

  const allowedOrigins = new Set([
    new URL(request.url).origin,
    ...parseAllowedOrigins(env.ALLOWED_ORIGINS),
  ]);

  if (allowedOrigins.has(origin)) {
    return { allowed: true };
  }

  const parsedOrigin = parseUrl(origin);
  if (
    parsedOrigin &&
    ["localhost", "127.0.0.1", "::1"].includes(parsedOrigin.hostname)
  ) {
    return { allowed: true };
  }

  return { allowed: false };
}

function parseAllowedOrigins(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  const origins: string[] = [];
  for (const configuredOrigin of value
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0)) {
    const parsedOrigin = parseUrl(configuredOrigin);
    if (!parsedOrigin || parsedOrigin.origin !== configuredOrigin) {
      console.warn({
        event: "config",
        code: "invalid_allowed_origin",
      });
      continue;
    }

    origins.push(parsedOrigin.origin);
  }

  return origins;
}

function validateMcpProtocolVersion(request: Request): { valid: boolean } {
  const requestedVersion =
    request.headers.get("mcp-protocol-version") ?? DEFAULT_PROTOCOL_VERSION;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedVersion)) {
    return { valid: false };
  }

  return { valid: SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion) };
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function readTool(
  name: (typeof READ_TOOL_NAMES)[number],
  description: string,
  inputSchema: JsonObject = emptyInputSchema(),
): ToolDefinition {
  return {
    name,
    description,
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false },
    securitySchemes: [{ type: "oauth2", scopes: ["mcp:read"] }],
  };
}

function writeTool(
  name: (typeof WRITE_TOOL_NAMES)[number],
  description: string,
): ToolDefinition {
  return {
    name,
    description,
    inputSchema: WRITE_TOOL_SCHEMAS[name],
    annotations: { readOnlyHint: false, destructiveHint: true },
  };
}

export function oauthWritesEnabled(env: WorkerEnv): boolean {
  return writeGuardConfig(env).enabled;
}

function availableTools(_env: WorkerEnv): ToolDefinition[] {
  return TOOLS;
}

function oauthTool(tool: ToolDefinition, live: boolean): ToolDefinition {
  if (!WRITE_TOOL_NAMES.includes(tool.name as WriteToolName)) return tool;
  const properties = isObject(tool.inputSchema.properties)
    ? { ...tool.inputSchema.properties } : {};
  const required = Array.isArray(tool.inputSchema.required)
    ? [...tool.inputSchema.required] : [];
  if (live && !required.includes("commandId")) required.push("commandId");
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties,
      required,
    },
    securitySchemes: [{ type: "oauth2", scopes: ["mcp:read", "mcp:write"] }],
  };
}

function emptyInputSchema(): JsonObject {
  return { type: "object", properties: {}, additionalProperties: false };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}
