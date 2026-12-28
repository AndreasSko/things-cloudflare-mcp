import { historyEntryBlockReason, LATCH_COMPATIBILITY_SQL, WRITE_COMPATIBILITY_BLOCK_KEY } from "./compatibility";
import type { HistorySlot } from "../things/types";
type SqlValue = string | number | null;
type SnapshotRow = Record<string, SqlValue>;

const TABLE_COLUMNS = {
  tasks: ["id", "title", "st", "sr", "tir", "ti", "sb", "ss", "tp", "deadline", "area_id", "project_id", "heading_id", "tr", "ix", "payload_json", "deleted_at", "deleted_by_history_index", "updated_at", "sr_iso", "tir_iso", "notes_text"],
  areas: ["id", "title", "payload_json", "deleted_at", "deleted_by_history_index", "updated_at"],
  tags: ["id", "title", "shortcut", "parent_tag_id", "payload_json", "deleted_at", "deleted_by_history_index", "updated_at"],
  checklist_items: ["id", "task_id", "title", "status", "position", "payload_json", "deleted_at", "deleted_by_history_index", "updated_at"],
  task_tags: ["task_id", "tag_id"],
} as const;
type TableName = keyof typeof TABLE_COLUMNS;
const TABLES = Object.keys(TABLE_COLUMNS) as TableName[];
const MAX_SNAPSHOT_ROWS = 40_000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ROWS_WRITTEN = 40_000;
const NUMERIC_COLUMNS = new Set(["st", "ti", "sb", "tp", "tr", "deleted_by_history_index", "status", "position"]);
const NUMERIC_TEXT_COLUMNS = new Set(["sr", "tir", "ss", "ix"]);
const UTF8 = new TextEncoder();

export interface MirrorSnapshot {
  historyKeyId: string;
  serverIndex: number;
  capturedAt: string;
  tables: Record<TableName, SnapshotRow[]>;
  // Optional contiguous raw slots already folded into all five snapshot tables.
  // They permit a repair while ordinary sync is blocked by the integrity gate.
  historyTail?: { startIndex: number; items: HistorySlot[] };
}

interface TableDiff {
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
}

export interface MirrorRestoreResult {
  historyKeyId: string;
  serverIndex: number;
  snapshotSha256: string;
  rowsRead: number;
  rowsWritten: number;
  tables: Record<TableName, TableDiff>;
}

export interface MirrorHeadVerification {
  mode: "operator" | "live";
  checkedAt: number;
}

export class MirrorRestoreError extends Error {
  constructor(readonly code: "invalid_snapshot" | "history_mismatch" | "cursor_mismatch" | "write_budget_exceeded" | "sql_metrics_unavailable" | "head_check_expired", message: string) {
    super(message);
    this.name = "MirrorRestoreError";
  }
}

/** A short-lived operator secret records a CLI GET when Workers cannot send
 * the credential safely. It authorizes only the separately pinned snapshot. */
export function validateOperatorHeadCheck(
  encoded: string,
  snapshot: MirrorSnapshot,
  approvedSha256: string,
  now = Date.now(),
): boolean {
  try {
    const proof: unknown = JSON.parse(encoded);
    if (!object(proof) || Object.keys(proof).length !== 4
      || proof.snapshotSha256 !== approvedSha256
      || proof.historyKeyId !== snapshot.historyKeyId
      || proof.serverIndex !== snapshot.serverIndex
      || typeof proof.checkedAt !== "number" || !Number.isSafeInteger(proof.checkedAt)) return false;
    // Reject a future operator clock and expire the approval before dispatch.
    return proof.checkedAt <= now && now - proof.checkedAt <= 120_000;
  } catch { return false; }
}

export async function mirrorSnapshotFingerprint(input: unknown): Promise<string> {
  return fingerprintValidatedSnapshot(validateMirrorSnapshot(input));
}

async function fingerprintValidatedSnapshot(snapshot: MirrorSnapshot): Promise<string> {
  const canonical = JSON.stringify({ ...snapshot, tables: Object.fromEntries(TABLES.map(table => [table,
    [...snapshot.tables[table]].sort((a, b) => {
      const x = rowKey(table, a); const y = rowKey(table, b);
      return x < y ? -1 : x > y ? 1 : 0;
    }).map(row => Object.fromEntries(TABLE_COLUMNS[table].map(column => [column, row[column] ?? null]))),
  ])) });
  const digest = await crypto.subtle.digest("SHA-256", UTF8.encode(canonical));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Replace derived entity state atomically from an operator-validated snapshot.
 * Write provenance and sync audit rows remain unchanged. A pinned contiguous
 * tail may advance the cursor and raw history together; otherwise both remain
 * unchanged. Callers must gate this operation and check the Cloud head.
 */
export async function applyMirrorSnapshotDiff(
  ctx: DurableObjectState,
  input: unknown,
  options: { maxRowsWritten?: number; headVerification?: MirrorHeadVerification } = {},
): Promise<MirrorRestoreResult> {
  const snapshot = validateMirrorSnapshot(input);
  const maxRowsWritten = options.maxRowsWritten ?? DEFAULT_MAX_ROWS_WRITTEN;
  if (!Number.isSafeInteger(maxRowsWritten) || maxRowsWritten < 0 || maxRowsWritten > DEFAULT_MAX_ROWS_WRITTEN) {
    throw new MirrorRestoreError("invalid_snapshot", "The restore write budget must be an integer between zero and 40000.");
  }
  const snapshotSha256 = await fingerprintValidatedSnapshot(snapshot);
  return ctx.storage.transactionSync(() => {
    const headCheck = options.headVerification;
    if (headCheck !== undefined && (!Number.isSafeInteger(headCheck.checkedAt)
      || headCheck.checkedAt > Date.now() || Date.now() - headCheck.checkedAt > 120_000)) {
      throw new MirrorRestoreError("head_check_expired", "The approved head check expired before the atomic repair.");
    }
    let rowsRead = 0;
    let rowsWritten = 0;
    const execute = (query: string, ...bindings: SqlValue[]): SnapshotRow[] => {
      const cursor = ctx.storage.sql.exec<SnapshotRow>(query, ...bindings);
      const result = cursor.toArray();
      if (!Number.isSafeInteger(cursor.rowsRead) || !Number.isSafeInteger(cursor.rowsWritten)) {
        throw new MirrorRestoreError("sql_metrics_unavailable", "SQLite did not provide row accounting for the atomic restore.");
      }
      rowsRead += cursor.rowsRead;
      rowsWritten += cursor.rowsWritten;
      if (rowsWritten > maxRowsWritten) {
        throw new MirrorRestoreError("write_budget_exceeded", "The atomic restore exceeded its row write budget and was rolled back.");
      }
      return result;
    };
    const state = new Map(execute("SELECT key, value FROM sync_state WHERE key IN ('history_key_id', 'server_index')")
      .map(row => [row.key, row.value]));
    if (state.get("history_key_id") !== snapshot.historyKeyId) {
      throw new MirrorRestoreError("history_mismatch", "The snapshot belongs to a different selected history.");
    }
    const cursor = Number(state.get("server_index"));
    if (!state.has("server_index") || cursor !== (snapshot.historyTail?.startIndex ?? snapshot.serverIndex)) {
      throw new MirrorRestoreError("cursor_mismatch", "The snapshot or its captured tail must begin at the mirror cursor exactly.");
    }
    let retainedAfterTail = 0;
    let prunedSlots = 0;
    if (snapshot.historyTail !== undefined) {
      if (execute("SELECT history_index FROM raw_history_items WHERE history_key_id=? AND history_index>=? LIMIT 1", snapshot.historyKeyId, cursor).length > 0) {
        throw new MirrorRestoreError("cursor_mismatch", "Existing raw history overlaps the captured repair tail.");
      }
      const selected = execute("SELECT latest_index,selected FROM history_keys WHERE id=?", snapshot.historyKeyId)[0];
      if (selected?.selected !== 1 || Number(selected.latest_index) > snapshot.serverIndex) {
        throw new MirrorRestoreError("history_mismatch", "The captured tail cannot replace a newer observed head or unselected history.");
      }
      const retained = Number(execute("SELECT COUNT(*) AS count FROM raw_history_items")[0]?.count) + snapshot.historyTail.items.length;
      const configured = execute("SELECT value FROM sync_state WHERE key='raw_history_retention'")[0]?.value;
      const retention = configured === undefined ? 10_000 : Number(configured);
      prunedSlots = Math.max(0, retained - retention);
      if (!Number.isSafeInteger(retention) || retention < 0 || retention > 10_000 || prunedSlots > 1000) {
        throw new MirrorRestoreError("invalid_snapshot", "The mirror raw history retention is outside the bounded tail repair limits.");
      }
      retainedAfterTail = Math.min(retained, retention);
    }
    const differences = {} as Record<TableName, TableDiff>;
    for (const table of TABLES) {
      const columns = TABLE_COLUMNS[table];
      const existing = new Map(execute(`SELECT ${columns.join(", ")} FROM ${table}`).map(row => [rowKey(table, row), row]));
      const desired = new Map(snapshot.tables[table].map(row => [rowKey(table, row), row]));
      const diff = { inserted: 0, updated: 0, deleted: 0, unchanged: 0 };
      for (const [key, row] of existing) {
        if (!desired.has(key)) {
          execute(table === "task_tags" ? "DELETE FROM task_tags WHERE task_id = ? AND tag_id = ?" : `DELETE FROM ${table} WHERE id = ?`,
            ...(table === "task_tags" ? [row.task_id!, row.tag_id!] : [row.id!]));
          diff.deleted += 1;
        }
      }
      for (const [key, row] of desired) {
        const previous = existing.get(key);
        if (previous === undefined) {
          const insertColumns = columns.filter(column => column !== "updated_at");
          execute(`INSERT INTO ${table} (${insertColumns.join(", ")}) VALUES (${insertColumns.map(() => "?").join(", ")})`,
            ...insertColumns.map(column => row[column] ?? null));
          diff.inserted += 1;
          continue;
        }
        const changed = columns.filter(column => column !== "id" && column !== "task_id" && column !== "tag_id" && column !== "updated_at"
          // Both markers mean deleted; retaining the original timestamp avoids
          // rewriting an indexed column solely because the replay happened later.
          && !(column === "deleted_at" && previous[column] !== null && row[column] !== null)
          && previous[column] !== row[column]);
        // Checklist parent is a mutable relationship, not its primary key.
        if (table === "checklist_items" && previous.task_id !== row.task_id) changed.push("task_id");
        if (changed.length === 0) { diff.unchanged += 1; continue; }
        const assignments = changed.map(column => `${column} = ?`);
        assignments.push("updated_at = CURRENT_TIMESTAMP");
        execute(`UPDATE ${table} SET ${assignments.join(", ")} WHERE id = ?`, ...changed.map(column => row[column] ?? null), row.id!);
        diff.updated += 1;
      }
      differences[table] = diff;
    }
    if (snapshot.historyTail !== undefined) {
      const tail = snapshot.historyTail;
      // Restored slots advance the cursor without passing through the sync fold.
      // Charge the latch to the same atomic restore budget as the cursor.
      checkTail: for (const slot of tail.items) {
        for (const entry of Object.values(slot)) {
          const reason = historyEntryBlockReason(entry.e, entry.t);
          if (reason !== null) {
            execute(LATCH_COMPATIBILITY_SQL, WRITE_COMPATIBILITY_BLOCK_KEY, reason);
            break checkTail;
          }
        }
      }
      tail.items.forEach((slot, offset) => {
        const index = tail.startIndex + offset;
        // A collision aborts the transaction: never silently skip a slot while
        // advancing the cursor over a separately folded snapshot.
        execute("INSERT INTO raw_history_items (history_key_id,history_index,slot_id,payload_json) VALUES (?,?,?,?)",
          snapshot.historyKeyId, index, `${snapshot.historyKeyId}:${index}`, JSON.stringify(slot));
      });
      if (prunedSlots > 0) execute("DELETE FROM raw_history_items WHERE rowid IN (SELECT rowid FROM raw_history_items ORDER BY rowid LIMIT ?)", prunedSlots);
      for (const [key, value] of [["server_index", snapshot.serverIndex], ["raw_history_count", retainedAfterTail]] as const) {
        execute("INSERT INTO sync_state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP", key, String(value));
      }
      execute("UPDATE history_keys SET latest_index=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", snapshot.serverIndex, snapshot.historyKeyId);
    }
    execute("INSERT INTO sync_state (key,value) VALUES ('last_mirror_restore',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      JSON.stringify({ sha256: snapshotSha256, serverIndex: snapshot.serverIndex, restoredAt: new Date().toISOString(),
        ...(headCheck === undefined ? {} : { headVerification: headCheck }),
        ...(snapshot.historyTail === undefined ? {} : { previousServerIndex: cursor, capturedSlots: snapshot.historyTail.items.length, prunedSlots }) }));
    execute("DELETE FROM sync_state WHERE key = 'mirror_integrity_error'");
    return { historyKeyId: snapshot.historyKeyId, serverIndex: snapshot.serverIndex, snapshotSha256, rowsRead, rowsWritten, tables: differences };
  });
}

export function validateMirrorSnapshot(input: unknown): MirrorSnapshot {
  if (!object(input) || Object.keys(input).some(key => !["historyKeyId", "serverIndex", "capturedAt", "tables", "historyTail"].includes(key))
    || typeof input.historyKeyId !== "string" || input.historyKeyId.length === 0 || input.historyKeyId.length > 128
    || !Number.isSafeInteger(input.serverIndex) || Number(input.serverIndex) < 0
    || typeof input.capturedAt !== "string" || !Number.isFinite(Date.parse(input.capturedAt)) || !object(input.tables)
    || Object.keys(input.tables).length !== TABLES.length || Object.keys(input.tables).some(key => !TABLES.includes(key as TableName))) {
    throw new MirrorRestoreError("invalid_snapshot", "The snapshot envelope or table allowlist is invalid.");
  }
  let historyTail: MirrorSnapshot["historyTail"];
  if (input.historyTail !== undefined) {
    const tail = input.historyTail;
    if (!object(tail) || Object.keys(tail).length !== 2 || !Number.isSafeInteger(tail.startIndex) || Number(tail.startIndex) < 0
      || !Array.isArray(tail.items) || tail.items.length < 1 || tail.items.length > 1000
      || Number(tail.startIndex) + tail.items.length !== input.serverIndex) {
      throw new MirrorRestoreError("invalid_snapshot", "The captured history tail must contain 1–1000 contiguous slots ending at the snapshot cursor.");
    }
    const items = tail.items.map(slot => {
      if (!object(slot) || Object.entries(slot).some(([id, entry]) =>
        id.length === 0 || id.length > 128 || !object(entry) || !Number.isSafeInteger(entry.t)
        || !(typeof entry.e === "string" || typeof entry.e === "number" && Number.isFinite(entry.e)) || !object(entry.p))) {
        throw new MirrorRestoreError("invalid_snapshot", "Captured history slots require complete Things history entries.");
      }
      let encoded: string;
      try { encoded = JSON.stringify(slot); } catch { throw new MirrorRestoreError("invalid_snapshot", "Captured history must be JSON."); }
      if (UTF8.encode(encoded).byteLength > MAX_TEXT_BYTES) throw new MirrorRestoreError("invalid_snapshot", "A captured history slot exceeds the SQLite row byte limit.");
      return JSON.parse(encoded) as HistorySlot;
    });
    historyTail = { startIndex: Number(tail.startIndex), items };
  }
  let count = 0;
  const tables = {} as Record<TableName, SnapshotRow[]>;
  for (const table of TABLES) {
    const rows = input.tables[table];
    if (!Array.isArray(rows)) throw new MirrorRestoreError("invalid_snapshot", "Every snapshot table must contain a complete row array.");
    count += rows.length;
    if (count > MAX_SNAPSHOT_ROWS) throw new MirrorRestoreError("invalid_snapshot", "The snapshot row limit was exceeded.");
    const keys = new Set<string>();
    const columns: readonly string[] = TABLE_COLUMNS[table];
    tables[table] = rows.map(row => {
      if (!object(row) || Object.keys(row).some(column => !columns.includes(column))
        || columns.some(column => column !== "updated_at" && !Object.hasOwn(row, column))) {
        throw new MirrorRestoreError("invalid_snapshot", "Snapshot rows must contain only the complete allowed column set.");
      }
      const values = {} as SnapshotRow;
      let rowBytes = 0;
      for (const [column, value] of Object.entries(row)) {
        if (!(value === null || typeof value === "string" && value.length <= MAX_TEXT_BYTES || typeof value === "number" && Number.isFinite(value))) {
          throw new MirrorRestoreError("invalid_snapshot", "Snapshot columns must contain bounded primitive SQLite values.");
        }
        if (value !== null && (NUMERIC_COLUMNS.has(column) ? typeof value !== "number"
          : NUMERIC_TEXT_COLUMNS.has(column) ? !(typeof value === "number" || typeof value === "string" && value.length > 0 && Number.isFinite(Number(value)))
          : typeof value !== "string")) {
          throw new MirrorRestoreError("invalid_snapshot", "Snapshot values do not match their allowed column types.");
        }
        rowBytes += typeof value === "string" ? UTF8.encode(value).byteLength : value === null ? 0 : 8;
        if (rowBytes > MAX_TEXT_BYTES) throw new MirrorRestoreError("invalid_snapshot", "A snapshot row exceeds the SQLite row byte limit.");
        values[column] = value;
      }
      const identifiers = table === "task_tags" ? [values.task_id, values.tag_id] : [values.id];
      if (identifiers.some(id => typeof id !== "string" || id.length === 0 || id.length > 128)) {
        throw new MirrorRestoreError("invalid_snapshot", "Every snapshot row requires nonempty primary identifiers.");
      }
      if (table !== "task_tags") {
        let payload: unknown;
        try { payload = typeof values.payload_json === "string" ? JSON.parse(values.payload_json) : null; } catch { payload = null; }
        if (!object(payload) || table === "tasks" && !(values.notes_text === null || typeof values.notes_text === "string")
          || table === "checklist_items" && typeof values.task_id !== "string") {
          throw new MirrorRestoreError("invalid_snapshot", "Payload JSON, projected notes, or checklist relationships are invalid.");
        }
      }
      const key = rowKey(table, values);
      if (keys.has(key)) throw new MirrorRestoreError("invalid_snapshot", "Duplicate snapshot primary identifiers are not allowed.");
      keys.add(key);
      return values;
    });
  }
  return { historyKeyId: input.historyKeyId, serverIndex: Number(input.serverIndex), capturedAt: input.capturedAt, tables,
    ...(historyTail === undefined ? {} : { historyTail }) };
}

function rowKey(table: TableName, row: SnapshotRow): string {
  return table === "task_tags" ? JSON.stringify([row.task_id, row.tag_id]) : String(row.id);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
