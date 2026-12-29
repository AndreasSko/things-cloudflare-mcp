import { latchWriteCompatibilityBlock, readWriteCompatibilityBlock, WRITE_COMPATIBILITY_ERROR, WRITE_COMPATIBILITY_MESSAGE } from "./sync/compatibility";
import { DurableObject } from "cloudflare:workers";
import { getThingsConfigStatus, type ThingsConfigStatus, type WorkerEnv } from "./env";
import { jsonResponse, notFound } from "./http";
import { syncNow, type SyncRunResult } from "./sync/engine";
import { applyMirrorSnapshotDiff, mirrorSnapshotFingerprint, MirrorRestoreError, validateMirrorSnapshot, validateOperatorHeadCheck, type MirrorHeadVerification } from "./sync/restore";
import { createThingsClient, ThingsClientError } from "./things/client";
import { decodeThingsNote } from "./things/notes";
import { runReadTool, type ReadToolName } from "./tools/read";
import {
  runDryRunWriteTool,
  runLiveWriteTool,
  verifyCommittedWrite,
  replayKnownLiveCommand,
  WRITE_TOOL_SCHEMAS,
  type WriteSafetyScope,
  type WriteToolName,
  type WriteToolRequest,
} from "./tools/write";

export const CURRENT_SCHEMA_VERSION = 9;
export const NORMAL_ALARM_INTERVAL_MS = 5 * 60 * 1000;
export const PARTIAL_ALARM_INTERVAL_MS = 30 * 1000;
export const RETRYABLE_ALARM_INTERVAL_MS = 60 * 1000;
export const TERMINAL_ALARM_INTERVAL_MS = 30 * 60 * 1000;
export const FRESH_MIRROR_MAX_AGE_MS = 5 * 60 * 1000;

const TABLE_NAMES = [
  "schema_meta",
  "sync_state",
  "history_keys",
  "raw_history_items",
  "tasks",
  "areas",
  "tags",
  "checklist_items",
  "task_tags",
  "sync_events",
  "sync_runs",
  "operation_log",
] as const;

export class AccountDurableObject extends DurableObject<WorkerEnv> {
  private syncInFlight: Promise<SyncRunResult> | null = null;
  private syncInProgress = false;
  private writeInProgress = false;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
      await this.ensureAlarmScheduled();
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/status") {
      return jsonResponse({
        ok: true,
        schemaVersion: this.getSchemaVersion(),
        tables: this.getTableNames(),
      });
    }

    if (url.pathname === "/sync") {
      if (this.env.AUTO_SYNC_ENABLED === "false") {
        return jsonResponse({ ok: false, errorCode: "sync_paused" }, { status: 503 });
      }
      if (this.writeInProgress) {
        return jsonResponse({ ok: false, errorCode: "write_in_progress" }, { status: 409 });
      }
      const result = await this.serializedSyncNow("manual");
      return jsonResponse(result, { status: result.ok ? 200 : 503 });
    }

    if (url.pathname === "/internal/diagnostics") {
      const diagnostics = await this.buildDiagnostics();
      return jsonResponse(diagnostics);
    }

    if (url.pathname === "/internal/read-tool") {
      const requestBody = await parseJsonBody(request);
      if (!isReadToolRequest(requestBody)) {
        return jsonResponse({ error: "invalid_read_tool_request" }, { status: 400 });
      }

      if (requestBody.name === "get_sync_status") {
        return jsonResponse(await this.buildDiagnostics());
      }

      const readState = await this.getCachedReadStateForReadTools();
      return jsonResponse(
        runReadTool(
          this.ctx.storage.sql,
          requestBody.name,
          requestBody.arguments,
          this.env.THINGS_TIMEZONE ?? "UTC",
          readState,
        ),
      );
    }

    if (url.pathname === "/internal/mirror-restore") {
      if (!this.env.MIRROR_RESTORE_SHA256) return notFound();
      if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, { status: 405 });
      if (this.syncInProgress || this.writeInProgress) return jsonResponse({ error: "mirror_busy" }, { status: 409 });
      this.writeInProgress = true;
      try {
        const snapshot = validateMirrorSnapshot(await request.json());
        if (await mirrorSnapshotFingerprint(snapshot) !== this.env.MIRROR_RESTORE_SHA256) {
          return jsonResponse({ error: "snapshot_not_approved" }, { status: 403 });
        }
        // Respect an upstream Retry-After. The ordinary alarm cooldown can be
        // caused by this integrity gate, so it must not block its own repair.
        const retryAt = Number(this.getSyncStateValue("sync_retry_at")) || 0;
        if (retryAt > Date.now()) return jsonResponse({ error: "sync_backoff_active", retryAt }, { status: 429 });
        let headVerification: MirrorHeadVerification;
        if (this.env.MIRROR_RESTORE_HEAD_CHECK !== undefined) {
          if (!validateOperatorHeadCheck(this.env.MIRROR_RESTORE_HEAD_CHECK, snapshot, this.env.MIRROR_RESTORE_SHA256)) {
            return jsonResponse({ error: "operator_head_check_invalid_or_expired" }, { status: 409 });
          }
          headVerification = { mode: "operator", checkedAt: (JSON.parse(this.env.MIRROR_RESTORE_HEAD_CHECK) as { checkedAt: number }).checkedAt };
        } else {
          if (!this.env.THINGS_EMAIL || !this.env.THINGS_PASSWORD) return jsonResponse({ error: "things_credentials_missing" }, { status: 503 });
          const client = createThingsClient(this.env.THINGS_EMAIL, this.env.THINGS_PASSWORD,
            this.env.THINGS_BASE_URL ? { baseUrl: this.env.THINGS_BASE_URL } : {});
          const meta = await client.getHistoryMeta(snapshot.historyKeyId);
          if (meta.latestServerIndex !== snapshot.serverIndex) {
            return jsonResponse({ error: "snapshot_cloud_head_changed", serverHead: meta.latestServerIndex }, { status: 409 });
          }
          headVerification = { mode: "live", checkedAt: Date.now() };
        }
        const restored = await applyMirrorSnapshotDiff(this.ctx, snapshot, { headVerification });
        return jsonResponse({ ok: true, ...restored });
      } catch (error) {
        if (error instanceof ThingsClientError && error.code === "unsupported_history_schema") {
          latchWriteCompatibilityBlock(this.ctx.storage.sql, "unsupported_history_schema");
          return jsonResponse({ error: WRITE_COMPATIBILITY_ERROR }, { status: 409 });
        }
        if (error instanceof MirrorRestoreError) return jsonResponse({ error: error.code }, { status: 409 });
        if (error instanceof ThingsClientError && error.retryAt !== undefined) {
          this.setSyncState("sync_retry_at", String(error.retryAt));
          this.setSyncState("sync_not_before", String(error.retryAt));
          return jsonResponse({ error: "mirror_restore_cloud_backoff", retryAt: error.retryAt }, { status: 429 });
        }
        return jsonResponse({ error: "mirror_restore_failed" }, { status: 503 });
      } finally {
        this.writeInProgress = false;
        try {
          await this.ensureAlarmScheduled();
        } catch {
          // Preserve the atomic repair receipt if only alarm storage failed.
          console.error({ event: "mirror_restore_alarm_schedule_failed" });
        }
      }
    }

    if (url.pathname === "/internal/write-tool") {
      const requestBody = await parseJsonBody(request);
      if (!isWriteToolRequest(requestBody)) {
        return jsonResponse({ error: "invalid_write_tool_request" }, { status: 400 });
      }
      if (requestBody.dryRun) {
        return jsonResponse(runDryRunWriteTool(this.ctx.storage.sql, requestBody));
      }

      if (this.env.AUTO_SYNC_ENABLED === "false") {
        return jsonResponse({ isError: true, error: {
          code: "sync_paused",
          message: "Live commands are unavailable while sync is paused.",
        } }, { status: 503 });
      }

      if (this.writeInProgress) {
        return jsonResponse({ isError: true, error: {
          code: "write_in_progress",
          message: "Another live write is in progress.",
        } });
      }
      if (!requestBody.env.THINGS_EMAIL || !requestBody.env.THINGS_PASSWORD) {
        return jsonResponse({ isError: true, error: {
          code: "things_credentials_missing",
          message: "Things Cloud credentials are required for live writes.",
        } });
      }
      this.writeInProgress = true;
      try {
        return jsonResponse(await this.runSingleLiveWrite(requestBody, requestBody.env));
      } finally {
        this.writeInProgress = false;
      }
    }

    return notFound();
  }

  private async runSingleLiveWrite(
    request: WriteToolRequest,
    env: { THINGS_BASE_URL?: string; THINGS_EMAIL?: string; THINGS_PASSWORD?: string },
  ): Promise<Record<string, unknown>> {
    const sql = this.ctx.storage.sql;
    const replay = await replayKnownLiveCommand(sql, request);
    if (replay !== null) {
      if (replay.committed === true) {
        const verification = await verifyCommittedWrite(sql, replay);
        return { ...replay, verification, status: verification.verified ? "verified" : "committed_unverified" };
      }
      return replay;
    }
    if (readWriteCompatibilityBlock(sql) !== null) {
      return { isError: true, error: {
        code: WRITE_COMPATIBILITY_ERROR, message: WRITE_COMPATIBILITY_MESSAGE,
      } };
    }
    const preWriteSync = await this.serializedSyncNow("pre_write");
    if (readWriteCompatibilityBlock(sql) !== null) {
      return { isError: true, error: {
        code: WRITE_COMPATIBILITY_ERROR, message: WRITE_COMPATIBILITY_MESSAGE,
      } };
    }
    if (!preWriteSync.ok || preWriteSync.status !== "success") {
      return { isError: true, error: {
        code: "write_mirror_incomplete",
        message: "Live write stopped because the pre-write sync did not reach the head.",
      } };
    }
    const result = await runLiveWriteTool(sql, request, env);
    if (typeof result.retryAt === "number" && result.retryAt > Date.now()) {
      this.setSyncState("sync_retry_at", String(result.retryAt));
      this.setSyncState("sync_not_before", String(result.retryAt));
      await this.scheduleAlarmAfter(RETRYABLE_ALARM_INTERVAL_MS, "write_retry_after");
    }
    if (isObject(result) && result.committed === true) {
      const syncResult = await this.serializedSyncNow("write_success");
      const verification = syncResult.ok && syncResult.status === "success"
        ? await verifyCommittedWrite(sql, result)
        : { verified: false, reason: "post_write_sync_incomplete" };
      return { ...result, status: verification.verified ? "verified" : "committed_unverified", sync: syncResult, verification };
    }
    return result;
  }

  async alarm(): Promise<void> {
    if (this.env.AUTO_SYNC_ENABLED === "false") {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (this.writeInProgress) {
      await this.scheduleAlarmSooner(PARTIAL_ALARM_INTERVAL_MS, "write_in_progress");
      return;
    }
    let result: SyncRunResult | null = null;
    try {
      result = await this.serializedSyncNow("alarm");
    } finally {
      await this.scheduleNextAlarm(result);
    }
  }

  async getCachedReadStateForReadTools(): Promise<CachedReadState> {
    const mirror = this.getMirrorState();
    const freshness = this.getFreshness(mirror);
    if (this.getSyncStateValue("mirror_integrity_error") !== null) {
      return { status: "sync_unavailable", freshness, warning: "mirror_rebuild_required", diagnostics: await this.buildDiagnostics() };
    }

    if (readWriteCompatibilityBlock(this.ctx.storage.sql) !== null) {
      return {
        status: mirror.empty ? "sync_unavailable" : "cached_stale",
        freshness: { ...freshness, fresh: false },
        warning: WRITE_COMPATIBILITY_ERROR,
        ...(mirror.empty ? { diagnostics: await this.buildDiagnostics() } : {}),
      };
    }
    if (freshness.fresh) {
      return {
        status: "cached",
        freshness,
      };
    }

    if (!mirror.empty) {
      const config = getThingsConfigStatus(this.env);
      if (!config.configured) return {
        status: "cached_stale", freshness, warning: config.error?.code ?? "things_credentials_missing",
      };
      if (this.env.AUTO_SYNC_ENABLED !== "false") {
        await this.scheduleAlarmSooner(PARTIAL_ALARM_INTERVAL_MS, "stale_read");
      }
      return {
        status: "cached_stale",
        freshness,
        warning:
          mirror.serverHead !== null && mirror.serverIndex < mirror.serverHead
            ? "mirror_incomplete_background_sync_scheduled"
            : "mirror_stale_background_sync_scheduled",
      };
    }

    if (this.syncInProgress || this.writeInProgress) {
      return {
        status: "sync_in_progress",
        freshness,
        diagnostics: await this.buildDiagnostics(),
      };
    }

    if (this.env.AUTO_SYNC_ENABLED === "false") {
      return {
        status: "sync_unavailable",
        freshness,
        diagnostics: await this.buildDiagnostics(),
      };
    }

    const syncResult = await this.serializedSyncNow("foreground_read");
    if (!syncResult.ok || syncResult.status === "partial") {
      return {
        status: "sync_unavailable",
        freshness: this.getFreshness(this.getMirrorState()),
        diagnostics: await this.buildDiagnostics(),
      };
    }

    const updatedMirror = this.getMirrorState();
    if (readWriteCompatibilityBlock(this.ctx.storage.sql) !== null) {
      return {
        status: updatedMirror.empty ? "sync_unavailable" : "cached_stale",
        freshness: { ...this.getFreshness(updatedMirror), fresh: false },
        warning: WRITE_COMPATIBILITY_ERROR,
        ...(updatedMirror.empty ? { diagnostics: await this.buildDiagnostics() } : {}),
      };
    }
    return {
      status: "cached",
      freshness: this.getFreshness(updatedMirror),
    };
  }

  private serializedSyncNow(trigger: string): Promise<SyncRunResult> {
    if (this.syncInFlight !== null) {
      return this.syncInFlight;
    }

    this.syncInProgress = true;
    this.syncInFlight = (async () => {
      let result: SyncRunResult | null = null;
      try {
        result = await syncNow(this.ctx, this.env, trigger);
        return result;
      } finally {
        try {
          if (trigger !== "alarm") {
            await this.scheduleNextAlarm(result);
          }
        } finally {
          this.syncInProgress = false;
          this.syncInFlight = null;
        }
      }
    })();
    return this.syncInFlight;
  }

  private async ensureAlarmScheduled(): Promise<void> {
    if (typeof this.ctx.storage.getAlarm !== "function") {
      return;
    }

    if (this.env.AUTO_SYNC_ENABLED === "false") {
      if (await this.ctx.storage.getAlarm() !== null) {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }

    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm !== null) {
      return;
    }

    const interval = getThingsConfigStatus(this.env).configured
      ? NORMAL_ALARM_INTERVAL_MS
      : TERMINAL_ALARM_INTERVAL_MS;
    await this.scheduleAlarmAfter(interval, "initialization");
  }

  private async scheduleNextAlarm(result: SyncRunResult | null): Promise<void> {
    let interval = NORMAL_ALARM_INTERVAL_MS;
    if (result === null) {
      interval = RETRYABLE_ALARM_INTERVAL_MS;
    } else if (result.status === "partial") {
      interval = PARTIAL_ALARM_INTERVAL_MS;
    } else if (isTerminalSyncError(result.errorCode)) {
      interval = TERMINAL_ALARM_INTERVAL_MS;
    } else if (!result.ok) {
      interval = RETRYABLE_ALARM_INTERVAL_MS;
    }

    if (result?.ok) {
      this.ctx.storage.sql.exec("DELETE FROM sync_state WHERE key IN ('sync_not_before', 'sync_retry_at')");
    } else {
      const notBefore = Math.max(result?.retryAt ?? 0, Date.now() + jitteredDelay(interval));
      this.setSyncState("sync_not_before", String(notBefore));
      if (result?.retryAt !== undefined) this.setSyncState("sync_retry_at", String(result.retryAt));
    }
    await this.scheduleAlarmAfter(interval, "sync_result");
  }

  private async scheduleAlarmAfter(baseDelayMs: number, reason: string): Promise<void> {
    if (this.env.AUTO_SYNC_ENABLED === "false") return;
    if (typeof this.ctx.storage.setAlarm !== "function") {
      return;
    }

    const delayMs = jitteredDelay(baseDelayMs);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + delayMs, this.syncNotBefore()));
    this.setSyncState("last_alarm_schedule_reason", reason);
  }

  private async scheduleAlarmSooner(baseDelayMs: number, reason: string): Promise<void> {
    if (this.env.AUTO_SYNC_ENABLED === "false") return;
    if (typeof this.ctx.storage.getAlarm !== "function") {
      return;
    }

    const nextAlarmTime = Math.max(Date.now() + jitteredDelay(baseDelayMs), this.syncNotBefore());
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || currentAlarm > nextAlarmTime) {
      await this.ctx.storage.setAlarm(nextAlarmTime);
      this.setSyncState("last_alarm_schedule_reason", reason);
    }
  }

  private syncNotBefore(): number {
    return numberFromString(this.getSyncStateValue("sync_not_before") ?? undefined, 0);
  }

  private async buildDiagnostics(): Promise<AccountDiagnostics> {
    const mirror = this.getMirrorState();
    const nextAlarmTime = await this.ctx.storage.getAlarm();
    const compatibilityBlock = readWriteCompatibilityBlock(this.ctx.storage.sql);
    return {
      ok: true,
      config: {
        ...getThingsConfigStatus(this.env),
        redacted: true,
        authorizationRateLimitConfigured: Boolean(this.env.OAUTH_RATE_LIMITER),
      },
      selectedHistory: this.getSelectedHistory(mirror.historyKeyId),
      selectedHistoryKey: mirror.historyKeyId,
      cursor: {
        serverIndex: mirror.serverIndex,
        serverHead: mirror.serverHead,
        lag: mirror.serverHead === null ? null : Math.max(0, mirror.serverHead - mirror.serverIndex),
      },
      lastSync: this.getLastSyncRun(),
      alarm: {
        nextAlarmTime,
        scheduleReason: this.getSyncStateValue("last_alarm_schedule_reason"),
        lastResult: this.getLastSyncRun("alarm"),
      },
      nextAlarmTime,
      pageCounts: this.getPageCounts(),
      itemKindDistribution: this.getItemKindDistribution(),
      rowCounts: {
        tasks: this.countNonDeletedRows("tasks"),
        areas: this.countNonDeletedRows("areas"),
        tags: this.countNonDeletedRows("tags"),
        checklistItems: this.countNonDeletedRows("checklist_items"),
      },
      tableCounts: this.getTableCounts(),
      storage: this.getStorageDiagnostics(),
      rawHistoryRetention: this.getRawHistoryRetention(),
      softDeletes: this.getSoftDeleteCounts(),
      classifier: this.getClassifierDiagnostics(),
      freshness: this.getFreshness(mirror),
      syncInProgress: this.syncInProgress,
      writeCompatibility: { blocked: compatibilityBlock !== null, reason: compatibilityBlock },
      recentSyncErrors: this.getRecentSyncErrors(),
    };
  }

  private getMirrorState(): MirrorState {
    const rows = this.ctx.storage.sql
      .exec<{ key: string; value: string }>("SELECT key, value FROM sync_state")
      .toArray();
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const lastFinished = this.ctx.storage.sql
      .exec<{ finished_at: string; end_index: number | null }>(
        `SELECT finished_at, end_index FROM sync_runs
          WHERE status IN ('success', 'partial') AND finished_at IS NOT NULL
          ORDER BY rowid DESC
          LIMIT 1`,
      )
      .toArray()[0];
    const serverIndex = numberFromString(values.get("server_index"), 0);
    // A positive cursor proves the mirror has been populated. Only a new
    // mirror needs existence checks; ordinary reads must not count every row.
    const hasEntities = serverIndex === 0 && ["tasks", "areas", "tags", "checklist_items"].some((table) =>
      this.ctx.storage.sql.exec(`SELECT 1 FROM ${table} WHERE deleted_at IS NULL LIMIT 1`).toArray().length > 0);

    return {
      empty: serverIndex === 0 && !hasEntities,
      historyKeyId: values.get("history_key_id") ?? null,
      lastSyncedAt: lastFinished?.finished_at ?? null,
      serverIndex,
      serverHead: this.getSelectedHistoryLatestIndex(values.get("history_key_id") ?? null),
    };
  }

  private getFreshness(mirror: MirrorState): ReadFreshness {
    const syncedAt = mirror.lastSyncedAt;
    const syncedAtMs = syncedAt === null ? null : parseSqlTimestamp(syncedAt);
    const stalenessSeconds =
      syncedAtMs === null || Number.isNaN(syncedAtMs)
        ? null
        : Math.max(0, Math.floor((Date.now() - syncedAtMs) / 1000));
    const fresh =
      syncedAtMs !== null &&
      !Number.isNaN(syncedAtMs) &&
      Date.now() - syncedAtMs <= FRESH_MIRROR_MAX_AGE_MS &&
      mirror.serverHead !== null &&
      mirror.serverIndex === mirror.serverHead && this.getSyncStateValue("mirror_integrity_error") === null &&
      readWriteCompatibilityBlock(this.ctx.storage.sql) === null;

    return {
      fresh,
      syncedAt,
      serverIndex: mirror.serverIndex,
      stalenessSeconds,
    };
  }

  private getLastSyncRun(trigger?: string): LastSyncRun | null {
    const where = trigger === undefined ? "" : "WHERE trigger = ?";
    const row = this.ctx.storage.sql
      .exec<{
        trigger: string;
        status: string;
        items_processed: number;
        pages_processed: number;
        error_code: string | null;
        started_at: string;
        finished_at: string | null;
        diagnostics_json: string | null;
      }>(
        `SELECT trigger, status, items_processed, pages_processed, error_code,
          started_at, finished_at, diagnostics_json
          FROM sync_runs
          ${where}
          ORDER BY rowid DESC
          LIMIT 1`,
        ...(trigger === undefined ? [] : [trigger]),
      )
      .toArray()[0];

    if (row === undefined) {
      return null;
    }

    return {
      trigger: row.trigger,
      status: row.status,
      counts: {
        itemsProcessed: row.items_processed,
        pagesProcessed: row.pages_processed,
      },
      errorCode: row.error_code,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      diagnostics: parseDiagnosticsSummary(row.diagnostics_json),
    };
  }

  private getSelectedHistory(historyKeyId: string | null): SelectedHistoryDiagnostics | null {
    if (historyKeyId === null) {
      return null;
    }

    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        latest_index: number;
        selected: number;
        updated_at: string;
      }>(
        `SELECT id, latest_index, selected, updated_at
          FROM history_keys
          WHERE id = ?
          LIMIT 1`,
        historyKeyId,
      )
      .toArray()[0];

    if (row === undefined) {
      return {
        id: historyKeyId,
        latestIndex: null,
        selected: false,
        updatedAt: null,
      };
    }

    return {
      id: row.id,
      latestIndex: row.latest_index,
      selected: row.selected === 1,
      updatedAt: row.updated_at,
    };
  }

  private getSelectedHistoryLatestIndex(historyKeyId: string | null): number | null {
    if (historyKeyId === null) {
      return null;
    }

    const row = this.ctx.storage.sql
      .exec<{ latest_index: number }>(
        "SELECT latest_index FROM history_keys WHERE id = ? LIMIT 1",
        historyKeyId,
      )
      .toArray()[0];
    return row?.latest_index ?? null;
  }

  private getPageCounts(): PageCountDiagnostics {
    const recentRows = this.ctx.storage.sql
      .exec<{ pages_processed: number }>(
        `SELECT pages_processed
          FROM sync_runs
          ORDER BY rowid DESC
          LIMIT 10`,
      )
      .toArray();
    const successfulRows = this.ctx.storage.sql
      .exec<{ pages_processed: number }>(
        `SELECT pages_processed
          FROM sync_runs
          WHERE status IN ('success', 'partial')`,
      )
      .toArray();

    return {
      lastRun: recentRows[0]?.pages_processed ?? 0,
      recentRuns: recentRows.reduce((sum, row) => sum + row.pages_processed, 0),
      successfulRuns: successfulRows.reduce((sum, row) => sum + row.pages_processed, 0),
    };
  }

  private getItemKindDistribution(): ItemKindDistribution {
    return {
      tasks: this.countRowsWhere("tasks", "deleted_at IS NULL AND COALESCE(tp, 0) = 0"),
      projects: this.countRowsWhere("tasks", "deleted_at IS NULL AND tp = 1"),
      areas: this.countNonDeletedRows("areas"),
      tags: this.countNonDeletedRows("tags"),
      checklistItems: this.countNonDeletedRows("checklist_items"),
      taskTagLinks: this.countRows("task_tags"),
      rawHistoryItems: this.countRows("raw_history_items"),
      unknownItems: this.countRowsWhere("sync_events", "code = 'unknown_item_kind'"),
    };
  }

  private getTableCounts(): Record<TableName, number> {
    return Object.fromEntries(
      TABLE_NAMES.map((tableName) => [tableName, this.countRows(tableName)]),
    ) as Record<TableName, number>;
  }

  private getStorageDiagnostics(): StorageDiagnostics {
    return {
      approximateBytes:
        this.sumTextBytes("sync_state", "key", "value") +
        this.sumTextBytes("history_keys", "id") +
        this.sumTextBytes("raw_history_items", "history_key_id", "slot_id", "payload_json") +
        this.sumTextBytes("tasks", "id", "title", "payload_json") +
        this.sumTextBytes("areas", "id", "title", "payload_json") +
        this.sumTextBytes("tags", "id", "title", "payload_json") +
        this.sumTextBytes("checklist_items", "id", "task_id", "title", "payload_json") +
        this.sumTextBytes("task_tags", "task_id", "tag_id") +
        this.sumTextBytes("sync_events", "run_id", "level", "code", "message") +
        this.sumTextBytes(
          "sync_runs",
          "id",
          "trigger",
          "status",
          "history_key_id",
          "error_code",
          "diagnostics_json",
        ) +
        this.sumTextBytes(
          "operation_log",
          "id",
          "tool_name",
          "mode",
          "status",
          "ancestor_history_key_id",
          "redacted_argument_keys_json",
          "conflict_retry_json",
          "post_write_resync_json",
        ),
    };
  }

  private getRawHistoryRetention(): RawHistoryRetentionDiagnostics {
    const count = this.countRows("raw_history_items");
    const maxRetained = numberFromString(
      this.getSyncStateValue("raw_history_retention") ?? undefined,
      10_000,
    );
    const bounds = this.ctx.storage.sql
      .exec<{ earliest: number | null; latest: number | null }>(
        `SELECT MIN(history_index) AS earliest, MAX(history_index) AS latest
          FROM raw_history_items`,
      )
      .toArray()[0];

    return {
      count,
      maxRetained,
      withinLimit: count <= maxRetained,
      earliestHistoryIndex: bounds?.earliest ?? null,
      latestHistoryIndex: bounds?.latest ?? null,
    };
  }

  private getSoftDeleteCounts(): Record<CountedTableName, number> {
    return {
      tasks: this.countRowsWhere("tasks", "deleted_at IS NOT NULL"),
      areas: this.countRowsWhere("areas", "deleted_at IS NOT NULL"),
      tags: this.countRowsWhere("tags", "deleted_at IS NOT NULL"),
      checklist_items: this.countRowsWhere("checklist_items", "deleted_at IS NOT NULL"),
    };
  }

  private getClassifierDiagnostics(): ClassifierDiagnostics {
    return {
      unknownItemKinds: this.countRowsWhere("sync_events", "code = 'unknown_item_kind'"),
      orphanedChecklistItems: this.countRowsWhere(
        "checklist_items",
        `deleted_at IS NULL
          AND task_id NOT IN (SELECT id FROM tasks WHERE deleted_at IS NULL)`,
      ),
      orphanedTaskTagLinks: this.countRowsWhere(
        "task_tags",
        `task_id NOT IN (SELECT id FROM tasks)
          OR tag_id NOT IN (SELECT id FROM tags)`,
      ),
      projectsWithParents: this.countRowsWhere(
        "tasks",
        "deleted_at IS NULL AND tp = 1 AND project_id IS NOT NULL",
      ),
      activeDeletedConflictRows: this.countRowsWhere(
        "tasks",
        "deleted_at IS NOT NULL AND CAST(COALESCE(ss, 0) AS INTEGER) = 0",
      ),
    };
  }

  private getRecentSyncErrors(): RecentSyncError[] {
    const runErrors = this.ctx.storage.sql
      .exec<{ code: string; count: number; last_seen_at: string | null }>(
        `SELECT COALESCE(error_code, 'unknown') AS code,
          COUNT(*) AS count,
          MAX(finished_at) AS last_seen_at
          FROM sync_runs
          WHERE status = 'failed'
          GROUP BY COALESCE(error_code, 'unknown')
          ORDER BY MAX(rowid) DESC
          LIMIT 10`,
      )
      .toArray()
      .map((row) => ({
        source: "sync_runs" as const,
        code: row.code,
        count: row.count,
        lastSeenAt: row.last_seen_at,
        message: redactedSyncErrorMessage(row.code),
      }));

    const eventErrors = this.ctx.storage.sql
      .exec<{ level: string; code: string; count: number; last_seen_at: string }>(
        `SELECT level, code, COUNT(*) AS count, MAX(created_at) AS last_seen_at
          FROM sync_events
          WHERE level IN ('warn', 'error')
          GROUP BY level, code
          ORDER BY MAX(id) DESC
          LIMIT 10`,
      )
      .toArray()
      .map((row) => ({
        source: "sync_events" as const,
        level: row.level,
        code: row.code,
        count: row.count,
        lastSeenAt: row.last_seen_at,
      }));

    return [...runErrors, ...eventErrors].slice(0, 10);
  }

  private countNonDeletedRows(tableName: CountedTableName): number {
    const rows = this.ctx.storage.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${tableName} WHERE deleted_at IS NULL`)
      .toArray();
    return rows[0]?.count ?? 0;
  }

  private countRows(tableName: CountedRawTableName): number {
    const rows = this.ctx.storage.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${tableName}`)
      .toArray();
    return rows[0]?.count ?? 0;
  }

  private countRowsWhere(tableName: CountedRawTableName, whereClause: string): number {
    const rows = this.ctx.storage.sql
      .exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${tableName} WHERE ${whereClause}`)
      .toArray();
    return rows[0]?.count ?? 0;
  }

  private getSyncStateValue(key: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM sync_state WHERE key = ? LIMIT 1", key)
      .toArray()[0];
    return row?.value ?? null;
  }

  private sumTextBytes(tableName: CountedRawTableName, ...columns: string[]): number {
    const expressions = columns.map((column) => `COALESCE(LENGTH(${column}), 0)`);
    const row = this.ctx.storage.sql
      .exec<{ approximate_bytes: number }>(
        `SELECT COALESCE(SUM(${expressions.join(" + ")}), 0) AS approximate_bytes
          FROM ${tableName}`,
      )
      .toArray()[0];
    return row?.approximate_bytes ?? 0;
  }

  private setSyncState(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO sync_state (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = CURRENT_TIMESTAMP`,
      key,
      value,
    );
  }

  private ensureSchema(): void {
    let noteRepair: { candidates: number; repaired: number; inspectedBytes: number } | undefined;
    this.ctx.storage.transactionSync(() => {
      this.createSchemaMeta();

      const version = this.getSchemaVersion();
      if (version === null || version < CURRENT_SCHEMA_VERSION) {
        if (version === null || version < 1) {
          this.applyMigrationV1();
        }
        if (version === null || version < 2) {
          this.applyMigrationV2();
        }
        if (version === null || version < 3) {
          this.applyMigrationV3();
        }
        if (version === null || version < 4) {
          this.applyMigrationV4();
        }
        if (version === null || version < 5) {
          this.applyMigrationV5();
        }
        if (version === null || version < 6) {
          this.applyMigrationV6();
        }
        if (version === null || version < 7) {
          this.applyMigrationV7();
          if (version !== null && this.ctx.storage.sql.exec("SELECT 1 FROM tasks LIMIT 1").toArray().length > 0) {
            this.setSyncState("mirror_integrity_error", "mirror_rebuild_required");
          }
        }
        // Pre-v7 projections already require an authoritative rebuild. Only
        // v7 has decoded note bases that can be repaired without history I/O.
        if (version === 7) noteRepair = this.applyMigrationV8();
        if (version === null || version < 9) this.applyMigrationV9();

        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('version', ?)",
          CURRENT_SCHEMA_VERSION.toString(),
        );
      }
    });
    if (noteRepair) console.info({ event: "cached_note_projection_repair", ...noteRepair });
  }

  private createSchemaMeta(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    );
  }

  private applyMigrationV1(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS history_keys (
        id TEXT PRIMARY KEY,
        latest_index INTEGER NOT NULL DEFAULT 0,
        selected INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS raw_history_items (
        history_key_id TEXT NOT NULL,
        history_index INTEGER NOT NULL,
        slot_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (history_key_id, history_index, slot_id)
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_raw_history_items_slot
        ON raw_history_items (slot_id)`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS areas (
        id TEXT PRIMARY KEY,
        title TEXT,
        payload_json TEXT NOT NULL,
        deleted_at TEXT,
        deleted_by_history_index INTEGER,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        title TEXT,
        shortcut TEXT,
        parent_tag_id TEXT,
        payload_json TEXT NOT NULL,
        deleted_at TEXT,
        deleted_by_history_index INTEGER,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT,
        st INTEGER,
        sr TEXT,
        tir TEXT,
        ti INTEGER,
        sb INTEGER,
        ss TEXT,
        tp INTEGER,
        deadline TEXT,
        area_id TEXT,
        project_id TEXT,
        heading_id TEXT,
        tr INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        deleted_at TEXT,
        deleted_by_history_index INTEGER,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_tasks_not_deleted
        ON tasks (deleted_at, st, sr, tir, deadline)`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS checklist_items (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        title TEXT,
        status INTEGER,
        position REAL,
        payload_json TEXT NOT NULL,
        deleted_at TEXT,
        deleted_by_history_index INTEGER,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_checklist_items_task
        ON checklist_items (task_id, deleted_at)`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS task_tags (
        task_id TEXT NOT NULL,
        tag_id TEXT NOT NULL,
        PRIMARY KEY (task_id, tag_id)
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_task_tags_tag
        ON task_tags (tag_id)`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS sync_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT,
        level TEXT NOT NULL,
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_sync_events_run
        ON sync_events (run_id)`,
    );
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS sync_runs (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at TEXT,
        history_key_id TEXT,
        start_index INTEGER,
        end_index INTEGER,
        items_processed INTEGER NOT NULL DEFAULT 0,
        error_code TEXT
      )`,
    );
  }

  private applyMigrationV2(): void {
    if (!this.hasColumn("tasks", "ix")) {
      this.ctx.storage.sql.exec("ALTER TABLE tasks ADD COLUMN ix TEXT");
    }
    if (!this.hasColumn("sync_runs", "pages_processed")) {
      this.ctx.storage.sql.exec(
        "ALTER TABLE sync_runs ADD COLUMN pages_processed INTEGER NOT NULL DEFAULT 0",
      );
    }
  }

  private applyMigrationV3(): void {
    if (!this.hasColumn("tasks", "sr_iso")) {
      this.ctx.storage.sql.exec("ALTER TABLE tasks ADD COLUMN sr_iso TEXT");
    }
    if (!this.hasColumn("tasks", "tir_iso")) {
      this.ctx.storage.sql.exec("ALTER TABLE tasks ADD COLUMN tir_iso TEXT");
    }
    if (!this.hasColumn("sync_runs", "diagnostics_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE sync_runs ADD COLUMN diagnostics_json TEXT");
    }
  }

  private applyMigrationV4(): void {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS operation_log (
        id TEXT PRIMARY KEY,
        tool_name TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        ancestor_history_key_id TEXT,
        ancestor_server_index INTEGER NOT NULL,
        ancestor_server_head INTEGER,
        operation_count INTEGER NOT NULL,
        redacted_argument_keys_json TEXT NOT NULL,
        conflict_retry_json TEXT NOT NULL,
        post_write_resync_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    );
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_operation_log_created
        ON operation_log (created_at)`,
    );
  }

  private applyMigrationV5(): void {
    if (!this.hasColumn("tasks", "heading_id")) {
      this.ctx.storage.sql.exec("ALTER TABLE tasks ADD COLUMN heading_id TEXT");
    }
    if (!this.hasColumn("tasks", "tr")) {
      this.ctx.storage.sql.exec("ALTER TABLE tasks ADD COLUMN tr INTEGER NOT NULL DEFAULT 0");
    }
  }

  private applyMigrationV6(): void {
    if (!this.hasColumn("tags", "shortcut")) {
      this.ctx.storage.sql.exec("ALTER TABLE tags ADD COLUMN shortcut TEXT");
    }
    if (!this.hasColumn("tags", "parent_tag_id")) {
      this.ctx.storage.sql.exec("ALTER TABLE tags ADD COLUMN parent_tag_id TEXT");
    }
  }

  private applyMigrationV7(): void {
    if (!this.hasColumn("tasks", "notes_text")) {
      this.ctx.storage.sql.exec("ALTER TABLE tasks ADD COLUMN notes_text TEXT");
    }
    for (const column of ["command_id TEXT", "request_fingerprint TEXT", "target_task_id TEXT", "commit_server_head INTEGER", "expected_fields_json TEXT"]) {
      const name = column.split(" ")[0]!;
      if (!this.hasColumn("operation_log", name)) this.ctx.storage.sql.exec(`ALTER TABLE operation_log ADD COLUMN ${column}`);
    }
    this.ctx.storage.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_operation_log_command
      ON operation_log (command_id) WHERE mode = 'live' AND command_id IS NOT NULL`);
  }

  private applyMigrationV8(): { candidates: number; repaired: number; inspectedBytes: number } {
    const candidates = this.ctx.storage.sql.exec<{
      id: string; payload_bytes: number; cached_bytes: number;
    }>(`SELECT id, LENGTH(CAST(payload_json AS BLOB)) AS payload_bytes,
        COALESCE(LENGTH(CAST(notes_text AS BLOB)), 0) AS cached_bytes FROM tasks
      WHERE json_extract(payload_json, '$.nt._t') = 'tx'
        AND json_extract(payload_json, '$.nt.t') = 1
        AND json_type(payload_json, '$.nt.ps') IS NOT NULL
      LIMIT 101`).toArray();
    if (candidates.length > 100) throw new Error("note_repair_candidate_limit");
    const bytes = candidates.reduce((sum, row) => sum + row.payload_bytes + row.cached_bytes, 0);
    if (bytes > 2 * 1024 * 1024) throw new Error("note_repair_byte_limit");
    const repairs: Array<{ id: string; text: string }> = [];
    for (const candidate of candidates) {
      const row = this.ctx.storage.sql.exec<{
        id: string; payload_json: string; notes_text: string | null;
      }>("SELECT id, payload_json, notes_text FROM tasks WHERE id = ?", candidate.id).toArray()[0]!;
      const wire: unknown = (JSON.parse(row.payload_json) as { nt: unknown }).nt;
      const decoded = decodeThingsNote(wire);
      if (!decoded.ok) throw new Error(`note_repair_${decoded.code}`);
      if (row.notes_text === decoded.text) continue;
      // Never replace an unexpected projection with an assumed old base.
      const base = (wire as { v: string }).v;
      if (row.notes_text !== base) throw new Error("note_repair_base_mismatch");
      repairs.push({ id: row.id, text: decoded.text });
    }
    // ensureSchema owns the transaction. Validate every candidate before any
    // update; preserve wire payloads, timestamps, cursors and command audits.
    for (const repair of repairs) {
      this.ctx.storage.sql.exec("UPDATE tasks SET notes_text = ? WHERE id = ?", repair.text, repair.id);
    }
    return { candidates: candidates.length, repaired: repairs.length, inspectedBytes: bytes };
  }

  private applyMigrationV9(): void {
    // Index only rows that can match container/deadline reads. Rebuildable
    // indexes keep bounded lookups from scanning the full retained account.
    for (const [name, column] of [
      ["idx_tasks_project_container", "project_id"],
      ["idx_tasks_heading_container", "heading_id"],
      ["idx_tasks_area_container", "area_id"],
    ]) {
      this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS ${name}
        ON tasks (${column}, tp, ss, tr, ix, id)
        WHERE deleted_at IS NULL AND ${column} IS NOT NULL`);
    }
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_deadlines
      ON tasks (deadline, id) WHERE deleted_at IS NULL AND deadline IS NOT NULL`);
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tags_parent
      ON tags (parent_tag_id, id) WHERE deleted_at IS NULL`);
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_task_tags_tag_task
      ON task_tags (tag_id, task_id)`);
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_repeating
      ON tasks (id) WHERE deleted_at IS NULL AND COALESCE(tr, 0) = 0
        AND CAST(COALESCE(ss, 0) AS INTEGER) = 0
        AND COALESCE(json_type(payload_json, '$.rr'), 'null') <> 'null'`);
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_search_order
      ON tasks (CAST(COALESCE(ss, 0) AS INTEGER), (ti IS NULL),
        COALESCE(ti, 0), updated_at, id)
      WHERE deleted_at IS NULL AND COALESCE(tr, 0) = 0 AND COALESCE(tp, 0) = 0
        AND NOT (COALESCE(json_type(payload_json, '$.rr'), 'null') <> 'null')`);
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_active_recurrence_parent
      ON tasks (json_extract(payload_json, '$.rt[0]'), id)
      WHERE tp=0 AND CAST(ss AS INTEGER)=0 AND tr=0 AND deleted_at IS NULL`);
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_active_recurrence_unusual
      ON tasks (id) WHERE tp=0 AND CAST(ss AS INTEGER)=0 AND tr=0
        AND deleted_at IS NULL AND (json_array_length(payload_json,'$.rt')>1
          OR COALESCE(json_type(payload_json,'$.rt'),'null') NOT IN ('array','null'))`);
  }

  private hasColumn(tableName: string, columnName: string): boolean {
    const rows = this.ctx.storage.sql.exec(`PRAGMA table_info(${tableName})`).toArray();
    return rows.some((row) => row.name === columnName);
  }

  private getSchemaVersion(): number | null {
    const rows = this.ctx.storage.sql
      .exec("SELECT value FROM schema_meta WHERE key = 'version'")
      .toArray();
    const value = rows[0]?.value;
    return typeof value === "string" ? Number.parseInt(value, 10) : null;
  }

  private getTableNames(): string[] {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          ORDER BY name`,
      )
      .toArray();
    const tableNames = new Set(rows.map((row) => row.name));
    return TABLE_NAMES.filter((tableName) => tableNames.has(tableName));
  }
}

type TableName = (typeof TABLE_NAMES)[number];
type CountedTableName = "tasks" | "areas" | "tags" | "checklist_items";
type CountedRawTableName = TableName | "task_tags";

interface MirrorState {
  empty: boolean;
  historyKeyId: string | null;
  lastSyncedAt: string | null;
  serverIndex: number;
  serverHead: number | null;
}

interface ReadFreshness {
  fresh: boolean;
  syncedAt: string | null;
  serverIndex: number;
  stalenessSeconds: number | null;
}

interface CachedReadState {
  status: "cached" | "cached_stale" | "sync_in_progress" | "sync_unavailable";
  freshness: ReadFreshness;
  warning?: string;
  diagnostics?: AccountDiagnostics;
}

interface LastSyncRun {
  trigger: string;
  status: string;
  counts: {
    itemsProcessed: number;
    pagesProcessed: number;
  };
  errorCode: string | null;
  startedAt: string;
  finishedAt: string | null;
  diagnostics: SyncRunDiagnosticsSummary | null;
}

interface AccountDiagnostics {
  ok: true;
  config: ThingsConfigStatus & { redacted: true; authorizationRateLimitConfigured: boolean };
  selectedHistory: SelectedHistoryDiagnostics | null;
  selectedHistoryKey: string | null;
  cursor: {
    serverIndex: number;
    serverHead: number | null;
    lag: number | null;
  };
  lastSync: LastSyncRun | null;
  alarm: {
    nextAlarmTime: number | null;
    scheduleReason: string | null;
    lastResult: LastSyncRun | null;
  };
  nextAlarmTime: number | null;
  pageCounts: PageCountDiagnostics;
  itemKindDistribution: ItemKindDistribution;
  rowCounts: {
    tasks: number;
    areas: number;
    tags: number;
    checklistItems: number;
  };
  tableCounts: Record<TableName, number>;
  storage: StorageDiagnostics;
  rawHistoryRetention: RawHistoryRetentionDiagnostics;
  softDeletes: Record<CountedTableName, number>;
  classifier: ClassifierDiagnostics;
  freshness: ReadFreshness;
  syncInProgress: boolean;
  recentSyncErrors: RecentSyncError[];
  writeCompatibility: { blocked: boolean; reason: string | null };
}

interface SelectedHistoryDiagnostics {
  id: string;
  latestIndex: number | null;
  selected: boolean;
  updatedAt: string | null;
}

interface PageCountDiagnostics {
  lastRun: number;
  recentRuns: number;
  successfulRuns: number;
}

interface ItemKindDistribution {
  tasks: number;
  projects: number;
  areas: number;
  tags: number;
  checklistItems: number;
  taskTagLinks: number;
  rawHistoryItems: number;
  unknownItems: number;
}

interface StorageDiagnostics {
  approximateBytes: number;
}

interface RawHistoryRetentionDiagnostics {
  count: number;
  maxRetained: number;
  withinLimit: boolean;
  earliestHistoryIndex: number | null;
  latestHistoryIndex: number | null;
}

interface ClassifierDiagnostics {
  unknownItemKinds: number;
  orphanedChecklistItems: number;
  orphanedTaskTagLinks: number;
  projectsWithParents: number;
  activeDeletedConflictRows: number;
}

interface RecentSyncError {
  source: "sync_runs" | "sync_events";
  level?: string;
  code: string;
  count: number;
  lastSeenAt: string | null;
  message?: string;
}

interface SyncRunDiagnosticsSummary {
  compatibilityIssue?: NonNullable<ThingsClientError["compatibilityIssue"]>;
  requests: number;
  unknownItems: number;
  retention?: {
    maxRawHistoryRetention?: number;
    prunedRawHistoryItems?: number;
    retainedRawHistoryItems?: number;
  };
  budgets?: {
    pageBudgetReached?: boolean;
    itemBudgetReached?: boolean;
    durationBudgetReached?: boolean;
  };
}

function jitteredDelay(baseDelayMs: number): number {
  const jitter = baseDelayMs * 0.1;
  return Math.round(baseDelayMs - jitter + Math.random() * jitter * 2);
}

function isTerminalSyncError(errorCode: string | null): boolean {
  return (
    errorCode === "things_credentials_missing" ||
    errorCode === "invalid_password_header" ||
    errorCode === "400" ||
    errorCode === "401" ||
    errorCode === "403" ||
    errorCode === "404" ||
    errorCode === "history_rebuild_required" ||
    errorCode === "mirror_rebuild_required" ||
    errorCode === "empty_history_keys" ||
    errorCode === "malformed_json" ||
    errorCode === "unexpected_response" ||
    errorCode === "unsupported_history_schema"
  );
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

function parseDiagnosticsSummary(value: string | null): SyncRunDiagnosticsSummary | null {
  if (value === null) {
    return null;
  }

  try {
    const diagnostics = JSON.parse(value) as {
      compatibilityIssue?: SyncRunDiagnosticsSummary["compatibilityIssue"];
      requests?: unknown[];
      unknownItems?: number;
      retention?: SyncRunDiagnosticsSummary["retention"];
      budgets?: SyncRunDiagnosticsSummary["budgets"];
    };
    const summary: SyncRunDiagnosticsSummary = {
      requests: Array.isArray(diagnostics.requests) ? diagnostics.requests.length : 0,
      unknownItems:
        typeof diagnostics.unknownItems === "number" ? diagnostics.unknownItems : 0,
    };
    if (diagnostics.compatibilityIssue) summary.compatibilityIssue = diagnostics.compatibilityIssue;
    if (diagnostics.retention !== undefined) {
      summary.retention = diagnostics.retention;
    }
    if (diagnostics.budgets !== undefined) {
      summary.budgets = diagnostics.budgets;
    }
    return summary;
  } catch {
    return null;
  }
}

function redactedSyncErrorMessage(code: string): string {
  switch (code) {
    case "things_credentials_missing":
      return "Things Cloud credentials are not configured in Worker secrets.";
    case "400":
    case "401":
    case "403":
      return "Things Cloud rejected the configured credentials; rotate or re-enter the Worker secrets.";
    case "404":
      return "Things Cloud account or history endpoint was not found for the configured account.";
    case "empty_history_keys":
      return "Things Cloud returned no history keys for the configured account.";
    case "malformed_json":
    case "unexpected_response":
      return "Things Cloud returned a response the sync client could not parse.";
    default:
      return "The last sync failed before the local mirror could be refreshed.";
  }
}

async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function isReadToolRequest(
  value: unknown,
): value is { name: ReadToolName; arguments: Record<string, unknown> } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const request = value as { name?: unknown; arguments?: unknown };
  return (
    typeof request.name === "string" &&
    isReadToolName(request.name) &&
    typeof request.arguments === "object" &&
    request.arguments !== null &&
    !Array.isArray(request.arguments)
  );
}

function isReadToolName(value: string): value is ReadToolName {
  return [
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
  ].includes(value);
}

function isWriteToolRequest(
  value: unknown,
): value is {
  name: WriteToolName;
  arguments: Record<string, unknown>;
  dryRun: boolean;
  env: {
    THINGS_BASE_URL?: string;
    THINGS_EMAIL?: string;
    THINGS_PASSWORD?: string;
  };
  safety: WriteSafetyScope;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const request = value as {
    name?: unknown;
    arguments?: unknown;
    dryRun?: unknown;
    env?: {
      THINGS_BASE_URL?: unknown;
      THINGS_EMAIL?: unknown;
      THINGS_PASSWORD?: unknown;
    };
    safety?: {
      timeZone?: unknown;
    };
  };
  return (
    typeof request.name === "string" &&
    isWriteToolName(request.name) &&
    typeof request.arguments === "object" &&
    request.arguments !== null &&
    !Array.isArray(request.arguments) &&
    typeof request.dryRun === "boolean" &&
    typeof request.env === "object" &&
    request.env !== null &&
    !Array.isArray(request.env) &&
    (request.env.THINGS_BASE_URL === undefined ||
      typeof request.env.THINGS_BASE_URL === "string") &&
    (request.env.THINGS_EMAIL === undefined ||
      typeof request.env.THINGS_EMAIL === "string") &&
    (request.env.THINGS_PASSWORD === undefined ||
      typeof request.env.THINGS_PASSWORD === "string") &&
    typeof request.safety === "object" &&
    request.safety !== null &&
    !Array.isArray(request.safety) &&
    (request.safety.timeZone === undefined ||
      typeof request.safety.timeZone === "string")
  );
}

function isWriteToolName(value: string): value is WriteToolName {
  return Object.hasOwn(WRITE_TOOL_SCHEMAS, value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
