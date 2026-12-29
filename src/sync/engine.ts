import { historyEntryBlockReason, latchWriteCompatibilityBlock } from "./compatibility";
import { createThingsClient, ThingsClientError, type ThingsClient, type CompatibilityIssue } from "../things/client";
import { decodeThingsNote } from "../things/notes";
import {
  EntityType,
  HistoryOperation,
  isTerminalPage,
  nextStartIndex,
  parseHistorySlot,
  type HistoryPageResponse,
  type HistorySlot,
  unixSecondsToIso,
} from "../things/types";

export const MAX_PAGES_PER_SYNC = 50;
export const MAX_ITEMS_PER_SYNC = 5_000;
export const MAX_SYNC_DURATION_MS = 25_000;
export const MAX_RAW_HISTORY_RETENTION = 10_000;

type Sql = DurableObjectStorage["sql"];

export interface SyncEnv {
  THINGS_EMAIL?: string;
  THINGS_PASSWORD?: string;
  THINGS_BASE_URL?: string;
}

export interface SyncRunResult {
  ok: boolean;
  runId: string;
  status: "success" | "partial" | "failed";
  historyKeyId: string | null;
  startIndex: number;
  endIndex: number;
  serverHead: number | null;
  pagesProcessed: number;
  itemsProcessed: number;
  partialReason: string | null;
  errorCode: string | null;
  retryAt?: number;
  diagnostics: SyncDiagnostics;
}

interface SyncDiagnostics {
  budgets: {
    maxPagesPerSync: number;
    maxItemsPerSync: number;
    maxSyncDurationMs: number;
    pageBudgetReached: boolean;
    itemBudgetReached: boolean;
    durationBudgetReached: boolean;
  };
  retention: {
    maxRawHistoryRetention: number;
    prunedRawHistoryItems: number;
    retainedRawHistoryItems: number;
  };
  compatibilityIssue?: CompatibilityIssue;
  requests: ThingsClient["diagnostics"];
  unknownItems: number;
}

interface SyncCursor {
  historyKeyId: string | null;
  serverIndex: number;
  rawHistoryRetention: number;
  retainedRawHistoryItems: number;
  notBefore: number;
}

interface AppliedPage {
  itemsProcessed: number;
  unknownItems: number;
}

export async function syncNow(
  ctx: DurableObjectState,
  env: SyncEnv,
  trigger = "manual",
): Promise<SyncRunResult> {
  if (!env.THINGS_EMAIL || !env.THINGS_PASSWORD) {
    return failedBeforeRun(ctx.storage.sql, trigger, "things_credentials_missing");
  }

  const clientOptions = env.THINGS_BASE_URL
    ? { baseUrl: env.THINGS_BASE_URL }
    : {};
  const client = createThingsClient(env.THINGS_EMAIL, env.THINGS_PASSWORD, clientOptions);
  const runId = crypto.randomUUID();
  const startedAtMs = Date.now();
  const cursor = loadCursor(ctx.storage.sql);
  const integrityError = ctx.storage.sql.exec<{ value: string }>(
    "SELECT value FROM sync_state WHERE key = 'mirror_integrity_error'").toArray()[0]?.value;
  if (integrityError !== undefined) return failedBeforeRun(ctx.storage.sql, trigger, integrityError);
  if (cursor.notBefore > Date.now()) {
    return { ...failedBeforeRun(ctx.storage.sql, trigger, "sync_backoff"), retryAt: cursor.notBefore };
  }
  let historyKeyId = cursor.historyKeyId;
  let serverIndex = cursor.serverIndex;
  let startIndex = serverIndex;
  let serverHead: number | null = null;
  let pagesProcessed = 0;
  let itemsProcessed = 0;
  let unknownItems = 0;
  let partialReason: string | null = null;
  let prunedRawHistoryItems = 0;
  let retainedRawHistoryItems = cursor.retainedRawHistoryItems;

  insertRun(ctx.storage.sql, {
    historyKeyId,
    runId,
    startIndex,
    trigger,
  });

  try {
    await client.verifyAccount();

    if (historyKeyId === null) {
      const selected = await client.selectBestHistory();
      historyKeyId = selected.id;
      serverHead = selected.meta.latestServerIndex;
      startIndex = 0;
      serverIndex = 0;
      saveSelectedHistory(ctx.storage.sql, historyKeyId, serverHead, serverIndex);
    } else {
      const meta = await client.getHistoryMeta(historyKeyId);
      serverHead = meta.latestServerIndex;
      saveHistoryMeta(ctx.storage.sql, historyKeyId, serverHead);
      if (serverHead < serverIndex) {
        throw Object.assign(new Error("Selected history head regressed"), { name: "history_rebuild_required" });
      }
    }

    while (true) {
      if (pagesProcessed >= MAX_PAGES_PER_SYNC) {
        partialReason = "page_budget";
        break;
      }
      if (itemsProcessed >= MAX_ITEMS_PER_SYNC) {
        partialReason = "item_budget";
        break;
      }
      if (Date.now() - startedAtMs >= MAX_SYNC_DURATION_MS) {
        partialReason = "duration_budget";
        break;
      }

      const page = await client.fetchItemsPage(historyKeyId, serverIndex);
      // A commit can land between metadata and page requests. The observed
      // page high-water mark is an exclusive head, never a consumed cursor.
      if (page["current-item-index"] > (serverHead ?? 0)) {
        serverHead = page["current-item-index"];
        saveHistoryMeta(ctx.storage.sql, historyKeyId, serverHead);
      }
      if (isTerminalPage(page)) {
        if (serverHead !== null && serverIndex < serverHead) {
          partialReason = "empty_page_before_head";
        }
        break;
      }

      const pageStartIndex = serverIndex;
      const applied = applyHistoryPage(ctx, {
        historyKeyId,
        page,
        startIndex: pageStartIndex,
        runId,
      });
      pagesProcessed += 1;
      itemsProcessed += applied.itemsProcessed;
      unknownItems += applied.unknownItems;
      serverIndex = nextStartIndex(pageStartIndex, page);

      if (itemsProcessed >= MAX_ITEMS_PER_SYNC) {
        partialReason = "item_budget";
        break;
      }
      if (Date.now() - startedAtMs >= MAX_SYNC_DURATION_MS) {
        partialReason = "duration_budget";
        break;
      }
    }

    if (serverHead !== null && serverIndex === serverHead) {
      partialReason = null;
    }

    const retention = ctx.storage.transactionSync(() =>
      pruneRawHistory(ctx.storage.sql, cursor.rawHistoryRetention));
    prunedRawHistoryItems = retention.prunedRawHistoryItems;
    retainedRawHistoryItems = retention.retainedRawHistoryItems;

    const status = partialReason === null ? "success" : "partial";
    const diagnostics = buildDiagnostics({
      client,
      cursor,
      pagesProcessed,
      itemsProcessed,
      unknownItems,
      partialReason,
      prunedRawHistoryItems,
      retainedRawHistoryItems,
    });
    finishRun(ctx.storage.sql, {
      diagnostics,
      endIndex: serverIndex,
      errorCode: null,
      historyKeyId,
      itemsProcessed,
      pagesProcessed,
      runId,
      status,
    });
    return {
      ok: true,
      runId,
      status,
      historyKeyId,
      startIndex,
      endIndex: serverIndex,
      serverHead,
      pagesProcessed,
      itemsProcessed,
      partialReason,
      errorCode: null,
      diagnostics,
    };
  } catch (error) {
    // A vanished selected history needs an explicit quota-aware rebuild. Never
    // continue a different history at this history's cursor.
    const errorCode = historyKeyId !== null && error instanceof ThingsClientError && String(error.code) === "404"
      ? "history_rebuild_required" : syncErrorCode(error);
    if (errorCode === "unsupported_history_schema") {
      latchWriteCompatibilityBlock(ctx.storage.sql, "unsupported_history_schema");
    }
    if (errorCode === "history_rebuild_required") {
      setSyncState(ctx.storage.sql, "mirror_integrity_error", errorCode);
    }
    const diagnostics = buildDiagnostics({
      client,
      cursor,
      pagesProcessed,
      itemsProcessed,
      unknownItems,
      partialReason,
      prunedRawHistoryItems,
      retainedRawHistoryItems,
    });
    if (error instanceof ThingsClientError && error.compatibilityIssue) {
      diagnostics.compatibilityIssue = error.compatibilityIssue;
    }
    finishRun(ctx.storage.sql, {
      diagnostics,
      endIndex: serverIndex,
      errorCode,
      historyKeyId,
      itemsProcessed,
      pagesProcessed,
      runId,
      status: "failed",
    });

    return {
      ok: false,
      runId,
      status: "failed",
      historyKeyId,
      startIndex,
      endIndex: serverIndex,
      serverHead,
      pagesProcessed,
      itemsProcessed,
      partialReason,
      errorCode,
      ...(error instanceof ThingsClientError && error.retryAt !== undefined
        ? { retryAt: error.retryAt } : {}),
      diagnostics,
    };
  }
}

function failedBeforeRun(
  sql: Sql,
  trigger: string,
  errorCode: string,
): SyncRunResult {
  const runId = crypto.randomUUID();
  const diagnostics = emptyDiagnostics();

  insertRun(sql, {
    historyKeyId: null,
    runId,
    startIndex: 0,
    trigger,
  });
  finishRun(sql, {
    diagnostics,
    endIndex: 0,
    errorCode,
    historyKeyId: null,
    itemsProcessed: 0,
    pagesProcessed: 0,
    runId,
    status: "failed",
  });

  return {
    ok: false,
    runId,
    status: "failed",
    historyKeyId: null,
    startIndex: 0,
    endIndex: 0,
    serverHead: null,
    pagesProcessed: 0,
    itemsProcessed: 0,
    partialReason: null,
    errorCode,
    diagnostics,
  };
}

function loadCursor(sql: Sql): SyncCursor {
  const rows = sql
    .exec<{ key: string; value: string }>("SELECT key, value FROM sync_state")
    .toArray();
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const retention = numberFromState(
    values.get("raw_history_retention"),
    MAX_RAW_HISTORY_RETENTION,
  );

  if (!values.has("raw_history_retention")) {
    setSyncState(sql, "raw_history_retention", String(retention));
  }
  let retained = numberFromState(values.get("raw_history_count"), -1);
  if (retained < 0) {
    retained = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM raw_history_items").toArray()[0]?.count ?? 0;
    setSyncState(sql, "raw_history_count", String(retained));
  }

  return {
    historyKeyId: values.get("history_key_id") ?? null,
    serverIndex: numberFromState(values.get("server_index"), 0),
    rawHistoryRetention: retention,
    retainedRawHistoryItems: retained,
    notBefore: numberFromState(values.get("sync_retry_at"), 0),
  };
}

function applyHistoryPage(
  ctx: DurableObjectState,
  input: {
    historyKeyId: string;
    page: HistoryPageResponse;
    runId: string;
    startIndex: number;
  },
): AppliedPage {
  return ctx.storage.transactionSync(() => {
    let itemsProcessed = 0;
    let unknownItems = 0;
    let insertedSlots = 0;

    input.page.items.forEach((slot, slotOffset) => {
      const historyIndex = input.startIndex + slotOffset;
      const slotId = `${input.historyKeyId}:${historyIndex}`;
      const inserted = ctx.storage.sql.exec<{ inserted: number }>(
        `INSERT INTO raw_history_items
          (history_key_id, history_index, slot_id, payload_json)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(history_key_id, history_index, slot_id) DO NOTHING
          RETURNING 1 AS inserted`,
        input.historyKeyId,
        historyIndex,
        slotId,
        JSON.stringify(slot),
      ).toArray();
      insertedSlots += inserted.length;

      const folded = foldSlot(ctx.storage.sql, {
        historyIndex,
        runId: input.runId,
        slot,
      });
      itemsProcessed += folded.itemsProcessed;
      unknownItems += folded.unknownItems;
    });

    const retained = sqlStateNumber(ctx.storage.sql, "raw_history_count");
    setSyncState(ctx.storage.sql, "raw_history_count", String(retained + insertedSlots));

    setSyncState(ctx.storage.sql, "history_key_id", input.historyKeyId);
    setSyncState(
      ctx.storage.sql,
      "server_index",
      String(nextStartIndex(input.startIndex, input.page)),
    );
    return { itemsProcessed, unknownItems };
  });
}

function foldSlot(
  sql: Sql,
  input: {
    historyIndex: number;
    runId: string;
    slot: HistorySlot;
  },
): AppliedPage {
  let itemsProcessed = 0;
  let unknownItems = 0;

  for (const entry of parseHistorySlot(input.slot)) {
    itemsProcessed += 1;
    const reason = historyEntryBlockReason(entry.originalEntityType, entry.operation);
    if (reason !== null) {
      latchWriteCompatibilityBlock(sql, reason);
      unknownItems += 1;
      if (reason === "unsupported_history_operation") continue;
      sql.exec(
        `INSERT INTO sync_events (run_id, level, code, message)
          VALUES (?, 'warn', 'unknown_item_kind', ?)`,
        input.runId,
        `Unknown Things entity type ${entry.originalEntityType} for ${entry.uuid}`,
      );
      continue;
    }
    if (isTombstoneEntity(entry.entityType, entry.payload)) {
      softDeleteById(sql, tombstoneDeletedId(entry.payload), input.historyIndex);
      continue;
    }
    // These captured preference entities do not represent task/account data
    // exposed by this MCP. Other unrecognized kinds still remain diagnostic.
    if (entry.originalEntityType === "Settings4" || entry.originalEntityType === "Settings5") continue;

    if (!entry.isKnownEntityType) {
      latchWriteCompatibilityBlock(sql, "unsupported_history_entity");
      unknownItems += 1;
      sql.exec(
        `INSERT INTO sync_events (run_id, level, code, message)
          VALUES (?, 'warn', 'unknown_item_kind', ?)`,
        input.runId,
        `Unknown Things entity type ${entry.originalEntityType} for ${entry.uuid}`,
      );
      continue;
    }

    if (entry.isTombstone || entry.operation === HistoryOperation.Delete) {
      softDelete(sql, entry.entityType, entry.uuid, input.historyIndex);
      continue;
    }

    switch (entry.entityType) {
      case EntityType.Task:
      case EntityType.Project:
        upsertTask(
          sql,
          entry.uuid,
          mergePayload(sql, "tasks", entry.uuid, entry.operation, entry.payload),
          input.historyIndex,
          projectTaskNote(sql, input.runId, entry.uuid, entry.operation, entry.payload),
        );
        break;
      case EntityType.Area:
        upsertArea(
          sql,
          entry.uuid,
          mergePayload(sql, "areas", entry.uuid, entry.operation, entry.payload),
        );
        break;
      case EntityType.Tag:
        upsertTag(
          sql,
          entry.uuid,
          mergePayload(sql, "tags", entry.uuid, entry.operation, entry.payload),
        );
        break;
      case EntityType.ChecklistItem:
        upsertChecklistItem(
          sql,
          entry.uuid,
          mergePayload(sql, "checklist_items", entry.uuid, entry.operation, entry.payload),
        );
        break;
    }
  }

  return { itemsProcessed, unknownItems };
}

function mergePayload(
  sql: Sql,
  tableName: "tasks" | "areas" | "tags" | "checklist_items",
  uuid: string,
  operation: number,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (operation !== HistoryOperation.Modify) {
    return payload;
  }

  const previous = sql
    .exec<{ payload_json: string }>(
      `SELECT payload_json FROM ${tableName} WHERE id = ? LIMIT 1`,
      uuid,
    )
    .toArray()[0];
  if (previous === undefined) {
    return payload;
  }

  // History modifications contain only changed fields. Presence, including an
  // explicit null or empty array, replaces the old value; absence preserves it.
  return { ...JSON.parse(previous.payload_json) as Record<string, unknown>, ...payload };
}

const KEEP_NOTE = Symbol("keep note");

/**
 * Returns the projected text, KEEP_NOTE when the entry leaves the note as it
 * was, or null when the note is unknown.
 */
function projectTaskNote(
  sql: Sql,
  runId: string,
  uuid: string,
  operation: number,
  payload: Record<string, unknown>,
): string | null | typeof KEEP_NOTE {
  if (!Object.hasOwn(payload, "nt")) return operation === HistoryOperation.Create ? "" : KEEP_NOTE;
  const wire = payload.nt;
  const delta = wire !== null && typeof wire === "object" && "t" in wire && wire.t === 2;
  const previous = delta ? sql.exec<{ notes_text: string | null }>(
    "SELECT notes_text FROM tasks WHERE id = ? LIMIT 1", uuid).toArray()[0]?.notes_text : undefined;
  const decoded = decodeThingsNote(wire, previous);
  if (decoded.ok) return decoded.text;
  // Old histories contain note formats we cannot read, and a delta on top of
  // such a note has no base. Skipping them must not stop the whole sync, but
  // the note must read as unknown, never as empty: append/prepend refuse an
  // unknown base instead of overwriting the real note. Corrupt data still fails.
  if (decoded.code === "unsupported_note" || decoded.code === "missing_note_base") {
    sql.exec(
      `INSERT INTO sync_events (run_id, level, code, message)
        VALUES (?, 'warn', ?, ?)`,
      runId,
      `note_${decoded.code}`,
      `Notes for ${uuid} could not be decoded and are marked unknown`,
    );
    return null;
  }
  throw Object.assign(new Error(`Note projection failed for ${uuid}`), { name: `note_${decoded.code}` });
}

function upsertTask(
  sql: Sql,
  uuid: string,
  payload: Record<string, unknown>,
  historyIndex: number,
  notesText: string | null | typeof KEEP_NOTE,
): void {
  const sr = optionalNumber(payload.sr);
  const tir = optionalNumber(payload.tir);
  sql.exec(
    `INSERT INTO tasks (
        id, title, st, sr, sr_iso, tir, tir_iso, ti, sb, ss, tp, deadline,
        area_id, project_id, heading_id, tr, ix, payload_json, notes_text, deleted_at,
        deleted_by_history_index, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        st = excluded.st,
        sr = excluded.sr,
        sr_iso = excluded.sr_iso,
        tir = excluded.tir,
        tir_iso = excluded.tir_iso,
        ti = excluded.ti,
        sb = excluded.sb,
        ss = excluded.ss,
        tp = excluded.tp,
        deadline = excluded.deadline,
        area_id = excluded.area_id,
        project_id = excluded.project_id,
        heading_id = excluded.heading_id,
        tr = excluded.tr,
        ix = excluded.ix,
        payload_json = excluded.payload_json,
        notes_text = CASE WHEN ? THEN tasks.notes_text ELSE excluded.notes_text END,
        deleted_at = NULL,
        deleted_by_history_index = NULL,
        updated_at = CURRENT_TIMESTAMP`,
    uuid,
    optionalString(payload.tt),
    optionalNumber(payload.st),
    sr,
    sr === null ? null : unixSecondsToIso(sr),
    tir,
    tir === null ? null : unixSecondsToIso(tir),
    optionalNumber(payload.ti),
    optionalNumber(payload.sb),
    optionalNumber(payload.ss),
    optionalNumber(payload.tp),
    isoFromOptionalUnix(payload.dd),
    firstString(payload.ar),
    firstString(payload.pr),
    firstString(payload.agr),
    booleanToInteger(payload.tr),
    optionalScalarString(payload.ix),
    JSON.stringify(payload),
    notesText === KEEP_NOTE ? null : notesText,
    notesText === KEEP_NOTE ? 1 : 0,
  );

  sql.exec("DELETE FROM task_tags WHERE task_id = ?", uuid);
  const tagIds = Array.isArray(payload.tg)
    ? payload.tg.filter((tagId): tagId is string => typeof tagId === "string")
    : [];
  for (const tagId of tagIds) {
    sql.exec(
      "INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?, ?)",
      uuid,
      tagId,
    );
  }

}

function upsertArea(sql: Sql, uuid: string, payload: Record<string, unknown>): void {
  sql.exec(
    `INSERT INTO areas (id, title, payload_json, deleted_at, deleted_by_history_index, updated_at)
      VALUES (?, ?, ?, NULL, NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        payload_json = excluded.payload_json,
        deleted_at = NULL,
        deleted_by_history_index = NULL,
        updated_at = CURRENT_TIMESTAMP`,
    uuid,
    optionalString(payload.tt),
    JSON.stringify(payload),
  );
}

function upsertTag(sql: Sql, uuid: string, payload: Record<string, unknown>): void {
  sql.exec(
    `INSERT INTO tags (
        id, title, shortcut, parent_tag_id, payload_json,
        deleted_at, deleted_by_history_index, updated_at
      )
      VALUES (?, ?, ?, ?, ?, NULL, NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        shortcut = excluded.shortcut,
        parent_tag_id = excluded.parent_tag_id,
        payload_json = excluded.payload_json,
        deleted_at = NULL,
        deleted_by_history_index = NULL,
        updated_at = CURRENT_TIMESTAMP`,
    uuid,
    optionalString(payload.tt),
    optionalString(payload.sh),
    firstString(payload.pn),
    JSON.stringify(payload),
  );
}

function upsertChecklistItem(
  sql: Sql,
  uuid: string,
  payload: Record<string, unknown>,
): void {
  sql.exec(
    `INSERT INTO checklist_items (
        id, task_id, title, status, position, payload_json,
        deleted_at, deleted_by_history_index, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        task_id = excluded.task_id,
        title = excluded.title,
        status = excluded.status,
        position = excluded.position,
        payload_json = excluded.payload_json,
        deleted_at = NULL,
        deleted_by_history_index = NULL,
        updated_at = CURRENT_TIMESTAMP`,
    uuid,
    firstString(payload.ts) ?? "",
    optionalString(payload.tt),
    optionalNumber(payload.ss),
    optionalNumber(payload.ix),
    JSON.stringify(payload),
  );
}

function softDelete(
  sql: Sql,
  entityType: number,
  uuid: string,
  historyIndex: number,
): void {
  const tableName = tableNameForEntity(entityType);
  if (tableName === null) {
    return;
  }

  insertDeletedPlaceholder(sql, tableName, uuid);
  sql.exec(
    `UPDATE ${tableName}
      SET deleted_at = CURRENT_TIMESTAMP,
        deleted_by_history_index = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    historyIndex,
    uuid,
  );
}

function tableNameForEntity(entityType: number): string | null {
  switch (entityType) {
    case EntityType.Task:
    case EntityType.Project:
      return "tasks";
    case EntityType.Area:
      return "areas";
    case EntityType.Tag:
      return "tags";
    case EntityType.ChecklistItem:
      return "checklist_items";
    default:
      return null;
  }
}

function isTombstoneEntity(
  entityType: number,
  payload: Record<string, unknown>,
): boolean {
  return Number.isNaN(entityType) && typeof payload.dloid === "string";
}

function tombstoneDeletedId(payload: Record<string, unknown>): string {
  return typeof payload.dloid === "string" ? payload.dloid : "";
}

function softDeleteById(sql: Sql, uuid: string, historyIndex: number): void {
  if (uuid.length === 0) {
    return;
  }

  for (const tableName of ["tasks", "areas", "tags", "checklist_items"] as const) {
    const existing = sql
      .exec<{ id: string }>(`SELECT id FROM ${tableName} WHERE id = ? LIMIT 1`, uuid)
      .toArray()[0];
    if (existing !== undefined) {
      insertDeletedPlaceholder(sql, tableName, uuid);
      sql.exec(
        `UPDATE ${tableName}
          SET deleted_at = CURRENT_TIMESTAMP,
            deleted_by_history_index = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        historyIndex,
        uuid,
      );
      return;
    }
  }
}

function insertDeletedPlaceholder(sql: Sql, tableName: string, uuid: string): void {
  switch (tableName) {
    case "tasks":
      sql.exec(
        `INSERT OR IGNORE INTO tasks (id, payload_json, deleted_at)
          VALUES (?, '{}', CURRENT_TIMESTAMP)`,
        uuid,
      );
      break;
    case "areas":
    case "tags":
      sql.exec(
        `INSERT OR IGNORE INTO ${tableName} (id, payload_json, deleted_at)
          VALUES (?, '{}', CURRENT_TIMESTAMP)`,
        uuid,
      );
      break;
    case "checklist_items":
      sql.exec(
        `INSERT OR IGNORE INTO checklist_items
          (id, task_id, payload_json, deleted_at)
          VALUES (?, '', '{}', CURRENT_TIMESTAMP)`,
        uuid,
      );
      break;
  }
}

function saveSelectedHistory(
  sql: Sql,
  historyKeyId: string,
  serverHead: number,
  serverIndex: number,
): void {
  sql.exec(
    `INSERT INTO history_keys (id, latest_index, selected, updated_at)
      VALUES (?, ?, 1, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        latest_index = excluded.latest_index,
        selected = 1,
        updated_at = CURRENT_TIMESTAMP`,
    historyKeyId,
    serverHead,
  );
  sql.exec("UPDATE history_keys SET selected = 0 WHERE id != ?", historyKeyId);
  setSyncState(sql, "history_key_id", historyKeyId);
  setSyncState(sql, "server_index", String(serverIndex));
}

function saveHistoryMeta(sql: Sql, historyKeyId: string, serverHead: number): void {
  sql.exec(
    `INSERT INTO history_keys (id, latest_index, selected, updated_at)
      VALUES (?, ?, 1, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        latest_index = excluded.latest_index,
        selected = 1,
        updated_at = CURRENT_TIMESTAMP`,
    historyKeyId,
    serverHead,
  );
}

function insertRun(
  sql: Sql,
  input: {
    historyKeyId: string | null;
    runId: string;
    startIndex: number;
    trigger: string;
  },
): void {
  sql.exec(
    `INSERT INTO sync_runs (
        id, trigger, status, history_key_id, start_index,
        end_index, items_processed, pages_processed
      )
      VALUES (?, ?, 'running', ?, ?, ?, 0, 0)`,
    input.runId,
    input.trigger,
    input.historyKeyId,
    input.startIndex,
    input.startIndex,
  );
}

function finishRun(
  sql: Sql,
  input: {
    diagnostics: SyncDiagnostics;
    endIndex: number;
    errorCode: string | null;
    historyKeyId: string | null;
    itemsProcessed: number;
    pagesProcessed: number;
    runId: string;
    status: "success" | "partial" | "failed";
  },
): void {
  sql.exec(
    `UPDATE sync_runs
      SET status = ?,
        finished_at = CURRENT_TIMESTAMP,
        end_index = ?,
        items_processed = ?,
        pages_processed = ?,
        error_code = ?,
        history_key_id = ?,
        diagnostics_json = ?
      WHERE id = ?`,
    input.status,
    input.endIndex,
    input.itemsProcessed,
    input.pagesProcessed,
    input.errorCode,
    input.historyKeyId,
    JSON.stringify(input.diagnostics),
    input.runId,
  );
}

function pruneRawHistory(
  sql: Sql,
  maxRawHistoryRetention: number,
): { prunedRawHistoryItems: number; retainedRawHistoryItems: number } {
  const retainedBefore = sqlStateNumber(sql, "raw_history_count");
  if (retainedBefore <= maxRawHistoryRetention) {
    return {
      prunedRawHistoryItems: 0,
      retainedRawHistoryItems: retainedBefore,
    };
  }

  // The natural rowid index visits only excess oldest rows, rather than
  // sorting/counting the entire retained history on every idle alarm.
  const deleted = sql.exec<{ rowid: number }>(
    `DELETE FROM raw_history_items WHERE rowid IN (
      SELECT rowid FROM raw_history_items ORDER BY rowid LIMIT ?
    ) RETURNING rowid`, retainedBefore - maxRawHistoryRetention,
  ).toArray().length;
  const retainedAfter = retainedBefore - deleted;
  setSyncState(sql, "raw_history_count", String(retainedAfter));
  return {
    prunedRawHistoryItems: retainedBefore - retainedAfter,
    retainedRawHistoryItems: retainedAfter,
  };
}

function sqlStateNumber(sql: Sql, key: string): number {
  const value = sql.exec<{ value: string }>(
    "SELECT value FROM sync_state WHERE key = ?", key).toArray()[0]?.value;
  return numberFromState(value, 0);
}

function setSyncState(sql: Sql, key: string, value: string): void {
  sql.exec(
    `INSERT INTO sync_state (key, value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = CURRENT_TIMESTAMP`,
    key,
    value,
  );
}

function buildDiagnostics(input: {
  client: ThingsClient;
  cursor: SyncCursor;
  pagesProcessed: number;
  itemsProcessed: number;
  unknownItems: number;
  partialReason: string | null;
  prunedRawHistoryItems: number;
  retainedRawHistoryItems: number;
}): SyncDiagnostics {
  return {
    budgets: {
      maxPagesPerSync: MAX_PAGES_PER_SYNC,
      maxItemsPerSync: MAX_ITEMS_PER_SYNC,
      maxSyncDurationMs: MAX_SYNC_DURATION_MS,
      pageBudgetReached: input.partialReason === "page_budget",
      itemBudgetReached: input.partialReason === "item_budget",
      durationBudgetReached: input.partialReason === "duration_budget",
    },
    retention: {
      maxRawHistoryRetention: input.cursor.rawHistoryRetention,
      prunedRawHistoryItems: input.prunedRawHistoryItems,
      retainedRawHistoryItems: input.retainedRawHistoryItems,
    },
    requests: input.client.diagnostics,
    unknownItems: input.unknownItems,
  };
}

function emptyDiagnostics(): SyncDiagnostics {
  return {
    budgets: {
      maxPagesPerSync: MAX_PAGES_PER_SYNC,
      maxItemsPerSync: MAX_ITEMS_PER_SYNC,
      maxSyncDurationMs: MAX_SYNC_DURATION_MS,
      pageBudgetReached: false,
      itemBudgetReached: false,
      durationBudgetReached: false,
    },
    retention: {
      maxRawHistoryRetention: MAX_RAW_HISTORY_RETENTION,
      prunedRawHistoryItems: 0,
      retainedRawHistoryItems: 0,
    },
    requests: [],
    unknownItems: 0,
  };
}

function syncErrorCode(error: unknown): string {
  if (error instanceof ThingsClientError) {
    return String(error.code);
  }
  return error instanceof Error ? error.name : "unknown";
}

function numberFromState(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function firstString(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.find((item): item is string => typeof item === "string") ?? null;
  }
  return null;
}

function optionalScalarString(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanToInteger(value: unknown): number {
  return value === true ? 1 : 0;
}

function isoFromOptionalUnix(value: unknown): string | null {
  const seconds = optionalNumber(value);
  return seconds === null ? null : unixSecondsToIso(seconds);
}
