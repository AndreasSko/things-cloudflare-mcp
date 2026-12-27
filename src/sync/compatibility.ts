import { HistoryOperation } from "../things/types";

// The latch is account-wide (the Durable Object is the account boundary).
// It survives subsequent syncs, cursor changes, mirror restores and restarts.
// Historical warnings are not retroactively interpreted as new incompatibility.
type Sql = DurableObjectStorage["sql"];

export const WRITE_COMPATIBILITY_BLOCK_KEY = "write_compatibility_block";
export const WRITE_COMPATIBILITY_ERROR = "write_compatibility_blocked";
export const WRITE_COMPATIBILITY_MESSAGE =
  "Live writes are blocked because Things Cloud exposed an unsupported schema or history entity. Review protocol compatibility before re-enabling writes.";

export type CompatibilityBlockReason =
  | "unsupported_history_schema"
  | "unsupported_history_entity"
  | "unsupported_history_operation";

export function readWriteCompatibilityBlock(sql: Sql): string | null {
  return sql.exec<{ value: string }>(
    "SELECT value FROM sync_state WHERE key = ?", WRITE_COMPATIBILITY_BLOCK_KEY,
  ).toArray()[0]?.value ?? null;
}

export const LATCH_COMPATIBILITY_SQL =
  "INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING";

export function latchWriteCompatibilityBlock(sql: Sql, reason: CompatibilityBlockReason): void {
  // Retain the first reason; neither a successful poll nor pruning diagnostics
  // is evidence that it is safe to write again.
  sql.exec(LATCH_COMPATIBILITY_SQL, WRITE_COMPATIBILITY_BLOCK_KEY, reason);
}

// These discriminators are already represented in our protocol fixtures or
// emitted by the supported writer. Prefix matching in the read projection is
// deliberately more permissive and must not establish write compatibility.
const supportedStringEntities = new Set([
  "Task3", "Task4", "Task6", "Task7", "Area2", "Tag3", "ChecklistItem3",
  "Tombstone2", "Settings4", "Settings5",
]);

export function historyEntryBlockReason(entity: string | number, operation: number): CompatibilityBlockReason | null {
  if (operation !== HistoryOperation.Create && operation !== HistoryOperation.Modify && operation !== HistoryOperation.Delete) {
    return "unsupported_history_operation";
  }
  return isSupportedHistoryEntity(entity) ? null : "unsupported_history_entity";
}

function isSupportedHistoryEntity(entity: string | number): boolean {
  return typeof entity === "number"
    ? Number.isInteger(entity) && entity >= 0 && entity <= 4
    : supportedStringEntities.has(entity);
}
